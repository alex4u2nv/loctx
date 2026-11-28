/**
 * BM25 statistics stay exact across re-indexes (#610).
 *
 * #587's contentless-delete chunks_fts never decremented its row count or
 * token totals on delete, so every re-indexed chunk inflated the numbers
 * bm25() uses and lexical ranking drifted with edit history. Each test
 * here churns a store through a write path, then asserts that BM25 ranks,
 * result order and the FTS statistics equal those of a store built fresh
 * over the same chunks, and that the FTS integrity check passes after
 * every mutation.
 */

import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FileId, type ProjectId, projectId, fileId as toFileId } from "../../src/models.js";
import { type ChunkInsert, StateStore } from "../../src/storage/state.js";
import { checkFtsIntegrity, ftsStats } from "../helpers/fts.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
const open: StateStore[] = [];
beforeEach(() => {
  tmp = mkTmpDir("loctx-fts-stats-");
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmTmpDir(tmp);
});

type Raw = Database.Database;
const rawOf = (store: StateStore): Raw => (store as unknown as { db: Raw })["db"];

const P1 = projectId("p1");
const P2 = projectId("p2");

// Skewed vocabulary so terms differ in IDF and documents in length.
const WORDS =
  "parser lexer token stream buffer cache router session config metrics logger retry backoff queue worker".split(
    " ",
  );

interface FixtureFile {
  readonly project: ProjectId;
  readonly relPath: string;
  readonly chunks: ReadonlyArray<ChunkInsert>;
}

function fixture(): FixtureFile[] {
  let seed = 11;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (): string =>
    WORDS[Math.min(WORDS.length - 1, Math.floor(-Math.log(1 - rnd()) * 4))] ?? "parser";
  const files: FixtureFile[] = [];
  for (let f = 0; f < 12; f++) {
    const project = f < 9 ? P1 : P2;
    const relPath = `src/mod${f}.ts`;
    const fid = toFileId(`${project}:${relPath}`) as FileId;
    const n = 2 + (f % 4);
    const chunks = Array.from({ length: n }, (_, c): ChunkInsert => {
      const words = Array.from({ length: 8 + Math.floor(rnd() * 40) }, pick);
      return {
        chunkId: `${project}-${f}-${c}`,
        fileId: fid,
        projectId: project,
        relPath,
        startLine: c * 10 + 1,
        endLine: c * 10 + 9,
        kind: "function",
        // Every third chunk has no symbols: chunks.symbols NULL, FTS ''.
        symbols: c % 3 === 0 ? [] : [`${pick()}Run`, `${pick()}Engine`],
        document: `${words.join(" ")} unique${f}x${c}`,
      };
    });
    files.push({ project, relPath, chunks });
  }
  return files;
}

const FILES = fixture();

function newStore(name: string): StateStore {
  const store = new StateStore(join(tmp, `${name}.db`));
  open.push(store);
  store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
  store.upsertProject({ id: P2, name: "p2", root: join(tmp, "p2") });
  return store;
}

function writeFile(store: StateStore, file: FixtureFile): void {
  const fid = file.chunks[0]?.fileId ?? (toFileId(`${file.project}:${file.relPath}`) as FileId);
  store.upsertFile({
    fileId: fid,
    projectId: file.project,
    relPath: file.relPath,
    size: 1,
    mtime: 1,
    contentSha: `sha-${file.relPath}`,
    indexedAt: "2026-01-01T00:00:00.000Z",
    embeddingIdentity: "fake|hash|d=16|n=1",
    error: null,
  });
  store.replaceChunks(fid, file.chunks);
  checkFtsIntegrity(rawOf(store));
}

/** A store written once, in `order`: the reference every churned store must equal. */
function fresh(name: string, order: ReadonlyArray<FixtureFile>): StateStore {
  const store = newStore(name);
  for (const f of order) writeFile(store, f);
  return store;
}

const QUERIES = [
  "parser",
  "cache OR router",
  "retry backoff",
  "worker OR queue OR metrics",
  "parserRun OR cacheEngine",
  "token NOT lexer",
];

/** Every observable of lexical ranking: rows, order, exact BM25 ranks, statistics. */
function snapshot(store: StateStore): unknown {
  const scopes = QUERIES.flatMap((query) => [
    store.searchLexical({ query, limit: 500 }),
    store.searchLexical({ query, projectId: P1, limit: 500 }),
    store.searchLexical({ query, projectId: P1, relPathPrefix: "src/", limit: 500 }),
  ]);
  return { scopes, stats: ftsStats(rawOf(store)) };
}

describe("chunks_fts statistics after churn equal a fresh index (#610)", () => {
  it("re-indexing every file ten times leaves scores, order and statistics unchanged", () => {
    const reference = fresh("fresh", FILES);
    const churned = fresh("churned", FILES);
    const expected = snapshot(reference);
    // Sanity: the fixture produces ranked hits in every scope.
    expect(ftsStats(rawOf(reference))[0]).toBe(FILES.reduce((n, f) => n + f.chunks.length, 0));
    for (let pass = 0; pass < 10; pass++) for (const f of FILES) writeFile(churned, f);
    expect(snapshot(churned)).toEqual(expected);
  });

  it("deleteFile then re-add equals a fresh index built in the same order", () => {
    const churned = fresh("churned", FILES);
    const target = FILES[3];
    if (target === undefined) throw new Error("fixture too small");
    churned.deleteFile(target.project, target.relPath);
    checkFtsIntegrity(rawOf(churned));
    writeFile(churned, target);
    const order = [...FILES.filter((f) => f !== target), target];
    expect(snapshot(churned)).toEqual(snapshot(fresh("fresh", order)));
  });

  it("purgeProjectContents then re-index equals a fresh index", () => {
    const churned = fresh("churned", FILES);
    churned.purgeProjectContents(P1);
    checkFtsIntegrity(rawOf(churned));
    const p1 = FILES.filter((f) => f.project === P1);
    for (const f of p1) writeFile(churned, f);
    const order = [...FILES.filter((f) => f.project !== P1), ...p1];
    expect(snapshot(churned)).toEqual(snapshot(fresh("fresh", order)));
  });

  it("deleteProject leaves the other project's statistics exactly as if it never existed", () => {
    const churned = fresh("churned", FILES);
    churned.deleteProject(P1);
    checkFtsIntegrity(rawOf(churned));
    expect(snapshot(churned)).toEqual(
      snapshot(
        fresh(
          "fresh",
          FILES.filter((f) => f.project === P2),
        ),
      ),
    );
  });

  it("maintain() runs FTS 'optimize' once per pass; ranks and statistics are unchanged", () => {
    const reference = fresh("fresh", FILES);
    const churned = fresh("churned", FILES);
    for (let pass = 0; pass < 3; pass++) for (const f of FILES) writeFile(churned, f);
    const db = rawOf(churned);
    const dataRows = (): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM chunks_fts_data").get() as { n: number }).n;
    const before = dataRows();
    const write = vi.spyOn(churned as unknown as { write: (name: string) => unknown }, "write");
    churned.maintain();
    expect(write.mock.calls.filter(([name]) => name === "fts_optimize")).toHaveLength(1);
    write.mockRestore();
    // One merged segment replaces the per-write segments and delete markers.
    expect(dataRows()).toBeLessThan(before);
    checkFtsIntegrity(db);
    expect(snapshot(churned)).toEqual(snapshot(reference));
  });
  // The delete statements' query plans (R4) are pinned in
  // state-text-store.test.ts against the SQL the store actually runs.
});
