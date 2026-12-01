/**
 * Archive payload I/O on the state connection (#594).
 *
 * The payload is a plain SQLite file ATTACHed as `lifecycle_arc` while
 * an archive or restore runs; every copy between it and the live tables
 * is an `INSERT ... SELECT` inside SQLite (see `sql/archive.sql`). This
 * module holds those operations so `state.ts` stays a thin facade:
 * `StateStore.archive` is one instance bound to the store's connection.
 *
 * Every batch method is one synchronous transaction. Callers that yield
 * between batches page by keyset (`after` + `limit`), never with an open
 * `.iterate()` cursor, which would block every other statement on the
 * connection.
 */

import type Database from "better-sqlite3";
import type { ProjectId } from "../models.js";
import { loadQueries } from "../sql/loader.js";
import type { VectorRecord } from "./vectors.js";

const QUERIES = loadQueries("../sql/archive.sql", import.meta.url);

/** Schema name the payload is attached under. */
export const ARCHIVE_SCHEMA = "lifecycle_arc";

/** Per-project tables carried in the payload (`chunks_fts` is rebuilt, not exported). */
export type ArchiveTable =
  | "files"
  | "chunks"
  | "chunk_text"
  | "symbol_refs"
  | "file_links"
  | "file_enrichments"
  | "duplicate_windows"
  | "project_health";

export const ARCHIVE_TABLES: ReadonlyArray<ArchiveTable> = Object.freeze([
  "files",
  "chunks",
  "chunk_text",
  "symbol_refs",
  "file_links",
  "file_enrichments",
  "duplicate_windows",
  "project_health",
]);

export type ArchiveCounts = Readonly<Record<ArchiveTable | "vectors", number>>;

/** A payload vector row: every Lance column except `project_id` (implied). */
export type ArchivedVectorRow = Omit<VectorRecord, "projectId">;

export type ColumnCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly table: string; readonly missing: ReadonlyArray<string> };

/**
 * Tables imported by column intersection, with the column their batch
 * join uses (null: imported whole, at the commit point).
 */
const GENERIC_IMPORT: ReadonlyArray<{ readonly table: ArchiveTable; readonly key: string | null }> =
  [
    { table: "files", key: "file_id" },
    { table: "chunks", key: "file_id" },
    { table: "symbol_refs", key: "file_id" },
    { table: "file_links", key: "from_file_id" },
    { table: "file_enrichments", key: "file_id" },
    { table: "project_health", key: null },
  ];

/** Fixed-shape payload tables: the columns the import names explicitly. */
const FIXED_COLUMNS: Readonly<Record<string, ReadonlyArray<string>>> = Object.freeze({
  chunk_text: ["chunk_id", "document"],
  duplicate_windows: ["hash", "file_id", "start_line", "end_line"],
  vectors: [
    "chunk_id",
    "file_id",
    "rel_path",
    "language",
    "kind",
    "symbols",
    "start_line",
    "end_line",
    "vector",
  ],
});

const EXPORT_BATCH_STATEMENTS = [
  "archive_export_files_batch",
  "archive_export_chunks_batch",
  "archive_export_chunk_text_batch",
  "archive_export_symbol_refs_batch",
  "archive_export_file_links_batch",
  "archive_export_file_enrichments_batch",
  "archive_export_duplicate_windows_batch",
] as const;

/** #587 delete order, keyed on `temp.lifecycle_batch`. */
const PURGE_BATCH_STATEMENTS = [
  "lifecycle_purge_fts_batch",
  "lifecycle_purge_chunk_text_batch",
  "lifecycle_purge_chunks_batch",
  "lifecycle_purge_symbol_refs_batch",
  "lifecycle_purge_file_enrichments_batch",
  "lifecycle_purge_files_batch",
] as const;

interface TableColumn {
  readonly name: string;
  readonly notnull: number;
  readonly dflt_value: unknown;
  readonly pk: number;
}

interface VectorDbRow {
  chunk_id: string;
  file_id: string;
  rel_path: string;
  language: string | null;
  kind: string | null;
  symbols: string | null;
  start_line: number | null;
  end_line: number | null;
  vector: Buffer;
}

export interface BatchResult {
  /** Highest file id in the batch; null when the batch was empty. */
  readonly lastFileId: string | null;
  readonly files: number;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export class StateArchive {
  /** Statements over main / temp only; valid for the connection's life. */
  private readonly stmts = new Map<string, Database.Statement>();
  /** Statements that name `lifecycle_arc`; dropped on detach. */
  private readonly arcStmts = new Map<string, Database.Statement>();
  private batchTableReady = false;
  private attached = false;

  constructor(private readonly db: Database.Database) {}

  // ---- attach ---------------------------------------------------------

  isAttached(): boolean {
    return this.attached;
  }

  /**
   * ATTACH the payload file, bound as a parameter (no path quoting).
   * `create` makes the payload tables; the file must not exist yet.
   * The journal is kept in memory: the payload is disposable, and
   * better-sqlite3's defensive mode ignores `journal_mode = OFF`.
   */
  attachArchive(path: string, mode: "create" | "read"): void {
    if (this.attached) throw new Error("an archive payload is already attached");
    this.db.prepare(`ATTACH DATABASE ? AS ${ARCHIVE_SCHEMA}`).run(path);
    this.attached = true;
    this.db.pragma(`${ARCHIVE_SCHEMA}.journal_mode = MEMORY`);
    this.db.pragma(`${ARCHIVE_SCHEMA}.synchronous = OFF`);
    if (mode === "create") this.db.exec(this.sql("archive_create_tables"));
  }

  detachArchive(): void {
    if (!this.attached) return;
    this.arcStmts.clear();
    this.db.exec(`DETACH DATABASE ${ARCHIVE_SCHEMA}`);
    this.attached = false;
  }

  // ---- export (archive A2..A4) ----------------------------------------

  /** Copy one batch of files and their per-file rows into the payload. */
  exportFileBatch(projectId: ProjectId, afterFileId: string, limit: number): BatchResult {
    return this.db.transaction(() => {
      this.fillBatch("lifecycle_batch_fill_project", [projectId, afterFileId, limit]);
      for (const name of EXPORT_BATCH_STATEMENTS) this.arc(name).run();
      return this.batchSummary();
    })();
  }

  exportProjectHealth(projectId: ProjectId): number {
    return this.arc("archive_export_project_health").run(projectId).changes;
  }

  /** One transaction per call; `vector` is stored as raw float32 bytes. */
  insertArchivedVectors(rows: ReadonlyArray<ArchivedVectorRow>): void {
    const insert = this.arc("archive_insert_vector");
    this.db.transaction(() => {
      for (const r of rows) {
        insert.run(
          r.chunkId,
          r.fileId,
          r.relPath,
          r.language,
          r.kind,
          r.symbols,
          r.startLine,
          r.endLine,
          Buffer.from(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength),
        );
      }
    })();
  }

  dropVectorsWithoutChunks(): number {
    return this.arc("archive_drop_vectors_without_chunks").run().changes;
  }

  markFilesWithoutVectors(): number {
    return this.arc("archive_mark_files_without_vectors").run().changes;
  }

  markFilesWithoutText(): number {
    return this.arc("archive_mark_files_without_text").run().changes;
  }

  archiveCounts(): ArchiveCounts {
    const out: Record<string, number> = {};
    for (const t of [...ARCHIVE_TABLES, "vectors"]) {
      const row = this.arcRaw(
        `count_${t}`,
        `SELECT COUNT(*) AS n FROM ${ARCHIVE_SCHEMA}.${t}`,
      ).get() as { n: number } | undefined;
      out[t] = Number(row?.n ?? 0);
    }
    return Object.freeze(out) as ArchiveCounts;
  }

  // ---- import (restore R4..R7) ----------------------------------------

  /**
   * Can this payload be imported into the live schema? Fails when a live
   * generic table has a required column (NOT NULL without a default, or
   * part of the primary key) that the payload lacks, or when a fixed-shape
   * payload table lacks a column the import names. Extra payload columns
   * are ignored.
   */
  compatibleColumns(): ColumnCheck {
    for (const { table } of GENERIC_IMPORT) {
      const live = this.columns("main", table);
      const arc = new Set(this.columns(ARCHIVE_SCHEMA, table).map((c) => c.name));
      const missing = live
        .filter((c) => (c.notnull === 1 && c.dflt_value === null) || c.pk > 0)
        .map((c) => c.name)
        .filter((n) => !arc.has(n));
      if (missing.length > 0) return Object.freeze({ ok: false, table, missing });
    }
    for (const [table, required] of Object.entries(FIXED_COLUMNS)) {
      const arc = new Set(this.columns(ARCHIVE_SCHEMA, table).map((c) => c.name));
      const missing = required.filter((n) => !arc.has(n));
      if (missing.length > 0) return Object.freeze({ ok: false, table, missing });
    }
    return Object.freeze({ ok: true });
  }

  /** Payload file rows that belong to another project (a mislabelled archive). */
  foreignPayloadFiles(projectId: ProjectId): number {
    const row = this.arcRaw(
      "foreign_files",
      `SELECT COUNT(*) AS n FROM ${ARCHIVE_SCHEMA}.files WHERE project_id IS NOT ?`,
    ).get(projectId) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * Keyset page of payload vectors. Throws when a blob is not exactly
   * `dimension` float32s: the payload hash matched, so that is a writer
   * bug, not disk corruption.
   */
  readArchivedVectors(afterChunkId: string, limit: number, dimension: number): ArchivedVectorRow[] {
    const rows = this.arc("archive_read_vectors").all(afterChunkId, limit) as VectorDbRow[];
    return rows.map((r) => {
      if (r.vector.byteLength !== dimension * 4) {
        throw new Error(
          `archived vector for ${r.chunk_id} has ${r.vector.byteLength} bytes; expected ${dimension * 4}`,
        );
      }
      // Copy into a fresh, aligned buffer: the blob's own buffer may be
      // pooled at an offset that is not a multiple of 4.
      const vector = new Float32Array(dimension);
      new Uint8Array(vector.buffer).set(r.vector);
      return {
        chunkId: r.chunk_id,
        fileId: r.file_id,
        relPath: r.rel_path,
        language: r.language,
        kind: r.kind,
        symbols: r.symbols,
        startLine: r.start_line,
        endLine: r.end_line,
        vector,
      };
    });
  }

  /**
   * Import one batch of payload files in one transaction: clear any stale
   * live rows for the batch's file ids (a write that slipped past the
   * freeze guard), then files, chunks, chunk_text (fresh ids), chunks_fts
   * keyed by those ids, the per-file tables, and duplicate_windows.
   */
  importFileBatch(afterFileId: string, limit: number): BatchResult {
    const generic = this.genericImports();
    return this.db.transaction(() => {
      this.fillBatch("lifecycle_batch_fill_archive", [afterFileId, limit]);
      for (const name of PURGE_BATCH_STATEMENTS) this.main(name).run();
      generic.get("files")?.run();
      generic.get("chunks")?.run();
      this.arc("archive_import_chunk_text_batch").run();
      this.arc("archive_import_chunks_fts_batch").run();
      generic.get("symbol_refs")?.run();
      generic.get("file_links")?.run();
      generic.get("file_enrichments")?.run();
      this.arc("archive_import_duplicate_windows_batch").run();
      return this.batchSummary();
    })();
  }

  /**
   * Restore commit point (R7): project health rows plus the lifecycle
   * flip, one transaction. OR IGNORE on health: a snapshot written for
   * the project between cleanup and commit must not fail the commit.
   */
  commitRestore(projectId: ProjectId, at: Date): void {
    const health = this.genericImports().get("project_health");
    this.durably(() =>
      this.db.transaction(() => {
        health?.run();
        this.main("commit_project_restore").run({ at: at.toISOString(), id: projectId });
      })(),
    );
  }

  /**
   * Run a commit-point write with `synchronous = FULL`, so the WAL is
   * fsynced before it returns. The store runs at NORMAL, where a power
   * loss may drop the last commits; a commit point must not be dropped
   * once the steps after it (deleting vectors, the archive file) are
   * themselves durable.
   */
  durably<T>(fn: () => T): T {
    const previous = this.db.pragma("synchronous", { simple: true });
    this.db.pragma("synchronous = FULL");
    try {
      return fn();
    } finally {
      this.db.pragma(`synchronous = ${Number(previous)}`);
    }
  }

  // ---- purge (archive A8) ---------------------------------------------

  /** Delete the first `limit` files of a project and their rows. Returns files removed. */
  purgeFileBatch(projectId: ProjectId, limit: number): number {
    return this.db.transaction(() => {
      this.fillBatch("lifecycle_batch_fill_project_first", [projectId, limit]);
      for (const name of PURGE_BATCH_STATEMENTS) this.main(name).run();
      return this.batchSummary().files;
    })();
  }

  /** After the last batch: project-level rows that are not keyed by a live file. */
  purgeProjectTail(projectId: ProjectId): void {
    this.db.transaction(() => {
      this.main("lifecycle_purge_project_symbol_refs").run(projectId);
      this.main("lifecycle_purge_project_health").run(projectId);
    })();
  }

  // ---- estimate (R11) -------------------------------------------------

  estimateArchiveBytes(projectId: ProjectId, dimension: number): number {
    const r = this.main("estimate_project_archive_bytes").get({ pid: projectId }) as {
      text_bytes: number;
      chunk_meta_bytes: number;
      chunks: number;
      enrichment_bytes: number;
      enrichments: number;
      files: number;
      symbol_refs: number;
    };
    const chunks = Number(r.chunks);
    return (
      Number(r.text_bytes) +
      Number(r.chunk_meta_bytes) +
      96 * chunks +
      Number(r.enrichment_bytes) +
      128 * Number(r.enrichments) +
      256 * Number(r.files) +
      96 * Number(r.symbol_refs) +
      chunks * (dimension * 4 + 160)
    );
  }

  // ---- internals ------------------------------------------------------

  private sql(name: string): string {
    const text = QUERIES[name];
    if (text === undefined) throw new Error(`Unknown archive SQL section: ${name}`);
    return text;
  }

  private ensureBatchTable(): void {
    if (this.batchTableReady) return;
    this.db.exec(this.sql("lifecycle_batch_create"));
    this.batchTableReady = true;
  }

  private main(name: string): Database.Statement {
    this.ensureBatchTable();
    let stmt = this.stmts.get(name);
    if (stmt === undefined) {
      stmt = this.db.prepare(this.sql(name));
      this.stmts.set(name, stmt);
    }
    return stmt;
  }

  private arc(name: string): Database.Statement {
    return this.arcRaw(name, this.sql(name));
  }

  private arcRaw(key: string, text: string): Database.Statement {
    if (!this.attached) throw new Error("no archive payload attached");
    this.ensureBatchTable();
    let stmt = this.arcStmts.get(key);
    if (stmt === undefined) {
      stmt = this.db.prepare(text);
      this.arcStmts.set(key, stmt);
    }
    return stmt;
  }

  private fillBatch(name: string, params: ReadonlyArray<unknown>): void {
    this.main("lifecycle_batch_clear").run();
    const stmt = name === "lifecycle_batch_fill_archive" ? this.arc(name) : this.main(name);
    stmt.run(...params);
  }

  private batchSummary(): BatchResult {
    const row = this.main("lifecycle_batch_summary").get() as {
      last_file_id: string | null;
      n: number;
    };
    return Object.freeze({ lastFileId: row.last_file_id, files: Number(row.n) });
  }

  private columns(schema: string, table: string): TableColumn[] {
    return this.db
      .prepare(`PRAGMA ${schema}.table_info(${quoteIdent(table)})`)
      .all() as TableColumn[];
  }

  /**
   * INSERT ... SELECT statements for the generic tables over the
   * intersection of live and payload columns, in live column order.
   * Built once per attach (the cache is cleared on detach).
   */
  private genericImports(): ReadonlyMap<ArchiveTable, Database.Statement> {
    const out = new Map<ArchiveTable, Database.Statement>();
    for (const { table, key } of GENERIC_IMPORT) {
      const arc = new Set(this.columns(ARCHIVE_SCHEMA, table).map((c) => c.name));
      const cols = this.columns("main", table)
        .map((c) => c.name)
        .filter((n) => arc.has(n));
      if (cols.length === 0) continue;
      const list = cols.map(quoteIdent).join(", ");
      const select = cols.map((c) => `a.${quoteIdent(c)}`).join(", ");
      const text =
        key === null
          ? `INSERT OR IGNORE INTO main.${table} (${list}) SELECT ${select} FROM ${ARCHIVE_SCHEMA}.${table} a`
          : `INSERT INTO main.${table} (${list}) SELECT ${select} FROM ${ARCHIVE_SCHEMA}.${table} a JOIN temp.lifecycle_batch b ON b.file_id = a.${quoteIdent(key)}`;
      out.set(table, this.arcRaw(`import_${table}`, text));
    }
    return out;
  }
}
