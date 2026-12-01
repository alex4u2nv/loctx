/**
 * Project lifecycle transitions: sleep, wake and wake-on-use (#593),
 * archive and restore (#594, sequences in `archive-steps.ts`).
 *
 * One instance per daemon, built in `apps/cli/src/start.ts` and handed
 * to the web app. Everything only the daemon has (the watcher registry)
 * arrives through {@link WatcherPort}; this module never imports the
 * container, the CLI or the web app (module-boundaries test). Short-
 * lived processes (local CLI, stdio MCP) never build one.
 *
 * In-flight bookkeeping: one entry per project in `ops`, keyed by the
 * internal op. A second call of the same op shares the first one's
 * promise; any other call for that project rejects with `busy`. The
 * last result or failure per project is kept in memory only. Archive
 * and restore also queue on one daemon-wide mutex (#594 R12); they are
 * listed by `inflight()` from the moment they are accepted.
 */

import { statSync } from "node:fs";
import { isDirectory } from "../discovery-inventory.js";
import { AsyncMutex } from "../indexing/concurrency.js";
import type { Reconciler } from "../indexing/reconciler.js";
import type { EmbeddingIdentity, Project, ProjectId } from "../models.js";
import type { StoragePaths } from "../paths.js";
import { freeDiskBytes } from "../storage/disk.js";
import type { StateStore } from "../storage/state.js";
import type { ProjectRecord } from "../storage/state-types.js";
import type { VectorStore } from "../storage/vectors.js";
import { archivePathsFor, deleteArchiveFiles, fileSize } from "./archive.js";
import { readArchiveManifest } from "./archive-format.js";
import { ArchiveSteps, incompatibility } from "./archive-steps.js";
import {
  type ActivitySource,
  LifecycleError,
  type LifecycleFailure,
  type LifecycleInflight,
  type LifecycleOp,
  type LifecycleResult,
  type LifecycleState,
  type LifecycleVerb,
  type RestoreFallback,
  type TransitionReason,
  type WatcherPort,
} from "./types.js";

/** Test-only seams (#594 kill tests). */
export interface LifecycleTestHooks {
  /**
   * Runs after each named archive / restore step (`A1`..`A9`,
   * `R1`..`R8`). A throw stands in for the process dying at that point:
   * it propagates unchanged and no rollback runs.
   */
  afterStep?(verb: LifecycleVerb, step: string): void;
}

/** Manifest summary for UI and plans (#594). */
export interface ArchiveInfo {
  readonly bytes: number;
  readonly archivedAt: string;
  readonly files: number;
  readonly chunks: number;
  /** False when restore would take a fallback (identity, format). */
  readonly restorable: boolean;
}

export interface LifecycleDeps {
  readonly state: StateStore;
  readonly vectors: VectorStore;
  readonly reconciler: Pick<Reconciler, "reconcileAll" | "status">;
  readonly identity: EmbeddingIdentity;
  readonly paths: StoragePaths;
  readonly watchers: WatcherPort;
  readonly backfillAnalyzers: (
    targets?: ReadonlyArray<string>,
    opts?: { readonly projectIds?: ReadonlyArray<ProjectId> },
  ) => Promise<{ enqueued: number }>;
  readonly clock?: () => Date;
  readonly log?: (line: string) => void;
  /** Free bytes on the volume holding `dir`; defaults to statfs (R11). */
  readonly freeBytes?: (dir: string) => number;
  /** #616: whether a project root is an existing directory; defaults to a stat. */
  readonly rootExists?: (path: string) => boolean;
  /**
   * #616: whether discovery still finds the project under
   * `workspace_roots` (the daemon passes its cached discovery). An
   * undiscovered project gets no watcher, reconcile or backfill on wake
   * or restore. Omitted: every project counts as discovered.
   */
  readonly isDiscovered?: (id: ProjectId) => boolean;
  /**
   * #616: an archive or purge freed index data; the daemon schedules its
   * debounced reclaim pass (vector compaction + SQLite maintenance).
   */
  readonly onDataFreed?: (what: "archive" | "purge") => void;
  readonly testHooks?: LifecycleTestHooks;
}

/** Options of a transition; `note` is appended to its log line (#616: "missing 3h 12m"). */
export interface TransitionOpts {
  readonly reason: TransitionReason;
  readonly note?: string;
}

/** #616: what {@link ProjectLifecycle.purge} removed. */
export interface PurgeResult {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly files: number;
  readonly chunks: number;
  /** Size of the archive file deleted with the project; null without one. */
  readonly archiveBytes: number | null;
}

/** #616: the warning a wake or restore of a project outside `workspace_roots` carries. */
export const OUTSIDE_ROOTS_WARNING =
  "not under workspace_roots: watcher, reconcile and analyzer backfill skipped; add its root back to workspace_roots to keep it current";

/** #616: the warning a wake or restore of a missing-root project carries. */
export const MISSING_ROOT_WARNING =
  "folder missing: watcher, reconcile and analyzer backfill skipped; they run once the folder is back";

/** `"sleep"` is short and never listed by `inflight()`, but still guards against a concurrent wake. */
type OpKey = LifecycleOp | "sleep";

interface Inflight {
  readonly op: OpKey;
  readonly reason: TransitionReason;
  readonly startedAt: string;
  readonly promise: Promise<LifecycleResult>;
}

const VERB_OF: Readonly<Record<OpKey, LifecycleVerb>> = Object.freeze({
  sleep: "sleep",
  waking: "wake",
  archiving: "archive",
  restoring: "restore",
});

const OP_OF: Readonly<Record<LifecycleVerb, OpKey>> = Object.freeze({
  sleep: "sleep",
  wake: "waking",
  archive: "archiving",
  restore: "restoring",
});

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `18.8 MB`: decimal MB with one decimal, for log lines. */
function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function toProject(rec: ProjectRecord): Project {
  return Object.freeze({ id: rec.id, name: rec.name, root: rec.root });
}

export class ProjectLifecycle {
  private readonly ops = new Map<ProjectId, Inflight>();
  /** #616: projects being purged; every other op refuses them as busy. */
  private readonly purging = new Set<ProjectId>();
  private readonly purgeErrors = new Map<ProjectId, string>();
  /** #616: log-line notes of transitions in flight, by project. */
  private readonly notes = new Map<ProjectId, string>();
  private readonly results = new Map<ProjectId, LifecycleResult | LifecycleFailure>();
  private readonly clock: () => Date;
  private readonly log: (line: string) => void;
  private readonly rootExists: (path: string) => boolean;
  /** One archive or restore at a time per daemon (R12). */
  private readonly heavy = new AsyncMutex();
  private readonly steps: ArchiveSteps;
  private readonly infoCache = new Map<
    ProjectId,
    { readonly mtimeMs: number; readonly size: number; readonly info: ArchiveInfo }
  >();

  constructor(private readonly deps: LifecycleDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.log = deps.log ?? ((line) => console.error(line));
    this.rootExists = deps.rootExists ?? isDirectory;
    this.steps = new ArchiveSteps({
      state: deps.state,
      vectors: deps.vectors,
      identity: deps.identity,
      paths: deps.paths,
      watchers: deps.watchers,
      reconcilingProjectId: () => {
        const s = deps.reconciler.status();
        return s.running ? s.currentProjectId : null;
      },
      clock: this.clock,
      log: this.log,
      freeBytes: deps.freeBytes ?? freeDiskBytes,
      rootExists: this.rootExists,
      afterStep: (verb, step) => deps.testHooks?.afterStep?.(verb, step),
    });
  }

  /**
   * Detach the watcher, then mark the project sleeping (R1). A throwing
   * detach leaves the row `awake` and rejects. Pinned projects only
   * sleep on a user request (R2). A reconcile already running over the
   * project is allowed to finish.
   */
  sleep(id: ProjectId, opts: { readonly reason: TransitionReason }): Promise<LifecycleResult> {
    const { reason } = opts;
    return this.guarded(id, "sleep", () => {
      const rec = this.require(id, ["awake"]);
      if (rec.pinned && reason !== "user") {
        throw new LifecycleError(
          "pinned",
          `${rec.name} is pinned; only a user can put it to sleep`,
        );
      }
      return this.run(id, "sleep", reason, async (startedAt) => {
        await this.deps.watchers.detach(id); // S1: throws → state unchanged
        this.deps.state.setProjectLifecycle(id, "sleeping", this.clock()); // S2
        return this.result(id, "sleep", "awake", "sleeping", reason, startedAt, null, []);
      });
    });
  }

  /**
   * Wake a sleeping project (R3): mark it awake, attach a watcher, run
   * one stat-trusting reconcile, then backfill missing analyzers for it
   * alone. The state flips first so a crash at any later step leaves a
   * row the next boot treats as awake (boot attaches, startup reconcile
   * catches up). A watcher failure is a warning, not a rollback (R5).
   * An awake project resolves without doing anything (R6).
   */
  wake(id: ProjectId, opts: { readonly reason: TransitionReason }): Promise<LifecycleResult> {
    const { reason } = opts;
    // A wake that lands on an in-flight restore joins it.
    const cur = this.ops.get(id);
    if (cur?.op === "restoring") return cur.promise;
    return this.guarded(id, "waking", () => {
      const rec = this.require(id, ["awake", "sleeping", "archived"]);
      // #594 R16: waking an archived project is a restore.
      if (rec.lifecycle === "archived") return this.restore(id, { reason });
      if (rec.lifecycle === "awake") {
        const at = this.clock().toISOString();
        return Promise.resolve(this.result(id, "wake", "awake", "awake", reason, at, null, []));
      }
      const project = toProject(rec);
      return this.run(id, "waking", reason, async (startedAt) => {
        this.deps.state.setProjectLifecycle(id, "awake", this.clock()); // W1
        const warnings: string[] = [];
        const reindexed = await this.catchUpIfPresent(project, warnings); // W2..W4
        return this.result(id, "wake", "sleeping", "awake", reason, startedAt, reindexed, warnings);
      });
    });
  }

  /**
   * Archive a project (#594): write `<archiveDir>/<id>.loctxarc`, then
   * remove its rows and vectors. Allowed from awake or sleeping, for an
   * opted-in or inactive project that has rows (R2). Queues behind any
   * other archive or restore (R12).
   */
  archive(id: ProjectId, opts: TransitionOpts): Promise<LifecycleResult> {
    const { reason } = opts;
    return this.guarded(id, "archiving", () => {
      this.steps.checkArchivable(id); // fail fast; A0 re-checks under the mutex
      this.noteFor(id, opts);
      return this.run(id, "archiving", reason, (startedAt) =>
        this.heavy.runExclusive(async () => {
          const out = await this.steps.archive(id, reason);
          this.deps.onDataFreed?.("archive");
          return this.result(
            id,
            "archive",
            out.from,
            "archived",
            reason,
            startedAt,
            null,
            out.warnings,
            {
              archiveBytes: out.archiveBytes,
            },
          );
        }),
      );
    });
  }

  /**
   * Restore an archived project (#594): reinsert its rows and vectors
   * without embedding, mark it awake, delete the archive, then (for an
   * opted-in project) attach a watcher and run one reconcile. An archive
   * that cannot be used is discarded and the project re-indexes from
   * disk; `fallback` says why (R8).
   */
  restore(id: ProjectId, opts: TransitionOpts): Promise<LifecycleResult> {
    const { reason } = opts;
    return this.guarded(id, "restoring", () => {
      this.steps.checkRestorable(id);
      this.noteFor(id, opts);
      return this.run(id, "restoring", reason, (startedAt) =>
        this.heavy.runExclusive(async () => {
          const out = await this.steps.restore(id);
          const warnings = [...out.warnings];
          // R9: an inactive project gets its rows back and nothing else.
          const reindexed = out.record.active
            ? await this.catchUpAfterRestore(toProject(out.record), warnings)
            : null;
          return this.result(
            id,
            "restore",
            "archived",
            "awake",
            reason,
            startedAt,
            reindexed,
            warnings,
            {
              fallback: out.fallback,
            },
          );
        }),
      );
    });
  }

  /**
   * Purge a project (#616): its archive file, watcher, vectors, every row
   * and the record itself, as `loctx purge` does. Allowed in any lifecycle
   * state; refused (`busy`) while another op, a persisted op or the
   * reconciler holds the project. Runs on the archive/restore mutex so it
   * never interleaves with one. Logs one line and asks for a reclaim.
   */
  purge(id: ProjectId, opts: TransitionOpts): Promise<PurgeResult> {
    const busy = this.busyReason(id);
    if (busy !== null) return Promise.reject(new LifecycleError("busy", busy));
    const rec = this.deps.state.getProjectRecord(id);
    if (rec === null) return Promise.reject(new LifecycleError("not_found", `no project ${id}`));
    const startedAt = this.clock().getTime();
    this.purgeErrors.delete(id);
    this.purging.add(id);
    return this.heavy
      .runExclusive(async (): Promise<PurgeResult> => {
        const again = this.busyReason(id, true);
        if (again !== null) throw new LifecycleError("busy", again);
        try {
          await this.deps.watchers.detach(id);
        } catch (err) {
          this.log(`[loctx lifecycle] purge ${rec.name}: watcher detach: ${errorMessage(err)}`);
        }
        const archiveBytes = fileSize(archivePathsFor(this.deps.paths, id).archive);
        const rows = this.deps.state.countProjectRows(id);
        deleteArchiveFiles(this.deps.paths, id);
        this.infoCache.delete(id);
        await this.deps.vectors.deleteProjectChunks(id);
        this.deps.state.deleteProject(id);
        this.results.delete(id);
        return Object.freeze({
          projectId: id,
          projectName: rec.name,
          files: rows.files,
          chunks: rows.chunks,
          archiveBytes,
        });
      })
      .then((out) => {
        const took = ((this.clock().getTime() - startedAt) / 1000).toFixed(1);
        const archive = out.archiveBytes !== null ? `, ${mib(out.archiveBytes)} archive` : "";
        const note = opts.note !== undefined ? `, ${opts.note}` : "";
        this.log(
          `[loctx lifecycle] purge ${out.projectName}: removed ${out.files} files, ${out.chunks} chunks${archive} in ${took}s (${opts.reason}${note})`,
        );
        this.deps.onDataFreed?.("purge");
        this.purgeErrors.delete(id);
        return out;
      })
      .catch((err: unknown) => {
        this.purgeErrors.set(id, `purge: ${errorMessage(err)}`);
        throw err;
      })
      .finally(() => this.purging.delete(id));
  }

  /** #616: the last purge failure of a project still recorded, or null. */
  lastPurgeError(id: ProjectId): string | null {
    return this.purgeErrors.get(id) ?? null;
  }

  /** {@link purge}'s synchronous precondition check, for transports (#616 bulk route). */
  preflightPurge(id: ProjectId): void {
    const busy = this.busyReason(id);
    if (busy !== null) throw new LifecycleError("busy", busy);
    if (this.deps.state.getProjectRecord(id) === null) {
      throw new LifecycleError("not_found", `no project ${id}`);
    }
  }

  /** Why an op may not start on the project now, or null. `inMutex`: the purge's own entry does not count. */
  private busyReason(id: ProjectId, inMutex = false): string | null {
    const cur = this.ops.get(id);
    if (cur !== undefined) return `${cur.op} already in flight for ${id}`;
    if (!inMutex && this.purging.has(id)) return `purge already in flight for ${id}`;
    const rec = this.deps.state.getProjectRecord(id);
    if (rec?.lifecycleOp != null) return `${rec.lifecycleOp} in progress for ${rec.name}`;
    const s = this.deps.reconciler.status();
    if (s.running && s.currentProjectId === id) return `${rec?.name ?? id} is being reconciled`;
    return null;
  }

  /** Remember a transition's log note until its line is written. */
  private noteFor(id: ProjectId, opts: TransitionOpts): void {
    if (opts.note !== undefined) this.notes.set(id, opts.note);
    else this.notes.delete(id);
  }

  /**
   * Synchronous precondition check used by transports (#596 R4); throws
   * the {@link LifecycleError} the verb would reject with. Runs the same
   * checks the verb runs at its start (#593 table, #594 R2 and R11) and
   * nothing else: a call that would join an op already in flight passes.
   * A wake of an archived project checks restore's preconditions, the
   * way `wake` hands it to `restore`.
   */
  preflight(id: ProjectId, verb: LifecycleVerb): void {
    const op = OP_OF[verb];
    const cur = this.ops.get(id);
    if (cur !== undefined) {
      if (cur.op === op || (verb === "wake" && cur.op === "restoring")) return;
      throw new LifecycleError("busy", `${cur.op} already in flight for ${id}`);
    }
    if (verb === "sleep") {
      this.require(id, ["awake"]);
    } else if (verb === "wake") {
      const rec = this.require(id, ["awake", "sleeping", "archived"]);
      if (rec.lifecycle === "archived") this.preflight(id, "restore");
    } else if (verb === "archive") {
      this.steps.checkArchiveHeadroom(this.steps.checkArchivable(id));
    } else {
      this.steps.checkRestoreHeadroom(this.steps.checkRestorable(id));
    }
  }

  /** Manifest summary of a project's archive, or null without one. Cached by (mtime, size). */
  archiveInfo(id: ProjectId): ArchiveInfo | null {
    const path = archivePathsFor(this.deps.paths, id).archive;
    let st: { mtimeMs: number; size: number };
    try {
      st = statSync(path);
    } catch {
      this.infoCache.delete(id);
      return null;
    }
    const cached = this.infoCache.get(id);
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.info;
    }
    let info: ArchiveInfo;
    try {
      const m = readArchiveManifest(path);
      info = Object.freeze({
        bytes: st.size,
        archivedAt: m.archivedAt,
        files: m.counts.files,
        chunks: m.counts.chunks,
        restorable: incompatibility(m, id, this.deps.identity) === null,
      });
    } catch {
      info = Object.freeze({
        bytes: st.size,
        archivedAt: new Date(st.mtimeMs).toISOString(),
        files: 0,
        chunks: 0,
        restorable: false,
      });
    }
    this.infoCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, info });
    return info;
  }

  /**
   * Delete a project's archive and un-archive its row without restoring
   * (purge, rebuild). Throws `busy` while any op runs for the project.
   */
  discardArchive(id: ProjectId): void {
    const cur = this.ops.get(id);
    if (cur !== undefined) {
      throw new LifecycleError("busy", `${cur.op} already in flight for ${id}`);
    }
    const rec = this.deps.state.getProjectRecord(id);
    if (rec !== null && rec.lifecycleOp !== null) {
      throw new LifecycleError("busy", `${rec.lifecycleOp} in progress for ${rec.name}`);
    }
    deleteArchiveFiles(this.deps.paths, id);
    this.infoCache.delete(id);
    if (rec !== null) this.deps.state.discardArchiveState(id, this.clock());
  }

  /** Pin or unpin a project. Throws `not_found` for an unknown id. */
  setPinned(id: ProjectId, pinned: boolean): void {
    if (!this.deps.state.setProjectPinned(id, pinned)) {
      throw new LifecycleError("not_found", `no project ${id}`);
    }
  }

  /**
   * Use of a project (R7): a sleeping, opted-in project starts waking in
   * the background, an archived one restoring (#594 R16). Watcher events
   * never wake (a sleeping project has none, and a stray late event must
   * not undo a sleep). Never throws;
   * the caller is served from the existing index and does not wait.
   */
  noteUse(id: ProjectId, source: ActivitySource): void {
    if (source === "watch") return;
    try {
      const rec = this.deps.state.getProjectRecord(id);
      if (rec === null || !rec.active || rec.lifecycleOp !== null || this.ops.has(id)) return;
      if (this.purging.has(id)) return;
      if (rec.lifecycle === "awake") return;
      // An archived project restores (#594 R16); a sleeping one wakes.
      const verb = rec.lifecycle === "archived" ? "restore" : "wake";
      const started =
        verb === "restore" ? this.restore(id, { reason: "use" }) : this.wake(id, { reason: "use" });
      started.catch((err: unknown) => {
        this.log(`[loctx lifecycle] ${verb}-on-use for ${rec.name} failed: ${errorMessage(err)}`);
      });
    } catch (err) {
      this.log(`[loctx lifecycle] noteUse for ${id} failed: ${errorMessage(err)}`);
    }
  }

  inflight(): ReadonlyArray<LifecycleInflight> {
    const out: LifecycleInflight[] = [];
    for (const [projectId, entry] of this.ops) {
      if (entry.op === "sleep") continue;
      out.push(
        Object.freeze({
          projectId,
          op: entry.op,
          reason: entry.reason,
          startedAt: entry.startedAt,
        }),
      );
    }
    return Object.freeze(out);
  }

  lastResult(id: ProjectId): LifecycleResult | LifecycleFailure | null {
    return this.results.get(id) ?? null;
  }

  /**
   * Boot-time crash recovery (#594 R18), before any watcher starts:
   * finish or roll back persisted archive / restore ops, sweep stray
   * archive and temp files, and clear leftover rows and vectors of
   * archived projects. Never throws.
   */
  async recover(): Promise<void> {
    await this.heavy.runExclusive(() => this.steps.recover());
  }

  // ---- internals -------------------------------------------------------

  /**
   * De-duplication in front of every verb: the same op in flight shares
   * its promise (R4); a different one rejects `busy`. `start` runs only
   * when nothing is in flight; a synchronous throw from it (a failed
   * precondition) becomes a rejected promise.
   */
  private guarded(
    id: ProjectId,
    op: OpKey,
    start: () => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> {
    const cur = this.ops.get(id);
    if (cur !== undefined) {
      if (cur.op === op) return cur.promise;
      return Promise.reject(new LifecycleError("busy", `${cur.op} already in flight for ${id}`));
    }
    if (this.purging.has(id)) {
      return Promise.reject(new LifecycleError("busy", `purge already in flight for ${id}`));
    }
    try {
      return start();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /**
   * Register the op, then run `body` on the next microtask so the map
   * entry exists before any of its work starts. Settling records the
   * last result (or failure) and clears the entry.
   */
  private run(
    id: ProjectId,
    op: OpKey,
    reason: TransitionReason,
    body: (startedAt: string) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> {
    const startedAt = this.clock().toISOString();
    const promise = Promise.resolve()
      .then(() => body(startedAt))
      .then(
        (result) => {
          this.results.set(id, result);
          this.logTransition(result);
          return result;
        },
        (err: unknown) => {
          this.notes.delete(id);
          this.results.set(
            id,
            Object.freeze({
              projectId: id,
              verb: VERB_OF[op],
              reason,
              finishedAt: this.clock().toISOString(),
              error: errorMessage(err),
            }),
          );
          throw err;
        },
      )
      .finally(() => {
        if (this.ops.get(id)?.promise === promise) this.ops.delete(id);
      });
    this.ops.set(id, { op, reason, startedAt, promise });
    return promise;
  }

  /** One daemon line per transition performed: `[loctx lifecycle] archive app: awake → archived in 2.1s (user)`. */
  private logTransition(r: LifecycleResult): void {
    const name = this.deps.state.getProjectRecord(r.projectId)?.name ?? r.projectId;
    const ms = Date.parse(r.finishedAt) - Date.parse(r.startedAt);
    const took = Number.isFinite(ms) ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : "?s";
    const fallback = r.fallback !== null ? `, archive not used (${r.fallback})` : "";
    const size = r.archiveBytes !== null ? `, ${mib(r.archiveBytes)} archive` : "";
    const note = this.notes.get(r.projectId);
    this.notes.delete(r.projectId);
    this.log(
      `[loctx lifecycle] ${r.verb} ${name}: ${r.from} → ${r.to}${size} in ${took} (${r.reason}${fallback}${note !== undefined ? `, ${note}` : ""})`,
    );
  }

  /**
   * The steps after a project becomes awake (wake W2..W4, restore R9):
   * attach a watcher (a failure is a warning), run one stat-trusting
   * reconcile through `reconcileAll` (serialized, flips
   * `status().running`, so /api/index cannot race it, #207), then
   * backfill missing analyzers for this project alone. Returns the
   * files the reconcile re-embedded.
   */
  private async catchUp(project: Project, warnings: string[]): Promise<number | null> {
    try {
      await this.deps.watchers.attach(project);
    } catch (err) {
      warnings.push(`watcher: ${errorMessage(err)}`);
    }
    const [summary] = await this.deps.reconciler.reconcileAll([project], { trustStat: true });
    await this.deps.backfillAnalyzers(undefined, { projectIds: [project.id] });
    return summary?.reindexed ?? null;
  }

  /**
   * #616: {@link catchUp} only when the root is an existing directory.
   * With the folder gone, a reconcile would prune every restored file
   * (its pre-prune deletes each row whose file is not on disk), a
   * watcher has nothing to watch and every analyzer task would fail
   * with ENOENT; the project stays awake on its index alone.
   */
  private async catchUpIfPresent(project: Project, warnings: string[]): Promise<number | null> {
    if (!this.rootExists(project.root)) {
      warnings.push(MISSING_ROOT_WARNING);
      return null;
    }
    // An outside-roots orphan: the user took it out of the watched set.
    if (this.deps.isDiscovered !== undefined && !this.deps.isDiscovered(project.id)) {
      warnings.push(OUTSIDE_ROOTS_WARNING);
      return null;
    }
    return this.catchUp(project, warnings);
  }

  /** R9: after the commit a catch-up failure is a warning; the project stays awake. */
  private async catchUpAfterRestore(project: Project, warnings: string[]): Promise<number | null> {
    try {
      return await this.catchUpIfPresent(project, warnings);
    } catch (err) {
      warnings.push(`reconcile after restore: ${errorMessage(err)}`);
      this.log(`[loctx lifecycle] reconcile after restoring ${project.name}: ${errorMessage(err)}`);
      return null;
    }
  }

  /** Read the row and check the shared preconditions (table in #593). */
  private require(id: ProjectId, states: ReadonlyArray<LifecycleState>): ProjectRecord {
    const rec = this.deps.state.getProjectRecord(id);
    if (rec === null) throw new LifecycleError("not_found", `no project ${id}`);
    if (!rec.active) throw new LifecycleError("not_activated", `${rec.name} is not activated`);
    if (rec.lifecycleOp !== null) {
      throw new LifecycleError("busy", `${rec.lifecycleOp} in progress for ${rec.name}`);
    }
    if (!states.includes(rec.lifecycle)) {
      throw new LifecycleError("wrong_state", `${rec.name} is ${rec.lifecycle}`);
    }
    return rec;
  }

  private result(
    projectId: ProjectId,
    verb: LifecycleVerb,
    from: LifecycleState,
    to: LifecycleState,
    reason: TransitionReason,
    startedAt: string,
    reindexed: number | null,
    warnings: ReadonlyArray<string>,
    extra: {
      readonly fallback?: RestoreFallback | null;
      readonly archiveBytes?: number | null;
    } = {},
  ): LifecycleResult {
    return Object.freeze({
      projectId,
      verb,
      from,
      to,
      reason,
      startedAt,
      finishedAt: this.clock().toISOString(),
      reindexed,
      fallback: extra.fallback ?? null,
      archiveBytes: extra.archiveBytes ?? null,
      warnings: Object.freeze([...warnings]),
    });
  }
}
