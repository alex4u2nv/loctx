import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type EmbeddingIdentity,
  type FileId,
  type Project,
  projectId,
  fileId as toFileId,
} from "../../src/models.js";
import type { FileState } from "../../src/storage/index.js";
import {
  type ChunkInsert,
  CollectionIdentityMismatch,
  SCHEMA_VERSION,
  SchemaTooNewError,
  StateStore,
} from "../../src/storage/state.js";
import { auditFtsIntegrity } from "../helpers/fts.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

// #610 R5: FTS integrity check after every chunks_fts write in this file.
let stopFtsAudit: () => void;
beforeAll(async () => {
  stopFtsAudit = await auditFtsIntegrity();
});
afterAll(() => stopFtsAudit());

let tmp: string;
beforeEach(() => {
  tmp = mkTmpDir();
});
afterEach(() => {
  rmTmpDir(tmp);
});

function makeProject(): Project {
  return Object.freeze({ id: projectId("proj01"), name: "repo", root: join(tmp, "repo") });
}

function fileState(p: Project, sha = "deadbeef"): FileState {
  return {
    fileId: toFileId(`file-src/a.py-${sha}`) as FileId,
    projectId: p.id,
    relPath: "src/a.py",
    size: 42,
    mtime: 1.0,
    contentSha: sha,
    indexedAt: "2024-01-01T00:00:00.000Z",
    embeddingIdentity: "fake|hash|d=16|n=1",
    error: null,
  };
}

type CountDb = { prepare(sql: string): { get(): { n: number } } };
const countOf = (store: StateStore, table: string): number =>
  (store as unknown as { db: CountDb })["db"].prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
/** Rows in the contentless chunks_fts (#587); count(*) works without content. */
const ftsCount = (store: StateStore): number => countOf(store, "chunks_fts");
const textCount = (store: StateStore): number => countOf(store, "chunk_text");

describe("StateStore", () => {
  it("round-trips a project + file across reopens", () => {
    const dbPath = join(tmp, "state.db");
    const project = makeProject();
    {
      const store = new StateStore(dbPath);
      store.upsertProject(project);
      store.upsertFile(fileState(project));
      store.close();
    }
    const store = new StateStore(dbPath);
    expect(store.getProject(project.id)).toEqual(project);
    expect(store.listFiles(project.id).length).toBe(1);
    store.close();
  });

  it("file_links: inbound count reflects how many files link to a path (#427)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const mk = (rel: string): FileState => ({
      fileId: toFileId(`f-${rel}`) as FileId,
      projectId: project.id,
      relPath: rel,
      size: 1,
      mtime: 1,
      contentSha: rel,
      indexedAt: "2024-01-01T00:00:00.000Z",
      embeddingIdentity: "x",
      error: null,
    });
    const canonical = join(tmp, "repo", "governance.md");
    for (const rel of ["a.md", "b.md", "c.md"]) store.upsertFile(mk(rel));
    // a + b both link to governance.md; c links elsewhere.
    store.replaceFileLinks(toFileId("f-a.md") as FileId, [
      { toPath: canonical, text: "Full process" },
    ]);
    store.replaceFileLinks(toFileId("f-b.md") as FileId, [{ toPath: canonical, text: "see" }]);
    store.replaceFileLinks(toFileId("f-c.md") as FileId, [
      { toPath: join(tmp, "repo", "other.md"), text: "x" },
    ]);
    expect(store.inboundCount(canonical)).toBe(2);
    expect(store.inboundCount(join(tmp, "repo", "other.md"))).toBe(1);
    expect(store.inboundCount(join(tmp, "repo", "nope.md"))).toBe(0);

    // Re-indexing a file replaces its links wholesale (no double-count).
    store.replaceFileLinks(toFileId("f-a.md") as FileId, [
      { toPath: canonical, text: "Full process" },
    ]);
    expect(store.inboundCount(canonical)).toBe(2);

    // Batched variant (#446): one query for many paths; unlinked paths
    // are simply absent from the map (callers default them to 0).
    const other = join(tmp, "repo", "other.md");
    const counts = store.inboundCounts([canonical, other, join(tmp, "repo", "nope.md"), canonical]);
    expect(counts.get(canonical)).toBe(2);
    expect(counts.get(other)).toBe(1);
    expect(counts.has(join(tmp, "repo", "nope.md"))).toBe(false);
    expect(store.inboundCounts([])).toEqual(new Map());
    store.close();
  });

  it("listFilesMissingEnrichment returns only files lacking an up-to-date enrichment (#backfill)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const mkFile = (rel: string, sha: string): FileState => ({
      fileId: toFileId(`file-${rel}-${sha}`) as FileId,
      projectId: project.id,
      relPath: rel,
      size: 1,
      mtime: 1,
      contentSha: sha,
      indexedAt: "2024-01-01T00:00:00.000Z",
      embeddingIdentity: "x",
      error: null,
    });
    const a = mkFile("a.py", "sha-a");
    const b = mkFile("b.py", "sha-b");
    const c = mkFile("c.py", "sha-c");
    for (const f of [a, b, c]) store.upsertFile(f);

    // a: complete at current sha → done. b: enrichment for a STALE sha →
    // missing. c: no enrichment → missing.
    store.upsertFileEnrichment({
      fileId: a.fileId,
      analyzer: "duplicates",
      analyzerVersion: 1,
      contentSha: "sha-a",
      status: "complete",
    });
    store.upsertFileEnrichment({
      fileId: b.fileId,
      analyzer: "duplicates",
      analyzerVersion: 1,
      contentSha: "stale",
      status: "complete",
    });

    const missing = store
      .listFilesMissingEnrichment(project.id, "duplicates", 1)
      .map((f) => f.relPath)
      .sort();
    expect(missing).toEqual(["b.py", "c.py"]);

    // A different analyzer has no rows at all → every file is missing.
    expect(store.listFilesMissingEnrichment(project.id, "lizard", 1)).toHaveLength(3);

    // A `failed` row doesn't count as done — the file stays in the gap set.
    store.upsertFileEnrichment({
      fileId: c.fileId,
      analyzer: "duplicates",
      analyzerVersion: 1,
      contentSha: "sha-c",
      status: "failed",
    });
    expect(
      store
        .listFilesMissingEnrichment(project.id, "duplicates", 1)
        .map((f) => f.relPath)
        .sort(),
    ).toEqual(["b.py", "c.py"]);

    // A version bump invalidates the existing `complete` row for `a`.
    expect(store.listFilesMissingEnrichment(project.id, "duplicates", 2)).toHaveLength(3);
    store.close();
  });

  it("upsertFile updates existing row", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const initial = fileState(project, "aaaa");
    store.upsertFile(initial);
    store.upsertFile({ ...initial, contentSha: "bbbb", size: 100 });
    const rows = store.listFiles(project.id);
    expect(rows.length).toBe(1);
    expect(rows[0]?.size).toBe(100);
    expect(rows[0]?.contentSha).toBe("bbbb");
    store.close();
  });

  it("registerCollection is idempotent", () => {
    const id: EmbeddingIdentity = {
      provider: "fake",
      model: "m",
      dimension: 16,
      normalize: true,
    };
    const store = new StateStore(join(tmp, "state.db"));
    store.registerCollection("loctx_x", id);
    store.registerCollection("loctx_x", id);
    expect(store.getCollectionIdentity("loctx_x")).not.toBeNull();
    store.close();
  });

  it("logs MCP requests newest-first and reads them back", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.logMcpRequest(
      {
        tool: "search_workspace",
        argumentsJson: JSON.stringify({ query: "auth" }),
        responseJson: JSON.stringify({ results: [] }),
        error: null,
        ok: true,
        elapsedMs: 12,
        requestedAt: "2024-01-01T00:00:00.000Z",
      },
      200,
    );
    store.logMcpRequest(
      {
        tool: "find_usages",
        argumentsJson: JSON.stringify({ symbol: "x" }),
        responseJson: null,
        error: "boom",
        ok: false,
        elapsedMs: 3,
        requestedAt: "2024-01-01T00:00:01.000Z",
      },
      200,
    );
    const rows = store.listMcpRequests(10);
    expect(rows.length).toBe(2);
    expect(store.countMcpRequests()).toBe(2);
    // Newest first.
    expect(rows[0]?.tool).toBe("find_usages");
    expect(rows[0]?.ok).toBe(false);
    expect(rows[0]?.error).toBe("boom");
    expect(rows[0]?.responseJson).toBeNull();
    expect(rows[1]?.tool).toBe("search_workspace");
    expect(rows[1]?.ok).toBe(true);
    store.close();
  });

  it("trims the MCP request log to the row bound", () => {
    const store = new StateStore(join(tmp, "state.db"));
    for (let i = 0; i < 10; i += 1) {
      store.logMcpRequest(
        {
          tool: "search_workspace",
          argumentsJson: JSON.stringify({ query: `q${i}` }),
          responseJson: "{}",
          error: null,
          ok: true,
          elapsedMs: i,
        },
        3,
      );
    }
    expect(store.countMcpRequests()).toBe(3);
    // The three survivors are the newest (q9, q8, q7).
    const rows = store.listMcpRequests(10);
    expect(rows.map((r) => JSON.parse(r.argumentsJson).query)).toEqual(["q9", "q8", "q7"]);
    store.close();
  });

  it("logMcpRequest is a no-op when the row bound is 0", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.logMcpRequest(
      {
        tool: "search_workspace",
        argumentsJson: "{}",
        responseJson: "{}",
        error: null,
        ok: true,
        elapsedMs: 1,
      },
      0,
    );
    expect(store.countMcpRequests()).toBe(0);
    store.clearMcpRequests();
    expect(store.countMcpRequests()).toBe(0);
    store.close();
  });

  it("refuses to open a DB with a newer schema version (#168)", async () => {
    // Simulate a downgrade scenario: a newer loctx wrote SCHEMA_VERSION+1
    // into PRAGMA user_version. The current build must refuse, not
    // silently write through, because the newer build may have added
    // columns / tables we can't populate.
    const dbPath = join(tmp, "state.db");
    {
      const store = new StateStore(dbPath);
      store.close();
    }
    // Bump user_version past what this build knows.
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();

    expect(() => new StateStore(dbPath)).toThrow(SchemaTooNewError);
  });

  it("registerCollection rejects mismatch", () => {
    const a: EmbeddingIdentity = {
      provider: "fake",
      model: "m",
      dimension: 16,
      normalize: true,
    };
    const b: EmbeddingIdentity = { ...a, dimension: 32 };
    const store = new StateStore(join(tmp, "state.db"));
    store.registerCollection("loctx_x", a);
    expect(() => store.registerCollection("loctx_x", b)).toThrow(CollectionIdentityMismatch);
    store.close();
  });

  it("probeFts5 returns rows=0 on an empty database (#222)", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const probe = store.probeFts5();
    expect(probe.rows).toBe(0);
    store.close();
  });

  it("probeFts5 counts populated chunks and survives a benign MATCH (#222)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);
    store.replaceChunks(fs.fileId, [
      {
        chunkId: "c1",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.py",
        startLine: 1,
        endLine: 3,
        kind: "function",
        symbols: ["foo"],
        document: "def foo(): pass",
      },
      {
        chunkId: "c2",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.py",
        startLine: 5,
        endLine: 7,
        kind: "function",
        symbols: ["bar"],
        document: "def bar(): pass",
      },
    ]);
    const probe = store.probeFts5();
    expect(probe.rows).toBe(2);
    store.close();
  });

  it("probeFts5 throws when chunks_fts is missing (#222)", () => {
    // Simulate the "FTS5 went missing at runtime" path. Reach past the
    // public API to drop chunks_fts on the live connection. The doctor
    // probe must surface the SQLite error verbatim so the operator can
    // distinguish search-broken from search-empty.
    const store = new StateStore(join(tmp, "state.db"));
    type RawDb = { exec(sql: string): void };
    const db = (store as unknown as { db: RawDb })["db"];
    db.exec("DROP TABLE chunks_fts");
    expect(() => store.probeFts5()).toThrow(/chunks_fts|no such table/i);
    store.close();
  });

  it("creates the chunks_fts FTS5 virtual table on a fresh DB", () => {
    const dbPath = join(tmp, "state.db");
    const store = new StateStore(dbPath);
    type Row = { name: string };
    // Reach into the same SQLite file the store opened. Using the public API
    // here would couple this test to whatever read helper we add in #75; what
    // we actually want to verify is the migration ran.
    const db = (store as unknown as { db: { prepare(sql: string): { all(): Row[] } } })["db"];
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' OR type='view' ORDER BY name")
      .all();
    const names = tables.map((r) => r.name);
    expect(names).toContain("chunks_fts");
    store.close();
  });

  it("creates the symbol_refs table and chunks.metadata_json on a fresh DB (v3)", () => {
    const dbPath = join(tmp, "state.db");
    const store = new StateStore(dbPath);
    type Row = { name: string };
    const db = (store as unknown as { db: { prepare(sql: string): { all(): Row[] } } })["db"];
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all();
    const names = tables.map((r) => r.name);
    expect(names).toContain("symbol_refs");

    type Col = { name: string };
    const cols = db.prepare("PRAGMA table_info(chunks)").all() as unknown as Col[];
    const colNames = cols.map((c) => c.name);
    expect(colNames).toContain("metadata_json");
    expect(colNames).toContain("symbol_def");
    store.close();
  });

  it("v2 → v3 migration adds the new columns + table without data loss", async () => {
    const dbPath = join(tmp, "state.db");
    new StateStore(dbPath).close();
    {
      const Database = (await import("better-sqlite3")).default;
      const raw = new Database(dbPath);
      // Walk back to v2: drop the v3 additions then reset user_version.
      raw.exec("DROP TABLE IF EXISTS symbol_refs");
      // Can't drop columns in older SQLite without table recreate; use
      // a fresh table instead to simulate a v2 snapshot.
      raw.exec("DROP TABLE chunks");
      raw.exec(
        "CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, kind TEXT NOT NULL, symbols TEXT)",
      );
      raw.exec("CREATE INDEX idx_chunks_file ON chunks(file_id)");
      raw.exec("PRAGMA user_version = 2");
      raw.close();
    }
    const store = new StateStore(dbPath);
    type Row = { name: string };
    const db = (store as unknown as { db: { prepare(sql: string): { all(): Row[] } } })["db"];
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='symbol_refs'")
      .all();
    expect(tables).toHaveLength(1);

    type Col = { name: string };
    const cols = db.prepare("PRAGMA table_info(chunks)").all() as unknown as Col[];
    expect(cols.map((c) => c.name)).toContain("metadata_json");
    store.close();
  });

  it("re-opening at v1 idempotently runs schema_v2 + schema_v3", async () => {
    const dbPath = join(tmp, "state.db");
    // First open: brings DB to current schema.
    new StateStore(dbPath).close();
    // Walk back to v1 by dropping every v2/v3 addition + recreating
    // chunks without the v3 columns. Reopening must replay both
    // migrations cleanly.
    {
      const Database = (await import("better-sqlite3")).default;
      const raw = new Database(dbPath);
      raw.exec("DROP TABLE IF EXISTS chunks_fts");
      raw.exec("DROP TABLE IF EXISTS symbol_refs");
      raw.exec("DROP TABLE chunks");
      raw.exec(
        "CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, kind TEXT NOT NULL, symbols TEXT)",
      );
      raw.exec("CREATE INDEX idx_chunks_file ON chunks(file_id)");
      raw.exec("PRAGMA user_version = 1");
      raw.close();
    }
    const store = new StateStore(dbPath);
    type Row = { name: string };
    const db = (store as unknown as { db: { prepare(sql: string): { all(): Row[] } } })["db"];
    const fts = db.prepare("SELECT name FROM sqlite_master WHERE name='chunks_fts'").all();
    expect(fts).toHaveLength(1);
    const refs = db.prepare("SELECT name FROM sqlite_master WHERE name='symbol_refs'").all();
    expect(refs).toHaveLength(1);
    store.close();
  });

  it("deleteFile removes the row", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    store.upsertFile(fileState(project));
    store.deleteFile(project.id, "src/a.py");
    expect(store.listFiles(project.id)).toEqual([]);
    store.close();
  });

  it("replaceChunks writes chunks, chunk_text and chunks_fts in one transaction", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    const inserts: ChunkInsert[] = [
      {
        chunkId: "c1",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.py",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["hello"],
        document: "def hello():\n    return 'world'\n",
      },
      {
        chunkId: "c2",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.py",
        startLine: 7,
        endLine: 10,
        kind: "class",
        symbols: ["Greeter"],
        document: "class Greeter:\n    pass\n",
      },
    ];
    store.replaceChunks(fs.fileId, inserts);

    expect(store.listChunks(fs.fileId)).toHaveLength(2);

    // Reach into the same DB to confirm chunk_text and chunks_fts populated.
    // chunks_fts is contentless (#587): it answers MATCH by rowid only.
    type Row = { chunk_id: string; document: string };
    const db = (
      store as unknown as { db: { prepare(sql: string): { all(...args: unknown[]): Row[] } } }
    )["db"];
    const textRows = db
      .prepare("SELECT chunk_id, document FROM chunk_text ORDER BY chunk_id")
      .all();
    expect(textRows.map((r) => r.chunk_id)).toEqual(["c1", "c2"]);
    expect(textRows[0]?.document).toContain("hello");
    const match = (q: string): string[] =>
      db
        .prepare(
          "SELECT t.chunk_id FROM chunks_fts JOIN chunk_text t ON t.id = chunks_fts.rowid WHERE chunks_fts MATCH ?",
        )
        .all(q)
        .map((r) => r.chunk_id);
    expect(match("symbols:hello")).toEqual(["c1"]);
    expect(match("symbols:Greeter")).toEqual(["c2"]);
    expect(match("world")).toEqual(["c1"]);

    store.close();
  });

  it("replaceChunks deletes prior FTS rows on re-index", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    const v1: ChunkInsert = {
      chunkId: "c1",
      fileId: fs.fileId,
      projectId: project.id,
      relPath: "src/a.py",
      startLine: 1,
      endLine: 3,
      kind: "function",
      symbols: ["old"],
      document: "old body",
    };
    store.replaceChunks(fs.fileId, [v1]);

    const v2: ChunkInsert = { ...v1, chunkId: "c2", symbols: ["new"], document: "new body" };
    store.replaceChunks(fs.fileId, [v2]);

    type Row = { chunk_id: string };
    const db = (store as unknown as { db: { prepare(sql: string): { all(): Row[] } } })["db"];
    const textRows = db.prepare("SELECT chunk_id FROM chunk_text").all();
    expect(textRows.map((r) => r.chunk_id)).toEqual(["c2"]);
    expect(ftsCount(store)).toBe(1);
    expect(store.searchLexical({ query: "old" })).toEqual([]);

    store.close();
  });

  it("deleteFile cascades to chunks, chunk_text and chunks_fts", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    const insert: ChunkInsert = {
      chunkId: "c1",
      fileId: fs.fileId,
      projectId: project.id,
      relPath: "src/a.py",
      startLine: 1,
      endLine: 3,
      kind: "function",
      symbols: ["foo"],
      document: "def foo(): pass",
    };
    store.replaceChunks(fs.fileId, [insert]);
    expect(store.listChunks(fs.fileId)).toHaveLength(1);

    store.deleteFile(project.id, "src/a.py");

    expect(store.listChunks(fs.fileId)).toEqual([]);
    expect(textCount(store)).toBe(0);
    expect(ftsCount(store)).toBe(0);

    store.close();
  });

  it("deleteProject cascades to chunks_fts, chunk_text, chunks, files, projects", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    store.replaceChunks(fs.fileId, [
      {
        chunkId: "p1c1",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.py",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["foo"],
        document: "def foo(): pass",
      },
    ]);

    // Sanity: chunks present.
    expect(store.listChunks(fs.fileId)).toHaveLength(1);
    expect(textCount(store)).toBe(1);
    expect(ftsCount(store)).toBe(1);

    store.deleteProject(project.id);

    expect(store.getProject(project.id)).toBeNull();
    expect(store.listFiles(project.id)).toEqual([]);
    expect(store.listChunks(fs.fileId)).toEqual([]);
    expect(textCount(store)).toBe(0);
    expect(ftsCount(store)).toBe(0);

    store.close();
  });

  it("FTS5 BM25 finds chunks by document content", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    store.replaceChunks(fs.fileId, [
      {
        chunkId: "auth",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/auth.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["authenticate"],
        document: "verify the user authentication token and return the session.",
      },
      {
        chunkId: "log",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/log.ts",
        startLine: 1,
        endLine: 3,
        kind: "function",
        symbols: ["logger"],
        document: "create a logger that writes to stdout.",
      },
    ]);

    type Row = { chunk_id: string; rank: number };
    const db = (
      store as unknown as { db: { prepare(sql: string): { all(...args: unknown[]): Row[] } } }
    )["db"];
    const hits = db
      .prepare(
        "SELECT t.chunk_id, bm25(chunks_fts) AS rank FROM chunks_fts JOIN chunk_text t ON t.id = chunks_fts.rowid WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 5",
      )
      .all("authentication");
    expect(hits[0]?.chunk_id).toBe("auth");

    store.close();
  });

  it("findSymbol returns def + refs split by kind, sorted (#96)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    // Two separate files so the JOIN to `files` produces distinct relPaths.
    const defFile: FileState = {
      ...fileState(project, "aaa"),
      fileId: toFileId("file-auth"),
      relPath: "src/auth.ts",
    };
    const callerFile: FileState = {
      ...fileState(project, "bbb"),
      fileId: toFileId("file-login"),
      relPath: "src/login.ts",
    };
    store.upsertFile(defFile);
    store.upsertFile(callerFile);

    store.replaceChunks(defFile.fileId, [
      {
        chunkId: "def_chunk",
        fileId: defFile.fileId,
        projectId: project.id,
        relPath: defFile.relPath,
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["authenticateUser"],
        document: "function body",
        symbolRefs: [
          { symbol: "authenticateUser", kind: "def", line: 1 },
          { symbol: "verifyJwt", kind: "call", line: 3 },
        ],
      },
    ]);
    store.replaceChunks(callerFile.fileId, [
      {
        chunkId: "caller_chunk",
        fileId: callerFile.fileId,
        projectId: project.id,
        relPath: callerFile.relPath,
        startLine: 10,
        endLine: 14,
        kind: "function",
        symbols: ["login"],
        document: "calls authenticateUser",
        symbolRefs: [
          { symbol: "authenticateUser", kind: "call", line: 12 },
          { symbol: "authenticateUser", kind: "call", line: 13 },
        ],
      },
    ]);

    const result = store.findSymbol(project.id, "authenticateUser");
    expect(result.defs).toHaveLength(1);
    expect(result.defs[0]?.relPath).toBe("src/auth.ts");
    expect(result.defs[0]?.line).toBe(1);
    expect(result.refs).toHaveLength(2);
    expect(result.refs.every((r) => r.kind === "call")).toBe(true);
    // Sorted by file/line — login.ts:12 before login.ts:13.
    expect(result.refs[0]?.line).toBe(12);
    expect(result.refs[1]?.line).toBe(13);
    // Each hit carries the surrounding chunk range for jump UX.
    expect(result.refs[0]?.chunkStartLine).toBe(10);
    expect(result.refs[0]?.chunkEndLine).toBe(14);

    store.close();
  });

  it("findSymbol scopes by project — different project's refs are excluded", () => {
    const projA = makeProject();
    const projB = { ...makeProject(), id: projectId("project-beta"), name: "beta" };
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(projA);
    store.upsertProject(projB);
    const fa: FileState = { ...fileState(projA), relPath: "src/a.ts" };
    const fb: FileState = {
      ...fileState(projB),
      fileId: toFileId("file-beta-1"),
      relPath: "src/b.ts",
    };
    store.upsertFile(fa);
    store.upsertFile(fb);

    store.replaceChunks(fa.fileId, [
      {
        chunkId: "a1",
        fileId: fa.fileId,
        projectId: projA.id,
        relPath: "src/a.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["foo"],
        document: "x",
        symbolRefs: [{ symbol: "foo", kind: "def", line: 1 }],
      },
    ]);
    store.replaceChunks(fb.fileId, [
      {
        chunkId: "b1",
        fileId: fb.fileId,
        projectId: projB.id,
        relPath: "src/b.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["foo"],
        document: "y",
        symbolRefs: [{ symbol: "foo", kind: "def", line: 1 }],
      },
    ]);

    const a = store.findSymbol(projA.id, "foo");
    expect(a.defs.map((d) => d.relPath)).toEqual(["src/a.ts"]);
    const b = store.findSymbol(projB.id, "foo");
    expect(b.defs.map((d) => d.relPath)).toEqual(["src/b.ts"]);
  });

  it("findSymbol returns empty when symbol is unknown", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const result = store.findSymbol(project.id, "nonexistent");
    expect(result.defs).toEqual([]);
    expect(result.refs).toEqual([]);
    store.close();
  });

  it("replaceChunks deletes prior symbol_refs on re-index", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    store.replaceChunks(fs.fileId, [
      {
        chunkId: "v1",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["foo"],
        document: "x",
        symbolRefs: [
          { symbol: "foo", kind: "def", line: 1 },
          { symbol: "stale", kind: "call", line: 2 },
        ],
      },
    ]);
    store.replaceChunks(fs.fileId, [
      {
        chunkId: "v2",
        fileId: fs.fileId,
        projectId: project.id,
        relPath: "src/a.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: ["foo"],
        document: "y",
        symbolRefs: [{ symbol: "foo", kind: "def", line: 1 }],
      },
    ]);

    const stale = store.findSymbol(project.id, "stale");
    expect(stale.refs).toEqual([]);
    const foo = store.findSymbol(project.id, "foo");
    expect(foo.defs).toHaveLength(1);
  });

  it("upsertFileEnrichment + getFileEnrichment round-trip (#62)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);

    store.upsertFileEnrichment({
      fileId: fs.fileId,
      analyzer: "lizard",
      analyzerVersion: 1,
      contentSha: fs.contentSha,
      status: "complete",
      payloadJson: JSON.stringify({ functions: [{ name: "foo", ccn: 3 }] }),
      enqueuedAt: "2026-05-10T00:00:00.000Z",
      completedAt: "2026-05-10T00:00:01.000Z",
    });

    const got = store.getFileEnrichment(fs.fileId, "lizard");
    expect(got?.status).toBe("complete");
    expect(got?.analyzerVersion).toBe(1);
    expect(JSON.parse(got?.payloadJson ?? "{}").functions[0].name).toBe("foo");

    // Upsert again with new payload — should overwrite.
    store.upsertFileEnrichment({
      fileId: fs.fileId,
      analyzer: "lizard",
      analyzerVersion: 2,
      contentSha: "newsha",
      status: "failed",
      error: "lizard returned non-zero",
    });
    const updated = store.getFileEnrichment(fs.fileId, "lizard");
    expect(updated?.status).toBe("failed");
    expect(updated?.analyzerVersion).toBe(2);
    expect(updated?.error).toBe("lizard returned non-zero");
    expect(updated?.payloadJson).toBeUndefined();
  });

  it("chunkCountsByProject aggregates per-project chunk totals (#350)", () => {
    const dbPath = join(tmp, "state.db");
    const store = new StateStore(dbPath);
    const projA = Object.freeze({ id: projectId("p-a"), name: "a", root: join(tmp, "a") });
    const projB = Object.freeze({ id: projectId("p-b"), name: "b", root: join(tmp, "b") });
    store.upsertProject(projA);
    store.upsertProject(projB);
    const fA = { ...fileState(projA), fileId: toFileId("file-a") as FileId, projectId: projA.id };
    const fB = { ...fileState(projB), fileId: toFileId("file-b") as FileId, projectId: projB.id };
    store.upsertFile(fA);
    store.upsertFile(fB);
    const mkChunk = (id: string, file: FileState): ChunkInsert => ({
      chunkId: id,
      fileId: file.fileId,
      projectId: file.projectId,
      relPath: file.relPath,
      startLine: 1,
      endLine: 1,
      kind: "function",
      symbols: [],
      document: id,
    });
    store.replaceChunks(fA.fileId, [mkChunk("c1", fA), mkChunk("c2", fA), mkChunk("c3", fA)]);
    store.replaceChunks(fB.fileId, [mkChunk("c4", fB)]);

    const counts = store.chunkCountsByProject();
    expect(counts.get(projA.id)).toBe(3);
    expect(counts.get(projB.id)).toBe(1);
    store.close();
  });

  it("listIndexedFilesWithChunks excludes error rows + counts chunks (#350)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const ok: FileState = {
      ...fileState(project),
      fileId: toFileId("file-ok") as FileId,
      relPath: "good.ts",
    };
    const bad: FileState = {
      ...fileState(project),
      fileId: toFileId("file-bad") as FileId,
      relPath: "bad.ts",
      error: "boom",
    };
    store.upsertFile(ok);
    store.upsertFile(bad);
    store.replaceChunks(ok.fileId, [
      {
        chunkId: "c1",
        fileId: ok.fileId,
        projectId: project.id,
        relPath: ok.relPath,
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbols: [],
        document: "x",
      },
    ]);

    const rows = store.listIndexedFilesWithChunks(project.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.relPath).toBe("good.ts");
    expect(rows[0]?.chunks).toBe(1);
    expect(rows[0]?.indexedAt).toBe("2024-01-01T00:00:00.000Z");
    store.close();
  });

  it("listFailingFiles returns only error rows, sorted (#350)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    store.upsertFile({
      ...fileState(project),
      fileId: toFileId("file-ok") as FileId,
      relPath: "ok.ts",
    });
    store.upsertFile({
      ...fileState(project),
      fileId: toFileId("file-zerr") as FileId,
      relPath: "z-err.ts",
      error: "syntax",
    });
    store.upsertFile({
      ...fileState(project),
      fileId: toFileId("file-aerr") as FileId,
      relPath: "a-err.ts",
      error: "io",
    });

    const failing = store.listFailingFiles(project.id);
    expect(failing.map((f) => f.relPath)).toEqual(["a-err.ts", "z-err.ts"]);
    expect(failing.map((f) => f.error)).toEqual(["io", "syntax"]);
    store.close();
  });

  it("findLiteralMatches surfaces every occurrence across files + chunks (#357)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fa: FileState = { ...fileState(project), fileId: toFileId("f-a"), relPath: "docs/a.md" };
    const fb: FileState = { ...fileState(project), fileId: toFileId("f-b"), relPath: "docs/b.md" };
    const fc: FileState = {
      ...fileState(project),
      fileId: toFileId("f-c"),
      relPath: "code/score_connector.py",
    };
    store.upsertFile(fa);
    store.upsertFile(fb);
    store.upsertFile(fc);
    store.replaceChunks(fa.fileId, [
      {
        chunkId: "ca1",
        fileId: fa.fileId,
        projectId: project.id,
        relPath: fa.relPath,
        startLine: 100,
        endLine: 110,
        kind: "section",
        symbols: [],
        // The literal "agents/foo.md" appears on line 102 (offset 2 in
        // the chunk, since startLine=100 + 2 lines).
        document: "intro\nstuff\nsee [foo](agents/foo.md) for details\nmore",
      },
    ]);
    store.replaceChunks(fb.fileId, [
      {
        chunkId: "cb1",
        fileId: fb.fileId,
        projectId: project.id,
        relPath: fb.relPath,
        startLine: 1,
        endLine: 3,
        kind: "section",
        symbols: [],
        document: "no match here\nalso no match\nfinal line",
      },
    ]);
    // The case study from #357: a constant-definition chunk where the
    // literal lives at module scope, not in a function body.
    store.replaceChunks(fc.fileId, [
      {
        chunkId: "cc1",
        fileId: fc.fileId,
        projectId: project.id,
        relPath: fc.relPath,
        startLine: 25,
        endLine: 30,
        kind: "declaration",
        symbols: ["AGENT_MD"],
        document:
          "from pathlib import Path\n\n\n\nAGENT_MD = Path(__file__).parent / 'agents/foo.md'\n",
      },
    ]);

    const hits = store.findLiteralMatches("agents/foo.md");
    expect(hits.map((h) => `${h.relPath}:${h.line}:${h.column}`)).toEqual([
      "code/score_connector.py:29:37",
      "docs/a.md:102:11",
    ]);
    expect(hits[1]?.lineText).toBe("see [foo](agents/foo.md) for details");
    // The definition site (Test 3 in #357) is included even though it's
    // module-level — the chunk anchored at startLine=25 placed the
    // literal at file line 29.
    expect(hits[0]?.lineText).toContain("AGENT_MD = Path");
  });

  it("findLiteralMatches escapes SQL LIKE wildcards (#357)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fa: FileState = { ...fileState(project), fileId: toFileId("f-a"), relPath: "a.md" };
    store.upsertFile(fa);
    store.replaceChunks(fa.fileId, [
      {
        chunkId: "c1",
        fileId: fa.fileId,
        projectId: project.id,
        relPath: fa.relPath,
        startLine: 1,
        endLine: 4,
        kind: "section",
        symbols: [],
        // Includes a literal `%`, `_`, and `\` — all LIKE-meta characters.
        document: "value=50% off\nold_field=true\npath=C:\\Program Files\\x\nfinal",
      },
    ]);
    // `%` as literal — should NOT match every other line.
    expect(store.findLiteralMatches("50%").map((h) => h.line)).toEqual([1]);
    // `_` as literal — should match only the line with old_field.
    expect(store.findLiteralMatches("old_field").map((h) => h.line)).toEqual([2]);
    // `\` as literal — should match the path line.
    expect(store.findLiteralMatches("\\Program").map((h) => h.line)).toEqual([3]);
  });

  it("findLiteralMatches filters by relPathPrefix (#357)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fa: FileState = { ...fileState(project), fileId: toFileId("f-a"), relPath: "src/a.ts" };
    const fb: FileState = {
      ...fileState(project),
      fileId: toFileId("f-b"),
      relPath: "tests/a.test.ts",
    };
    store.upsertFile(fa);
    store.upsertFile(fb);
    const chunkFor = (file: FileState, id: string): ChunkInsert => ({
      chunkId: id,
      fileId: file.fileId,
      projectId: project.id,
      relPath: file.relPath,
      startLine: 1,
      endLine: 1,
      kind: "function",
      symbols: [],
      document: "needle",
    });
    store.replaceChunks(fa.fileId, [chunkFor(fa, "c1")]);
    store.replaceChunks(fb.fileId, [chunkFor(fb, "c2")]);

    expect(
      store
        .findLiteralMatches("needle")
        .map((h) => h.relPath)
        .sort(),
    ).toEqual(["src/a.ts", "tests/a.test.ts"]);
    expect(
      store.findLiteralMatches("needle", { relPathPrefix: "src/" }).map((h) => h.relPath),
    ).toEqual(["src/a.ts"]);
  });

  it("findLiteralMatches pushes project + subtree scope into SQL (#446)", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const p1 = { id: projectId("proj0a"), name: "a", root: join(tmp, "a") };
    const p2 = { id: projectId("proj0b"), name: "b", root: join(tmp, "b") };
    store.upsertProject(p1);
    store.upsertProject(p2);
    const mk = (p: typeof p1, rel: string, id: string): [FileState, ChunkInsert] => {
      const file: FileState = { ...fileState(p), fileId: toFileId(`f-${id}`), relPath: rel };
      const chunk: ChunkInsert = {
        chunkId: id,
        fileId: file.fileId,
        projectId: p.id,
        relPath: rel,
        startLine: 1,
        endLine: 1,
        kind: "function",
        symbols: [],
        document: "needle here",
      };
      return [file, chunk];
    };
    for (const [file, chunk] of [
      mk(p1, "src/a.ts", "c1"),
      mk(p1, "docs/b.md", "c2"),
      mk(p2, "src/c.ts", "c3"),
    ]) {
      store.upsertFile(file);
      store.replaceChunks(file.fileId, [chunk]);
    }

    // Whole workspace: all three.
    expect(store.findLiteralMatches("needle").length).toBe(3);
    // Project-scoped: only p1's two files.
    expect(
      store
        .findLiteralMatches("needle", { projectId: p1.id })
        .map((h) => h.relPath)
        .sort(),
    ).toEqual(["docs/b.md", "src/a.ts"]);
    // Subtree-scoped: p1's src/ only.
    expect(
      store
        .findLiteralMatches("needle", { projectId: p1.id, relPathPrefix: "src/" })
        .map((h) => h.relPath),
    ).toEqual(["src/a.ts"]);
    store.close();
  });

  it("countFilesIndexedSince scopes to project + since-timestamp (#365)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    // Three files for the same project, three different indexed_at stamps.
    const T0 = "2026-05-21T00:00:00.000Z";
    const T1 = "2026-05-21T00:05:00.000Z";
    const T2 = "2026-05-21T00:10:00.000Z";
    store.upsertFile({
      ...fileState(project),
      fileId: toFileId("f-early") as FileId,
      relPath: "early.ts",
      indexedAt: T0,
    });
    store.upsertFile({
      ...fileState(project),
      fileId: toFileId("f-mid") as FileId,
      relPath: "mid.ts",
      indexedAt: T1,
    });
    store.upsertFile({
      ...fileState(project),
      fileId: toFileId("f-late") as FileId,
      relPath: "late.ts",
      indexedAt: T2,
    });

    // Sanity: total = 3.
    expect(store.countFilesIndexedSince(project.id, "1970-01-01T00:00:00.000Z")).toBe(3);
    // Exactly T1 cutoff: T1 and T2 qualify.
    expect(store.countFilesIndexedSince(project.id, T1)).toBe(2);
    // After T2: nothing.
    expect(store.countFilesIndexedSince(project.id, "2030-01-01T00:00:00.000Z")).toBe(0);

    // Project scoping: a second project's commits don't bleed in.
    const otherProject = Object.freeze({
      id: projectId("proj02"),
      name: "other",
      root: join(tmp, "other"),
    });
    store.upsertProject(otherProject);
    store.upsertFile({
      ...fileState(otherProject),
      fileId: toFileId("f-other") as FileId,
      projectId: otherProject.id,
      relPath: "x.ts",
      indexedAt: T1,
    });
    expect(store.countFilesIndexedSince(project.id, T1)).toBe(2); // unchanged
    expect(store.countFilesIndexedSince(otherProject.id, T1)).toBe(1);
    store.close();
  });

  it("findDuplicateGroups groups by hash across files (#65)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fa: FileState = { ...fileState(project), fileId: toFileId("f-a"), relPath: "a.ts" };
    const fb: FileState = { ...fileState(project), fileId: toFileId("f-b"), relPath: "b.ts" };
    const fc: FileState = { ...fileState(project), fileId: toFileId("f-c"), relPath: "c.ts" };
    store.upsertFile(fa);
    store.upsertFile(fb);
    store.upsertFile(fc);

    const sharedHash = 0xabc123n;
    const uniqueHash = 0x77n;
    storeWindows(store, fa, [{ hash: sharedHash, startLine: 5, endLine: 25 }]);
    storeWindows(store, fb, [{ hash: sharedHash, startLine: 10, endLine: 30 }]);
    storeWindows(store, fc, [{ hash: uniqueHash, startLine: 1, endLine: 20 }]);

    const groups = store.findDuplicateGroups();
    expect(groups).toHaveLength(1);
    expect(groups[0]?.hash).toBe("0000000000abc123");
    expect(groups[0]?.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(groups[0]?.members).toEqual([
      { fileId: "f-a", startLine: 5, endLine: 25 },
      { fileId: "f-b", startLine: 10, endLine: 30 },
    ]);
  });

  it("findDuplicateGroups scopes to one project when projectId is given", () => {
    const p1 = Object.freeze({ id: projectId("proj01"), name: "r1", root: join(tmp, "r1") });
    const p2 = Object.freeze({ id: projectId("proj02"), name: "r2", root: join(tmp, "r2") });
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(p1);
    store.upsertProject(p2);
    const mk = (p: Project, id: string, rel: string): FileState => ({
      ...fileState(p),
      fileId: toFileId(id),
      relPath: rel,
      projectId: p.id,
    });
    const files = [
      mk(p1, "p1-a", "a.ts"),
      mk(p1, "p1-b", "b.ts"),
      mk(p2, "p2-a", "a.ts"),
      mk(p2, "p2-b", "b.ts"),
    ];
    for (const f of files) store.upsertFile(f);
    const enrich = (f: FileState, h: bigint): void =>
      storeWindows(store, f, [{ hash: h, startLine: 1, endLine: 20 }]);
    enrich(files[0] as FileState, 1n); // p1 duplicate pair
    enrich(files[1] as FileState, 1n);
    enrich(files[2] as FileState, 2n); // p2 duplicate pair
    enrich(files[3] as FileState, 2n);

    expect(
      store
        .findDuplicateGroups(2)
        .map((g) => g.hash)
        .sort(),
    ).toEqual(["0000000000000001", "0000000000000002"]);
    const scoped = store.findDuplicateGroups(2, "proj01");
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.hash).toBe("0000000000000001");
  });
});

// ---- duplicate_windows (#586) ------------------------------------------

interface WindowFixture {
  readonly hash: bigint;
  readonly startLine: number;
  readonly endLine: number;
}

function storeWindows(
  store: StateStore,
  f: FileState,
  windows: ReadonlyArray<WindowFixture>,
): void {
  store.replaceDuplicateWindows(
    {
      fileId: f.fileId,
      analyzer: "duplicates",
      analyzerVersion: 3,
      contentSha: f.contentSha,
      status: "complete",
      payloadJson: JSON.stringify({ storedWindows: windows.length }),
    },
    windows,
  );
}

type RawDb = {
  prepare(sql: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
};

function rawDb(store: StateStore): RawDb {
  return (store as unknown as { db: RawDb })["db"];
}

function windowCount(store: StateStore, fileId?: string): number {
  const db = rawDb(store);
  const row =
    fileId === undefined
      ? db.prepare("SELECT COUNT(*) AS n FROM duplicate_windows").get()
      : db.prepare("SELECT COUNT(*) AS n FROM duplicate_windows WHERE file_id = ?").get(fileId);
  return Number(row?.["n"] ?? 0);
}

describe("StateStore duplicate_windows (#586)", () => {
  function twoFiles(store: StateStore): [FileState, FileState] {
    const project = makeProject();
    store.upsertProject(project);
    const fa: FileState = { ...fileState(project), fileId: toFileId("f-a"), relPath: "a.ts" };
    const fb: FileState = { ...fileState(project), fileId: toFileId("f-b"), relPath: "b.ts" };
    store.upsertFile(fa);
    store.upsertFile(fb);
    return [fa, fb];
  }

  it("negative and near-2^63 hashes round-trip exactly (no number coercion)", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const [fa, fb] = twoFiles(store);
    const neg = -9223372036854775807n; // reads back as ...6000 if coerced to a double
    const high = 9223372036854775806n;
    storeWindows(store, fa, [
      { hash: neg, startLine: 1, endLine: 9 },
      { hash: high, startLine: 10, endLine: 19 },
    ]);
    storeWindows(store, fb, [
      { hash: neg, startLine: 2, endLine: 9 },
      { hash: high, startLine: 11, endLine: 19 },
    ]);
    // A near neighbour of each that must NOT merge into the same group.
    storeWindows(store, makeThirdFile(store), [
      { hash: neg + 1n, startLine: 1, endLine: 1 },
      { hash: high - 1n, startLine: 1, endLine: 1 },
    ]);

    const hex = (h: bigint): string => BigInt.asUintN(64, h).toString(16).padStart(16, "0");
    const groups = store.findDuplicateGroups();
    expect(groups.map((g) => g.hash).sort()).toEqual([hex(neg), hex(high)].sort());
    for (const g of groups) expect(g.members).toHaveLength(2);
    store.close();
  });

  function makeThirdFile(store: StateStore): FileState {
    const fc: FileState = {
      ...fileState(makeProject()),
      fileId: toFileId("f-c"),
      relPath: "c.ts",
    };
    store.upsertFile(fc);
    return fc;
  }

  it("replaceDuplicateWindows replaces a file's rows and writes the enrichment row with them", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const [fa] = twoFiles(store);
    storeWindows(store, fa, [
      { hash: 1n, startLine: 1, endLine: 5 },
      { hash: 2n, startLine: 2, endLine: 6 },
      { hash: 3n, startLine: 3, endLine: 7 },
    ]);
    expect(windowCount(store, fa.fileId)).toBe(3);
    expect(store.getFileEnrichment(fa.fileId, "duplicates")?.payloadJson).toBe(
      JSON.stringify({ storedWindows: 3 }),
    );

    storeWindows(store, fa, [{ hash: 9n, startLine: 4, endLine: 8 }]);
    expect(windowCount(store, fa.fileId)).toBe(1);
    expect(store.getFileEnrichment(fa.fileId, "duplicates")?.payloadJson).toBe(
      JSON.stringify({ storedWindows: 1 }),
    );
    store.close();
  });

  it("replaceDuplicateWindows rolls back the windows when the enrichment write fails", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const [fa] = twoFiles(store);
    storeWindows(store, fa, [{ hash: 1n, startLine: 1, endLine: 5 }]);
    const bad = {
      fileId: fa.fileId,
      analyzer: "duplicates",
      analyzerVersion: 3,
      // NOT NULL column: forces the upsert, the last statement, to throw.
      contentSha: null as unknown as string,
      status: "complete" as const,
    };
    expect(() =>
      store.replaceDuplicateWindows(bad, [{ hash: 2n, startLine: 1, endLine: 5 }]),
    ).toThrow();
    // Same transaction: the old row survives, the new one never landed.
    const rows = rawDb(store).prepare("SELECT hash FROM duplicate_windows").all();
    expect(rows.map((r) => Number(r["hash"]))).toEqual([1]);
    store.close();
  });

  it("replaceDuplicateWindows is a no-op when the files row is gone", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const ghost = { ...fileState(makeProject()), fileId: toFileId("f-ghost") };
    store.upsertProject(makeProject());
    storeWindows(store, ghost, [{ hash: 1n, startLine: 1, endLine: 5 }]);
    expect(windowCount(store)).toBe(0);
    expect(store.getFileEnrichment(ghost.fileId, "duplicates")).toBeNull();
    store.close();
  });

  it("deleteFile cascades the file's windows away", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const [fa, fb] = twoFiles(store);
    storeWindows(store, fa, [{ hash: 1n, startLine: 1, endLine: 5 }]);
    storeWindows(store, fb, [{ hash: 1n, startLine: 1, endLine: 5 }]);
    store.deleteFile(fa.projectId, fa.relPath);
    expect(windowCount(store, fa.fileId)).toBe(0);
    expect(windowCount(store, fb.fileId)).toBe(1);
    store.close();
  });

  it.each(["deleteProject", "purgeProjectContents"] as const)(
    "%s cascades the project's windows away and no one else's",
    (method) => {
      const store = new StateStore(join(tmp, "state.db"));
      const [fa, fb] = twoFiles(store);
      const other: Project = Object.freeze({
        id: projectId("proj02"),
        name: "other",
        root: join(tmp, "other"),
      });
      store.upsertProject(other);
      const theirs = { ...fileState(other), fileId: toFileId("f-other") as FileId };
      store.upsertFile(theirs);
      for (const f of [fa, fb, theirs])
        storeWindows(store, f, [{ hash: 1n, startLine: 1, endLine: 5 }]);

      store[method](fa.projectId);

      expect(windowCount(store, fa.fileId)).toBe(0);
      expect(windowCount(store, fb.fileId)).toBe(0);
      expect(windowCount(store, theirs.fileId)).toBe(1);
      store.close();
    },
  );

  it("deleteFileEnrichment(.., 'duplicates') drops the windows; other analyzers leave them", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const [fa] = twoFiles(store);
    storeWindows(store, fa, [{ hash: 1n, startLine: 1, endLine: 5 }]);
    store.upsertFileEnrichment({
      fileId: fa.fileId,
      analyzer: "lizard",
      analyzerVersion: 1,
      contentSha: fa.contentSha,
      status: "complete",
      payloadJson: "{}",
    });

    store.deleteFileEnrichment(fa.fileId, "lizard");
    expect(windowCount(store, fa.fileId)).toBe(1);

    store.deleteFileEnrichment(fa.fileId, "duplicates");
    expect(windowCount(store, fa.fileId)).toBe(0);
    expect(store.getFileEnrichment(fa.fileId, "duplicates")).toBeNull();
    store.close();
  });

  it("grouping queries use the table and its indexes, never json_each", () => {
    const store = new StateStore(join(tmp, "state.db"));
    twoFiles(store);
    type Stmt = { source: string };
    const prepare = (store as unknown as { prepare(name: string): Stmt }).prepare.bind(store);
    const plan = (name: string, params: unknown[]): string => {
      const sql = prepare(name).source;
      expect(sql).not.toMatch(/json_each|payload_json/);
      return rawDb(store)
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((r) => String(r["detail"]))
        .join("\n");
    };
    const scoped = plan("find_duplicate_groups_in_project", ["proj01", 2]);
    // `dw` is duplicate_windows' alias in the scoped query.
    expect(scoped).toMatch(/SEARCH f USING (COVERING )?INDEX idx_files_project/);
    expect(scoped).toMatch(/SEARCH dw USING (COVERING )?INDEX idx_duplicate_windows_file/);
    expect(scoped).not.toMatch(/json_each/);
    const all = plan("find_duplicate_groups_all", [2]);
    expect(all).toMatch(/duplicate_windows/);
    expect(all).not.toMatch(/json_each|file_enrichments/);
    store.close();
  });

  it("v11 → v12 drops old duplicates payloads, keeps other analyzers, creates the table", async () => {
    const dbPath = join(tmp, "state.db");
    {
      const store = new StateStore(dbPath);
      const [fa] = twoFiles(store);
      store.upsertFileEnrichment({
        fileId: fa.fileId,
        analyzer: "lizard",
        analyzerVersion: 1,
        contentSha: fa.contentSha,
        status: "complete",
        payloadJson: '{"functions":[]}',
      });
      store.close();
    }
    {
      // Walk back to a v11 shape: no duplicate_windows, a stride-1 payload.
      const Database = (await import("better-sqlite3")).default;
      const raw = new Database(dbPath);
      raw.exec("DROP TABLE duplicate_windows");
      raw
        .prepare(
          "INSERT INTO file_enrichments (file_id, analyzer, analyzer_version, content_sha, status, payload_json) VALUES (?, 'duplicates', 2, 'deadbeef', 'complete', ?)",
        )
        .run(
          "f-a",
          JSON.stringify({
            windows: [
              { hash: "a".repeat(40), startLine: 1, endLine: 9, uniqueTokens: 20, length: 50 },
            ],
            windowSize: 50,
            minUniqueTokens: 15,
          }),
        );
      raw.exec("PRAGMA user_version = 11");
      raw.close();
    }
    const store = new StateStore(dbPath);
    const db = rawDb(store);
    expect(db.prepare("PRAGMA user_version").get()?.["user_version"]).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(12);
    expect(store.getFileEnrichment(toFileId("f-a"), "duplicates")).toBeNull();
    expect(store.getFileEnrichment(toFileId("f-a"), "lizard")?.payloadJson).toBe(
      '{"functions":[]}',
    );
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'duplicate_windows'").all(),
    ).toHaveLength(1);
    store.close();

    // Walking user_version back to 11 again replays schema_v12 harmlessly.
    {
      const Database = (await import("better-sqlite3")).default;
      const raw = new Database(dbPath);
      raw.exec("PRAGMA user_version = 11");
      raw.close();
    }
    expect(() => new StateStore(dbPath).close()).not.toThrow();
  });
});

describe("file stats aggregates (#455)", () => {
  function file(p: Project, relPath: string, indexedAt: string, error: string | null): FileState {
    return {
      fileId: toFileId(`file-${relPath}`) as FileId,
      projectId: p.id,
      relPath,
      size: 1,
      mtime: 1.0,
      contentSha: "sha",
      indexedAt,
      embeddingIdentity: "fake|hash|d=16|n=1",
      error,
    };
  }

  it("fileStatsByProject aggregates count, errors, and newest indexed_at per project", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const a: Project = { id: projectId("proj0a"), name: "a", root: join(tmp, "a") };
    const b: Project = { id: projectId("proj0b"), name: "b", root: join(tmp, "b") };
    store.upsertProject(a);
    store.upsertProject(b);
    store.upsertFile(file(a, "one.ts", "2024-01-01T00:00:00.000Z", null));
    store.upsertFile(file(a, "two.ts", "2024-03-01T00:00:00.000Z", "boom"));
    store.upsertFile(file(a, "three.ts", "2024-02-01T00:00:00.000Z", "boom"));
    store.upsertFile(file(b, "solo.ts", "2024-04-01T00:00:00.000Z", null));

    const stats = store.fileStatsByProject();
    expect(stats.get(a.id)).toEqual({
      files: 3,
      errors: 2,
      lastIndexed: "2024-03-01T00:00:00.000Z",
    });
    expect(stats.get(b.id)).toEqual({
      files: 1,
      errors: 0,
      lastIndexed: "2024-04-01T00:00:00.000Z",
    });
    // Matches what the listFiles-derived scalars produced before #455.
    const legacyErrors = store.listFiles(a.id).filter((f) => f.error !== null).length;
    expect(stats.get(a.id)?.errors).toBe(legacyErrors);
    store.close();
  });

  it("fileStatsForProject scopes to one project and zeroes on unknown ids", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const a: Project = { id: projectId("proj0a"), name: "a", root: join(tmp, "a") };
    store.upsertProject(a);
    store.upsertFile(file(a, "one.ts", "2024-01-01T00:00:00.000Z", null));

    expect(store.fileStatsForProject(a.id)).toEqual({
      files: 1,
      errors: 0,
      lastIndexed: "2024-01-01T00:00:00.000Z",
    });
    expect(store.fileStatsForProject(projectId("nosuch"))).toEqual({
      files: 0,
      errors: 0,
      lastIndexed: null,
    });
    store.close();
  });
});

describe("StateStore usage_stats (value-served accounting)", () => {
  it("accumulates deltas per project and rolls up under ''", () => {
    const store = new StateStore(join(tmp, "state.db"));

    store.applyUsageDeltas([
      {
        projectId: "",
        queries: 1,
        resultsBytes: 50,
        baselineBytes: 2000,
        filesReadAvoided: 2,
        zeroHitQueries: 0,
        elapsedMs: 12,
      },
      {
        projectId: "p1",
        queries: 1,
        resultsBytes: 50,
        baselineBytes: 2000,
        filesReadAvoided: 2,
        zeroHitQueries: 0,
        elapsedMs: 0,
      },
    ]);
    // A second query adds onto the same rows.
    store.applyUsageDeltas([
      {
        projectId: "",
        queries: 1,
        resultsBytes: 10,
        baselineBytes: 1000,
        filesReadAvoided: 1,
        zeroHitQueries: 1,
        elapsedMs: 8,
      },
      {
        projectId: "p1",
        queries: 1,
        resultsBytes: 10,
        baselineBytes: 1000,
        filesReadAvoided: 1,
        zeroHitQueries: 0,
        elapsedMs: 0,
      },
    ]);

    const rows = store.readUsageStats();
    const roll = rows.find((r) => r.projectId === "");
    const p1 = rows.find((r) => r.projectId === "p1");
    expect(roll).toEqual({
      projectId: "",
      queries: 2,
      resultsBytes: 60,
      baselineBytes: 3000,
      filesReadAvoided: 3,
      zeroHitQueries: 1,
      elapsedMs: 20,
    });
    expect(p1?.queries).toBe(2);
    expect(p1?.baselineBytes).toBe(3000);
    store.close();
  });

  it("clearUsageStats empties the table; applyUsageDeltas([]) is a no-op", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.applyUsageDeltas([]);
    expect(store.readUsageStats()).toHaveLength(0);
    store.applyUsageDeltas([
      {
        projectId: "p1",
        queries: 1,
        resultsBytes: 1,
        baselineBytes: 2,
        filesReadAvoided: 1,
        zeroHitQueries: 0,
        elapsedMs: 0,
      },
    ]);
    expect(store.readUsageStats()).toHaveLength(1);
    store.clearUsageStats();
    expect(store.readUsageStats()).toHaveLength(0);
    store.close();
  });

  // ---- footprint (#582, #583) -------------------------------------------

  function enrich(store: StateStore, fileId: FileId, payloadJson = "{}"): void {
    store.upsertFileEnrichment({
      fileId,
      analyzer: "duplicates",
      analyzerVersion: 1,
      contentSha: "deadbeef",
      status: "complete",
      payloadJson,
    });
  }

  function enrichmentCount(store: StateStore): number {
    type Db = { prepare(sql: string): { get(): { n: number } } };
    const db = (store as unknown as { db: Db })["db"];
    return db.prepare("SELECT COUNT(*) AS n FROM file_enrichments").get().n;
  }

  it("deleteFile removes the file's enrichment rows (#583)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);
    enrich(store, fs.fileId);
    expect(enrichmentCount(store)).toBe(1);

    store.deleteFile(project.id, fs.relPath);

    expect(enrichmentCount(store)).toBe(0);
    store.close();
  });

  it.each(["deleteProject", "purgeProjectContents"] as const)(
    "%s removes the project's enrichment rows and no one else's (#583)",
    (method) => {
      const project = makeProject();
      const other: Project = Object.freeze({
        id: projectId("proj02"),
        name: "other",
        root: join(tmp, "other"),
      });
      const store = new StateStore(join(tmp, "state.db"));
      store.upsertProject(project);
      store.upsertProject(other);
      const mine = fileState(project);
      const theirs = { ...fileState(other), fileId: toFileId("file-other") as FileId };
      store.upsertFile(mine);
      store.upsertFile(theirs);
      enrich(store, mine.fileId);
      enrich(store, theirs.fileId);

      store[method](project.id);

      expect(enrichmentCount(store)).toBe(1);
      expect(store.getFileEnrichment(theirs.fileId, "duplicates")).not.toBeNull();
      store.close();
    },
  );

  it("maintain() sweeps enrichment rows whose file is gone (#583)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);
    enrich(store, fs.fileId);
    // An orphan as left behind by pre-#583 deletes: no files row at all.
    enrich(store, toFileId("file-long-gone") as FileId);

    const result = store.maintain();

    expect(result.orphanEnrichments).toBe(1);
    expect(enrichmentCount(store)).toBe(1);
    store.close();
  });

  it("maintain() vacuums once enough of the file is free pages (#582)", () => {
    const project = makeProject();
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(project);
    const fs = fileState(project);
    store.upsertFile(fs);
    // ~4 MB of payload, then delete it: the pages go to the freelist and
    // the file keeps its size until a VACUUM.
    const big = JSON.stringify({ pad: "x".repeat(4 * 1024 * 1024) });
    enrich(store, fs.fileId, big);
    store.deleteFile(project.id, fs.relPath);

    const result = store.maintain();

    expect(result.vacuumed).toBe(true);
    expect(result.afterBytes).toBeLessThan(result.beforeBytes - 3 * 1024 * 1024);
    // A second pass has nothing to reclaim and must not rewrite the file.
    expect(store.maintain().vacuumed).toBe(false);
    store.close();
  });

  it("caps the WAL and truncates it on close (#582)", () => {
    const dbPath = join(tmp, "state.db");
    const store = new StateStore(dbPath);
    type Db = { pragma(sql: string, opts: { simple: true }): unknown };
    const db = (store as unknown as { db: Db })["db"];
    expect(db.pragma("journal_size_limit", { simple: true })).toBe(64 * 1024 * 1024);
    // synchronous: 1 = NORMAL
    expect(db.pragma("synchronous", { simple: true })).toBe(1);

    store.upsertProject(makeProject());
    store.close();

    // Last connection closed after a truncating checkpoint: no WAL bytes left.
    expect(existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0).toBe(0);
  });
});

describe("StateStore.findCollectionIdentity (#588)", () => {
  const ident = (model: string, dimension: number, normalize = true): EmbeddingIdentity => ({
    provider: "huggingface-transformers",
    model,
    dimension,
    normalize,
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null on an empty table", () => {
    const store = new StateStore(join(tmp, "state.db"));
    expect(store.findCollectionIdentity("huggingface-transformers", "org/m", true)).toBeNull();
    store.close();
  });

  it("returns the newest matching row and ignores other models and normalize values", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = new StateStore(join(tmp, "state.db"));
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    store.registerCollection("loctx_old", ident("org/m", 256));
    vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
    store.registerCollection("loctx_new", ident("org/m", 512));
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    store.registerCollection("loctx_other", ident("org/other", 128));
    store.registerCollection("loctx_n0", ident("org/m", 64, false));
    store.registerCollection("loctx_fake", { ...ident("org/m", 32), provider: "fake" });

    expect(store.findCollectionIdentity("huggingface-transformers", "org/m", true)).toEqual(
      ident("org/m", 512),
    );
    expect(store.findCollectionIdentity("huggingface-transformers", "org/m", false)).toEqual(
      ident("org/m", 64, false),
    );
    expect(store.findCollectionIdentity("huggingface-transformers", "org/none", true)).toBeNull();
    store.close();
  });
});

describe("StateStore project lifecycle columns (#592)", () => {
  const LIFECYCLE_COLUMNS = [
    "lifecycle",
    "lifecycle_changed_at",
    "lifecycle_pinned",
    "last_activity_at",
    "lifecycle_op",
    "archive_bytes",
  ] as const;

  function projectColumns(store: StateStore): string[] {
    return rawDb(store)
      .prepare("PRAGMA table_info(projects)")
      .all()
      .map((r) => String(r["name"]));
  }

  /** Close the store and walk the DB back to a pre-v14 shape at `version`. */
  async function walkBack(dbPath: string, version: number, dropColumns: boolean): Promise<void> {
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(dbPath);
    if (dropColumns) {
      for (const column of LIFECYCLE_COLUMNS)
        raw.exec(`ALTER TABLE projects DROP COLUMN ${column}`);
    }
    raw.exec(`PRAGMA user_version = ${version}`);
    raw.close();
  }

  it("a fresh DB is at the head (v14 or later) and a new row starts awake, unpinned, never used", () => {
    // The ladder continues past v14 (v15, #610); the store ends at the head.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(14);
    const store = new StateStore(join(tmp, "state.db"));
    expect(rawDb(store).prepare("PRAGMA user_version").get()?.["user_version"]).toBe(
      SCHEMA_VERSION,
    );
    expect(projectColumns(store)).toEqual(expect.arrayContaining([...LIFECYCLE_COLUMNS]));

    const p = makeProject();
    store.upsertProject(p);
    store.upsertProjectWithActive({ id: projectId("proj02"), name: "b", root: "/b" }, true);
    for (const row of store.listProjects()) {
      expect(row).toMatchObject({
        lifecycle: "awake",
        pinned: false,
        lastActivityAt: null,
        lifecycleChangedAt: null,
        lifecycleOp: null,
        archiveBytes: null,
      });
    }
    store.close();
  });

  it("listProjects keeps the pre-v14 fields first, in order, then the lifecycle fields", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProjectWithActive(makeProject(), true);
    const [row] = store.listProjects();
    expect(Object.keys(row ?? {})).toEqual([
      "id",
      "name",
      "root",
      "lastIndexedAt",
      "lastReconciledAt",
      "active",
      "lifecycle",
      "lifecycleChangedAt",
      "pinned",
      "lastActivityAt",
      "lifecycleOp",
      "archiveBytes",
      "rebuildPendingAt",
      "missingSince",
      "archiveReason",
    ]);
    expect(store.getProjectRecord(makeProject().id)).toEqual(row);
    expect(store.getProjectRecord(projectId("nope"))).toBeNull();
    store.close();
  });

  it("a v11-shaped DB migrates; existing rows get the migration time, not last_indexed_at", async () => {
    const dbPath = join(tmp, "state.db");
    {
      const store = new StateStore(dbPath);
      store.upsertProjectWithActive(makeProject(), true);
      store.upsertProjectWithActive({ id: projectId("proj02"), name: "b", root: "/b" }, true);
      store.markProjectIndexed(makeProject().id, new Date("2020-01-01T00:00:00.000Z"));
      store.close();
    }
    await walkBack(dbPath, 11, true);

    const before = new Date().toISOString();
    const store = new StateStore(dbPath);
    const after = new Date().toISOString();
    expect(rawDb(store).prepare("PRAGMA user_version").get()?.["user_version"]).toBe(
      SCHEMA_VERSION,
    );
    const rows = store.listProjects();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.lifecycle).toBe("awake");
      expect(row.pinned).toBe(false);
      expect(row.lastActivityAt).not.toBeNull();
      expect(row.lastActivityAt).toBe(row.lifecycleChangedAt);
      // ISO strings compare chronologically; the stamp is the migration
      // time, not the 2020 last_indexed_at.
      expect((row.lastActivityAt ?? "") >= before.slice(0, 19)).toBe(true);
      expect((row.lastActivityAt ?? "") <= after).toBe(true);
    }
    store.close();
  });

  it("re-running v14 with all six columns present is a no-op (#196)", async () => {
    const dbPath = join(tmp, "state.db");
    {
      const store = new StateStore(dbPath);
      store.upsertProjectWithActive(makeProject(), true);
      store.touchProject(makeProject().id, new Date("2026-03-01T00:00:00.000Z"));
      store.setProjectPinned(makeProject().id, true);
      store.close();
    }
    await walkBack(dbPath, 13, false);
    const store = new StateStore(dbPath);
    expect(rawDb(store).prepare("PRAGMA user_version").get()?.["user_version"]).toBe(
      SCHEMA_VERSION,
    );
    // The section was skipped: the touch and the pin survived.
    expect(store.getProjectRecord(makeProject().id)).toMatchObject({
      lastActivityAt: "2026-03-01T00:00:00.000Z",
      pinned: true,
    });
    store.close();
  });

  it("v16 (#616): a fresh DB has missing_since and archive_reason, null on new rows", () => {
    expect(SCHEMA_VERSION).toBe(16);
    const store = new StateStore(join(tmp, "state.db"));
    expect(projectColumns(store)).toEqual(
      expect.arrayContaining(["missing_since", "archive_reason"]),
    );
    store.upsertProjectWithActive(makeProject(), true);
    expect(store.getProjectRecord(makeProject().id)).toMatchObject({
      missingSince: null,
      archiveReason: null,
    });
    store.close();
  });

  it("v16 (#616): a v15 DB upgrades in place; rows keep their data; a walk-back skips the ALTERs", async () => {
    const dbPath = join(tmp, "state.db");
    {
      const store = new StateStore(dbPath);
      store.upsertProjectWithActive(makeProject(), true);
      store.setProjectPinned(makeProject().id, true);
      store.close();
    }
    // A v15 shape: drop the two v16 columns and walk user_version back.
    {
      const Database = (await import("better-sqlite3")).default;
      const raw = new Database(dbPath);
      raw.exec("ALTER TABLE projects DROP COLUMN missing_since");
      raw.exec("ALTER TABLE projects DROP COLUMN archive_reason");
      raw.exec("PRAGMA user_version = 15");
      raw.close();
    }
    const upgraded = new StateStore(dbPath);
    expect(rawDb(upgraded).prepare("PRAGMA user_version").get()?.["user_version"]).toBe(16);
    expect(upgraded.getProjectRecord(makeProject().id)).toMatchObject({
      pinned: true,
      missingSince: null,
      archiveReason: null,
    });
    const at = new Date("2026-12-01T10:00:00.000Z");
    expect(upgraded.setProjectMissing(makeProject().id, at)).toBe(true);
    upgraded.close();
    // Walked back over v16 with the columns present: the rung is skipped
    // (no duplicate-column error) and the stamp survives.
    {
      const Database = (await import("better-sqlite3")).default;
      const raw = new Database(dbPath);
      raw.exec("PRAGMA user_version = 15");
      raw.close();
    }
    const again = new StateStore(dbPath);
    expect(again.getProjectRecord(makeProject().id)?.missingSince).toBe(at.toISOString());
    again.close();
  });

  it("setProjectMissing stamps the first sighting only and clears; archive_reason follows commit and restore", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const p = makeProject();
    store.upsertProjectWithActive(p, true);
    const t1 = new Date("2026-12-01T10:00:00.000Z");
    const t2 = new Date("2026-12-01T11:00:00.000Z");
    expect(store.setProjectMissing(p.id, t1)).toBe(true);
    expect(store.setProjectMissing(p.id, t2)).toBe(false);
    expect(store.getProjectRecord(p.id)?.missingSince).toBe(t1.toISOString());
    expect(store.setProjectMissing(p.id, null)).toBe(true);
    expect(store.setProjectMissing(p.id, null)).toBe(false);
    expect(store.getProjectRecord(p.id)?.missingSince).toBeNull();

    store.commitArchive(p.id, t1, 1234, "folder-missing");
    expect(store.getProjectRecord(p.id)).toMatchObject({
      lifecycle: "archived",
      archiveBytes: 1234,
      archiveReason: "folder-missing",
    });
    store.discardArchiveState(p.id, t2);
    expect(store.getProjectRecord(p.id)).toMatchObject({ lifecycle: "awake", archiveReason: null });
    store.close();
  });

  it("touchProject only moves forward and reports whether a row changed", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const p = makeProject();
    store.upsertProject(p);
    const t1 = new Date("2026-05-01T10:00:00.000Z");
    const t0 = new Date("2026-05-01T09:00:00.000Z");
    const t2 = new Date("2026-05-01T11:00:00.000Z");

    expect(store.touchProject(p.id, t1)).toBe(true);
    expect(store.getProjectRecord(p.id)?.lastActivityAt).toBe(t1.toISOString());
    expect(store.touchProject(p.id, t0)).toBe(false);
    expect(store.touchProject(p.id, t1)).toBe(false);
    expect(store.getProjectRecord(p.id)?.lastActivityAt).toBe(t1.toISOString());
    expect(store.touchProject(p.id, t2)).toBe(true);
    expect(store.getProjectRecord(p.id)?.lastActivityAt).toBe(t2.toISOString());
    expect(store.touchProject(projectId("unknown"), t2)).toBe(false);
    store.close();
  });

  it("setProjectLifecycle and setProjectPinned write their columns", () => {
    const store = new StateStore(join(tmp, "state.db"));
    const p = makeProject();
    store.upsertProject(p);
    const at = new Date("2026-06-01T00:00:00.000Z");
    expect(store.setProjectLifecycle(p.id, "sleeping", at)).toBe(true);
    expect(store.setProjectPinned(p.id, true)).toBe(true);
    expect(store.getProjectRecord(p.id)).toMatchObject({
      lifecycle: "sleeping",
      lifecycleChangedAt: at.toISOString(),
      pinned: true,
    });
    expect(store.setProjectLifecycle(projectId("unknown"), "awake", at)).toBe(false);
    expect(store.setProjectPinned(projectId("unknown"), false)).toBe(false);
    store.close();
  });

  it("CHECK constraints reject an unknown lifecycle or lifecycle_op", () => {
    const store = new StateStore(join(tmp, "state.db"));
    store.upsertProject(makeProject());
    type Exec = { exec(sql: string): void };
    const db = (store as unknown as { db: Exec })["db"];
    expect(() => db.exec("UPDATE projects SET lifecycle = 'bogus'")).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => db.exec("UPDATE projects SET lifecycle_op = 'bogus'")).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => db.exec("UPDATE projects SET lifecycle_op = 'archiving'")).not.toThrow();
    expect(store.listProjects()[0]?.lifecycleOp).toBe("archiving");
    store.close();
  });
});
