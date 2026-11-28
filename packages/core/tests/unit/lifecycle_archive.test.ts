/**
 * Project archive and restore (#594) against a real StateStore, a real
 * LanceDB VectorStore, the real indexer + reconciler, the fake embedding
 * provider (with an embedDocuments counter) and a fake WatcherPort.
 *
 * Kill tests: `testHooks.afterStep` throws a SimulatedCrash at a named
 * step; the service treats that as the process dying there (no rollback
 * runs). The test then closes the store, opens a fresh StateStore,
 * VectorStore and ProjectLifecycle over the same data dir, runs
 * `recover()`, and asserts the exact end state the spec promises.
 */

import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fileIdFor } from "../../src/discovery-ids.js";
import { FakeEmbeddingProvider } from "../../src/embeddings/index.js";
import { loadFilteringRules, ProjectFilter } from "../../src/filtering.js";
import { combinedGitignore } from "../../src/gitignore.js";
import { ProjectIndexer } from "../../src/indexing/indexer.js";
import { Reconciler } from "../../src/indexing/reconciler.js";
import { archivePathsFor } from "../../src/lifecycle/archive.js";
import { readArchiveManifest } from "../../src/lifecycle/archive-format.js";
import { ProjectLifecycle } from "../../src/lifecycle/service.js";
import {
  LifecycleError,
  type LifecycleVerb,
  ProjectFrozenError,
} from "../../src/lifecycle/types.js";
import { type FileId, type Project, type ProjectId, projectId } from "../../src/models.js";
import type { StoragePaths } from "../../src/paths.js";
import { StateStore } from "../../src/storage/state.js";
import {
  createVectorStore,
  type VectorRecord,
  type VectorStore,
} from "../../src/storage/vectors.js";
import { auditFtsIntegrity } from "../helpers/fts.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

// #610 R5: FTS integrity check after every chunks_fts write in this file.
let stopFtsAudit: () => void;
beforeAll(async () => {
  stopFtsAudit = await auditFtsIntegrity();
});
afterAll(() => stopFtsAudit());

class SimulatedCrash extends Error {}

let tmp: string;
let paths: StoragePaths;
let project: Project;
const open: Env[] = [];

interface Env {
  readonly state: StateStore;
  readonly vectors: VectorStore;
  readonly embeddings: FakeEmbeddingProvider;
  readonly indexer: ProjectIndexer;
  readonly reconciler: Reconciler;
  readonly lifecycle: ProjectLifecycle;
  readonly watcherEvents: string[];
  /** Texts passed to embedDocuments since the env was opened. */
  readonly embedded: string[];
}

interface EnvOptions {
  readonly crashAfter?: { readonly verb: LifecycleVerb; readonly step: string };
  readonly freeBytes?: (dir: string) => number;
  readonly dimension?: number;
}

async function openEnv(opts: EnvOptions = {}): Promise<Env> {
  const state = new StateStore(paths.stateDb);
  const embeddings = new FakeEmbeddingProvider({ dimension: opts.dimension ?? 8, normalize: true });
  const embedded: string[] = [];
  const real = embeddings.embedDocuments.bind(embeddings);
  vi.spyOn(embeddings, "embedDocuments").mockImplementation(async (texts) => {
    embedded.push(...texts);
    return real(texts);
  });
  const vectors = createVectorStore(paths.vectorDir, embeddings.identity, state);
  const rules = loadFilteringRules();
  const indexer = new ProjectIndexer(
    state,
    vectors,
    embeddings,
    (p: Project) => new ProjectFilter(p, rules, combinedGitignore(p.root)),
  );
  const reconciler = new Reconciler(state, indexer);
  const watcherEvents: string[] = [];
  const crash = opts.crashAfter;
  const lifecycle = new ProjectLifecycle({
    state,
    vectors,
    reconciler,
    identity: embeddings.identity,
    paths,
    watchers: {
      attach: async (p) => {
        watcherEvents.push(`attach:${p.id}`);
      },
      detach: async (id) => {
        watcherEvents.push(`detach:${id}`);
      },
    },
    backfillAnalyzers: async () => ({ enqueued: 0 }),
    log: () => undefined,
    ...(opts.freeBytes !== undefined ? { freeBytes: opts.freeBytes } : {}),
    ...(crash !== undefined
      ? {
          testHooks: {
            afterStep: (verb: LifecycleVerb, step: string) => {
              if (verb === crash.verb && step === crash.step) {
                throw new SimulatedCrash(`${verb} ${step}`);
              }
            },
          },
        }
      : {}),
  });
  const env = {
    state,
    vectors,
    embeddings,
    indexer,
    reconciler,
    lifecycle,
    watcherEvents,
    embedded,
  };
  open.push(env);
  return env;
}

/** The process died: drop the connection (its attached payload goes with it). */
function kill(env: Env): void {
  env.state.close();
  open.splice(open.indexOf(env), 1);
}

beforeEach(() => {
  tmp = mkTmpDir("loctx-archive-");
  const dataDir = join(tmp, "data");
  paths = Object.freeze({
    dataDir,
    configDir: join(tmp, "cfg"),
    vectorDir: join(dataDir, "vectors"),
    stateDb: join(dataDir, "state.sqlite3"),
    logsDir: join(dataDir, "logs"),
    archiveDir: join(dataDir, "archives"),
  });
  const root = join(tmp, "ws", "demo");
  project = Object.freeze({ id: projectId("demo0000"), name: "demo", root });
});

afterEach(() => {
  for (const env of open.splice(0)) {
    try {
      env.state.close();
    } catch {
      // already closed by kill()
    }
  }
  rmTmpDir(tmp);
});

// ---- fixture -------------------------------------------------------------

function writeFixture(root: string, n = 8): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  for (let i = 0; i < n; i += 1) {
    writeFileSync(
      join(root, "src", `mod${i}.ts`),
      [
        `import { helper${(i + 1) % n} } from "./mod${(i + 1) % n}";`,
        "",
        `/** Module ${i}: computes the widget${i} total. */`,
        `export function helper${i}(x: number): number {`,
        `  return helper${(i + 1) % n}(x) + ${i};`,
        "}",
        "",
        `export class Widget${i} {`,
        `  total(): number { return helper${i}(${i}); }`,
        "}",
        "",
      ].join("\n"),
    );
  }
  writeFileSync(
    join(root, "docs", "guide.md"),
    "# Guide\n\nSee [the api](./api.md) for the zebra quokka details.\n\n## Usage\n\nRun it.\n",
  );
  writeFileSync(join(root, "docs", "api.md"), "# API\n\nThe api reference for widgets.\n");
}

/** Index the fixture, then seed the tables the indexer alone leaves empty. */
async function indexedEnv(opts: EnvOptions = {}): Promise<Env> {
  writeFixture(project.root);
  const env = await openEnv(opts);
  await env.indexer.indexProject(project);
  seedExtras(env.state, project);
  return env;
}

const HASHES = [-9223372036854775807n, 9223372036854775807n, 0n] as const;

function seedExtras(state: StateStore, p: Project): void {
  const files = state.listFiles(p.id);
  const [a, b] = files;
  if (a === undefined || b === undefined) throw new Error("fixture has too few files");
  state.upsertFileEnrichment({
    fileId: a.fileId,
    analyzer: "lizard",
    analyzerVersion: 1,
    contentSha: a.contentSha,
    status: "complete",
    payloadJson: '{"functions":[]}',
    completedAt: "2026-11-01T00:00:00.000Z",
  });
  for (const f of [a, b]) {
    state.replaceDuplicateWindows(
      {
        fileId: f.fileId,
        analyzer: "duplicates",
        analyzerVersion: 3,
        contentSha: f.contentSha,
        status: "complete",
      },
      HASHES.map((hash, i) => ({ hash, startLine: i + 1, endLine: i + 5 })),
    );
  }
  state.recordProjectHealth({
    projectId: p.id,
    computedAt: "2026-11-01T00:00:00.000Z",
    version: 1,
    score: 88,
    grade: "B",
    payloadJson: '{"score":88}',
  });
}

// ---- observation -----------------------------------------------------------

type TableCounts = Record<string, number>;

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(paths.stateDb);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Row counts for the project in every per-project table. */
function rowCounts(id: ProjectId): TableCounts {
  return withDb((db) => {
    const n = (sql: string): number => Number((db.prepare(sql).get(id) as { n: number }).n);
    const byFile = (table: string, col = "file_id"): number =>
      n(
        `SELECT COUNT(*) AS n FROM ${table} t JOIN files f ON f.file_id = t.${col} WHERE f.project_id = ?`,
      );
    return {
      files: n("SELECT COUNT(*) AS n FROM files WHERE project_id = ?"),
      chunks: byFile("chunks"),
      chunk_text: n(
        "SELECT COUNT(*) AS n FROM chunk_text t JOIN chunks c ON c.chunk_id = t.chunk_id JOIN files f ON f.file_id = c.file_id WHERE f.project_id = ?",
      ),
      symbol_refs: n("SELECT COUNT(*) AS n FROM symbol_refs WHERE project_id = ?"),
      file_links: byFile("file_links", "from_file_id"),
      file_enrichments: byFile("file_enrichments"),
      duplicate_windows: byFile("duplicate_windows"),
      project_health: n("SELECT COUNT(*) AS n FROM project_health WHERE project_id = ?"),
      usage_stats: n("SELECT COUNT(*) AS n FROM usage_stats WHERE project_id = ?"),
    };
  });
}

/** chunk_text ids (= chunks_fts rowids) currently held by the project. */
function textIds(id: ProjectId): number[] {
  return withDb((db) =>
    (
      db
        .prepare(
          "SELECT t.id FROM chunk_text t JOIN chunks c ON c.chunk_id = t.chunk_id JOIN files f ON f.file_id = c.file_id WHERE f.project_id = ? ORDER BY t.id",
        )
        .all(id) as Array<{ id: number }>
    ).map((r) => r.id),
  );
}

/** How many of these rowids still have a chunks_fts row (and chunk_text row). */
function ftsAndTextRows(ids: ReadonlyArray<number>): { fts: number; text: number } {
  if (ids.length === 0) return { fts: 0, text: 0 };
  return withDb((db) => {
    const list = ids.join(",");
    // A contentless table answers rowid lookups without the text.
    const fts = Number(
      (
        db.prepare(`SELECT COUNT(*) AS n FROM chunks_fts WHERE rowid IN (${list})`).get() as {
          n: number;
        }
      ).n,
    );
    const text = Number(
      (
        db.prepare(`SELECT COUNT(*) AS n FROM chunk_text WHERE id IN (${list})`).get() as {
          n: number;
        }
      ).n,
    );
    return { fts, text };
  });
}

function dupHashes(id: ProjectId): bigint[] {
  return withDb((db) =>
    (
      db
        .prepare(
          "SELECT d.hash FROM duplicate_windows d JOIN files f ON f.file_id = d.file_id WHERE f.project_id = ? ORDER BY d.hash, d.file_id",
        )
        .safeIntegers(true)
        .all(id) as Array<{ hash: bigint }>
    ).map((r) => r.hash),
  );
}

function archiveDirEntries(): string[] {
  try {
    return readdirSync(paths.archiveDir).sort();
  } catch {
    return [];
  }
}

function record(env: Env, id: ProjectId = project.id) {
  const rec = env.state.getProjectRecord(id);
  if (rec === null) throw new Error(`no record ${id}`);
  return rec;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof LifecycleError) return err.code;
    throw err;
  }
  throw new Error("expected a LifecycleError");
}

function totalRows(c: TableCounts): number {
  return Object.entries(c)
    .filter(([k]) => k !== "usage_stats")
    .reduce((s, [, v]) => s + v, 0);
}

// ---- archive -------------------------------------------------------------

describe("ProjectLifecycle.archive (#594)", () => {
  it("writes the archive, removes every row and vector, keeps usage_stats (R1)", async () => {
    const env = await indexedEnv();
    env.state.applyUsageDeltas([
      {
        projectId: project.id,
        queries: 1,
        resultsBytes: 10,
        baselineBytes: 100,
        filesReadAvoided: 1,
        zeroHitQueries: 0,
        elapsedMs: 3,
      },
    ]);
    const before = rowCounts(project.id);
    expect(before.files).toBe(10);
    for (const k of [
      "chunks",
      "symbol_refs",
      "file_links",
      "file_enrichments",
      "duplicate_windows",
    ]) {
      expect(before[k]).toBeGreaterThan(0);
    }
    const ids = textIds(project.id);
    const vectorsBefore = await env.vectors.countProjectVectors(project.id);
    expect(vectorsBefore).toBe(before.chunks);

    const result = await env.lifecycle.archive(project.id, { reason: "user" });

    expect(result).toMatchObject({ verb: "archive", from: "awake", to: "archived", warnings: [] });
    const after = rowCounts(project.id);
    expect(totalRows(after)).toBe(0);
    expect(after.usage_stats).toBe(1);
    expect(ftsAndTextRows(ids)).toEqual({ fts: 0, text: 0 });
    expect(await env.vectors.countProjectVectors(project.id)).toBe(0);

    const rec = record(env);
    expect(rec).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
    const file = archivePathsFor(paths, project.id).archive;
    expect(archiveDirEntries()).toEqual([`${project.id}.loctxarc`]);
    const manifest = readArchiveManifest(file);
    expect(rec.archiveBytes).toBe(statSync(file).size);
    expect(result.archiveBytes).toBe(rec.archiveBytes);
    expect(manifest).toMatchObject({
      format: 1,
      codec: "br",
      projectId: project.id,
      dimension: 8,
      filesWithoutVectors: 0,
      counts: {
        files: before.files,
        chunks: before.chunks,
        chunk_text: before.chunk_text,
        symbol_refs: before.symbol_refs,
        file_links: before.file_links,
        file_enrichments: before.file_enrichments,
        duplicate_windows: before.duplicate_windows,
        project_health: 1,
        vectors: vectorsBefore,
      },
    });
    expect(env.watcherEvents).toEqual([`detach:${project.id}`]);
  });

  it("rejects archived, rebuild pending, the reconciler's current project and zero files (R2)", async () => {
    const env = await indexedEnv();
    env.state.markProjectRebuildPending(project.id);
    expect(await codeOf(env.lifecycle.archive(project.id, { reason: "user" }))).toBe("busy");
    env.state.clearProjectRebuildPending(project.id);

    vi.spyOn(env.reconciler, "status").mockReturnValue({
      running: true,
      startedAt: null,
      currentProjectName: project.name,
      currentProjectId: project.id,
      completed: 0,
      total: 1,
      currentProjectIndexed: null,
      currentProjectTotal: null,
    });
    expect(await codeOf(env.lifecycle.archive(project.id, { reason: "user" }))).toBe("busy");
    vi.mocked(env.reconciler.status).mockRestore();

    env.state.setLifecycleOp(project.id, "restoring");
    expect(await codeOf(env.lifecycle.archive(project.id, { reason: "user" }))).toBe("busy");
    env.state.setLifecycleOp(project.id, null);

    const empty: Project = Object.freeze({
      id: projectId("empty000"),
      name: "empty",
      root: "/w/e",
    });
    env.state.upsertProjectWithActive(empty, true);
    expect(await codeOf(env.lifecycle.archive(empty.id, { reason: "user" }))).toBe("wrong_state");
    expect(await codeOf(env.lifecycle.archive(projectId("nope0000"), { reason: "user" }))).toBe(
      "not_found",
    );

    await env.lifecycle.archive(project.id, { reason: "user" });
    expect(await codeOf(env.lifecycle.archive(project.id, { reason: "user" }))).toBe("wrong_state");
    expect(archiveDirEntries()).toEqual([`${project.id}.loctxarc`]);
  });

  it("refuses insufficient_disk with nothing changed (R11)", async () => {
    let free = 0;
    const env = await indexedEnv({ freeBytes: () => free });
    const before = rowCounts(project.id);
    expect(await codeOf(env.lifecycle.archive(project.id, { reason: "user" }))).toBe(
      "insufficient_disk",
    );
    expect(rowCounts(project.id)).toEqual(before);
    expect(record(env)).toMatchObject({ lifecycle: "awake", lifecycleOp: null });
    expect(archiveDirEntries()).toEqual([]);
    expect(env.watcherEvents).toEqual([]);

    // Just enough: 2 × estimate + 256 MiB passes.
    const estimate = env.state.archive.estimateArchiveBytes(project.id, 8);
    free = 2 * estimate + 256 * 1024 * 1024 - 1;
    expect(await codeOf(env.lifecycle.archive(project.id, { reason: "user" }))).toBe(
      "insufficient_disk",
    );
    free += 1;
    await env.lifecycle.archive(project.id, { reason: "user" });

    free = 0;
    expect(await codeOf(env.lifecycle.restore(project.id, { reason: "user" }))).toBe(
      "insufficient_disk",
    );
    expect(record(env)).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
    expect(archiveDirEntries()).toEqual([`${project.id}.loctxarc`]);
    expect(totalRows(rowCounts(project.id))).toBe(0);
  });

  it("an in-process failure before the commit rolls back and re-attaches the watcher (R3)", async () => {
    const env = await indexedEnv();
    const before = rowCounts(project.id);
    const vectorsBefore = await env.vectors.countProjectVectors(project.id);
    vi.spyOn(env.vectors, "scanProjectVectors").mockImplementation(() => ({
      // biome-ignore lint/correctness/useYield: fails before yielding anything
      async *[Symbol.asyncIterator]() {
        throw new Error("lance read failed");
      },
    }));
    await expect(env.lifecycle.archive(project.id, { reason: "user" })).rejects.toThrow(
      "lance read failed",
    );
    expect(rowCounts(project.id)).toEqual(before);
    expect(await env.vectors.countProjectVectors(project.id)).toBe(vectorsBefore);
    expect(record(env)).toMatchObject({ lifecycle: "awake", lifecycleOp: null });
    expect(archiveDirEntries()).toEqual([]);
    expect(env.watcherEvents).toEqual([`detach:${project.id}`, `attach:${project.id}`]);
    expect(env.lifecycle.lastResult(project.id)).toMatchObject({ verb: "archive" });
  });

  it("a writer that slips in during export fails the archive (A4 count check)", async () => {
    const env = await indexedEnv();
    const real = env.state.archive.exportProjectHealth.bind(env.state.archive);
    vi.spyOn(env.state.archive, "exportProjectHealth").mockImplementation((id) => {
      // A chunk appears after the file batches were copied.
      const f = env.state.listFiles(id)[0];
      if (f === undefined) throw new Error("no files");
      env.state.replaceChunks(f.fileId, [
        ...env.state.listChunks(f.fileId).map((c) => ({
          chunkId: c.chunkId,
          fileId: f.fileId,
          projectId: id,
          relPath: f.relPath,
          startLine: c.startLine,
          endLine: c.endLine,
          kind: c.kind,
          symbols: [...c.symbols],
          document: "x",
        })),
        {
          chunkId: "slipped-in" as never,
          fileId: f.fileId,
          projectId: id,
          relPath: f.relPath,
          startLine: 900,
          endLine: 901,
          kind: "block",
          symbols: [],
          document: "late",
        },
      ]);
      return real(id);
    });
    await expect(env.lifecycle.archive(project.id, { reason: "user" })).rejects.toThrow(
      /changed during export/,
    );
    expect(record(env)).toMatchObject({ lifecycle: "awake", lifecycleOp: null });
    expect(archiveDirEntries()).toEqual([]);
  });

  it("two archives requested together run one after the other; inflight shows both (R12)", async () => {
    const env = await indexedEnv();
    const other: Project = Object.freeze({
      id: projectId("other000"),
      name: "other",
      root: join(tmp, "ws", "other"),
    });
    writeFixture(other.root, 3);
    await env.indexer.indexProject(other);

    const order: string[] = [];
    const realExport = env.state.archive.exportFileBatch.bind(env.state.archive);
    vi.spyOn(env.state.archive, "exportFileBatch").mockImplementation((id, after, limit) => {
      order.push(`export:${id}`);
      return realExport(id, after, limit);
    });
    const realCommit = env.state.commitArchive.bind(env.state);
    vi.spyOn(env.state, "commitArchive").mockImplementation((id, at, bytes) => {
      order.push(`commit:${id}`);
      realCommit(id, at, bytes);
    });

    const a = env.lifecycle.archive(project.id, { reason: "schedule" });
    const b = env.lifecycle.archive(other.id, { reason: "schedule" });
    expect(env.lifecycle.inflight().map((x) => [x.projectId, x.op])).toEqual([
      [project.id, "archiving"],
      [other.id, "archiving"],
    ]);
    // The same op again shares the first call's promise.
    expect(env.lifecycle.archive(project.id, { reason: "user" })).toBe(a);
    await Promise.all([a, b]);
    expect(order).toEqual([
      `export:${project.id}`,
      `commit:${project.id}`,
      `export:${other.id}`,
      `commit:${other.id}`,
    ]);
    expect(env.lifecycle.inflight()).toEqual([]);
  });

  it("the indexer refuses writes while archived or mid-op; the reconciler skips (R13)", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    await expect(env.indexer.indexProject(project)).rejects.toBeInstanceOf(ProjectFrozenError);
    await expect(
      env.indexer.indexFile(project, join(project.root, "src", "mod0.ts")),
    ).rejects.toBeInstanceOf(ProjectFrozenError);
    await expect(env.indexer.deleteFile(project, "src/mod0.ts")).rejects.toBeInstanceOf(
      ProjectFrozenError,
    );
    const [summary] = await env.reconciler.reconcileAll([project]);
    expect(summary).toMatchObject({ pruned: 0, reindexed: 0, skipped: 0, failed: 0 });
    expect(totalRows(rowCounts(project.id))).toBe(0);
  });
});

// ---- restore -------------------------------------------------------------

/** The code `preflight` throws, or "ok". */
function preflightCode(env: Env, id: ProjectId, verb: LifecycleVerb): string {
  try {
    env.lifecycle.preflight(id, verb);
    return "ok";
  } catch (err) {
    if (err instanceof LifecycleError) return err.code;
    throw err;
  }
}

describe("ProjectLifecycle.preflight (#596)", () => {
  it("throws what each verb would reject with, before anything changes", async () => {
    let free = 0;
    const env = await indexedEnv({ freeBytes: () => free });
    const before = rowCounts(project.id);
    expect(preflightCode(env, projectId("nope0000"), "archive")).toBe("not_found");
    expect(preflightCode(env, project.id, "archive")).toBe("insufficient_disk");
    expect(preflightCode(env, project.id, "restore")).toBe("wrong_state");
    expect(preflightCode(env, project.id, "wake")).toBe("ok");
    expect(preflightCode(env, project.id, "sleep")).toBe("ok");
    env.state.markProjectRebuildPending(project.id);
    free = Number.MAX_SAFE_INTEGER;
    expect(preflightCode(env, project.id, "archive")).toBe("busy");
    env.state.clearProjectRebuildPending(project.id);
    expect(preflightCode(env, project.id, "archive")).toBe("ok");
    // A preflight never moves anything.
    expect(rowCounts(project.id)).toEqual(before);
    expect(record(env)).toMatchObject({ lifecycle: "awake", lifecycleOp: null });
    expect(archiveDirEntries()).toEqual([]);

    await env.lifecycle.archive(project.id, { reason: "user" });
    expect(preflightCode(env, project.id, "archive")).toBe("wrong_state");
    expect(preflightCode(env, project.id, "sleep")).toBe("wrong_state");
    free = 0;
    expect(preflightCode(env, project.id, "restore")).toBe("insufficient_disk");
    // A wake of an archived project checks restore's preconditions.
    expect(preflightCode(env, project.id, "wake")).toBe("insufficient_disk");
    free = Number.MAX_SAFE_INTEGER;
    expect(preflightCode(env, project.id, "wake")).toBe("ok");
  });

  it("passes a call that would join the op in flight and refuses any other as busy", async () => {
    const env = await indexedEnv();
    const archiving = env.lifecycle.archive(project.id, { reason: "user" });
    expect(preflightCode(env, project.id, "archive")).toBe("ok");
    expect(preflightCode(env, project.id, "sleep")).toBe("busy");
    expect(preflightCode(env, project.id, "restore")).toBe("busy");
    await archiving;
    const restoring = env.lifecycle.restore(project.id, { reason: "user" });
    // wake joins an in-flight restore (#594 R16).
    expect(preflightCode(env, project.id, "wake")).toBe("ok");
    expect(preflightCode(env, project.id, "archive")).toBe("busy");
    await restoring;
  });
});

describe("ProjectLifecycle.restore (#594)", () => {
  it("restores every row and vector without embedding; FTS rows match fresh text ids (R5)", async () => {
    const env = await indexedEnv();
    const before = rowCounts(project.id);
    const vectorsBefore = await env.vectors.countProjectVectors(project.id);
    const hashesBefore = dupHashes(project.id);
    const groupsBefore = env.state.findDuplicateGroups(2, project.id);
    await env.lifecycle.archive(project.id, { reason: "user" });
    env.embedded.length = 0;
    env.watcherEvents.length = 0;

    const result = await env.lifecycle.restore(project.id, { reason: "user" });

    expect(result).toMatchObject({
      verb: "restore",
      from: "archived",
      to: "awake",
      fallback: null,
      reindexed: 0,
      warnings: [],
    });
    expect(env.embedded).toEqual([]);
    const after = rowCounts(project.id);
    expect(after).toEqual(before);
    expect(await env.vectors.countProjectVectors(project.id)).toBe(vectorsBefore);
    expect(record(env)).toMatchObject({
      lifecycle: "awake",
      lifecycleOp: null,
      archiveBytes: null,
    });
    expect(archiveDirEntries()).toEqual([]);
    expect(env.watcherEvents).toEqual([`attach:${project.id}`]);

    // Every chunk: exactly one chunk_text row and one FTS row at its id.
    withDb((db) => {
      const rows = db
        .prepare(
          `SELECT c.chunk_id,
                  (SELECT COUNT(*) FROM chunk_text t WHERE t.chunk_id = c.chunk_id) AS texts,
                  (SELECT COUNT(*) FROM chunks_fts x WHERE x.rowid = (SELECT id FROM chunk_text t WHERE t.chunk_id = c.chunk_id)) AS fts
             FROM chunks c JOIN files f ON f.file_id = c.file_id WHERE f.project_id = ?`,
        )
        .all(project.id) as Array<{ texts: number; fts: number }>;
      expect(rows.length).toBe(before.chunks);
      expect(rows.every((r) => r.texts === 1 && r.fts === 1)).toBe(true);
    });
    // Lexical search finds a restored chunk; vector-hit text comes from chunk_text.
    const lexical = env.state.searchLexical({ query: "zebra", projectId: project.id });
    expect(lexical.map((m) => m.relPath)).toContain("docs/guide.md");
    const hit = lexical.find((m) => m.relPath === "docs/guide.md");
    expect(env.state.getChunkDocuments([hit?.chunkId ?? ""]).get(hit?.chunkId ?? "")).toContain(
      "zebra quokka",
    );
    // 64-bit hashes survive exactly; duplicate groups are unchanged.
    expect(dupHashes(project.id)).toEqual(hashesBefore);
    expect(hashesBefore).toEqual(
      expect.arrayContaining([-9223372036854775807n, 9223372036854775807n, 0n]),
    );
    expect(env.state.findDuplicateGroups(2, project.id)).toEqual(groupsBefore);
  });

  it("reassigns chunk_text ids when another project took the old maximum", async () => {
    const env = await indexedEnv();
    const idsA = textIds(project.id);
    const maxA = Math.max(...idsA);
    await env.lifecycle.archive(project.id, { reason: "user" });

    // Project B now inserts text rows: SQLite hands out max(id) + 1, which
    // re-uses A's old ids once A's rows are gone.
    const b: Project = Object.freeze({
      id: projectId("bbbb0000"),
      name: "b",
      root: join(tmp, "ws", "b"),
    });
    writeFixture(b.root, 12);
    await env.indexer.indexProject(b);
    const idsB = textIds(b.id);
    expect(Math.max(...idsB)).toBeGreaterThanOrEqual(maxA);
    expect(idsB.some((id) => idsA.includes(id))).toBe(true);

    await env.lifecycle.restore(project.id, { reason: "user" });
    const idsA2 = textIds(project.id);
    expect(idsA2.length).toBe(idsA.length);
    expect(idsA2.some((id) => idsB.includes(id))).toBe(false);
    // Each project's FTS rows map to its own text.
    const zebra = env.state.searchLexical({ query: "zebra" });
    expect(new Set(zebra.map((m) => m.projectId))).toEqual(new Set([project.id, b.id]));
    for (const m of zebra) expect(m.document).toContain("zebra");
    expect(env.state.searchLexical({ query: "zebra", projectId: b.id }).length).toBe(1);
    expect(env.state.searchLexical({ query: "zebra", projectId: project.id }).length).toBe(1);
  });

  it("a chunk with no vector: content_sha '' in the payload, that file alone re-embedded", async () => {
    const env = await indexedEnv();
    const victim = env.state.getFile(project.id, "src/mod3.ts");
    if (victim === null) throw new Error("fixture");
    const [chunk] = env.state.listChunks(victim.fileId);
    expect(chunk).toBeDefined();
    // Drop the file's vectors behind the indexer's back (a crash between its steps).
    await env.vectors.deleteFileChunks(project.id, "src/mod3.ts");

    await env.lifecycle.archive(project.id, { reason: "user" });
    const manifest = readArchiveManifest(archivePathsFor(paths, project.id).archive);
    expect(manifest.filesWithoutVectors).toBe(1);
    env.embedded.length = 0;

    const result = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(result.reindexed).toBe(1);
    expect(env.state.getFile(project.id, "src/mod3.ts")?.contentSha).toBe(victim.contentSha);
    expect(await env.vectors.countProjectVectors(project.id)).toBe(rowCounts(project.id).chunks);
  });

  it("a chunk with no chunk_text row: its file restores invalidated and is re-embedded", async () => {
    const env = await indexedEnv();
    const victim = env.state.getFile(project.id, "src/mod5.ts");
    if (victim === null) throw new Error("fixture");
    withDb((db) => {
      db.prepare(
        "DELETE FROM chunks_fts WHERE rowid IN (SELECT t.id FROM chunk_text t JOIN chunks c ON c.chunk_id = t.chunk_id WHERE c.file_id = ?)",
      ).run(victim.fileId);
      db.prepare(
        "DELETE FROM chunk_text WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE file_id = ?)",
      ).run(victim.fileId);
    });
    await env.lifecycle.archive(project.id, { reason: "user" });
    env.embedded.length = 0;
    const result = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(result.reindexed).toBe(1);
    const restored = env.state.getFile(project.id, "src/mod5.ts");
    expect(restored?.contentSha).toBe(victim.contentSha);
    expect(
      env.state.getChunkDocuments(env.state.listChunks(victim.fileId).map((c) => c.chunkId)).size,
    ).toBe(env.state.listChunks(victim.fileId).length);
  });

  it("an edit made while archived is re-embedded; other files are not", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    appendFileSync(join(project.root, "src", "mod1.ts"), "\nexport const narwhal = 1;\n");
    env.embedded.length = 0;
    const result = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(result.reindexed).toBe(1);
    expect(env.embedded.some((t) => t.includes("narwhal"))).toBe(true);
    expect(env.embedded.every((t) => !t.includes("helper3("))).toBe(true);
  });

  it("an inactive project gets its rows back and no watcher or reconcile", async () => {
    const env = await indexedEnv();
    env.state.setProjectActive(project.id, false);
    await env.lifecycle.archive(project.id, { reason: "schedule" });
    const spy = vi.spyOn(env.reconciler, "reconcileAll");
    const result = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(result).toMatchObject({ to: "awake", reindexed: null });
    expect(spy).not.toHaveBeenCalled();
    expect(env.watcherEvents).toEqual([`detach:${project.id}`]);
    expect(rowCounts(project.id).files).toBe(10);
  });

  it("an in-process failure before the commit rolls back; the archive stays (R7)", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    const real = env.state.archive.importFileBatch.bind(env.state.archive);
    let calls = 0;
    vi.spyOn(env.state.archive, "importFileBatch").mockImplementation((after, limit) => {
      calls += 1;
      if (calls === 1) throw new Error("disk full");
      return real(after, limit);
    });
    await expect(env.lifecycle.restore(project.id, { reason: "user" })).rejects.toThrow(
      "disk full",
    );
    expect(record(env)).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
    expect(totalRows(rowCounts(project.id))).toBe(0);
    expect(await env.vectors.countProjectVectors(project.id)).toBe(0);
    expect(archiveDirEntries()).toEqual([`${project.id}.loctxarc`]);
    // And it works on the next try.
    await env.lifecycle.restore(project.id, { reason: "user" });
    expect(rowCounts(project.id).files).toBe(10);
  });
});

describe("failures inside cleanup never leave an op stuck", () => {
  it("a failing purge after the archive commit: archived, op cleared, warning; restore then works", async () => {
    const env = await indexedEnv();
    const real = env.vectors.deleteProjectChunks;
    vi.spyOn(env.vectors, "deleteProjectChunks").mockRejectedValueOnce(new Error("lance busy"));
    const result = await env.lifecycle.archive(project.id, { reason: "user" });
    expect(result.warnings.join(" ")).toContain("lance busy");
    expect(record(env)).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
    vi.mocked(env.vectors.deleteProjectChunks).mockImplementation(real);
    // Leftover vectors are hidden, then removed by restore's own cleanup.
    const r = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(r).toMatchObject({ fallback: null, reindexed: 0 });
    expect(await env.vectors.countProjectVectors(project.id)).toBe(rowCounts(project.id).chunks);
  });

  it("a failing restore rollback still clears the op; the next restore works", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    vi.spyOn(env.state.archive, "importFileBatch").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    // R2's cleanup passes, the rollback's own delete then fails.
    const real = env.vectors.deleteProjectChunks;
    vi.spyOn(env.vectors, "deleteProjectChunks")
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error("lance busy"));
    await expect(env.lifecycle.restore(project.id, { reason: "user" })).rejects.toThrow();
    expect(record(env)).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
    vi.mocked(env.vectors.deleteProjectChunks).mockImplementation(real);
    const r = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(r).toMatchObject({ fallback: null, reindexed: 0 });
    expect(await env.vectors.countProjectVectors(project.id)).toBe(rowCounts(project.id).chunks);
  });
});

// ---- fallbacks ------------------------------------------------------------

describe("restore fallbacks (R8)", () => {
  async function expectFallback(env: Env, reason: string): Promise<void> {
    env.embedded.length = 0;
    const result = await env.lifecycle.restore(project.id, { reason: "user" });
    expect(result).toMatchObject({ verb: "restore", to: "awake", fallback: reason });
    expect(result.warnings.join(" ")).toContain(reason);
    // Re-indexed from disk: every file embedded again.
    expect(result.reindexed).toBe(10);
    expect(env.embedded.length).toBeGreaterThan(0);
    expect(archiveDirEntries()).toEqual([]);
    const rec = record(env);
    expect(rec).toMatchObject({ lifecycle: "awake", lifecycleOp: null, archiveBytes: null });
    // The reconcile finished, so it cleared the rebuild marker it was given.
    expect(rec.rebuildPendingAt).toBeNull();
    expect(rowCounts(project.id).files).toBe(10);
  }

  it("identity: a provider of another dimension", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    kill(env);
    // The new model gets its own collection, so the vector dir is reused.
    const env2 = await openEnv({ dimension: 12 });
    let pendingDuringReconcile: string | null = null;
    const real = env2.reconciler.reconcileAll.bind(env2.reconciler);
    vi.spyOn(env2.reconciler, "reconcileAll").mockImplementation(async (ps, o) => {
      pendingDuringReconcile = env2.state.getProjectRecord(project.id)?.rebuildPendingAt ?? null;
      return real(ps, o);
    });
    await expectFallback(env2, "identity");
    expect(pendingDuringReconcile).not.toBeNull();
  });

  it("corrupt: one flipped body byte", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    const file = archivePathsFor(paths, project.id).archive;
    const fd = openSync(file, "r+");
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, 40);
    b[0] = (b[0] ?? 0) ^ 0xff;
    writeSync(fd, b, 0, 1, 40);
    closeSync(fd);
    await expectFallback(env, "corrupt");
  });

  it("format: an unknown format number", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    rewriteManifest((m) => ({ ...m, format: 2 }));
    await expectFallback(env, "format");
  });

  it("schema: written by a newer schema", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    rewriteManifest((m) => ({ ...m, schemaVersion: 999 }));
    await expectFallback(env, "schema");
  });

  it("columns: the payload lacks a NOT NULL column", async () => {
    const env = await indexedEnv();
    // Drop files.embedding_identity from the payload just before it is compressed.
    const real = env.state.archive.detachArchive.bind(env.state.archive);
    vi.spyOn(env.state.archive, "detachArchive").mockImplementationOnce(() => {
      // Same connection: the payload is attached here.
      (env.state as unknown as { db: Database.Database }).db.exec(
        "ALTER TABLE lifecycle_arc.files DROP COLUMN embedding_identity",
      );
      real();
    });
    await env.lifecycle.archive(project.id, { reason: "user" });
    await expectFallback(env, "columns");
  });

  it("missing: the archived row's file is gone", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    rmSync(archivePathsFor(paths, project.id).archive);
    await expectFallback(env, "missing");
  });
});

/** Re-write the trailer of the project's archive with an edited manifest. */
function rewriteManifest(edit: (m: Record<string, unknown>) => Record<string, unknown>): void {
  const file = archivePathsFor(paths, project.id).archive;
  const buf = readFileSync(file);
  const m = buf.readUInt32LE(buf.length - 12);
  const bodyEnd = buf.length - 12 - m;
  const manifest = JSON.parse(buf.subarray(bodyEnd, bodyEnd + m).toString("utf-8"));
  const json = Buffer.from(JSON.stringify(edit(manifest)), "utf-8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  writeFileSync(
    file,
    Buffer.concat([buf.subarray(0, bodyEnd), json, len, Buffer.from("LCTXEND1", "latin1")]),
  );
}

// ---- service integration ---------------------------------------------------

describe("lifecycle integration (#594 R16, R17)", () => {
  it("noteUse on an archived project starts a restore; wake delegates to restore", async () => {
    const env = await indexedEnv();
    await env.lifecycle.archive(project.id, { reason: "user" });
    env.lifecycle.noteUse(project.id, "search");
    expect(env.lifecycle.inflight().map((x) => x.op)).toEqual(["restoring"]);
    // A wake while that restore runs joins it.
    const joined = await env.lifecycle.wake(project.id, { reason: "user" });
    expect(joined).toMatchObject({ verb: "restore", reason: "use", to: "awake" });

    await env.lifecycle.archive(project.id, { reason: "user" });
    const woke = await env.lifecycle.wake(project.id, { reason: "user" });
    expect(woke).toMatchObject({ verb: "restore", from: "archived", to: "awake", reason: "user" });
  });

  it("archiveInfo summarises the manifest; discardArchive deletes it and un-archives", async () => {
    const env = await indexedEnv();
    expect(env.lifecycle.archiveInfo(project.id)).toBeNull();
    await env.lifecycle.archive(project.id, { reason: "user" });
    const info = env.lifecycle.archiveInfo(project.id);
    expect(info).toMatchObject({ files: 10, restorable: true });
    expect(info?.bytes).toBe(record(env).archiveBytes);
    expect(env.lifecycle.archiveInfo(project.id)).toBe(info);

    env.lifecycle.discardArchive(project.id);
    expect(archiveDirEntries()).toEqual([]);
    expect(record(env)).toMatchObject({ lifecycle: "awake", archiveBytes: null });
    expect(env.lifecycle.archiveInfo(project.id)).toBeNull();
  });

  it("discardArchive throws busy while an op runs", async () => {
    const env = await indexedEnv();
    const pending = env.lifecycle.archive(project.id, { reason: "user" });
    expect(() => env.lifecycle.discardArchive(project.id)).toThrow(LifecycleError);
    await pending;
  });
});

// ---- memory bounds and yielding (R9, R10) -----------------------------------

/** Seed `files` file rows with `chunksPer` chunks each, plus vectors, without the indexer. */
async function seedLarge(env: Env, p: Project, files: number, chunksPer: number): Promise<number> {
  env.state.upsertProjectWithActive(p, false); // inactive: restore runs no reconcile
  const identity = "fake:hash:8:1";
  const records: VectorRecord[] = [];
  for (let i = 0; i < files; i += 1) {
    const relPath = `src/f${String(i).padStart(5, "0")}.txt`;
    const fileId = fileIdFor(p, relPath) as FileId;
    const chunks = Array.from({ length: chunksPer }, (_, j) => ({
      chunkId: `${fileId}:${j}` as never,
      fileId,
      projectId: p.id,
      relPath,
      startLine: j * 10 + 1,
      endLine: j * 10 + 10,
      kind: "block",
      symbols: [] as string[],
      document: `file ${i} chunk ${j} body`,
    }));
    env.state.replaceChunks(fileId, chunks);
    env.state.upsertFile({
      fileId,
      projectId: p.id,
      relPath,
      size: 10,
      mtime: 1,
      contentSha: `sha${i}`,
      indexedAt: "2026-11-01T00:00:00.000Z",
      embeddingIdentity: identity,
      error: null,
    });
    for (const c of chunks) {
      records.push({
        chunkId: c.chunkId,
        projectId: p.id,
        fileId,
        relPath,
        language: null,
        kind: "block",
        symbols: null,
        startLine: c.startLine,
        endLine: c.endLine,
        vector: Float32Array.from({ length: 8 }, (_, k) => Math.sin(i * 31 + j(c) * 7 + k)),
      });
    }
  }
  for (let i = 0; i < records.length; i += 5000) {
    await env.vectors.insertVectorRecords(records.slice(i, i + 5000));
  }
  return records.length;
}

function j(c: { startLine: number }): number {
  return (c.startLine - 1) / 10;
}

describe("batch bounds (R9, R10)", () => {
  it("never holds more than one vector batch; yields between 500-file batches; no hidden limit", async () => {
    const env = await openEnv();
    const p: Project = Object.freeze({
      id: projectId("large000"),
      name: "large",
      root: "/w/large",
    });
    const total = await seedLarge(env, p, 1100, 2); // 2200 vectors > 2 × 1024
    expect(await env.vectors.countProjectVectors(p.id)).toBe(total);
    const before = withDb((db) =>
      db
        .prepare(
          "SELECT c.chunk_id FROM chunks c JOIN files f ON f.file_id = c.file_id WHERE f.project_id = ? ORDER BY c.chunk_id",
        )
        .all(p.id),
    );

    const events: string[] = [];
    let ticking = true;
    const tick = (): void => {
      if (!ticking) return;
      events.push("tick");
      setImmediate(tick);
    };
    setImmediate(tick);

    const exportSizes: number[] = [];
    const importSizes: number[] = [];
    const a = env.state.archive;
    const wrap = <K extends "exportFileBatch" | "importFileBatch">(name: K) => {
      const real = (a[name] as (...args: never[]) => unknown).bind(a);
      vi.spyOn(a, name).mockImplementation(((...args: never[]) => {
        events.push(name);
        return real(...args);
      }) as never);
    };
    wrap("exportFileBatch");
    wrap("importFileBatch");
    const realArchived = a.insertArchivedVectors.bind(a);
    vi.spyOn(a, "insertArchivedVectors").mockImplementation((rows) => {
      exportSizes.push(rows.length);
      realArchived(rows);
    });
    const realInsert = env.vectors.insertVectorRecords;
    vi.spyOn(env.vectors, "insertVectorRecords").mockImplementation(async (rows) => {
      importSizes.push(rows.length);
      await realInsert(rows);
    });

    await env.lifecycle.archive(p.id, { reason: "user" });
    expect(readArchiveManifest(archivePathsFor(paths, p.id).archive).counts.vectors).toBe(total);
    await env.lifecycle.restore(p.id, { reason: "user" });
    ticking = false;

    expect(Math.max(...exportSizes)).toBeLessThanOrEqual(1024);
    expect(exportSizes.reduce((s, n) => s + n, 0)).toBe(total);
    expect(Math.max(...importSizes)).toBeLessThanOrEqual(1000);
    expect(importSizes.reduce((s, n) => s + n, 0)).toBe(total);
    expect(await env.vectors.countProjectVectors(p.id)).toBe(total);

    // 1100 files → three batches each way, the event loop ran between them.
    const batches = events.filter((e) => e !== "tick");
    expect(batches).toEqual([
      "exportFileBatch",
      "exportFileBatch",
      "exportFileBatch",
      "importFileBatch",
      "importFileBatch",
      "importFileBatch",
    ]);
    const positions = events.flatMap((e, i) => (e === "tick" ? [] : [i]));
    for (let k = 1; k < positions.length; k += 1) {
      const between = events.slice((positions[k - 1] ?? 0) + 1, positions[k]);
      expect(between).toContain("tick");
    }
    const after = withDb((db) =>
      db
        .prepare(
          "SELECT c.chunk_id FROM chunks c JOIN files f ON f.file_id = c.file_id WHERE f.project_id = ? ORDER BY c.chunk_id",
        )
        .all(p.id),
    );
    expect(after).toEqual(before);
  }, 60_000);
});

// ---- kill tests -----------------------------------------------------------

describe("crash during archive, then recover() on a fresh service (R3, R4, R18)", () => {
  for (const step of ["A1", "A2", "A3", "A4", "A5"]) {
    it(`crash after ${step}: previous state, rows and vectors intact, no archive files`, async () => {
      const env = await indexedEnv({ crashAfter: { verb: "archive", step } });
      env.state.setProjectLifecycle(project.id, "sleeping", new Date());
      const before = rowCounts(project.id);
      const ids = textIds(project.id);
      const vectorsBefore = await env.vectors.countProjectVectors(project.id);

      await expect(env.lifecycle.archive(project.id, { reason: "user" })).rejects.toBeInstanceOf(
        SimulatedCrash,
      );
      expect(record(env).lifecycleOp).toBe("archiving");
      kill(env);

      const env2 = await openEnv();
      await env2.lifecycle.recover();
      expect(record(env2)).toMatchObject({
        lifecycle: "sleeping",
        lifecycleOp: null,
        archiveBytes: null,
      });
      expect(rowCounts(project.id)).toEqual(before);
      expect(ftsAndTextRows(ids)).toEqual({ fts: ids.length, text: ids.length });
      expect(await env2.vectors.countProjectVectors(project.id)).toBe(vectorsBefore);
      expect(archiveDirEntries()).toEqual([]);
      // Boot attaches watchers itself; recovery does not.
      expect(env2.watcherEvents).toEqual([]);
      // And the project archives cleanly afterwards.
      await env2.lifecycle.archive(project.id, { reason: "user" });
      expect(record(env2).lifecycle).toBe("archived");
    });
  }

  for (const step of ["A6", "A7", "A8"]) {
    it(`crash after ${step}: archived, op cleared, zero rows and vectors, archive present`, async () => {
      const env = await indexedEnv({ crashAfter: { verb: "archive", step } });
      const ids = textIds(project.id);
      await expect(env.lifecycle.archive(project.id, { reason: "user" })).rejects.toBeInstanceOf(
        SimulatedCrash,
      );
      expect(record(env)).toMatchObject({ lifecycle: "archived", lifecycleOp: "archiving" });
      kill(env);

      const env2 = await openEnv();
      await env2.lifecycle.recover();
      expect(record(env2)).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
      expect(totalRows(rowCounts(project.id))).toBe(0);
      expect(ftsAndTextRows(ids)).toEqual({ fts: 0, text: 0 });
      expect(await env2.vectors.countProjectVectors(project.id)).toBe(0);
      expect(archiveDirEntries()).toEqual([`${project.id}.loctxarc`]);
      // The archive is whole: a restore brings everything back without embedding.
      env2.embedded.length = 0;
      const r = await env2.lifecycle.restore(project.id, { reason: "user" });
      expect(r).toMatchObject({ fallback: null, reindexed: 0 });
      expect(env2.embedded).toEqual([]);
    });
  }

  it("leftover vectors of an archived project (a write past the guard) are deleted at boot", async () => {
    const env = await indexedEnv();
    const sample = await collect(env.vectors.scanProjectVectors(project.id));
    await env.lifecycle.archive(project.id, { reason: "user" });
    await env.vectors.insertVectorRecords(sample.slice(0, 3));
    kill(env);
    const env2 = await openEnv();
    expect(await env2.vectors.countProjectVectors(project.id)).toBe(3);
    await env2.lifecycle.recover();
    expect(await env2.vectors.countProjectVectors(project.id)).toBe(0);
  });

  it("stray temp files and orphan archives are swept", async () => {
    const env = await indexedEnv();
    mkdirSync(paths.archiveDir, { recursive: true });
    writeFileSync(join(paths.archiveDir, "ffff0000.loctxarc"), "orphan");
    writeFileSync(join(paths.archiveDir, "ffff0000.loctxarc.tmp"), "tmp");
    writeFileSync(join(paths.archiveDir, `${project.id}.payload.sqlite3.tmp`), "tmp");
    writeFileSync(join(paths.archiveDir, `${project.id}.loctxarc`), "not archived");
    await env.lifecycle.recover();
    expect(archiveDirEntries()).toEqual([]);
  });
});

async function collect(it: AsyncIterable<ReadonlyArray<VectorRecord>>): Promise<VectorRecord[]> {
  const out: VectorRecord[] = [];
  for await (const rows of it) out.push(...rows);
  return out;
}

describe("crash during restore, then recover() on a fresh service (R7, R18)", () => {
  for (const step of ["R1", "R2", "R3", "R4", "R5", "R6"]) {
    it(`crash after ${step}: archived, zero rows and vectors, archive intact; restore then works`, async () => {
      const env = await indexedEnv({ crashAfter: { verb: "restore", step } });
      const before = rowCounts(project.id);
      await env.lifecycle.archive(project.id, { reason: "user" });
      const archive = archivePathsFor(paths, project.id).archive;
      const bytes = readFileSync(archive);

      await expect(env.lifecycle.restore(project.id, { reason: "user" })).rejects.toBeInstanceOf(
        SimulatedCrash,
      );
      expect(record(env)).toMatchObject({ lifecycle: "archived", lifecycleOp: "restoring" });
      kill(env);

      const env2 = await openEnv();
      await env2.lifecycle.recover();
      expect(record(env2)).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
      expect(totalRows(rowCounts(project.id))).toBe(0);
      expect(await env2.vectors.countProjectVectors(project.id)).toBe(0);
      expect(archiveDirEntries()).toEqual([`${project.id}.loctxarc`]);
      expect(readFileSync(archive).equals(bytes)).toBe(true);

      env2.embedded.length = 0;
      const r = await env2.lifecycle.restore(project.id, { reason: "user" });
      expect(r).toMatchObject({ fallback: null, reindexed: 0 });
      expect(env2.embedded).toEqual([]);
      expect(rowCounts(project.id)).toEqual(before);
    });
  }

  for (const step of ["R7", "R8"]) {
    it(`crash after ${step}: awake with every row, archive deleted by the sweep`, async () => {
      const env = await indexedEnv({ crashAfter: { verb: "restore", step } });
      const before = rowCounts(project.id);
      const vectorsBefore = await env.vectors.countProjectVectors(project.id);
      await env.lifecycle.archive(project.id, { reason: "user" });
      await expect(env.lifecycle.restore(project.id, { reason: "user" })).rejects.toBeInstanceOf(
        SimulatedCrash,
      );
      kill(env);

      const env2 = await openEnv();
      await env2.lifecycle.recover();
      expect(record(env2)).toMatchObject({
        lifecycle: "awake",
        lifecycleOp: null,
        archiveBytes: null,
      });
      expect(rowCounts(project.id)).toEqual(before);
      expect(await env2.vectors.countProjectVectors(project.id)).toBe(vectorsBefore);
      expect(archiveDirEntries()).toEqual([]);
    });
  }
});
