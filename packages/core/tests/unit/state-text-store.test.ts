/**
 * Single text store (#587): chunk_text holds the only copy of chunk text,
 * chunks_fts indexes it keyed by chunk_text.id (contentless-delete in
 * v13, external-content over chunk_text since v15, #610), and the v12 to
 * v13 and v14 to v15 migrations run per-rung in an IMMEDIATE transaction
 * behind a disk headroom check.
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
import { checkFtsIntegrity, ftsStats } from "../helpers/fts.js";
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

describe("chunk_text + chunks_fts (#587, #610)", () => {
  it("replaceChunks writes one chunks, chunk_text and FTS row for a repeated chunk_id", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
    const fid = seedFile(store, P1, "a.ts");
    store.replaceChunks(fid, [
      chunk(fid, P1, "a.ts", "dup", "first copy of zebra"),
      chunk(fid, P1, "a.ts", "dup", "second copy of zebra"),
    ]);
    const db = rawOf(store);
    checkFtsIntegrity(db);
    expect(count(db, "chunks")).toBe(1);
    expect(count(db, "chunk_text")).toBe(1);
    expect(count(db, "chunks_fts")).toBe(1);
    const hits = store.searchLexical({ query: "zebra" });
    expect(hits.map((h) => [h.chunkId, h.document])).toEqual([["dup", "first copy of zebra"]]);
    store.close();
  });

  it("per-file and per-project FTS deletes are index lookups, never scans", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const db = rawOf(store);
    // #610: the FTS5 'delete' command takes rowid + values, so the plan is
    // just the SELECT that reads them; no step may scan a table.
    const fileSql = QUERIES["delete_chunks_fts_for_file"] ?? "";
    const filePlan = plan(db, fileSql, ["f"]);
    expect(filePlan).toEqual([
      "SEARCH c USING INDEX idx_chunks_file (file_id=?)",
      "SEARCH t USING INDEX sqlite_autoindex_chunk_text_1 (chunk_id=?)",
    ]);
    const projectPlan = plan(db, QUERIES["delete_chunks_fts_for_project"] ?? "", ["p"]);
    expect(projectPlan.join("\n")).toContain("idx_files_project (project_id=?)");
    expect(projectPlan.join("\n")).not.toMatch(/\bSCAN\b/);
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
    checkFtsIntegrity(rawOf(store));
    rawOf(store).exec("VACUUM");
    checkFtsIntegrity(rawOf(store));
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
    checkFtsIntegrity(db);
    expect(count(db, "chunk_text")).toBe(1);
    expect(count(db, "chunks_fts")).toBe(1);
    expect(store.searchLexical({ query: "shared" }).map((h) => h.chunkId)).toEqual(["two"]);
    store.deleteProject(P2);
    checkFtsIntegrity(db);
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
    // v15 (#610) replaces the contentless table with an external-content one.
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'chunks_fts'").get()).toEqual({
      sql: expect.stringMatching(/content\s*=\s*'chunk_text'/),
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

// ---- migration v14 -> v15 (#610) ----------------------------------------

/** #587's contentless-delete layout, as schema_v13 created it. */
const CONTENTLESS_FTS = `CREATE VIRTUAL TABLE chunks_fts USING fts5(
  document, symbols, content = '', contentless_delete = 1, tokenize = 'porter unicode61')`;

const V14_CHUNKS: ReadonlyArray<{ id: string; symbols: string[]; document: string }> = [
  { id: "k1", symbols: ["parseRun", "ParseEngine"], document: "parse the token stream" },
  { id: "k2", symbols: [], document: "cache the token stream with retries" },
  { id: "k3", symbols: ["cacheRun"], document: "cache entries expire after a delay" },
];

function v14Chunks(fid: FileId): ChunkInsert[] {
  return V14_CHUNKS.map((c) => ({
    ...chunk(fid, P1, "a.ts", c.id, c.document),
    symbols: c.symbols,
  }));
}

/**
 * A v14 database as #587 + #592 left it: chunk_text without symbols and a
 * contentless chunks_fts whose statistics were inflated by three re-index
 * passes (delete + re-insert of every FTS row, the pre-#610 protocol).
 */
function buildV14(dbPath: string): void {
  const store = new StateStore(dbPath);
  store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
  const fid = seedFile(store, P1, "a.ts");
  store.replaceChunks(fid, v14Chunks(fid));
  store.close();
  const raw = new Database(dbPath);
  raw.exec("DROP TABLE chunks_fts; ALTER TABLE chunk_text DROP COLUMN symbols;");
  raw.exec(CONTENTLESS_FTS);
  const rows = raw
    .prepare(
      "SELECT t.id, t.document, COALESCE(c.symbols, '') AS symbols FROM chunk_text t JOIN chunks c ON c.chunk_id = t.chunk_id",
    )
    .all() as Array<{ id: number; document: string; symbols: string }>;
  const ins = raw.prepare("INSERT INTO chunks_fts (rowid, document, symbols) VALUES (?, ?, ?)");
  const del = raw.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
  for (const r of rows) ins.run(r.id, r.document, r.symbols);
  for (let pass = 0; pass < 3; pass++) {
    for (const r of rows) {
      del.run(r.id);
      ins.run(r.id, r.document, r.symbols);
    }
  }
  raw.exec("PRAGMA user_version = 14");
  raw.close();
}

/** Ranks + statistics of the v14 fixture as a fresh v15 store indexes it. */
function freshV15Reference(): { stats: number[]; ranks: unknown[] } {
  const store = new StateStore(join(tmp, "reference.db"));
  store.upsertProject({ id: P1, name: "p1", root: join(tmp, "p1") });
  const fid = seedFile(store, P1, "a.ts");
  store.replaceChunks(fid, v14Chunks(fid));
  const out = { stats: ftsStats(rawOf(store)), ranks: lexicalRanks(store) };
  store.close();
  return out;
}

function lexicalRanks(store: StateStore): unknown[] {
  return ["token", "cache OR parseRun", "stream"].map((query) =>
    store.searchLexical({ query }).map((h) => [h.chunkId, h.rank]),
  );
}

const ftsSql = (db: Raw): string =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'chunks_fts'").get() as { sql: string })
    .sql;

describe("schema v14 -> v15 migration (#610)", () => {
  it("rebuilds the contentless table as external content with exact statistics", () => {
    const dbPath = join(tmp, "state.db");
    buildV14(dbPath);
    const before = new Database(dbPath);
    // The pre-#610 drift this rung repairs: 3 rows counted as 12.
    expect(ftsStats(before)[0]).toBe(12);
    before.close();
    const reference = freshV15Reference();

    const store = new StateStore(dbPath);
    const db = rawOf(store);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(15); // v16 (#616) follows
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(ftsSql(db)).toMatch(/content\s*=\s*'chunk_text'/);
    expect(ftsSql(db)).toMatch(/content_rowid\s*=\s*'id'/);
    expect(columns(db, "chunk_text")).toEqual(["id", "chunk_id", "document", "symbols"]);
    expect(db.prepare("SELECT chunk_id, symbols FROM chunk_text ORDER BY chunk_id").all()).toEqual([
      { chunk_id: "k1", symbols: "parseRun,ParseEngine" },
      { chunk_id: "k2", symbols: "" },
      { chunk_id: "k3", symbols: "cacheRun" },
    ]);
    checkFtsIntegrity(db);
    expect(ftsStats(db)).toEqual(reference.stats);
    expect(lexicalRanks(store)).toEqual(reference.ranks);
    // Writes after the upgrade keep the statistics exact.
    const fid = toFileId("p1:a.ts") as FileId;
    for (let i = 0; i < 3; i++) store.replaceChunks(fid, v14Chunks(fid));
    checkFtsIntegrity(db);
    expect(ftsStats(db)).toEqual(reference.stats);
    expect(lexicalRanks(store)).toEqual(reference.ranks);
    store.close();
  });

  it("v11 straight to v15 ends in the same state as a v14 upgrade", () => {
    const dbPath = join(tmp, "state.db");
    buildV12(dbPath);
    const raw = new Database(dbPath);
    raw.exec("PRAGMA user_version = 11");
    raw.close();
    const store = new StateStore(dbPath);
    const db = rawOf(store);
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(ftsSql(db)).toMatch(/content\s*=\s*'chunk_text'/);
    expect(
      db.prepare("SELECT chunk_id, document, symbols FROM chunk_text ORDER BY chunk_id").all(),
    ).toEqual([
      { chunk_id: "c1", document: "the quick fox", symbols: "alphaSym" },
      { chunk_id: "c2", document: "lazy dog sleeps", symbols: "" },
    ]);
    checkFtsIntegrity(db);
    expect(ftsStats(db)[0]).toBe(2);
    expect(store.searchLexical({ query: "alphaSym" }).map((h) => h.chunkId)).toEqual(["c1"]);
    expect(store.searchLexical({ query: "orphan" })).toEqual([]);
    store.close();
  });

  it("rerunning over a v15 DB (user_version walked back to 14 or 12) skips the rungs", () => {
    const dbPath = join(tmp, "state.db");
    buildV14(dbPath);
    const first = new StateStore(dbPath);
    const stats = ftsStats(rawOf(first));
    const ranks = lexicalRanks(first);
    first.close();
    for (const walkedBack of [14, 12]) {
      const raw = new Database(dbPath);
      raw.exec(`PRAGMA user_version = ${walkedBack}`);
      raw.close();
      const store = new StateStore(dbPath);
      const db = rawOf(store);
      expect(userVersion(db)).toBe(SCHEMA_VERSION);
      checkFtsIntegrity(db);
      expect(ftsStats(db)).toEqual(stats);
      expect(lexicalRanks(store)).toEqual(ranks);
      expect(count(db, "chunk_text")).toBe(3);
      store.close();
    }
  });

  it("refuses with MigrationHeadroomError and leaves the v14 database unchanged", () => {
    const dbPath = join(tmp, "state.db");
    buildV14(dbPath);
    disk.bavail = 0;
    expect(() => new StateStore(dbPath)).toThrow(MigrationHeadroomError);
    expect(() => new StateStore(dbPath)).toThrow(/schema 15.*free disk/s);
    const raw = new Database(dbPath);
    expect(userVersion(raw)).toBe(14);
    expect(ftsSql(raw)).toMatch(/contentless_delete\s*=\s*1/);
    expect(columns(raw, "chunk_text")).toEqual(["id", "chunk_id", "document"]);
    expect(ftsStats(raw)[0]).toBe(12);
    raw.close();
    disk.bavail = null;
    const store = new StateStore(dbPath);
    expect(userVersion(rawOf(store))).toBe(SCHEMA_VERSION);
    checkFtsIntegrity(rawOf(store));
    store.close();
  });
});
