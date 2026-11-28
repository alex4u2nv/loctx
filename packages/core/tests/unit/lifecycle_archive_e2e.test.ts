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

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntime, type Runtime } from "../../src/container.js";
import { ProjectLifecycle } from "../../src/lifecycle/service.js";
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
