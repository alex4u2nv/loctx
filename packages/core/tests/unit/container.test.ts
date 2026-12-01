/**
 * Container wiring tests (CORE-1, CORE-11).
 *
 * CORE-1: analyzer activation used to be spelled out twice — once in
 * the indexing enqueue path, once in `backfillSpecs` — and the two had
 * drifted: the shipped semgrep default (`ruleDirs: []`,
 * `registryConfig: "p/default"`) ran during indexing while backfill
 * treated it as inactive and silently never touched already-indexed
 * files. Both paths now read the one `ANALYZERS` descriptor table;
 * these tests lock that policy (and the backfill fix) down.
 *
 * CORE-11: the external-tool probe cache used to be module-global
 * mutable state, unresettable between tests. It is now a
 * `ToolProbeCache` instance owned by each runtime.
 */

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_VERSION } from "../../src/analyzers/health-score.js";
import { LIZARD_VERSION, parseLizardCsv } from "../../src/analyzers/lizard.js";
import { DEFAULT_QUALITY_THRESHOLDS } from "../../src/analyzers/quality.js";
import type { AnalyzerConfig } from "../../src/config.js";
import { loadConfig } from "../../src/config.js";
import {
  ANALYZERS,
  backfillProjects,
  backfillScope,
  buildRuntime,
  healthBackfillTargets,
  ToolProbeCache,
} from "../../src/container.js";
import { fileIdFor } from "../../src/discovery.js";
import { type Project, projectId } from "../../src/models.js";
import { setAllowedOutboundReasons } from "../../src/network.js";
import { StateStore } from "../../src/storage/state.js";
import { markModelTrusted } from "../../src/trusted-models.js";
import { watcherBus } from "../../src/watcher/index.js";
import { makeTestConfig } from "../helpers/config.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

// #588 R3: an off-catalog model with no collections row still loads at
// boot. The mock counts session builds; the "never imported" checks for
// registry / known models live in container_model_boot.test.ts, where no
// test loads the model.
const transformers = vi.hoisted(() => ({ pipelineCalls: 0 }));
vi.mock("@huggingface/transformers", () => ({
  pipeline: async () => {
    transformers.pipelineCalls += 1;
    throw new Error("test: no real model in container tests");
  },
}));

/** Deliberately not a real binary so probes fail fast (ENOENT). */
const MISSING_SEMGREP = "loctx-test-missing-semgrep";

let tmp: string;
let savedData: string | undefined;
let savedCfg: string | undefined;

beforeEach(() => {
  tmp = mkTmpDir("loctx-container-");
  savedData = process.env["LOCTX_DATA_DIR"];
  savedCfg = process.env["LOCTX_CONFIG_DIR"];
  process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
});
afterEach(() => {
  if (savedData === undefined) delete process.env["LOCTX_DATA_DIR"];
  else process.env["LOCTX_DATA_DIR"] = savedData;
  if (savedCfg === undefined) delete process.env["LOCTX_CONFIG_DIR"];
  else process.env["LOCTX_CONFIG_DIR"] = savedCfg;
  rmTmpDir(tmp);
});

/** duplicate_windows row count for one file (#586), via the store's private handle. */
function windowRows(state: unknown, fileId: string): number {
  type Db = { prepare(sql: string): { get(id: string): { n: number } } };
  const db = (state as { db: Db })["db"];
  return db.prepare("SELECT COUNT(*) AS n FROM duplicate_windows WHERE file_id = ?").get(fileId).n;
}

function descriptor(name: string) {
  const found = ANALYZERS.find((a) => a.name === name);
  if (found === undefined) throw new Error(`no ANALYZERS row for '${name}'`);
  return found;
}

/**
 * Full analyzers section with only semgrep enabled, so runtime tests
 * exercise exactly one analyzer and never probe for real binaries
 * (the command is a guaranteed-missing name).
 */
function semgrepOnlyAnalyzers(semgrep: {
  readonly ruleDirs: ReadonlyArray<string>;
  readonly registryConfig: string;
  readonly enabled?: boolean;
}): AnalyzerConfig {
  return Object.freeze({
    backgroundEnabled: true,
    concurrency: 1,
    perTaskTimeoutMs: 5_000,
    lizard: Object.freeze({ enabled: false, command: "lizard" }),
    duplicates: Object.freeze({
      enabled: false,
      windowSize: 50,
      minUniqueTokens: 15,
      winnow: 25,
      semantic: false,
      semanticThreshold: 92,
      semanticMaxChunks: 3000,
    }),
    semgrep: Object.freeze({
      enabled: semgrep.enabled ?? true,
      command: MISSING_SEMGREP,
      ruleDirs: Object.freeze([...semgrep.ruleDirs]),
      registryConfig: semgrep.registryConfig,
      bundledRules: false,
      maxFindingsPerFile: 50,
    }),
    astGrep: Object.freeze({
      enabled: false,
      command: "ast-grep",
      ruleDirs: Object.freeze<string[]>([]),
      registryConfig: "",
      bundledRules: false,
      maxFindingsPerFile: 50,
    }),
    definitions: Object.freeze({
      enabled: false,
      okfDefault: false,
      globs: Object.freeze<string[]>([]),
      schemas: Object.freeze<string[]>([]),
      requireFrontmatter: false,
      checkLinks: false,
      maxFindingsPerFile: 50,
    }),
    quality: Object.freeze({
      enabled: false,
      ...DEFAULT_QUALITY_THRESHOLDS,
      maxFindingsPerFile: 50,
      markdownRules: false,
      docDriftFloor: 35,
    }),
  });
}

describe("ANALYZERS activation policy (CORE-1)", () => {
  it("shipped default config leaves semgrep registry-config-only — and that IS active", () => {
    // Hermetic env (no user YAML) → built-in defaults.
    const config = loadConfig();
    expect(config.analyzers.semgrep.ruleDirs).toHaveLength(0);
    expect(config.analyzers.semgrep.registryConfig).not.toBe("");
    // The regression: backfill used to require non-empty ruleDirs, so
    // the shipped default indexed with semgrep but never backfilled.
    // Both paths now read this one predicate.
    expect(descriptor("semgrep").isActive(config)).toBe(true);
  });

  it("semgrep is inert with no rule dirs AND no registry config", () => {
    const config = makeTestConfig(tmp, join(tmp, "data"), {
      analyzers: semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "" }),
    });
    expect(descriptor("semgrep").isActive(config)).toBe(false);
  });

  it("semgrep is active with local rule dirs even without a registry config", () => {
    const config = makeTestConfig(tmp, join(tmp, "data"), {
      analyzers: semgrepOnlyAnalyzers({ ruleDirs: ["/rules"], registryConfig: "" }),
    });
    expect(descriptor("semgrep").isActive(config)).toBe(true);
  });

  it("every analyzer has a distinct descriptor with a version", () => {
    const names = ANALYZERS.map((a) => a.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([
      "lizard",
      "duplicates",
      "semgrep",
      "ast-grep",
      "definitions",
      "quality",
    ]);
    for (const a of ANALYZERS) expect(a.version).toBeGreaterThan(0);
  });
});

describe("backfillAnalyzers uses the same policy as indexing (CORE-1)", () => {
  it("backfills semgrep for already-indexed files under the registry-config-only default", async () => {
    // Arrange a tiny project.
    const projectRoot = join(tmp, "demo");
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    writeFileSync(join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(projectRoot, "src", "app.ts"), "export const answer = 42;\n");

    const config = makeTestConfig(projectRoot, join(tmp, "data"), {
      analyzers: semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "p/default" }),
    });
    const runtime = await buildRuntime(config);
    try {
      // Index while the semgrep binary is (genuinely) unavailable — the
      // boot probe caches false, so indexing enqueues nothing. This is
      // the "enable/install the tool after the index is built" scenario
      // the backfill exists for.
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      const summary = await runtime.indexer.indexProject(project);
      expect(summary.indexed).toBeGreaterThan(0);

      // "Install" semgrep: pin availability on this runtime's own cache
      // (CORE-11 — pre-refactor this was process-global and unseedable).
      runtime.tools.seed(MISSING_SEMGREP, true);

      // Regression assertion: with the old duplicated backfillSpecs
      // (active = enabled && ruleDirs.length > 0) this returned 0 and
      // already-indexed files silently never got semgrep enrichments.
      const { enqueued } = await runtime.backfillAnalyzers(["semgrep"]);
      expect(enqueued).toBeGreaterThan(0);

      // Let the (failing — binary is fake) tasks settle before close so
      // the enrichment sink doesn't write into a closed StateStore.
      await runtime.enrichments.drainAll();
    } finally {
      await runtime.close();
    }
  });
});

describe("backfillAnalyzers background flag (#590)", () => {
  it("tags tasks background only when asked; the default call stays foreground", async () => {
    const projectRoot = join(tmp, "demo");
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    writeFileSync(join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(projectRoot, "src", "app.ts"), "export const answer = 42;\n");
    const config = makeTestConfig(projectRoot, join(tmp, "data"), {
      analyzers: semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "p/default" }),
    });
    const runtime = await buildRuntime(config);
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      await runtime.indexer.indexProject(project);
      runtime.tools.seed(MISSING_SEMGREP, true);
      const enqueue = vi.spyOn(runtime.enrichments, "enqueue");

      expect((await runtime.backfillAnalyzers(["semgrep"])).enqueued).toBeGreaterThan(0);
      expect(enqueue.mock.calls.length).toBeGreaterThan(0);
      expect(enqueue.mock.calls.every(([t]) => t.background !== true)).toBe(true);
      await runtime.enrichments.drainAll();

      // The failed tasks above are deduped by (sha, version); forget them.
      for (const [t] of enqueue.mock.calls) runtime.enrichments.invalidate(t.id);
      enqueue.mockClear();
      const { enqueued } = await runtime.backfillAnalyzers(undefined, { background: true });
      expect(enqueued).toBeGreaterThan(0);
      expect(enqueue.mock.calls.length).toBe(enqueued);
      expect(enqueue.mock.calls.every(([t]) => t.background === true)).toBe(true);
      await runtime.enrichments.drainAll();
    } finally {
      await runtime.close();
    }
  });

  it("the hermetic test config never defers (on_battery=normal)", async () => {
    const config = makeTestConfig(tmp, join(tmp, "data"));
    expect(config.resources.onBattery).toBe("normal");
    const runtime = await buildRuntime(config);
    try {
      expect(await runtime.backgroundGate.allow("periodic reconcile")).toBe(true);
      expect(runtime.backgroundGate.deferringNow()).toBe(false);
    } finally {
      await runtime.close();
    }
  });
});

describe("background work skips sleeping and deactivated projects (#593 R12)", () => {
  function seedProjects(state: StateStore): { awake: Project; sleepy: Project; idle: Project } {
    const awake = { id: projectId("awake-1"), name: "awake", root: join(tmp, "awake") };
    const sleepy = { id: projectId("sleepy-1"), name: "sleepy", root: join(tmp, "sleepy") };
    const idle = { id: projectId("idle-1"), name: "idle", root: join(tmp, "idle") };
    for (const p of [awake, sleepy, idle]) mkdirSync(p.root, { recursive: true });
    state.upsertProjectWithActive(awake, true);
    state.upsertProjectWithActive(sleepy, true);
    state.upsertProjectWithActive(idle, false);
    state.setProjectLifecycle(sleepy.id, "sleeping", new Date());
    return { awake, sleepy, idle };
  }

  it("backfillProjects keeps opted-in awake rows and honours projectIds", () => {
    const state = new StateStore(join(tmp, "state.sqlite3"));
    try {
      const { awake, sleepy } = seedProjects(state);
      const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map((r) => r.id);
      expect(ids(backfillProjects(state))).toEqual([awake.id]);
      expect(ids(backfillProjects(state, [awake.id]))).toEqual([awake.id]);
      expect(ids(backfillProjects(state, [sleepy.id]))).toEqual([]);
      expect(ids(backfillProjects(state, []))).toEqual([]);
    } finally {
      state.close();
    }
  });

  it("boot health backfill does not schedule a sleeping or deactivated project", () => {
    const state = new StateStore(join(tmp, "state.sqlite3"));
    try {
      const { awake } = seedProjects(state);
      expect(healthBackfillTargets(state).map((p) => p.id)).toEqual([awake.id]);
      // A current snapshot takes the awake project off the list too.
      state.recordProjectHealth({
        projectId: awake.id,
        computedAt: new Date().toISOString(),
        version: HEALTH_VERSION,
        score: 90,
        grade: "A",
        payloadJson: "{}",
      });
      expect(healthBackfillTargets(state)).toEqual([]);
    } finally {
      state.close();
    }
  });

  it("runtime.backfillAnalyzers walks only awake projects, narrowed by projectIds", async () => {
    const workspace = join(tmp, "ws");
    const mk = (name: string): Project => {
      const root = join(workspace, name);
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, "src", `${name}.ts`), `export const ${name} = "${name}";\n`);
      return Object.freeze({ id: projectId(`${name}-1`), name, root });
    };
    const config = makeTestConfig(workspace, join(tmp, "data"), {
      analyzers: semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "p/default" }),
    });
    const runtime = await buildRuntime(config);
    try {
      const [alpha, beta, gamma] = [mk("alpha"), mk("beta"), mk("gamma")];
      for (const p of [alpha, beta, gamma]) await runtime.indexer.indexProject(p);
      runtime.state.setProjectLifecycle(beta.id, "sleeping", new Date());
      runtime.state.setProjectActive(gamma.id, false);
      runtime.tools.seed(MISSING_SEMGREP, true);
      const walked = vi.spyOn(runtime.state, "listFilesMissingEnrichment");

      await runtime.backfillAnalyzers(["semgrep"], { projectIds: [beta.id, gamma.id] });
      expect(walked).not.toHaveBeenCalled();

      expect((await runtime.backfillAnalyzers(["semgrep"])).enqueued).toBe(1);
      expect(walked.mock.calls.map(([id]) => id)).toEqual([alpha.id]);
      await runtime.enrichments.drainAll();
    } finally {
      await runtime.close();
    }
  });
});

describe("background work skips projects whose folder is missing (#616)", () => {
  it("backfillScope and the health targets leave a missing root out", () => {
    const state = new StateStore(join(tmp, "state.sqlite3"));
    try {
      const here = { id: projectId("here-1"), name: "here", root: join(tmp, "here") };
      const gone = { id: projectId("gone-1"), name: "gone", root: join(tmp, "gone") };
      const goneIdle = { id: projectId("idle-1"), name: "idle", root: join(tmp, "idle") };
      mkdirSync(here.root, { recursive: true });
      state.upsertProjectWithActive(here, true);
      state.upsertProjectWithActive(gone, true);
      state.upsertProjectWithActive(goneIdle, false);
      const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map((r) => r.id).sort();

      const scope = backfillScope(state);
      expect(ids(scope.targets)).toEqual([here.id]);
      expect(ids(scope.skipped)).toEqual([gone.id]);
      expect(ids(scope.missing)).toEqual(ids([gone, goneIdle]));
      expect(ids(backfillScope(state, [here.id]).missing)).toEqual([]);
      expect(ids(backfillProjects(state))).toEqual([here.id]);
      expect(healthBackfillTargets(state).map((p) => p.id)).toEqual([here.id]);
      // The stat is injectable: the same rows with every root present.
      expect(ids(backfillProjects(state, undefined, () => true))).toEqual(ids([here, gone]));
    } finally {
      state.close();
    }
  });

  it("runtime.backfillAnalyzers enqueues nothing under a missing root, drops its failed rows, and picks the files up when the folder is back", async () => {
    const workspace = join(tmp, "ws");
    const mk = (name: string): Project => {
      const root = join(workspace, name);
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, "src", `${name}.ts`), `export const ${name} = "${name}";\n`);
      return Object.freeze({ id: projectId(`${name}-1`), name, root });
    };
    const config = makeTestConfig(workspace, join(tmp, "data"), {
      analyzers: semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "p/default" }),
    });
    const runtime = await buildRuntime(config);
    const logs = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [alpha, gone] = [mk("alpha"), mk("gone")];
      for (const p of [alpha, gone]) await runtime.indexer.indexProject(p);
      runtime.tools.seed(MISSING_SEMGREP, true);
      const [file] = runtime.state.listFiles(gone.id);
      if (file === undefined) throw new Error("gone has no indexed file");
      const semgrep = descriptor("semgrep");
      const row = (analyzer: string, status: "failed" | "complete") => ({
        fileId: file.fileId,
        analyzer,
        analyzerVersion: semgrep.version,
        contentSha: file.contentSha,
        status,
      });
      runtime.state.upsertFileEnrichment({ ...row("semgrep", "failed"), error: "ENOENT" });
      runtime.state.upsertFileEnrichment(row("lizard", "complete"));
      const moved = `${gone.root}.moved`;
      renameSync(gone.root, moved);

      expect((await runtime.backfillAnalyzers(["semgrep"])).enqueued).toBe(1); // alpha only
      expect(runtime.state.getFileEnrichment(file.fileId, "semgrep")).toBeNull();
      expect(runtime.state.getFileEnrichment(file.fileId, "lizard")?.status).toBe("complete");
      expect(logs.mock.calls.map(([line]) => line)).toContain(
        "[loctx analyzers] backfill skipped 1 project(s) whose folder is missing; removed 1 failed enrichment row(s) under missing folders",
      );
      await runtime.enrichments.drainAll();

      renameSync(moved, gone.root);
      expect(
        (await runtime.backfillAnalyzers(["semgrep"], { projectIds: [gone.id] })).enqueued,
      ).toBe(1);
      await runtime.enrichments.drainAll();
    } finally {
      logs.mockRestore();
      await runtime.close();
    }
  });
});

describe("ToolProbeCache (CORE-11)", () => {
  it("instances are isolated — seeding one runtime's cache doesn't leak to another", () => {
    const a = new ToolProbeCache();
    const b = new ToolProbeCache();
    a.seed("some-tool", true);
    expect(a.ready("semgrep", "some-tool")).toBe(true);
    // b has no cached decision; ready() kicks a background probe and
    // reports unavailable for this round.
    expect(b.ready("semgrep", "some-tool")).toBe(false);
  });

  it("seed() pins the decision against later probes", async () => {
    const cache = new ToolProbeCache();
    cache.seed(MISSING_SEMGREP, true);
    // A real probe would fail (the binary doesn't exist); the pin wins.
    await expect(cache.probe("semgrep", MISSING_SEMGREP)).resolves.toBe(true);
    expect(cache.ready("semgrep", MISSING_SEMGREP)).toBe(true);
  });
});

describe("quality analyzer end-to-end (#522)", () => {
  /** All analyzers off except quality (pure-JS, no binary to probe). */
  function qualityOnlyAnalyzers(
    overrides: Partial<AnalyzerConfig["quality"]> = {},
  ): AnalyzerConfig {
    return Object.freeze({
      ...semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "", enabled: false }),
      quality: Object.freeze({
        enabled: true,
        ...DEFAULT_QUALITY_THRESHOLDS,
        maxFindingsPerFile: 50,
        markdownRules: true,
        docDriftFloor: 35,
        ...overrides,
      }),
    });
  }

  function writeDemoProject(projectRoot: string, relPath: string, content: string): void {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    writeFileSync(join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(projectRoot, relPath), content);
  }

  /** 5 exports + 60 filler lines: trips god-file at (50, 3) thresholds. */
  function godFileContent(): string {
    const exportLines = Array.from({ length: 5 }, (_, i) => `export const value${i} = ${i};`);
    const filler = Array.from({ length: 60 }, (_, i) => `const filler${i} = ${i};`);
    return `${[...exportLines, ...filler].join("\n")}\n`;
  }

  it("indexing persists quality findings through the enrichment queue", async () => {
    const projectRoot = join(tmp, "demo");
    writeDemoProject(projectRoot, join("src", "big.ts"), godFileContent());

    const config = makeTestConfig(projectRoot, join(tmp, "data"), {
      analyzers: qualityOnlyAnalyzers({ godFileNloc: 50, godFileExports: 3 }),
    });
    const runtime = await buildRuntime(config);
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      const summary = await runtime.indexer.indexProject(project);
      expect(summary.indexed).toBeGreaterThan(0);
      await runtime.enrichments.drainAll();

      const file = runtime.state.getFile(project.id, "src/big.ts");
      if (file === null) throw new Error("src/big.ts was not indexed");
      const row = runtime.state.getFileEnrichment(file.fileId, "quality");
      expect(row?.status).toBe("complete");
      const payload = JSON.parse(row?.payloadJson ?? "{}") as {
        analyzer?: string;
        findings?: ReadonlyArray<{ ruleId: string; severity: string }>;
      };
      expect(payload.analyzer).toBe("quality");
      expect(payload.findings?.map((f) => f.ruleId)).toContain("quality/god-file");
    } finally {
      await runtime.close();
    }
  });

  it("re-analyzes a file that is deleted and comes back with identical content (#583)", async () => {
    const projectRoot = join(tmp, "demo");
    const relPath = join("src", "big.ts");
    writeDemoProject(projectRoot, relPath, godFileContent());

    const config = makeTestConfig(projectRoot, join(tmp, "data"), {
      analyzers: qualityOnlyAnalyzers({ godFileNloc: 50, godFileExports: 3 }),
    });
    const runtime = await buildRuntime(config);
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();
      const file = runtime.state.getFile(project.id, "src/big.ts");
      if (file === null) throw new Error("src/big.ts was not indexed");
      expect(runtime.state.getFileEnrichment(file.fileId, "quality")?.status).toBe("complete");

      // Deleting the file drops its enrichment rows with it...
      await runtime.indexer.deleteFile(project, "src/big.ts");
      expect(runtime.state.getFileEnrichment(file.fileId, "quality")).toBeNull();

      // ...so when the same content returns (branch switch and back) the
      // queue must not dedupe it away as "already analyzed".
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();
      expect(runtime.state.getFileEnrichment(file.fileId, "quality")?.status).toBe("complete");
    } finally {
      await runtime.close();
    }
  });

  it("backfills quality for files indexed before the analyzer was enabled", async () => {
    const projectRoot = join(tmp, "demo");
    const dataDir = join(tmp, "data");
    writeDemoProject(projectRoot, join("src", "app.ts"), "export const answer = 42;\n");
    const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });

    // First runtime: quality off — files index with no quality enrichment.
    const off = await buildRuntime(
      makeTestConfig(projectRoot, dataDir, {
        analyzers: qualityOnlyAnalyzers({ enabled: false }),
      }),
    );
    try {
      await off.indexer.indexProject(project);
      await off.enrichments.drainAll();
      const file = off.state.getFile(project.id, "src/app.ts");
      if (file === null) throw new Error("src/app.ts was not indexed");
      expect(off.state.getFileEnrichment(file.fileId, "quality")).toBeNull();
    } finally {
      await off.close();
    }

    // Second runtime over the same data dir: quality on — backfill
    // catches up the already-indexed file without re-embedding.
    const on = await buildRuntime(
      makeTestConfig(projectRoot, dataDir, { analyzers: qualityOnlyAnalyzers() }),
    );
    try {
      const { enqueued } = await on.backfillAnalyzers(["quality"]);
      expect(enqueued).toBeGreaterThan(0);
      await on.enrichments.drainAll();
      const file = on.state.getFile(project.id, "src/app.ts");
      if (file === null) throw new Error("src/app.ts missing after backfill");
      expect(on.state.getFileEnrichment(file.fileId, "quality")?.status).toBe("complete");
    } finally {
      await on.close();
    }
  });

  it("ignores a stale-sha lizard row, then upgrades when a fresh lizard result lands", async () => {
    const projectRoot = join(tmp, "demo");
    writeDemoProject(projectRoot, join("src", "app.ts"), "export const answer = 42;\n");
    const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
    const fileId = fileIdFor(project, "src/app.ts");
    // Parsed from a lizard 1.23+ CSV row (quoted, `name@from-to@file`,
    // trailing start/end columns) so the end-to-end path exercises the
    // current format, not a hand-built payload (#598).
    const lizardPayload = parseLizardCsv(
      "app.ts",
      '2,1,8,9,2,"phantom@1-2@app.ts","app.ts","phantom","phantom ( a , b , c , d , e , f , g , h , i )",1,2\n',
    );
    expect(lizardPayload.functions).toHaveLength(1);

    const runtime = await buildRuntime(
      makeTestConfig(projectRoot, join(tmp, "data"), { analyzers: qualityOnlyAnalyzers() }),
    );
    try {
      // Plant a lizard row computed from DIFFERENT content before the
      // file indexes: quality must treat it as "lizard never ran" and
      // emit no long-params from the phantom 9-parameter function.
      runtime.state.upsertFileEnrichment({
        fileId,
        analyzer: "lizard",
        analyzerVersion: LIZARD_VERSION,
        contentSha: "stale-sha-from-previous-content",
        status: "complete",
        payloadJson: JSON.stringify(lizardPayload),
      });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();

      const file = runtime.state.getFile(project.id, "src/app.ts");
      if (file === null) throw new Error("src/app.ts was not indexed");
      expect(file.fileId).toBe(fileId);
      const degraded = runtime.state.getFileEnrichment(fileId, "quality");
      expect(degraded?.status).toBe("complete");
      expect(degraded?.payloadJson ?? "").not.toContain("phantom");

      // A lizard result for the CURRENT content lands (fabricated task
      // through the real queue): the sink re-enqueues quality, which now
      // consumes the fresh payload and emits the long-params finding.
      runtime.enrichments.enqueue({
        id: `lizard:${fileId}`,
        analyzer: "lizard",
        analyzerVersion: LIZARD_VERSION,
        contentSha: file.contentSha,
        fileId,
        project,
        absPath: join(projectRoot, "src", "app.ts"),
        run: async () => lizardPayload,
      } as Parameters<typeof runtime.enrichments.enqueue>[0]);
      await runtime.enrichments.drainAll();

      const upgraded = runtime.state.getFileEnrichment(fileId, "quality");
      expect(upgraded?.status).toBe("complete");
      expect(upgraded?.payloadJson ?? "").toContain("quality/long-params");
      expect(upgraded?.payloadJson ?? "").toContain("phantom");
    } finally {
      await runtime.close();
    }
  });

  it("markdown context rules: stale-ref fires, live refs don't, no drift in the row (#527)", async () => {
    const projectRoot = join(tmp, "demo");
    writeDemoProject(projectRoot, join("src", "app.ts"), "export const answer = 42;\n");
    writeFileSync(
      join(projectRoot, "GUIDE.md"),
      [
        "# Guide",
        "The runtime lives in `src/app.ts` and reads config.",
        "Legacy notes moved to [old notes](docs/removed-notes.md).",
        "",
      ].join("\n"),
    );

    const runtime = await buildRuntime(
      makeTestConfig(projectRoot, join(tmp, "data"), { analyzers: qualityOnlyAnalyzers() }),
    );
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();

      const file = runtime.state.getFile(project.id, "GUIDE.md");
      if (file === null) throw new Error("GUIDE.md was not indexed");
      const row = runtime.state.getFileEnrichment(file.fileId, "quality");
      expect(row?.status).toBe("complete");
      const payload = JSON.parse(row?.payloadJson ?? "{}") as {
        findings?: ReadonlyArray<{ ruleId: string; message: string }>;
      };
      const stale = (payload.findings ?? []).filter((f) => f.ruleId === "quality/stale-ref");
      // The dangling link is flagged; the live backtick ref is not.
      expect(stale).toHaveLength(1);
      expect(stale[0]?.message).toContain("docs/removed-notes.md");
      // Drift is a query-time rule (#525) — it must NOT appear in the
      // enrichment row (cross-file signals don't persist per file).
      expect((payload.findings ?? []).some((f) => f.ruleId === "quality/doc-drift")).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("publishes coalesced analyzer bus events once enrichment settles (#526)", async () => {
    const projectRoot = join(tmp, "demo");
    writeDemoProject(projectRoot, join("src", "app.ts"), "export const answer = 42;\n");
    const received: Array<{ analyzer: string; projectId: string; completed: number }> = [];
    // Register the disposer immediately so a buildRuntime rejection
    // can't leak the listener onto the process-global bus.
    const unsubscribe = watcherBus.subscribe((e) => {
      if (e.type === "analyzer") {
        for (const b of e.batches) {
          received.push({ analyzer: b.analyzer, projectId: b.projectId, completed: b.completed });
        }
      }
    });
    try {
      const runtime = await buildRuntime(
        makeTestConfig(projectRoot, join(tmp, "data"), { analyzers: qualityOnlyAnalyzers() }),
      );
      try {
        const project = Object.freeze({
          id: projectId("demo-1"),
          name: "demo",
          root: projectRoot,
        });
        await runtime.indexer.indexProject(project);
        await runtime.enrichments.drainAll();
      } finally {
        // close() flushes the coalescer, so the batch event lands
        // without waiting out the 2s window.
        await runtime.close();
      }
    } finally {
      unsubscribe();
    }
    const quality = received.filter((e) => e.analyzer === "quality");
    expect(quality).toHaveLength(1);
    expect(quality[0]?.projectId).toBe("demo-1");
    expect(quality[0]?.completed).toBeGreaterThan(0);
  });

  it("markdown context rules: stale-ref fires, live refs don't, no drift in the row (#527)", async () => {
    const projectRoot = join(tmp, "demo");
    writeDemoProject(projectRoot, join("src", "app.ts"), "export const answer = 42;\n");
    writeFileSync(
      join(projectRoot, "GUIDE.md"),
      [
        "# Guide",
        "The runtime lives in `src/app.ts` and reads config.",
        "Legacy notes moved to [old notes](docs/removed-notes.md).",
        "",
      ].join("\n"),
    );

    const runtime = await buildRuntime(
      makeTestConfig(projectRoot, join(tmp, "data"), { analyzers: qualityOnlyAnalyzers() }),
    );
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();

      const file = runtime.state.getFile(project.id, "GUIDE.md");
      if (file === null) throw new Error("GUIDE.md was not indexed");
      const row = runtime.state.getFileEnrichment(file.fileId, "quality");
      expect(row?.status).toBe("complete");
      const payload = JSON.parse(row?.payloadJson ?? "{}") as {
        findings?: ReadonlyArray<{ ruleId: string; message: string }>;
      };
      const stale = (payload.findings ?? []).filter((f) => f.ruleId === "quality/stale-ref");
      // The dangling link is flagged; the live backtick ref is not.
      expect(stale).toHaveLength(1);
      expect(stale[0]?.message).toContain("docs/removed-notes.md");
      // Drift is a query-time rule (#525) — it must NOT appear in the
      // enrichment row (cross-file signals don't persist per file).
      expect((payload.findings ?? []).some((f) => f.ruleId === "quality/doc-drift")).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("backfill deletes the stale enrichment row of a now-skipped file (#547)", async () => {
    const projectRoot = join(tmp, "demo");
    writeDemoProject(projectRoot, join("src", "app.ts"), "export const answer = 42;\n");
    writeFileSync(join(projectRoot, "LICENSE"), "MIT License\n".repeat(60));
    const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
    const licenseId = fileIdFor(project, "LICENSE");

    const analyzers = Object.freeze({
      ...qualityOnlyAnalyzers({ enabled: false }),
      duplicates: Object.freeze({
        enabled: true,
        windowSize: 5,
        minUniqueTokens: 1,
        winnow: 1,
        semantic: false,
        semanticThreshold: 92,
        semanticMaxChunks: 3000,
      }),
    });
    const runtime = await buildRuntime(
      makeTestConfig(projectRoot, join(tmp, "data"), { analyzers }),
    );
    try {
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();
      // Simulate a pre-skip-rule row: the v2 skip means indexing wrote
      // nothing for LICENSE, so plant a stale row (and windows) directly.
      runtime.state.replaceDuplicateWindows(
        {
          fileId: licenseId,
          analyzer: "duplicates",
          analyzerVersion: 1,
          contentSha: "stale",
          status: "complete",
          payloadJson: JSON.stringify({ windowSize: 5, minUniqueTokens: 1 }),
        },
        [{ hash: 1n, startLine: 1, endLine: 5 }],
      );
      expect(runtime.state.getFileEnrichment(licenseId, "duplicates")).not.toBeNull();
      expect(windowRows(runtime.state, licenseId)).toBe(1);

      await runtime.backfillAnalyzers(["duplicates"]);
      await runtime.enrichments.drainAll();
      // The skip rule fired during backfill and swept the stale row and
      // its windows (#586).
      expect(runtime.state.getFileEnrichment(licenseId, "duplicates")).toBeNull();
      expect(windowRows(runtime.state, licenseId)).toBe(0);
    } finally {
      await runtime.close();
    }
  });
});

describe("duplicates persistence (#586)", () => {
  function duplicatesOnlyAnalyzers(): AnalyzerConfig {
    const base = semgrepOnlyAnalyzers({ ruleDirs: [], registryConfig: "", enabled: false });
    return Object.freeze({
      ...base,
      duplicates: Object.freeze({ ...base.duplicates, enabled: true }),
    });
  }

  function writeProject(projectRoot: string): void {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    writeFileSync(join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    // ~3000 distinct-ish tokens: plenty of windows at the defaults.
    const body = Array.from(
      { length: 600 },
      (_, i) =>
        `export function fn${i}(arg${i % 7}) { return helper${i % 13}(arg${i % 7}, ${i}); }`,
    ).join("\n");
    writeFileSync(join(projectRoot, "src", "big.ts"), `${body}\n`);
  }

  it("indexing writes window rows plus a small summary payload", async () => {
    const projectRoot = join(tmp, "demo");
    writeProject(projectRoot);
    const runtime = await buildRuntime(
      makeTestConfig(projectRoot, join(tmp, "data"), { analyzers: duplicatesOnlyAnalyzers() }),
    );
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();
      const fileId = fileIdFor(project, join("src", "big.ts"));
      const row = runtime.state.getFileEnrichment(fileId, "duplicates");
      expect(row?.status).toBe("complete");
      const payloadJson = row?.payloadJson ?? "";
      expect(Buffer.byteLength(payloadJson)).toBeLessThan(512);
      const summary = JSON.parse(payloadJson) as Record<string, unknown>;
      expect(summary).not.toHaveProperty("windows");
      expect(summary["winnow"]).toBe(25);
      const rows = windowRows(runtime.state, fileId);
      expect(rows).toBeGreaterThan(0);
      expect(summary["storedWindows"]).toBe(rows);
      expect(rows).toBeLessThan(Number(summary["candidateWindows"]));
    } finally {
      await runtime.close();
    }
  });

  it("a failed duplicates run leaves the file with zero window rows", async () => {
    const projectRoot = join(tmp, "demo");
    writeProject(projectRoot);
    const runtime = await buildRuntime(
      makeTestConfig(projectRoot, join(tmp, "data"), { analyzers: duplicatesOnlyAnalyzers() }),
    );
    try {
      const project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: projectRoot });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();
      const fileId = fileIdFor(project, join("src", "big.ts"));
      expect(windowRows(runtime.state, fileId)).toBeGreaterThan(0);

      // Re-run through the real result sink with a runner that throws.
      runtime.enrichments.enqueue({
        id: `duplicates:${fileId}`,
        analyzer: "duplicates",
        analyzerVersion: descriptor("duplicates").version,
        contentSha: "changed",
        fileId,
        project,
        absPath: join(projectRoot, "src", "big.ts"),
        run: async () => {
          throw new Error("forced failure");
        },
      } as Parameters<typeof runtime.enrichments.enqueue>[0]);
      await runtime.enrichments.drainAll();

      expect(runtime.state.getFileEnrichment(fileId, "duplicates")?.status).toBe("failed");
      expect(windowRows(runtime.state, fileId)).toBe(0);
    } finally {
      await runtime.close();
    }
  });
});

describe("buildRuntime eager load for an unknown off-catalog model (#588 R3)", () => {
  afterEach(() => {
    setAllowedOutboundReasons([]);
  });

  it("an off-catalog model never indexed before still loads at boot", async () => {
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true });
    markModelTrusted(dataDir, "someone/brand-new-model");
    transformers.pipelineCalls = 0;
    const config = makeTestConfig(join(tmp, "ws"), dataDir, {
      embedding: Object.freeze({
        provider: "huggingface-transformers",
        model: "someone/brand-new-model",
        normalize: true,
        idleUnloadMinutes: 10,
        threads: 0,
      }),
    });
    // The mocked pipeline() throws, so the eager boot load surfaces it.
    await expect(buildRuntime(config)).rejects.toThrow("test: no real model in container tests");
    expect(transformers.pipelineCalls).toBe(1);
  });
});
