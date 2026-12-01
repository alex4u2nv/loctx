/**
 * Archive → restore on a real runtime (#594 R6): real StateStore,
 * LanceDB store, searcher and reconciler, the fake embedding provider.
 * The same queries return the same results after a round trip, with zero
 * embed calls and zero files re-indexed; edits, additions and deletions
 * made while archived are the only work the restore reconcile does.
 *
 * Scores: vector-mode and hybrid results match exactly, fused scores
 * included (#610 R9). Under #587's contentless-delete FTS5 table they
 * could not: a DELETE never took the row's tokens out of the averages
 * record, so the round trip shifted every BM25 value. The external-content
 * table with the FTS5 'delete' command keeps those statistics exact.
 */

import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntime, type Runtime } from "../../src/container.js";
import { archivePathsFor } from "../../src/lifecycle/archive.js";
import {
  MISSING_ROOT_WARNING,
  OUTSIDE_ROOTS_WARNING,
  ProjectLifecycle,
} from "../../src/lifecycle/service.js";
import { NO_WATCHERS } from "../../src/lifecycle/types.js";
import type { Project } from "../../src/models.js";
import { type SearchResponse, WorkspaceSearcher } from "../../src/retrieval/searcher.js";
import { makeTestConfig } from "../helpers/config.js";
import { auditFtsIntegrity, ftsStats } from "../helpers/fts.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

// #610 R5: FTS integrity check after every chunks_fts write in this file.
let stopFtsAudit: () => void;
beforeAll(async () => {
  stopFtsAudit = await auditFtsIntegrity();
});
afterAll(() => stopFtsAudit());

let tmp: string;
let runtime: Runtime;
let project: Project;
let lifecycle: ProjectLifecycle;
let embedded: string[];
const saved: Record<string, string | undefined> = {};

const TOPICS = [
  "parser",
  "lexer",
  "tokenizer",
  "scheduler",
  "allocator",
  "renderer",
  "router",
  "cache",
  "logger",
  "metrics",
  "config",
  "session",
];

/** Thirty-odd files: TS modules that import each other, plus linked docs. */
function writeFixture(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  TOPICS.forEach((topic, i) => {
    const next = TOPICS[(i + 1) % TOPICS.length];
    writeFileSync(
      join(root, "src", `${topic}.ts`),
      [
        `import { ${next}Run } from "./${next}";`,
        "",
        `/** The ${topic} stage: turns input into ${topic} output. */`,
        `export function ${topic}Run(input: string): string {`,
        `  const trimmed = input.trim();`,
        `  return ${next}Run(trimmed) + "-${topic}";`,
        "}",
        "",
        `export class ${topic[0]?.toUpperCase()}${topic.slice(1)}Engine {`,
        `  run(input: string): string { return ${topic}Run(input); }`,
        `  describe(): string { return "${topic} engine with retries and backoff"; }`,
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", `${topic}.test.ts`),
      `import { ${topic}Run } from "./${topic}";\n\ntest("${topic}", () => { expect(${topic}Run("x")).toContain("${topic}"); });\n`,
    );
  });
  TOPICS.slice(0, 8).forEach((topic, i) => {
    const next = TOPICS[(i + 1) % 8];
    writeFileSync(
      join(root, "docs", `${topic}.md`),
      `# ${topic}\n\nHow the ${topic} works. See [${next}](./${next}.md).\n\n## Tuning\n\nThe ${topic} retries with exponential backoff.\n`,
    );
  });
}

const QUERIES = [
  "parser stage input output",
  "exponential backoff retries",
  "scheduler engine",
  "how the cache works",
];

const rawState = (): Database.Database =>
  (runtime.state as unknown as { db: Database.Database })["db"];

async function runQueries(searcher = runtime.searcher): Promise<SearchResponse[]> {
  const out: SearchResponse[] = [];
  for (const query of QUERIES) {
    out.push(await searcher.search({ query, limit: 10 }));
    out.push(await searcher.search({ query, limit: 10, path: project.root }));
  }
  return out;
}

beforeEach(async () => {
  tmp = mkTmpDir("loctx-archive-e2e-");
  for (const key of ["LOCTX_DATA_DIR", "LOCTX_CONFIG_DIR"]) saved[key] = process.env[key];
  process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
  writeFixture(join(tmp, "ws", "demo"));
  runtime = await buildRuntime(makeTestConfig(join(tmp, "ws"), join(tmp, "data")));
  const [found] = runtime.discovery.discoverProjects();
  if (found === undefined) throw new Error("fixture project not discovered");
  project = found;
  await runtime.indexer.indexProject(project);
  embedded = [];
  const real = runtime.embeddings.embedDocuments.bind(runtime.embeddings);
  vi.spyOn(runtime.embeddings, "embedDocuments").mockImplementation(async (texts) => {
    embedded.push(...texts);
    return real(texts);
  });
  lifecycle = new ProjectLifecycle({
    state: runtime.state,
    vectors: runtime.vectors,
    reconciler: runtime.reconciler,
    identity: runtime.embeddings.identity,
    paths: runtime.config.paths,
    watchers: NO_WATCHERS,
    backfillAnalyzers: runtime.backfillAnalyzers,
    log: () => undefined,
  });
});

afterEach(async () => {
  await runtime.close();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmTmpDir(tmp);
});

describe("archive → restore round trip on a real runtime (#594 R6)", () => {
  it("returns identical results for the same queries; zero embeds; zero files re-indexed", async () => {
    expect(runtime.state.listFiles(project.id).length).toBe(32);
    const vectorOnly = new WorkspaceSearcher(
      runtime.vectors,
      runtime.embeddings,
      runtime.discovery,
      runtime.state,
      { mode: "vector", rrfK: 60 },
    );
    const before = await runQueries();
    const vectorBefore = await runQueries(vectorOnly);
    const statsBefore = ftsStats(rawState());
    for (const r of [...before, ...vectorBefore]) expect(r.results.length).toBeGreaterThan(0);

    await lifecycle.archive(project.id, { reason: "user" });
    // While archived: no results from the project, one archived notice.
    const hidden = await runtime.searcher.search({ query: QUERIES[0] ?? "" });
    expect(hidden.results).toEqual([]);
    expect(hidden.lifecycle).toMatchObject([
      { projectId: project.id, state: "archived", scoped: false },
    ]);

    const result = await lifecycle.restore(project.id, { reason: "user" });
    expect(result).toMatchObject({ fallback: null, reindexed: 0 });
    expect(embedded).toEqual([]);

    const after = await runQueries();
    const vectorAfter = await runQueries(vectorOnly);
    // Vector mode: ids, order and scores, exactly.
    expect(vectorAfter.map((r) => r.results)).toEqual(vectorBefore.map((r) => r.results));
    // FTS row count and token totals are exactly what they were (#610 R1).
    expect(ftsStats(rawState())).toEqual(statsBefore);
    // Hybrid: everything, the fused score included (#610 R9).
    expect(runtime.config.retrieval.mode).toBe("hybrid");
    expect(after.map((r) => r.results)).toEqual(before.map((r) => r.results));
    expect(after.some((r) => r.results.some((x) => x.sources.includes("lexical")))).toBe(true);
    expect(after.every((r) => r.lifecycle.length === 0)).toBe(true);
  }, 60_000);

  it("re-embeds only files edited or added while archived; prunes deleted ones", async () => {
    await lifecycle.archive(project.id, { reason: "user" });
    appendFileSync(join(project.root, "src", "router.ts"), "\nexport const zebraquokka = 1;\n");
    writeFileSync(
      join(project.root, "src", "narwhal.ts"),
      "export function narwhalpangolin(): number { return 7; }\n",
    );
    rmSync(join(project.root, "docs", "cache.md"));

    const result = await lifecycle.restore(project.id, { reason: "user" });

    expect(result).toMatchObject({ fallback: null, reindexed: 2 });
    expect(embedded.length).toBeGreaterThan(0);
    expect(
      embedded.every(
        (t) => t.includes("zebraquokka") || t.includes("narwhalpangolin") || t.includes("router"),
      ),
    ).toBe(true);
    expect(runtime.state.getFile(project.id, "docs/cache.md")).toBeNull();
    expect(runtime.state.listFiles(project.id).length).toBe(32);
    for (const [query, file] of [
      ["zebraquokka", "src/router.ts"],
      ["narwhalpangolin", "src/narwhal.ts"],
    ] as const) {
      const r = await runtime.searcher.search({ query, path: project.root });
      expect(r.results.map((x) => x.relPath)).toContain(file);
    }
    const gone = await runtime.searcher.search({
      query: "how the cache works",
      path: project.root,
    });
    expect(gone.results.map((x) => x.relPath)).not.toContain("docs/cache.md");
  }, 60_000);
});

describe("archive → restore with the project folder missing (#616 R6)", () => {
  const counts = async () => {
    const rows = runtime.state.countProjectRows(project.id);
    const enrichments = (
      rawState()
        .prepare(
          "SELECT COUNT(*) AS n FROM file_enrichments e JOIN files f USING (file_id) WHERE f.project_id = ?",
        )
        .get(project.id) as { n: number }
    ).n;
    return {
      files: rows.files,
      chunks: rows.chunks,
      enrichments,
      vectors: await runtime.vectors.countProjectVectors(project.id),
    };
  };

  it("keeps every file, chunk, enrichment and vector; no reconcile, no re-embed, same hits", async () => {
    // Two enrichment rows to carry through the round trip.
    const [a, b] = runtime.state.listFiles(project.id);
    if (a === undefined || b === undefined) throw new Error("fixture has no files");
    for (const [f, status] of [
      [a, "complete"],
      [b, "failed"],
    ] as const) {
      runtime.state.upsertFileEnrichment({
        fileId: f.fileId,
        analyzer: "lizard",
        analyzerVersion: 1,
        contentSha: f.contentSha,
        status,
      });
    }
    const before = await counts();
    expect(before).toMatchObject({ files: 32, enrichments: 2 });
    expect(before.chunks).toBeGreaterThan(0);
    const hitsBefore = await runQueries();

    rmSync(project.root, { recursive: true, force: true });
    const reconcile = vi.spyOn(runtime.reconciler, "reconcileAll");
    const backfill = vi.fn(runtime.backfillAnalyzers);
    const logs: string[] = [];
    const missingAware = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      identity: runtime.embeddings.identity,
      paths: runtime.config.paths,
      watchers: NO_WATCHERS,
      backfillAnalyzers: backfill,
      log: (line) => logs.push(line),
    });

    const archived = await missingAware.archive(project.id, { reason: "user" });
    expect(archived).toMatchObject({ from: "awake", to: "archived" });
    expect(await counts()).toEqual({ files: 0, chunks: 0, enrichments: 0, vectors: 0 });

    const restored = await missingAware.restore(project.id, { reason: "user" });
    expect(restored).toMatchObject({ to: "awake", fallback: null, reindexed: null });
    expect(restored.warnings).toEqual([MISSING_ROOT_WARNING]);
    expect(reconcile).not.toHaveBeenCalled();
    expect(backfill).not.toHaveBeenCalled();
    expect(embedded).toEqual([]);
    expect(await counts()).toEqual(before);
    // Scoped and unscoped queries still find the same hits from the index alone.
    expect((await runQueries()).map((r) => r.results)).toEqual(hitsBefore.map((r) => r.results));
    // One line per transition, with name, states and duration.
    expect(logs.filter((l) => l.startsWith("[loctx lifecycle] "))).toEqual([
      expect.stringMatching(
        /^\[loctx lifecycle\] archive demo: awake → archived, \d+\.\d MB archive in \d+\.\ds \(user\)$/,
      ),
      expect.stringMatching(
        /^\[loctx lifecycle\] restore demo: archived → awake in \d+\.\ds \(user\)$/,
      ),
    ]);
  }, 60_000);

  it("a sleeping project with its folder gone wakes without reconcile, watcher or backfill", async () => {
    runtime.state.setProjectLifecycle(project.id, "sleeping", new Date());
    rmSync(project.root, { recursive: true, force: true });
    const reconcile = vi.spyOn(runtime.reconciler, "reconcileAll");
    const attach = vi.fn(async () => undefined);
    const backfill = vi.fn(runtime.backfillAnalyzers);
    const svc = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      identity: runtime.embeddings.identity,
      paths: runtime.config.paths,
      watchers: { attach, detach: async () => undefined },
      backfillAnalyzers: backfill,
      log: () => undefined,
    });
    const before = await counts();
    const woke = await svc.wake(project.id, { reason: "user" });
    expect(woke).toMatchObject({ from: "sleeping", to: "awake", reindexed: null });
    expect(woke.warnings).toEqual([MISSING_ROOT_WARNING]);
    expect(reconcile).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    expect(backfill).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
  }, 60_000);

  it("an unusable archive is kept, not discarded, when there is no folder to re-index from", async () => {
    await lifecycle.archive(project.id, { reason: "user" });
    rmSync(project.root, { recursive: true, force: true });
    const svc = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      // Another model: restore would fall back to a re-index from disk.
      identity: { ...runtime.embeddings.identity, model: "another-model" },
      paths: runtime.config.paths,
      watchers: NO_WATCHERS,
      backfillAnalyzers: runtime.backfillAnalyzers,
      log: () => undefined,
    });
    await expect(svc.restore(project.id, { reason: "user" })).rejects.toMatchObject({
      code: "wrong_state",
    });
    const rec = runtime.state.getProjectRecord(project.id);
    expect(rec).toMatchObject({ lifecycle: "archived", lifecycleOp: null });
    expect(existsSync(archivePathsFor(runtime.config.paths, project.id).archive)).toBe(true);
    // With the original identity it still restores in full.
    const restored = await lifecycle.restore(project.id, { reason: "user" });
    expect(restored.fallback).toBeNull();
    expect(runtime.state.countProjectRows(project.id).files).toBe(32);
  }, 60_000);

  it("archive file and folder both gone: restore ends awake and empty, no pending rebuild, says so", async () => {
    await lifecycle.archive(project.id, { reason: "user" });
    rmSync(project.root, { recursive: true, force: true });
    rmSync(archivePathsFor(runtime.config.paths, project.id).archive, { force: true });
    const reconcile = vi.spyOn(runtime.reconciler, "reconcileAll");

    const restored = await lifecycle.restore(project.id, { reason: "user" });
    expect(restored).toMatchObject({ to: "awake", fallback: "missing", reindexed: null });
    expect(restored.warnings[0]).toMatch(
      /^nothing was recoverable: .* purge it to remove the record$/,
    );
    expect(reconcile).not.toHaveBeenCalled();
    expect(runtime.state.getProjectRecord(project.id)).toMatchObject({
      lifecycle: "awake",
      lifecycleOp: null,
      rebuildPendingAt: null,
      archiveBytes: null,
    });
    expect(await counts()).toEqual({ files: 0, chunks: 0, enrichments: 0, vectors: 0 });
  }, 60_000);
});

describe("purge and reclaim requests (#616)", () => {
  it("archive records folder-missing when the root is gone and asks for a reclaim; purge removes everything", async () => {
    const freed: string[] = [];
    const logs: string[] = [];
    const svc = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      identity: runtime.embeddings.identity,
      paths: runtime.config.paths,
      watchers: NO_WATCHERS,
      backfillAnalyzers: runtime.backfillAnalyzers,
      onDataFreed: (what) => freed.push(what),
      log: (line) => logs.push(line),
    });
    rmSync(project.root, { recursive: true, force: true });
    await svc.archive(project.id, { reason: "folder-missing", note: "folder missing 1h 0m" });
    expect(runtime.state.getProjectRecord(project.id)).toMatchObject({
      lifecycle: "archived",
      archiveReason: "folder-missing",
    });
    const archive = archivePathsFor(runtime.config.paths, project.id).archive;
    expect(existsSync(archive)).toBe(true);
    expect(logs.at(-1)).toMatch(
      /^\[loctx lifecycle\] archive demo: awake → archived, \d+\.\d MB archive in \d+\.\ds \(folder-missing, folder missing 1h 0m\)$/,
    );

    const out = await svc.purge(project.id, {
      reason: "folder-missing",
      note: "folder missing 30d 0h",
    });
    expect(out).toMatchObject({ projectName: "demo", files: 0, chunks: 0 });
    expect(out.archiveBytes).toBeGreaterThan(0);
    expect(runtime.state.getProjectRecord(project.id)).toBeNull();
    expect(existsSync(archive)).toBe(false);
    expect(await runtime.vectors.countProjectVectors(project.id)).toBe(0);
    expect(freed).toEqual(["archive", "purge"]);
    expect(logs.at(-1)).toMatch(
      /^\[loctx lifecycle\] purge demo: removed 0 files, 0 chunks, \d+\.\d MB archive in \d+\.\ds \(folder-missing, folder missing 30d 0h\)$/,
    );
    await expect(svc.purge(project.id, { reason: "user" })).rejects.toMatchObject({
      code: "not_found",
    });
  }, 60_000);

  it("purge of a live project drops its rows and vectors; a concurrent op is refused as busy", async () => {
    const svc = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      identity: runtime.embeddings.identity,
      paths: runtime.config.paths,
      watchers: NO_WATCHERS,
      backfillAnalyzers: runtime.backfillAnalyzers,
      log: () => undefined,
    });
    const purging = svc.purge(project.id, { reason: "user" });
    await expect(svc.archive(project.id, { reason: "user" })).rejects.toMatchObject({
      code: "busy",
    });
    expect(() => svc.preflightPurge(project.id)).toThrow(/purge already in flight/);
    const out = await purging;
    expect(out.files).toBe(32);
    expect(out.archiveBytes).toBeNull();
    expect(runtime.state.countProjectRows(project.id)).toEqual({ files: 0, chunks: 0 });
    expect(await runtime.vectors.countProjectVectors(project.id)).toBe(0);
  }, 60_000);
});

describe("wake and restore of a project outside workspace_roots (#616)", () => {
  it("skip the watcher, reconcile and backfill when discovery no longer finds the project", async () => {
    const reconcile = vi.spyOn(runtime.reconciler, "reconcileAll");
    const attach = vi.fn(async () => undefined);
    const backfill = vi.fn(runtime.backfillAnalyzers);
    const svc = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      identity: runtime.embeddings.identity,
      paths: runtime.config.paths,
      watchers: { attach, detach: async () => undefined },
      backfillAnalyzers: backfill,
      isDiscovered: () => false,
      log: () => undefined,
    });
    await svc.sleep(project.id, { reason: "user" });
    const woke = await svc.wake(project.id, { reason: "user" });
    expect(woke).toMatchObject({ to: "awake", reindexed: null });
    expect(woke.warnings).toEqual([OUTSIDE_ROOTS_WARNING]);

    await svc.archive(project.id, { reason: "user" });
    const restored = await svc.restore(project.id, { reason: "user" });
    expect(restored).toMatchObject({ to: "awake", fallback: null, reindexed: null });
    expect(restored.warnings).toEqual([OUTSIDE_ROOTS_WARNING]);
    expect(runtime.state.countProjectRows(project.id).files).toBe(32);

    expect(reconcile).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    expect(backfill).not.toHaveBeenCalled();
  }, 60_000);
});
