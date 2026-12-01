/**
 * Composition root: wire dependencies for the CLI and (later) MCP server.
 *
 * The embedding provider is selected by `config.embedding.providerOverride`
 * (sourced from `LOCTX_EMBEDDING_PROVIDER` at `loadConfig` time):
 *   - `"fake"` → FakeEmbeddingProvider (deterministic SHA-based vectors, no
 *               model download). Intended for tests and quick smoke runs.
 *   - else    → LocalEmbeddingProvider via @huggingface/transformers.
 *
 * Reading the override from `Config` (not `process.env`) keeps `buildRuntime`
 * deterministic from a `Config` snapshot.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  AST_GREP_VERSION,
  bundledAstGrepRulesDir,
  type CodeHealth,
  computeCodeHealth,
  computeDuplicateWindows,
  DEFINITIONS_VERSION,
  DUPLICATES_VERSION,
  type DuplicatesPayload,
  detectAstGrep,
  detectLizard,
  detectSemgrep,
  EnrichmentQueue,
  type EnrichmentTask,
  HEALTH_VERSION,
  HealthScheduler,
  isLicenseLikePath,
  LIZARD_VERSION,
  matchesDefinitionGlobs,
  QUALITY_VERSION,
  type QualityIndexReader,
  resolveDefinitionSchemas,
  runAstGrep,
  runAstGrepBatch,
  runDefinitions,
  runLizard,
  runLizardBatch,
  runQuality,
  runSemgrep,
  runSemgrepBatch,
  SEMGREP_VERSION,
  toUnit,
} from "./analyzers/index.js";
import type { LizardFileResult } from "./analyzers/lizard.js";
import {
  buildQualityReport,
  type QualityReport,
  type QualityReportPorts,
} from "./analyzers/quality-report.js";
import {
  BASELINE_FILE,
  loadSuppressionState,
  serializeBaseline,
} from "./analyzers/quality-suppressions.js";
import {
  findSemanticDuplicateGroups,
  type SemanticDuplicatesResult,
} from "./analyzers/semantic-duplicates.js";
import type { Config } from "./config.js";
import { DEFAULT_PROJECT_MARKERS, type MarkerSpec, WorkspaceDiscovery } from "./discovery.js";
import { isDirectory } from "./discovery-inventory.js";
import {
  type EmbeddingProvider,
  FakeEmbeddingProvider,
  findModel,
  LOCAL_PROVIDER_ID,
  LocalEmbeddingProvider,
  resolveEmbeddingThreads,
} from "./embeddings/index.js";
import { type FilteringRules, loadFilteringRules, ProjectFilter } from "./filtering.js";
import { combinedGitignore } from "./gitignore.js";
import { ProjectIndexer, Reconciler } from "./indexing/index.js";
import { createProjectActivity, type ProjectActivity } from "./lifecycle/index.js";
import { createReclaimScheduler, type ReclaimScheduler } from "./maintenance-reclaim.js";
import type { FileId, Project, ProjectId } from "./models.js";
import { applyNetworkSettings } from "./network.js";
import { BackgroundGate, PowerSource } from "./power.js";
import { WorkspaceSearcher } from "./retrieval/index.js";
import {
  createVectorStore,
  type FileEnrichmentRow,
  type ProjectHealthSnapshot,
  type ProjectRecord,
  pathSizeBytes,
  StateStore,
  type VectorStore,
} from "./storage/index.js";
import { AnalyzerEventCoalescer, watcherBus } from "./watcher/index.js";

/**
 * Live state of the background maintenance (compaction) pass. Surfaced via
 * `/api/status` so the admin UI can show a banner — compaction is CPU- and
 * IO-heavy, and an operator watching `top` should be able to tell it's loctx.
 */
export interface MaintenanceStatus {
  readonly running: boolean;
  /** ISO timestamp the current pass started; null when idle. */
  readonly startedAt: string | null;
  /** ISO timestamp the last pass finished; null until one completes. */
  readonly lastRunAt: string | null;
  /** Bytes reclaimed by the last completed pass; null until one completes. */
  readonly lastFreedBytes: number | null;
  /** #616: when the pending reclaim pass after an archive or purge runs; null when none. */
  readonly reclaimDueAt: string | null;
}

export interface BackfillOptions {
  /** Tag tasks as background so the battery gate can hold them (#590). */
  readonly background?: boolean;
  /** Only these projects (#593); default: every opted-in, awake project. */
  readonly projectIds?: ReadonlyArray<ProjectId>;
}

/** What a backfill walks, and the projects it leaves out because their folder is gone (#616). */
export interface BackfillScope {
  /** Opted in, awake, root present, in `projectIds` when given. */
  readonly targets: ReadonlyArray<ProjectRecord>;
  /** Opted in and awake but the root is not an existing directory: skipped. */
  readonly skipped: ReadonlyArray<ProjectRecord>;
  /** Every recorded project in scope whose root is missing, opted in or not. */
  readonly missing: ReadonlyArray<ProjectRecord>;
}

/**
 * Split the recorded projects for a backfill (#593 R12, #616). Sleeping
 * and deactivated projects get no background work; neither does a
 * project whose root folder is missing, where every analyzer task would
 * fail with ENOENT. One stat per recorded project in scope.
 */
export function backfillScope(
  state: Pick<StateStore, "listProjects">,
  projectIds?: ReadonlyArray<ProjectId>,
  rootExists: (path: string) => boolean = isDirectory,
): BackfillScope {
  const inScope = state
    .listProjects()
    .filter((p) => projectIds === undefined || projectIds.includes(p.id));
  const missingIds = new Set(inScope.filter((p) => !rootExists(p.root)).map((p) => p.id));
  const wanted = inScope.filter((p) => p.active && p.lifecycle === "awake");
  return Object.freeze({
    targets: Object.freeze(wanted.filter((p) => !missingIds.has(p.id))),
    skipped: Object.freeze(wanted.filter((p) => missingIds.has(p.id))),
    missing: Object.freeze(inScope.filter((p) => missingIds.has(p.id))),
  });
}

/** Projects analyzer backfill walks: {@link backfillScope}'s targets. */
export function backfillProjects(
  state: Pick<StateStore, "listProjects">,
  projectIds?: ReadonlyArray<ProjectId>,
  rootExists: (path: string) => boolean = isDirectory,
): ReadonlyArray<ProjectRecord> {
  return backfillScope(state, projectIds, rootExists).targets;
}

/**
 * Boot-time code-health backfill (#health, #593 R12): opted-in, awake
 * projects with their folder present (#616) and no snapshot, or one
 * from an older HEALTH_VERSION.
 */
export function healthBackfillTargets(
  state: Pick<StateStore, "listProjects" | "listProjectHealth">,
  rootExists: (path: string) => boolean = isDirectory,
): ReadonlyArray<Project> {
  return backfillProjects(state, undefined, rootExists)
    .filter((p) => {
      const latest = state.listProjectHealth(p.id, 1)[0];
      return latest === undefined || latest.version !== HEALTH_VERSION;
    })
    .map((p) => ({ id: p.id, name: p.name, root: p.root }));
}

export interface Runtime {
  readonly config: Config;
  readonly state: StateStore;
  readonly vectors: VectorStore;
  readonly embeddings: EmbeddingProvider;
  readonly discovery: WorkspaceDiscovery;
  readonly rules: FilteringRules;
  readonly indexer: ProjectIndexer;
  readonly reconciler: Reconciler;
  readonly searcher: WorkspaceSearcher;
  /**
   * Per-process project-use tracker (#592). Scoped searches and tool
   * calls, accepted watcher events and activation touch it; reconciles,
   * backfills, health scoring and admin reads never do.
   */
  readonly activity: ProjectActivity;
  readonly enrichments: EnrichmentQueue;
  /**
   * Per-runtime probe cache for external analyzer binaries (CORE-11).
   * Owned by the runtime so tests can construct isolated runtimes (and
   * seed availability) without sharing process-global probe state.
   */
  readonly tools: ToolProbeCache;
  /**
   * Catch up analyzer enrichments for already-indexed files — used when a
   * feature is enabled after the index is built. For each target analyzer
   * (default: all enabled), enqueues tasks only for files missing an
   * up-to-date enrichment, reading file content from disk. Embeddings are
   * never recomputed. Returns how many tasks were enqueued.
   */
  readonly backfillAnalyzers: (
    targets?: ReadonlyArray<string>,
    options?: BackfillOptions,
  ) => Promise<{ enqueued: number }>;
  /**
   * Battery-aware gate for deferrable background work (#590). The daemon's
   * periodic reconcile and auto-compaction loops ask it before starting.
   */
  readonly backgroundGate: BackgroundGate;
  /**
   * Reclaim disk: compact the vector store — merge Lance fragments + prune
   * old version history that's never reclaimed otherwise (#index-size) —
   * then run `StateStore.maintain()` (orphan sweep, gated VACUUM, WAL
   * truncate; #582). Returns the combined on-disk size (vector dir +
   * SQLite file + WAL) before/after so the caller can report what was
   * freed.
   */
  readonly compactVectors: () => Promise<{ beforeBytes: number; afterBytes: number }>;
  /**
   * #616: the debounced reclaim pass (`compactVectors`) after an archive
   * or purge; one pass about a minute after the last request, never
   * during a reconcile or another pass. Stopped by `close()`.
   */
  readonly reclaim: ReclaimScheduler;
  /** Snapshot of the background compaction pass — running flag + last result. */
  readonly maintenanceStatus: () => MaintenanceStatus;
  /**
   * Release every resource the runtime owns. Awaitable so callers can
   * sequence shutdown (watcher → web → runtime). The embedding provider's
   * optional `dispose()` runs first because ONNX session teardown is the
   * slowest step.
   */
  close(): Promise<void>;
}

const TOOL_DETECTORS: Record<string, (command: string) => Promise<string | null>> = {
  lizard: detectLizard,
  semgrep: detectSemgrep,
  "ast-grep": detectAstGrep,
};

/**
 * Memoized availability of external analyzer binaries (lizard, semgrep,
 * ast-grep), keyed by command. External analyzers ship enabled by default
 * (#defaults), so without this an absent binary would enqueue a failing
 * task for every indexed file. Each command is probed once:
 *   - eagerly in {@link buildRuntime} for the analyzers active at boot,
 *     so the first indexed file already knows the answer; and
 *   - lazily from the index hook when an analyzer is enabled later via
 *     hot-reloaded config (applies to files indexed after that point;
 *     rebuild to backfill already-indexed files).
 * Unknown (probe in flight) returns false so we skip rather than fail.
 *
 * One instance per runtime (CORE-11) — this used to be module-global
 * mutable state shared across every runtime in the process, which made
 * isolated tests impossible and leaked probe results between runtimes
 * with different configs.
 */
export class ToolProbeCache {
  private readonly availability = new Map<string, boolean>();
  private readonly probing = new Set<string>();
  private readonly pinned = new Set<string>();

  async probe(kind: string, command: string): Promise<boolean> {
    // Seeded decisions win: a pinned command never shells out (see seed()).
    if (this.pinned.has(command)) return this.availability.get(command) === true;
    const found = (await TOOL_DETECTORS[kind]?.(command)) ?? null;
    this.availability.set(command, found !== null);
    if (found === null) {
      console.error(
        `[loctx analyzers] '${command}' (${kind}) not found on PATH; skipping until installed.`,
      );
    }
    return found !== null;
  }

  ready(kind: string, command: string): boolean {
    const cached = this.availability.get(command);
    if (cached !== undefined) return cached;
    if (!this.probing.has(command)) {
      this.probing.add(command);
      void this.probe(kind, command).finally(() => this.probing.delete(command));
    }
    return false; // probe in flight — skip this round
  }

  /**
   * Pin a command's availability without shelling out; later probe()
   * calls return the pinned value instead of re-detecting. Test seam:
   * lets container tests exercise the enqueue/backfill policy for
   * external analyzers on machines without the binaries installed.
   */
  seed(command: string, available: boolean): void {
    this.availability.set(command, available);
    this.pinned.add(command);
  }
}

interface AnalyzerEnqueueParams {
  readonly project: Project;
  readonly fileId: FileId;
  readonly absPath: string;
  readonly contentSha: string;
  /**
   * Read-only index access for analyzers that consume already-indexed
   * signals (the quality analyzer's port, #522). Supplied by the
   * runtime's StateStore adapter; consulted at task run time.
   */
  readonly index: QualityIndexReader;
  /** Startup-backfill work the queue holds while on battery (#590). */
  readonly background?: boolean;
}

type AnalyzerTask = ReturnType<typeof analyzerTaskMeta>;

/**
 * Everything the runtime needs to know about one analyzer, in one row.
 */
export interface AnalyzerDescriptor {
  readonly name: string;
  /** Version stamped on enrichments; bumping re-enqueues on backfill. */
  readonly version: number;
  /**
   * The single activation policy, consumed by BOTH the indexing enqueue
   * path and the backfill (CORE-1). These used to be two hand-written
   * lists that drifted: the shipped default (`semgrep.ruleDirs: []`,
   * `registryConfig: "p/default"`) ran semgrep during indexing while
   * backfill required non-empty ruleDirs and silently never touched
   * already-indexed files.
   */
  readonly isActive: (config: Config) => boolean;
  /** External binary to probe before enqueuing, or null for pure-JS analyzers. */
  readonly command: (config: Config) => string | null;
  /**
   * Build the enrichment task for one file. Null when this particular
   * file is out of scope (e.g. definitions' glob/schema filter).
   */
  readonly buildTask: (config: Config, params: AnalyzerEnqueueParams) => AnalyzerTask | null;
  /**
   * Custom persistence for analyzers whose results do not fit
   * payload_json. Receives the row without payloadJson. Default:
   * JSON.stringify(payload) into upsertFileEnrichment.
   */
  readonly persist?: (
    state: StateStore,
    row: Omit<FileEnrichmentRow, "payloadJson">,
    payload: unknown,
  ) => void;
}

export const ANALYZERS: ReadonlyArray<AnalyzerDescriptor> = [
  {
    name: "lizard",
    version: LIZARD_VERSION,
    isActive: (c) => c.analyzers.lizard.enabled,
    command: (c) => c.analyzers.lizard.command,
    buildTask: (config, { project, fileId, absPath, contentSha }) => {
      const command = config.analyzers.lizard.command;
      return analyzerTaskMeta({
        fileId,
        project,
        analyzer: "lizard",
        analyzerVersion: LIZARD_VERSION,
        contentSha,
        absPath,
        run: (signal) => runLizard(command, absPath, signal),
        batch: {
          target: absPath,
          spec: {
            key: `lizard:${project.id}:${command}`,
            maxSize: config.analyzers.batchSize,
            runMany: (targets, { signal, timeoutMs }) =>
              runLizardBatch(command, targets, { timeoutMs }, signal),
          },
        },
      });
    },
  },
  {
    name: "duplicates",
    version: DUPLICATES_VERSION,
    isActive: (c) => c.analyzers.duplicates.enabled,
    command: () => null,
    buildTask: (config, { project, fileId, absPath, contentSha }) => {
      // License texts are identical by design; their windows flooded
      // extract-candidate with 800 findings on this repo's own report.
      if (isLicenseLikePath(absPath)) return null;
      const dupOpts = {
        windowSize: config.analyzers.duplicates.windowSize,
        minUniqueTokens: config.analyzers.duplicates.minUniqueTokens,
        winnow: config.analyzers.duplicates.winnow,
      };
      return analyzerTaskMeta({
        fileId,
        project,
        analyzer: "duplicates",
        analyzerVersion: DUPLICATES_VERSION,
        contentSha,
        absPath,
        // CPU-only pass over the file body; the queue caps concurrency.
        run: async () => computeDuplicateWindows(readFileSync(absPath, "utf-8"), dupOpts),
      });
    },
    // Windows go to the duplicate_windows table (#586), not payload_json:
    // their bigint hashes can't be JSON.stringify'd, and the table is what
    // grouping reads. The enrichment row keeps a small summary. A failed
    // run passes no windows, which clears the file's previous rows.
    persist: (state, row, payload) => {
      const p = row.status === "complete" ? (payload as DuplicatesPayload) : null;
      state.replaceDuplicateWindows(
        p === null
          ? row
          : {
              ...row,
              payloadJson: JSON.stringify({
                windowSize: p.windowSize,
                minUniqueTokens: p.minUniqueTokens,
                winnow: p.winnow,
                candidateWindows: p.candidateWindows,
                storedWindows: p.windows.length,
              }),
            },
        p?.windows ?? [],
      );
    },
  },
  {
    name: "semgrep",
    version: SEMGREP_VERSION,
    // Active with local rule dirs OR a registry fallback ruleset — the
    // shipped default is registry-only, so `registryConfig !== ""` must
    // count (the CORE-1 backfill bug was exactly this clause missing).
    isActive: (c) =>
      c.analyzers.semgrep.enabled &&
      (c.analyzers.semgrep.ruleDirs.length > 0 || c.analyzers.semgrep.registryConfig !== ""),
    command: (c) => c.analyzers.semgrep.command,
    buildTask: (config, { project, fileId, absPath, contentSha }) => {
      const sg = config.analyzers.semgrep;
      const opts = {
        command: sg.command,
        ruleDirs: sg.ruleDirs,
        registryConfig: sg.registryConfig,
        maxFindingsPerFile: sg.maxFindingsPerFile,
      };
      const fingerprint = JSON.stringify([
        sg.command,
        sg.ruleDirs,
        sg.registryConfig,
        sg.maxFindingsPerFile,
      ]);
      return analyzerTaskMeta({
        fileId,
        project,
        analyzer: "semgrep",
        analyzerVersion: SEMGREP_VERSION,
        contentSha,
        absPath,
        run: (signal) => runSemgrep(absPath, opts, signal),
        batch: {
          target: absPath,
          spec: {
            key: `semgrep:${project.id}:${fingerprint}`,
            maxSize: config.analyzers.batchSize,
            runMany: (targets, { signal, timeoutMs }) =>
              runSemgrepBatch(targets, { ...opts, timeoutMs }, signal),
          },
        },
      });
    },
  },
  {
    name: "ast-grep",
    version: AST_GREP_VERSION,
    isActive: (c) =>
      c.analyzers.astGrep.enabled &&
      (c.analyzers.astGrep.ruleDirs.length > 0 || c.analyzers.astGrep.bundledRules),
    command: (c) => c.analyzers.astGrep.command,
    buildTask: (config, { project, fileId, absPath, contentSha }) => {
      const ag = config.analyzers.astGrep;
      // User rule dirs win; otherwise fall back to loctx's bundled starter set.
      const ruleDirs =
        ag.ruleDirs.length > 0 ? ag.ruleDirs : ag.bundledRules ? [bundledAstGrepRulesDir()] : [];
      const opts = { command: ag.command, ruleDirs, maxFindingsPerFile: ag.maxFindingsPerFile };
      const fingerprint = JSON.stringify([ag.command, ruleDirs, ag.maxFindingsPerFile]);
      return analyzerTaskMeta({
        fileId,
        project,
        analyzer: "ast-grep",
        analyzerVersion: AST_GREP_VERSION,
        contentSha,
        absPath,
        run: (signal) => runAstGrep(absPath, opts, signal),
        batch: {
          target: absPath,
          spec: {
            key: `ast-grep:${project.id}:${fingerprint}`,
            maxSize: config.analyzers.batchSize,
            runMany: (targets, { signal, timeoutMs }) =>
              runAstGrepBatch(targets, { ...opts, timeoutMs }, signal),
          },
        },
      });
    },
  },
  {
    name: "definitions",
    version: DEFINITIONS_VERSION,
    // Active when on with at least one schema source (OKF default or
    // custom). buildTask narrows further per file via the glob filter.
    isActive: (c) =>
      c.analyzers.definitions.enabled &&
      (c.analyzers.definitions.okfDefault || c.analyzers.definitions.schemas.length > 0),
    command: () => null,
    buildTask: (config, { project, fileId, absPath, contentSha }) => {
      const def = config.analyzers.definitions;
      const rel = relative(project.root, absPath);
      if (!matchesDefinitionGlobs(rel, def.globs)) return null;
      const schemas = resolveDefinitionSchemas(def.okfDefault, def.schemas);
      if (schemas.length === 0) return null;
      return analyzerTaskMeta({
        fileId,
        project,
        analyzer: "definitions",
        analyzerVersion: DEFINITIONS_VERSION,
        contentSha,
        absPath,
        run: () =>
          runDefinitions(absPath, {
            schemas,
            maxFindingsPerFile: def.maxFindingsPerFile,
            requireFrontmatter: def.requireFrontmatter,
            checkLinks: def.checkLinks,
          }),
      });
    },
  },
  {
    // Enqueue order puts quality last, but with concurrency > 1 the
    // pure-JS rules can still finish before the lizard subprocess. The
    // result-sink re-enqueues quality when lizard's result lands (see
    // buildRuntime's onResult), so the degraded pass upgrades instead
    // of being cached until the next edit.
    name: "quality",
    version: QUALITY_VERSION,
    isActive: (c) => c.analyzers.quality.enabled,
    command: () => null,
    buildTask: (config, { project, fileId, absPath, contentSha, index }) => {
      const q = config.analyzers.quality;
      return analyzerTaskMeta({
        fileId,
        project,
        analyzer: "quality",
        analyzerVersion: QUALITY_VERSION,
        contentSha,
        absPath,
        // Index reads (chunk metadata, lizard) happen at run time,
        // after the indexer's write for this file committed.
        run: () =>
          runQuality(absPath, fileId, contentSha, index, {
            thresholds: q,
            maxFindingsPerFile: q.maxFindingsPerFile,
            ...(q.markdownRules
              ? { markdown: { projectId: project.id, projectRoot: project.root } }
              : {}),
          }),
      });
    },
  },
];

/** ANALYZERS by name, for the result sink's per-analyzer `persist` lookup. */
const ANALYZERS_BY_NAME: ReadonlyMap<string, AnalyzerDescriptor> = new Map(
  ANALYZERS.map((a) => [a.name, a]),
);

/** `only` filter for the lizard→quality catch-up re-enqueue. */
const QUALITY_ONLY: ReadonlySet<string> = new Set(["quality"]);

/**
 * Enqueue the active analyzers for one indexed file, honoring tool
 * availability. Returns the number of tasks enqueued. Shared by the
 * indexer's `afterFileIndexed` hook (all active analyzers) and the
 * backfill (`only` scopes it to a single analyzer per file). Activation
 * comes from each {@link ANALYZERS} row's `isActive`, so this path and
 * the backfill can no longer disagree (CORE-1).
 */
function enqueueFileAnalyzers(
  config: Config,
  enrichments: EnrichmentQueue,
  tools: ToolProbeCache,
  params: AnalyzerEnqueueParams,
  only?: ReadonlySet<string>,
  onSkipped?: (analyzerName: string, fileId: FileId) => void,
): number {
  if (!config.analyzers.backgroundEnabled) return 0;
  let enqueued = 0;
  for (const analyzer of ANALYZERS) {
    if (only !== undefined && !only.has(analyzer.name)) continue;
    if (!analyzer.isActive(config)) continue;
    const command = analyzer.command(config);
    if (command !== null && !tools.ready(analyzer.name, command)) continue;
    const task = analyzer.buildTask(config, params);
    if (task === null) {
      // The analyzer deliberately skips this file (glob filter, license
      // skip, …). Let the caller clear any stale stored row (#547) so
      // pre-skip-rule enrichments can't feed query-time aggregations.
      onSkipped?.(analyzer.name, params.fileId);
      continue;
    }
    enrichments.enqueue(params.background === true ? { ...task, background: true } : task);
    enqueued++;
  }
  return enqueued;
}

/** Discovery wiring shared by {@link buildRuntime} and {@link buildStateRuntime}. */
function buildDiscovery(config: Config): WorkspaceDiscovery {
  const extraMarkers: MarkerSpec[] = config.discovery.extraMarkers.map((name) => ({
    name,
    kind: "file" as const,
    group: "build" as const,
  }));
  return new WorkspaceDiscovery(config.workspaceRoots, {
    maxDepth: config.discovery.maxDepth,
    markers:
      extraMarkers.length === 0
        ? DEFAULT_PROJECT_MARKERS
        : [...DEFAULT_PROJECT_MARKERS, ...extraMarkers],
  });
}

/**
 * The slice of {@link Runtime} that needs no embedding model: SQLite
 * state plus workspace discovery. For CLI commands that only read or
 * delete index rows (`find-usages`, `purge` no-daemon fallbacks).
 * {@link buildRuntime} no longer loads the ONNX model at boot when the
 * embedding identity is known up front (#588), but it still opens the
 * vector store and probes analyzers, which this work never needs (#448).
 */
export interface StateRuntime {
  readonly config: Config;
  readonly state: StateStore;
  readonly discovery: WorkspaceDiscovery;
  close(): void;
}

/**
 * Build a state-only runtime: no embedding provider, no vector-store
 * construction, no analyzer probes. Synchronous — there is nothing to
 * await. See {@link StateRuntime} for when to prefer this over
 * {@link buildRuntime}.
 */
export function buildStateRuntime(config: Config): StateRuntime {
  const state = new StateStore(config.paths.stateDb);
  const discovery = buildDiscovery(config);
  return Object.freeze({
    config,
    state,
    discovery,
    close: () => state.close(),
  });
}

export async function buildRuntime(config: Config): Promise<Runtime> {
  // Apply proxy / CA / TLS settings before anything makes an outbound
  // request (the embedding-model download). No-op when network config is
  // default. See #385.
  applyNetworkSettings(config.network);
  const rules = loadFilteringRules();
  const state = new StateStore(config.paths.stateDb);
  const embeddings = createEmbeddings(config, state);
  const tools = new ToolProbeCache();

  // Probe the external analyzers active at boot so the first indexed file
  // already knows whether to enqueue (avoids the initial-index race where
  // many files would skip before a lazy probe resolves).
  if (config.analyzers.backgroundEnabled) {
    await Promise.all(
      ANALYZERS.filter((a) => a.isActive(config)).map((a) => {
        const command = a.command(config);
        return command !== null ? tools.probe(a.name, command) : null;
      }),
    );
  }
  // Keep the boot-time trust / network gate: an untrusted model fails
  // here, not on the first search (#588 R6).
  embeddings.assertLoadable?.();
  // The identity is usually known without the model (registry entry or a
  // registered collection). Only an off-catalog model never indexed
  // before needs the eager load. In-process providers (Fake) skip both.
  const identity =
    embeddings.knownIdentity?.() ?? (await embeddings.ensureReady?.()) ?? embeddings.identity;
  const vectors = createVectorStore(config.paths.vectorDir, identity, state);
  const discovery = buildDiscovery(config);

  const filterFor = (project: Project): ProjectFilter =>
    new ProjectFilter(project, rules, combinedGitignore(project.root));

  // StateStore adapted onto the quality analyzer's reader port (#522).
  // Defined once per runtime; handed to every enqueue site via
  // AnalyzerEnqueueParams so the descriptor table stays state-free.
  const qualityIndex: QualityIndexReader = {
    chunksForFile: (fileId) => state.listChunksWithMetadata(fileId),
    resolveFileSuffix: (projectId, refPath) => state.resolveFileSuffix(projectId, refPath),
    lizardForFile: (fileId, contentSha) => {
      const row = state.getFileEnrichment(fileId, "lizard");
      // A lizard row computed from different content (the file's previous
      // version) must read as "not run" — stale line ranges and CCNs
      // would otherwise shape findings cached under the NEW sha.
      if (row === null || row.contentSha !== contentSha) return null;
      return parseLizardPayload(row);
    },
  };

  // Code-health scoring (#health): debounced per project and fed by both
  // the index pass (afterFileIndexed) and analyzer completions
  // (onResult), so a project is scored once a pass has fully settled
  // rather than once per file. Failures log; they never block indexing.
  // One gate per runtime. `config` is the live object in the daemon, so a
  // hot-reloaded `resources.on_battery` applies on the next check (#590).
  const backgroundGate = new BackgroundGate(new PowerSource(), () => config.resources.onBattery);

  const health = new HealthScheduler(
    async (project) => {
      const r = await scoreProjectHealth({ config, state, vectors }, project);
      if (r === null) return; // nothing indexed yet — nothing to score
      watcherBus.publish({
        type: "health",
        projectId: project.id,
        projectName: project.name,
        score: r.health.score,
        grade: r.health.grade,
        changed: r.changed,
        at: Date.now(),
      });
    },
    {
      onError: (project, err) =>
        console.error(`[health] scoring ${project.name} failed: ${err.message}`),
      gate: () => backgroundGate.allow("health scoring"),
    },
  );

  // Coalesced analyzer completion events (#526): the admin UI's SSE
  // stream gets one event per (analyzer, project) batch instead of one
  // per file, so backfills don't flood it.
  const analyzerEvents = new AnalyzerEventCoalescer(watcherBus.publish);

  // Background analyzer queue + persistence sink. Each completion writes
  // to file_enrichments so reconciliation / status / search can read it.
  const enrichments = new EnrichmentQueue({
    concurrency: config.analyzers.concurrency,
    perTaskTimeoutMs: config.analyzers.perTaskTimeoutMs,
    pauseBackground: () => backgroundGate.deferringNow("startup analyzer backfill"),
    onResult: (r) => {
      const meta = r.task as ReturnType<typeof analyzerTaskMeta>;
      // Record the bus event FIRST: a throwing upsert (disk full,
      // locked DB — the case the queue's sink catch exists for) must
      // not also silence the admin UI's only progress signal. Only
      // terminal statuses count; a future "skipped" is neither a
      // completion nor a failure.
      if (r.status === "complete" || r.status === "failed") {
        analyzerEvents.record(meta.analyzer, meta.project.id, r.status);
      }
      const row: Omit<FileEnrichmentRow, "payloadJson"> = {
        fileId: meta.fileId,
        analyzer: meta.analyzer,
        analyzerVersion: meta.analyzerVersion,
        contentSha: meta.contentSha,
        status: r.status === "complete" ? "complete" : "failed",
        ...(r.error !== undefined ? { error: r.error } : {}),
        enqueuedAt: r.enqueuedAt,
        completedAt: r.completedAt,
      };
      const persist = ANALYZERS_BY_NAME.get(meta.analyzer)?.persist;
      if (persist !== undefined) {
        persist(state, row, r.payload);
      } else {
        state.upsertFileEnrichment({
          ...row,
          ...(r.payload !== undefined ? { payloadJson: JSON.stringify(r.payload) } : {}),
        });
      }
      health.schedule(meta.project);
      // Precision catch-up (#522): quality's pure-JS pass usually beats
      // the lizard subprocess, runs degraded (no CCN escalation, coarse
      // param counts), and would stay cached under this contentSha. When
      // lizard's result lands, invalidate + re-run quality once so the
      // findings upgrade. No loop risk: quality completions trigger
      // nothing, and lizard itself dedupes per (sha, version). Known
      // narrow race: if quality is mid-flight at this instant the
      // enqueue is a no-op (inflight dedupe) and that pass stays
      // degraded until the file next changes — accepted; the window is
      // milliseconds against lizard's seconds.
      if (meta.analyzer === "lizard" && r.status === "complete") {
        enrichments.invalidate(`quality:${meta.fileId}`);
        enqueueFileAnalyzers(
          config,
          enrichments,
          tools,
          {
            project: meta.project,
            fileId: meta.fileId,
            absPath: meta.absPath,
            contentSha: meta.contentSha,
            index: qualityIndex,
          },
          QUALITY_ONLY,
        );
      }
    },
  });

  const indexer = new ProjectIndexer(state, vectors, embeddings, filterFor, {
    afterFileIndexed: (p) => {
      health.schedule(p.project);
      enqueueFileAnalyzers(
        config,
        enrichments,
        tools,
        { ...p, index: qualityIndex },
        undefined,
        (name, fileId) => state.deleteFileEnrichment(fileId, name),
      );
    },
    // The state store drops a deleted file's enrichment rows (#583), so
    // the queue's in-memory dedupe must forget them too: otherwise a file
    // that comes back with identical content (branch switch and back)
    // would be skipped as "already analyzed" until the next restart.
    afterFileDeleted: ({ fileId }) => {
      for (const analyzer of ANALYZERS) enrichments.invalidate(`${analyzer.name}:${fileId}`);
    },
  });
  const reconciler = new Reconciler(state, indexer);
  const activity = createProjectActivity(state);
  const searcher = new WorkspaceSearcher(
    vectors,
    embeddings,
    discovery,
    state,
    config.retrieval,
    activity,
  );

  // Live compaction state — mutated by compactVectors() so /api/status can
  // show a "compacting" banner regardless of whether the pass was triggered
  // manually (admin button) or by the daemon's auto-compaction timer.
  const maintenance = {
    running: false,
    startedAt: null as string | null,
    lastRunAt: null as string | null,
    lastFreedBytes: null as number | null,
  };

  const compactVectors = async (): Promise<{ beforeBytes: number; afterBytes: number }> => {
    maintenance.running = true;
    maintenance.startedAt = new Date().toISOString();
    try {
      const vectorsBefore = pathSizeBytes(config.paths.vectorDir);
      await vectors.compact();
      const vectorsAfter = pathSizeBytes(config.paths.vectorDir);
      // Same pass reclaims SQLite (#582, #583): orphan sweep, gated
      // VACUUM, WAL truncate. Reported together so every caller (the
      // timer, the admin button, MCP) shows total bytes freed.
      // Best-effort: another connection (stdio MCP, a CLI command) can
      // make VACUUM throw SQLITE_BUSY, and that must not discard the
      // vector compaction that already succeeded.
      const sqliteBefore = state.diskBytes();
      try {
        const sqlite = state.maintain();
        if (sqlite.vacuumed || sqlite.orphanEnrichments > 0) {
          console.error(
            `[loctx compact] sqlite: vacuumed=${sqlite.vacuumed}, ` +
              `orphan enrichments removed=${sqlite.orphanEnrichments}`,
          );
        }
      } catch (err) {
        console.error(`[loctx compact] sqlite maintenance skipped: ${(err as Error).message}`);
      }
      const beforeBytes = vectorsBefore + sqliteBefore;
      const afterBytes = vectorsAfter + state.diskBytes();
      maintenance.lastRunAt = new Date().toISOString();
      maintenance.lastFreedBytes = Math.max(0, beforeBytes - afterBytes);
      return { beforeBytes, afterBytes };
    } finally {
      maintenance.running = false;
    }
  };

  // #616: one maintenance pass about a minute after the last archive or
  // purge, instead of waiting up to a day for the periodic one.
  const reclaim = createReclaimScheduler({
    run: compactVectors,
    busy: () =>
      reconciler.status().running ? "reconcile" : maintenance.running ? "maintenance" : null,
    allow: () => backgroundGate.allow("reclaim after archive/purge"),
  });

  // Backfill (#health): active projects indexed before this scoring
  // model — no snapshot, or one from an older HEALTH_VERSION — get
  // scored once the runtime is up. Same debounce as everything else and
  // unref'd, so a one-shot CLI runtime exits before it fires.
  for (const p of healthBackfillTargets(state)) health.schedule(p);

  return Object.freeze({
    config,
    state,
    vectors,
    embeddings,
    discovery,
    rules,
    indexer,
    reconciler,
    searcher,
    activity,
    enrichments,
    tools,
    backgroundGate,
    backfillAnalyzers: async (targets?: ReadonlyArray<string>, options?: BackfillOptions) => {
      const scope = backfillScope(state, options?.projectIds);
      // #616: a missing folder gets no tasks, and the `failed` rows its
      // earlier tasks left (ENOENT) go, so existing installs recover at
      // the next boot and the files are re-enqueued once the folder is
      // back. Before the backgroundEnabled check: cleanup is not analysis.
      const cleared = scope.missing.reduce(
        (n, p) => n + state.deleteFailedEnrichmentsForProject(p.id),
        0,
      );
      if (scope.skipped.length > 0 || cleared > 0) {
        console.error(
          `[loctx analyzers] backfill skipped ${scope.skipped.length} project(s) whose folder is missing` +
            (cleared > 0
              ? `; removed ${cleared} failed enrichment row(s) under missing folders`
              : ""),
        );
      }
      if (!config.analyzers.backgroundEnabled) return { enqueued: 0 };
      const background = options?.background === true;
      // Settle a power probe first so the queue's first drain does not
      // start background tasks on the pre-probe "unknown" (#590).
      if (background) await backgroundGate.refresh();
      // Same ANALYZERS rows (and the same isActive policy) the indexing
      // path reads — the two paths can no longer drift (CORE-1).
      const wanted = ANALYZERS.filter(
        (a) => a.isActive(config) && (targets === undefined || targets.includes(a.name)),
      );
      // Probe external tools up front so tools.ready is decided before we
      // query/enqueue (the boot-time eager probe may not have covered an
      // analyzer enabled later via hot-reload).
      await Promise.all(
        wanted.map((a) => {
          const command = a.command(config);
          return command !== null ? tools.probe(a.name, command) : null;
        }),
      );
      let enqueued = 0;
      for (const proj of scope.targets) {
        const project: Project = { id: proj.id, name: proj.name, root: proj.root };
        for (const a of wanted) {
          const command = a.command(config);
          if (command !== null && !tools.ready(a.name, command)) continue;
          for (const f of state.listFilesMissingEnrichment(proj.id, a.name, a.version)) {
            enqueued += enqueueFileAnalyzers(
              config,
              enrichments,
              tools,
              {
                project,
                fileId: f.fileId,
                absPath: join(project.root, f.relPath),
                contentSha: f.contentSha,
                index: qualityIndex,
                background,
              },
              new Set([a.name]),
              (name, skippedId) => state.deleteFileEnrichment(skippedId, name),
            );
          }
        }
      }
      if (enqueued > 0) {
        console.error(
          `[loctx analyzers] backfill enqueued ${enqueued} task(s) for already-indexed files: ${wanted
            .map((s) => s.name)
            .join(", ")}`,
        );
      }
      return { enqueued };
    },
    compactVectors,
    reclaim,
    maintenanceStatus: () => ({ ...maintenance, reclaimDueAt: reclaim.dueAt() }),
    close: async () => {
      reclaim.stop();
      // Best-effort: publishes any pending batch to still-attached
      // listeners. The long-lived daemon tears down harder than this
      // (its shutdown SIGKILLs without runtime.close()) — losing the
      // final window there is fine; its SSE clients are gone too.
      analyzerEvents.flush();
      // Waits for an in-flight score so it never reads a closed store.
      await health.dispose();
      await embeddings.dispose?.();
      state.close();
    },
  });
}

/**
 * Code Health (#health): score a project from a FULL quality report —
 * every file, not the display-capped view — so the number reflects the
 * whole project. Same ports, thresholds, and suppressions as the report
 * the user reads, so the two never disagree about what counts.
 */
export async function runCodeHealth(
  runtime: Pick<Runtime, "config" | "state" | "vectors">,
  project: Project,
): Promise<CodeHealth> {
  const an = runtime.config.analyzers;
  const q = an.quality;
  const report = await buildQualityReport(qualityPorts(runtime), {
    projectId: project.id,
    projectRoot: project.root,
    thresholds: q,
    markdownRules: q.markdownRules,
    driftFloor: q.docDriftFloor / 100,
    limit: Number.MAX_SAFE_INTEGER,
    maxFindingsPerFile: Number.MAX_SAFE_INTEGER,
    suppressionState: loadSuppressionState(project.root),
  });
  return computeCodeHealth({
    report,
    indexedFiles: runtime.state.fileStatsForProject(project.id).files,
    storedRulesAvailable: an.backgroundEnabled && q.enabled,
  });
}

export interface HealthScoreResult {
  readonly health: CodeHealth;
  readonly computedAt: string;
  /** False when the snapshot matched the previous one and nothing was written. */
  readonly changed: boolean;
}

/**
 * Score and persist (change-log semantics: identical snapshots aren't
 * re-written). Null when the project has no indexed files — an empty
 * project is "not scored", never a flattering A.
 */
export async function scoreProjectHealth(
  runtime: Pick<Runtime, "config" | "state" | "vectors">,
  project: Project,
): Promise<HealthScoreResult | null> {
  if (runtime.state.fileStatsForProject(project.id).files === 0) return null;
  const health = await runCodeHealth(runtime, project);
  const computedAt = new Date().toISOString();
  const changed = runtime.state.recordProjectHealth({
    projectId: project.id,
    computedAt,
    version: health.version,
    score: health.score,
    grade: health.grade,
    payloadJson: JSON.stringify(health),
  });
  return { health, computedAt, changed };
}

/**
 * Inflate a stored snapshot back into the typed model. Null when the row
 * was written by a different scoring model (HEALTH_VERSION) or its
 * payload doesn't parse — callers treat null as "not scored yet"; the
 * boot-time backfill rescores such projects.
 */
export function decodeHealthSnapshot(snapshot: ProjectHealthSnapshot): CodeHealth | null {
  if (snapshot.version !== HEALTH_VERSION) return null;
  try {
    const parsed = JSON.parse(snapshot.payloadJson) as Partial<CodeHealth>;
    return typeof parsed.score === "number" && Array.isArray(parsed.dimensions)
      ? (parsed as CodeHealth)
      : null;
  } catch {
    return null;
  }
}

/**
 * Semantic near-duplicate pass (#523) shared by the MCP find_duplicates
 * tool and the web duplicates inspector, so the two surfaces cannot
 * drift on gating, caps, or truncation semantics. Gated ONLY by
 * `analyzers.duplicates.semantic` — the background-queue knobs control
 * write-time analyzers, which this query-time pass never touches.
 */
export async function runSemanticDuplicates(
  runtime: Pick<Runtime, "config" | "vectors">,
  projectId: ProjectId | null,
  minMembers: number,
): Promise<{
  readonly semantic: SemanticDuplicatesResult | null;
  readonly semanticDisabled: string | null;
  /** Truncation warning text when the scan cap was hit; null otherwise. */
  readonly warning: string | null;
}> {
  const dup = runtime.config.analyzers.duplicates;
  if (!dup.semantic) {
    return {
      semantic: null,
      semanticDisabled:
        "analyzers.duplicates.semantic is false in config — enable it to include embedding-based near-duplicate groups.",
      warning: null,
    };
  }
  const cap = dup.semanticMaxChunks;
  try {
    // One extra row makes the truncation signal exact: a corpus of
    // exactly `cap` chunks is a complete scan, not a truncated one.
    const scanned = await runtime.vectors.scanChunks({
      ...(projectId !== null ? { projectId } : {}),
      limit: cap + 1,
    });
    const truncated = scanned.length > cap;
    // License chunks live in the vector store regardless of the
    // duplicates analyzer's skip — filter them here so every semantic
    // surface (MCP, web, report) ignores them (#547).
    const usable = scanned.slice(0, cap).filter((c) => !isLicenseLikePath(c.relPath));
    const semantic = await findSemanticDuplicateGroups(usable, {
      threshold: dup.semanticThreshold / 100,
      truncated,
      minFiles: Math.max(2, minMembers),
    });
    return {
      semantic,
      semanticDisabled: null,
      warning: truncated
        ? `semantic scan capped at ${cap} chunks (analyzers.duplicates.semanticMaxChunks) — coverage is partial and group membership can shift between calls; scope with 'path' or raise the cap.`
        : null,
    };
  } catch (err) {
    // Vector store unavailable (native bindings, corrupt dir, …) must
    // not take down the SQLite-backed exact groups — degrade to the
    // disabled-with-reason convention.
    return {
      semantic: null,
      semanticDisabled: `vector store unavailable for the semantic pass: ${(err as Error).message}`,
      warning: null,
    };
  }
}

/**
 * Project quality report (#525): adapt the runtime onto the report's
 * ports and run it. Shared by the MCP `quality_report` tool and the web
 * `/api/projects/:id/quality` route so the two surfaces cannot drift.
 */
export async function runQualityReport(
  runtime: Pick<Runtime, "config" | "state" | "vectors">,
  project: Project,
  opts: { readonly limit: number; readonly rule?: string; readonly includeSuppressed?: boolean },
): Promise<QualityReport> {
  const q = runtime.config.analyzers.quality;
  return buildQualityReport(qualityPorts(runtime), {
    projectId: project.id,
    projectRoot: project.root,
    thresholds: q,
    markdownRules: q.markdownRules,
    driftFloor: q.docDriftFloor / 100,
    limit: opts.limit,
    suppressionState: loadSuppressionState(project.root),
    ...(opts.includeSuppressed === true ? { includeSuppressed: true } : {}),
    ...(opts.rule !== undefined ? { ruleFilter: opts.rule } : {}),
  });
}

/**
 * `loctx quality baseline` (#566): snapshot the currently VISIBLE
 * findings (explicit suppressions honored, any existing baseline
 * ignored — a re-run recaptures full current debt) as accepted-debt
 * entries, written to the project root for committing. Reports then
 * show only findings NOT in the baseline. Per-file display capping
 * can in principle hide a (rule, path) pair past 50 findings in one
 * file; the next report surfaces it as new — re-run baseline.
 */
export async function runQualityBaseline(
  runtime: Pick<Runtime, "config" | "state" | "vectors">,
  project: Project,
): Promise<{ readonly path: string; readonly entries: number; readonly files: number }> {
  const q = runtime.config.analyzers.quality;
  const loaded = loadSuppressionState(project.root);
  const report = await buildQualityReport(qualityPorts(runtime), {
    projectId: project.id,
    projectRoot: project.root,
    thresholds: q,
    markdownRules: q.markdownRules,
    driftFloor: q.docDriftFloor / 100,
    limit: Number.MAX_SAFE_INTEGER,
    suppressionState: { ...loaded, baseline: new Set<string>() },
  });
  const pairs = report.files.flatMap((f) =>
    f.findings.map((finding) => ({ rule: finding.ruleId, path: f.relPath })),
  );
  const outPath = join(project.root, BASELINE_FILE);
  const serialized = serializeBaseline(pairs, new Date().toISOString());
  writeFileSync(outPath, serialized);
  const entries = (JSON.parse(serialized) as { entries: unknown[] }).entries.length;
  return { path: outPath, entries, files: report.files.length };
}

/** Adapt the runtime onto the quality report's read-only ports. */
function qualityPorts(runtime: Pick<Runtime, "config" | "state" | "vectors">): QualityReportPorts {
  const { state, vectors } = runtime;
  return {
    qualityEnrichments: (pid) => state.listQualityEnrichments(pid),
    duplicateGroups: (min, pid) => state.findDuplicateGroups(min, pid),
    fanInCounts: (pid) => state.fanInCounts(pid),
    scanChunks: (pid, limit) => vectors.scanChunks({ projectId: pid, limit }),
    listFiles: (pid) => state.listFiles(pid).map((f) => ({ fileId: f.fileId, relPath: f.relPath })),
    readFileContent: async (absPath) => {
      try {
        return await readFile(absPath, "utf-8");
      } catch {
        return null;
      }
    },
    exists: existsSync,
    vectors: {
      chunkVectorsForPath: async (pid, relPath) => {
        const file = state.getFile(pid, relPath);
        if (file === null) return [];
        const rows = await vectors.scanChunks({ projectId: pid, fileId: file.fileId, limit: 128 });
        return rows.map((r) => toUnit(r.vector)).filter((v): v is Float32Array => v !== null);
      },
    },
  };
}

/**
 * Build an EnrichmentTask whose id encodes (analyzer, fileId) so the
 * queue dedupes per-file-per-analyzer correctly. Carries fileId on the
 * object literal so the result sink can write back to file_enrichments
 * without needing to parse the id.
 */
function analyzerTaskMeta(input: {
  fileId: import("./models.js").FileId;
  project: Project;
  analyzer: string;
  analyzerVersion: number;
  contentSha: string;
  absPath: string;
  run: (signal?: AbortSignal) => Promise<unknown>;
  /** External analyzers only (#591): how this task shares one invocation. */
  batch?: EnrichmentTask["batch"];
}) {
  return {
    id: `${input.analyzer}:${input.fileId}`,
    analyzer: input.analyzer,
    analyzerVersion: input.analyzerVersion,
    contentSha: input.contentSha,
    fileId: input.fileId,
    project: input.project,
    absPath: input.absPath,
    run: input.run,
    ...(input.batch !== undefined ? { batch: input.batch } : {}),
  };
}

/**
 * Parse a lizard enrichment row into its payload. Null on any miss
 * (never ran, failed, unparseable) — the quality rules treat that as
 * "lizard unavailable" and degrade.
 */
function parseLizardPayload(
  row: { readonly status: string; readonly payloadJson?: string } | null,
): LizardFileResult | null {
  if (row === null || row.status !== "complete" || row.payloadJson === undefined) return null;
  try {
    return JSON.parse(row.payloadJson) as LizardFileResult;
  } catch {
    return null;
  }
}

function createEmbeddings(config: Config, state: StateStore): EmbeddingProvider {
  if (config.embedding.providerOverride === "fake") {
    return new FakeEmbeddingProvider({ dimension: 16, normalize: config.embedding.normalize });
  }
  const { model, normalize } = config.embedding;
  // Registry first (curated), then the newest matching collections row.
  // Neither needs the model loaded (#588).
  const known =
    findModel(model)?.dimension ??
    state.findCollectionIdentity(LOCAL_PROVIDER_ID, model, normalize)?.dimension;
  return new LocalEmbeddingProvider({
    modelName: model,
    normalize,
    // Pass the data dir so the load gate can consult the trusted-models
    // store and skip the network gate for explicitly-downloaded models.
    dataDir: config.paths.dataDir,
    ...(known !== undefined ? { knownDimension: known } : {}),
    // Read on every arm: in the daemon `config` is the live object that
    // reloadConfig mutates, so a changed value applies on the next arm.
    idleUnloadMs: () => config.embedding.idleUnloadMinutes * 60_000,
    // Read at each load, so a hot-reloaded value applies at the next
    // load (after the next idle unload) (#590).
    intraOpThreads: () => resolveEmbeddingThreads(config.embedding.threads),
  });
}
