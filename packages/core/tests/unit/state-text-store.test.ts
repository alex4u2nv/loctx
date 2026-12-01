/**
 * Single text store (#587): chunk_text holds the only copy of chunk text,
 * chunks_fts is contentless-delete keyed by chunk_text.id, and the v12 to
 * v13 migration runs per-rung in an IMMEDIATE transaction behind a disk
 * headroom check.
 */

import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FileId, type ProjectId, projectId, fileId as toFileId } from "../../src/models.js";
import { loadQueries } from "../../src/sql/loader.js";
import {
  type ChunkInsert,
  MigrationHeadroomError,
  SCHEMA_VERSION,
  StateStore,
} from "../../src/storage/state.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

// statfsSync is the headroom check's only view of the disk; the test can
// shrink the reported free space without touching the real volume.
const disk = vi.hoisted(() => ({ bavail: null as number | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statfsSync: (...args: Parameters<typeof actual.statfsSync>) => {
      const real = actual.statfsSync(...args);
      return disk.bavail === null ? real : { ...real, bavail: disk.bavail };
    },
  };
});

const QUERIES = loadQueries("../../src/sql/state.sql", import.meta.url);

let tmp: string;
beforeEach(() => {
  tmp = mkTmpDir();
  disk.bavail = null;
});
afterEach(() => {
  disk.bavail = null;
  rmTmpDir(tmp);
});

type Raw = Database.Database;
const rawOf = (store: StateStore): Raw => (store as unknown as { db: Raw })["db"];
const count = (db: Raw, table: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const userVersion = (db: Raw): number =>
  (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const columns = (db: Raw, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
const plan = (db: Raw, sql: string, params: unknown[]): string[] =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(
    (r) => r.detail,
  );

const P1 = projectId("p1");
const P2 = projectId("p2");

function seedFile(store: StateStore, project: ProjectId, relPath: string): FileId {
  const fid = toFileId(`${project}:${relPath}`) as FileId;
  store.upsertFile({
    fileId: fid,
    projectId: project,
    relPath,
    size: 1,
    mtime: 1,
    contentSha: `sha-${relPath}`,
    indexedAt: "2026-01-01T00:00:00.000Z",
    embeddingIdentity: "fake|hash|d=16|n=1",
    error: null,
  });
  return fid;
}

function chunk(
  fid: FileId,
  project: ProjectId,
  relPath: string,
  id: string,
  document: string,
): ChunkInsert {
  return {
    chunkId: id,
    fileId: fid,
    projectId: project,
    relPath,
    startLine: 1,
    endLine: 2,
    kind: "function",
    symbols: [],
    document,
  };
}

describe("chunk_text + contentless chunks_fts (#587)", () => {
  it("replaceChunks writes one chunks, chunk_text and FTS row for a repeated chunk_id", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
    const fid = seedFile(store, P1, "a.ts");
    store.replaceChunks(fid, [
      chunk(fid, P1, "a.ts", "dup", "first copy of zebra"),
      chunk(fid, P1, "a.ts", "dup", "second copy of zebra"),
    ]);
    const db = rawOf(store);
    expect(count(db, "chunks")).toBe(1);
    expect(count(db, "chunk_text")).toBe(1);
    expect(count(db, "chunks_fts")).toBe(1);
    const hits = store.searchLexical({ query: "zebra" });
    expect(hits.map((h) => [h.chunkId, h.document])).toEqual([["dup", "first copy of zebra"]]);
    store.close();
  });

  it("per-file and per-project FTS deletes are rowid lookups, never FTS scans", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const db = rawOf(store);
    const fileSql = QUERIES["delete_chunks_fts_for_file"] ?? "";
    const filePlan = plan(db, fileSql, ["f"]).join("\n");
    expect(filePlan).toMatch(/chunks_fts VIRTUAL TABLE INDEX \d+:=/);
    expect(filePlan).toContain("idx_chunks_file (file_id=?)");
    const projectPlan = plan(db, QUERIES["delete_chunks_fts_for_project"] ?? "", ["p"]).join("\n");
    expect(projectPlan).toMatch(/chunks_fts VIRTUAL TABLE INDEX \d+:=/);
    expect(projectPlan).toContain("idx_files_project (project_id=?)");
    // R3: no statement filters chunks_fts on a non-rowid column.
    for (const [name, sql] of Object.entries(QUERIES)) {
      if (name.startsWith("schema_v")) continue;
      expect(sql, name).not.toMatch(/chunks_fts\.(chunk_id|file_id|project_id|rel_path)/);
    }
    store.close();
  });

  it("lexical queries are MATCH-driven: the first plan step scans chunks_fts", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const db = rawOf(store);
    const cases: Array<[string, unknown[]]> = [
      ["search_lexical_all", ["x", 10]],
      ["search_lexical_project", ["x", "p", 10]],
      ["search_lexical_subtree", ["x", "p", "src/%", 10]],
    ];
    for (const [name, params] of cases) {
      const steps = plan(db, QUERIES[name] ?? "", params);
      expect(steps[0], name).toMatch(/^SCAN chunks_fts VIRTUAL TABLE/);
    }
    store.close();
  });

  it("find_symbol_in_project never touches chunks_fts", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const steps = plan(rawOf(store), QUERIES["find_symbol_in_project"] ?? "", ["p", "s"]);
    expect(steps.join("\n")).not.toContain("chunks_fts");
    expect(steps.join("\n")).toContain("sqlite_autoindex_chunk_text_1");
    store.close();
  });

  it("FTS rowids survive VACUUM: lexical search still returns the right chunk and text", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
    const a = seedFile(store, P1, "a.ts");
    const b = seedFile(store, P1, "b.ts");
    store.replaceChunks(
      a,
      Array.from({ length: 50 }, (_, i) => chunk(a, P1, "a.ts", `a${i}`, `apple ${i}`)),
    );
    store.replaceChunks(b, [chunk(b, P1, "b.ts", "b0", "banana split")]);
    store.deleteFile(P1, "a.ts");
    rawOf(store).exec("VACUUM");
    const hits = store.searchLexical({ query: "banana" });
    expect(hits.map((h) => [h.chunkId, h.relPath, h.document])).toEqual([
      ["b0", "b.ts", "banana split"],
    ]);
    expect(store.searchLexical({ query: "apple" })).toEqual([]);
    store.close();
  });

  it("purgeProjectContents and deleteProject remove only that project's text and FTS rows", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
    store.upsertProject({ id: P2, name: "p2", root: join(tmp, "p2") });
    const f1 = seedFile(store, P1, "a.ts");
    const f2 = seedFile(store, P2, "a.ts");
    store.replaceChunks(f1, [chunk(f1, P1, "a.ts", "one", "shared word")]);
    store.replaceChunks(f2, [chunk(f2, P2, "a.ts", "two", "shared word")]);
    const db = rawOf(store);
    store.purgeProjectContents(P1);
    expect(count(db, "chunk_text")).toBe(1);
    expect(count(db, "chunks_fts")).toBe(1);
    expect(store.searchLexical({ query: "shared" }).map((h) => h.chunkId)).toEqual(["two"]);
    store.deleteProject(P2);
    expect(count(db, "chunk_text")).toBe(0);
    expect(count(db, "chunks_fts")).toBe(0);
    store.close();
  });

  it("getChunkDocuments returns bodies by id; missing ids are absent", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
    const f = seedFile(store, P1, "a.ts");
    store.replaceChunks(f, [
      chunk(f, P1, "a.ts", "x", "body x"),
      chunk(f, P1, "a.ts", "y", "body y"),
    ]);
    const docs = store.getChunkDocuments(["y", "nope", "x", "y"]);
    expect([...docs.entries()].sort()).toEqual([
      ["x", "body x"],
      ["y", "body y"],
    ]);
    expect(store.getChunkDocuments([]).size).toBe(0);
    store.close();
  });
});

// ---- migration v12 -> v13 -----------------------------------------------

/** schema_v2's FTS layout: the pre-#587 content table with UNINDEXED ids. */
const OLD_FTS = `CREATE VIRTUAL TABLE chunks_fts USING fts5(
  chunk_id UNINDEXED, file_id UNINDEXED, project_id UNINDEXED, rel_path UNINDEXED,
  document, symbols, tokenize = 'porter unicode61')`;

/**
 * A v12 database: old FTS layout, two chunks with text, one duplicate FTS
 * row for one of them, one chunk with no FTS row, one FTS row whose chunk
 * is gone. Built by walking a fresh DB back, as the other ladder tests do.
 */
function buildV12(dbPath: string): void {
  new StateStore(dbPath).close();
  const raw = new Database(dbPath);
  raw.exec("DROP TABLE chunks_fts; DROP TABLE chunk_text;");
  raw.exec(OLD_FTS);
  raw.exec(`INSERT INTO projects (id, name, root) VALUES ('p1', 'p1', '/p1')`);
  const file = raw.prepare(
    `INSERT INTO files (file_id, project_id, rel_path, size, mtime, content_sha, indexed_at, embedding_identity)
     VALUES (?, 'p1', ?, 1, 1, ?, 'now', 'x')`,
  );
  file.run("fa", "a.ts", "sha-a");
  file.run("fb", "b.ts", "sha-b");
  const ch = raw.prepare(
    "INSERT INTO chunks (chunk_id, file_id, start_line, end_line, kind, symbols) VALUES (?, ?, 1, 2, 'function', ?)",
  );
  ch.run("c1", "fa", "alphaSym");
  ch.run("c2", "fa", null);
  ch.run("c3", "fb", null); // no FTS row: text unrecoverable
  const fts = raw.prepare(
    "INSERT INTO chunks_fts (chunk_id, file_id, project_id, rel_path, document, symbols) VALUES (?, ?, 'p1', ?, ?, ?)",
  );
  fts.run("c1", "fa", "a.ts", "the quick fox", "alphaSym");
  fts.run("c1", "fa", "a.ts", "the quick fox again", "alphaSym"); // duplicate
  fts.run("c2", "fa", "a.ts", "lazy dog sleeps", "");
  fts.run("gone", "fa", "a.ts", "orphan text", ""); // chunk no longer exists
  raw.exec("PRAGMA user_version = 12");
  raw.close();
}

describe("schema v12 -> v13 migration (#587)", () => {
  it("moves text into chunk_text and rebuilds chunks_fts as contentless", () => {
    const dbPath = join(tmp, "state.db");
    buildV12(dbPath);
    const store = new StateStore(dbPath);
    const db = rawOf(store);
    // The ladder continues past v13 (v14, #592); the store ends at the head.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(13);
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT chunk_id, document FROM chunk_text ORDER BY chunk_id").all()).toEqual(
      [
        { chunk_id: "c1", document: "the quick fox" },
        { chunk_id: "c2", document: "lazy dog sleeps" },
      ],
    );
    expect(store.searchLexical({ query: "fox" }).map((h) => h.chunkId)).toEqual(["c1"]);
    expect(store.searchLexical({ query: "dog" }).map((h) => h.chunkId)).toEqual(["c2"]);
    expect(store.searchLexical({ query: "alphaSym" }).map((h) => h.chunkId)).toEqual(["c1"]);
    expect(store.searchLexical({ query: "orphan" })).toEqual([]);
    expect(count(db, "chunks_fts")).toBe(2);
    // c3 had no text: its file is forced through re-index; fa is untouched.
    const sha = (id: string): string =>
      (
        db.prepare("SELECT content_sha FROM files WHERE file_id = ?").get(id) as {
          content_sha: string;
        }
      ).content_sha;
    expect(sha("fb")).toBe("");
    expect(sha("fa")).toBe("sha-a");
    expect(columns(db, "chunks_fts")).toEqual(["document", "symbols"]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'chunks_fts'").get()).toEqual({
      sql: expect.stringMatching(/contentless_delete\s*=\s*1/),
    });
    // busy_timeout is back to better-sqlite3's default after migrating.
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    store.close();
  });

  it("chunks_fts row count equals chunks after migration and after re-indexing", () => {
    const dbPath = join(tmp, "state.db");
    buildV12(dbPath);
    const store = new StateStore(dbPath);
    const db = rawOf(store);
    const fb = toFileId("fb") as FileId;
    store.replaceChunks(fb, [chunk(fb, P1, "b.ts", "c3", "recovered text")]);
    expect(count(db, "chunks_fts")).toBe(count(db, "chunks"));
    expect(count(db, "chunk_text")).toBe(count(db, "chunks"));
    store.close();
  });

  it("rerunning over a v13 DB (user_version walked back) skips the rung", () => {
    const dbPath = join(tmp, "state.db");
    buildV12(dbPath);
    new StateStore(dbPath).close();
    const raw = new Database(dbPath);
    raw.exec("PRAGMA user_version = 12");
    raw.close();
    const store = new StateStore(dbPath);
    const db = rawOf(store);
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(count(db, "chunk_text")).toBe(2);
    expect(count(db, "chunks_fts")).toBe(2);
    expect(store.searchLexical({ query: "fox" }).map((h) => h.chunkId)).toEqual(["c1"]);
    store.close();
  });

  it("refuses with MigrationHeadroomError and changes nothing when the disk is too full", () => {
    const dbPath = join(tmp, "state.db");
    buildV12(dbPath);
    disk.bavail = 0;
    expect(() => new StateStore(dbPath)).toThrow(MigrationHeadroomError);
    expect(() => new StateStore(dbPath)).toThrow(/free disk.*loctx reset index --force/s);
    const raw = new Database(dbPath);
    expect(userVersion(raw)).toBe(12);
    expect(columns(raw, "chunks_fts")).toContain("chunk_id");
    expect(count(raw, "chunks_fts")).toBe(4);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'chunk_text'").all()).toEqual(
      [],
    );
    raw.close();
    // With space back, the same file migrates normally.
    disk.bavail = null;
    const store = new StateStore(dbPath);
    expect(userVersion(rawOf(store))).toBe(SCHEMA_VERSION);
    store.close();
  });

  it("two stores opening one v12 file back to back both end at v13", () => {
    const dbPath = join(tmp, "state.db");
    buildV12(dbPath);
    const first = new StateStore(dbPath);
    const second = new StateStore(dbPath);
    expect(userVersion(rawOf(first))).toBe(SCHEMA_VERSION);
    expect(userVersion(rawOf(second))).toBe(SCHEMA_VERSION);
    expect(second.searchLexical({ query: "dog" }).map((h) => h.chunkId)).toEqual(["c2"]);
    expect(count(rawOf(second), "chunk_text")).toBe(2);
    first.close();
    second.close();
  });
});
