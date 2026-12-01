/**
 * LanceDB-backed vector store with collection identity guards.
 *
 * Embedded, file-backed, no server process. The lancedb client is loaded
 * lazily via dynamic import so the rest of @loctx/core stays importable
 * without paying for native bindings up front.
 *
 * Layout: one Lance table per `EmbeddingIdentity` (different model →
 * different dimension → different table). The table name carries the
 * identity hash; the StateStore independently records which name maps
 * to which identity, so reusing a directory with a new model raises
 * `CollectionIdentityMismatch` before the first write.
 */

import { mkdirSync } from "node:fs";
import { Field, FixedSizeList, Float32, Int32, Schema, Utf8 } from "apache-arrow";
import { AsyncMutex } from "../indexing/concurrency.js";
import {
  type ChunkId,
  collectionSuffix,
  type EmbeddingIdentity,
  type FileId,
  type ProjectId,
} from "../models.js";
import { quoteSql as quote } from "./quote.js";
import type { StateStore } from "./state.js";

const TABLE_PREFIX = "loctx_";

export interface EmbeddedChunk {
  readonly chunkId: ChunkId;
  readonly fileId: FileId;
  readonly projectId: ProjectId;
  readonly relPath: string;
  readonly embedding: ReadonlyArray<number>;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
}

/**
 * SQL `WHERE` predicate over the columns written by `upsertChunks`:
 * `chunk_id`, `project_id`, `file_id`, `rel_path`, `language`, `kind`,
 * `start_line`, `end_line`, `symbols`. Pass strings as `'value'`.
 */
export interface VectorQuery {
  readonly embedding: ReadonlyArray<number>;
  readonly k?: number;
  readonly where?: string;
}

export interface VectorMatch {
  readonly chunkId: string;
  readonly score: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** One row of {@link VectorStore.scanChunks}: chunk identity + its vector. */
export interface ScannedChunk {
  readonly chunkId: string;
  readonly fileId: string;
  readonly relPath: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Float32 view, passed through zero-copy where Lance already gives one. */
  readonly vector: Float32Array;
}

/**
 * One stored vector row with every Lance column, for archive export and
 * restore import (#594). `vector` is the stored float32s, unconverted.
 */
export interface VectorRecord {
  readonly chunkId: string;
  readonly projectId: ProjectId;
  readonly fileId: string;
  readonly relPath: string;
  readonly language: string | null;
  readonly kind: string | null;
  readonly symbols: string | null;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly vector: Float32Array;
}

/** Default and ceiling for {@link VectorStore.scanProjectVectors} batches. */
export const VECTOR_SCAN_BATCH = 1024;

const RECORD_COLUMNS = [
  "chunk_id",
  "file_id",
  "rel_path",
  "language",
  "kind",
  "symbols",
  "start_line",
  "end_line",
  "vector",
] as const;

export function collectionNameFor(identity: EmbeddingIdentity): string {
  return `${TABLE_PREFIX}${collectionSuffix(identity)}`;
}

// Minimal type sketch of the lancedb objects we touch. Pulling the real
// types in from `@lancedb/lancedb` would force every importer of
// @loctx/core to resolve the native bindings; the dynamic-import guard
// is the whole point.
interface LanceTable {
  schema(): Promise<{ readonly fields: ReadonlyArray<{ readonly name: string }> }>;
  dropColumns(columns: string[]): Promise<unknown>;
  add(records: ReadonlyArray<Record<string, unknown>>): Promise<unknown>;
  delete(predicate: string): Promise<unknown>;
  countRows(filter?: string): Promise<number>;
  createIndex(column: string, options?: { replace?: boolean }): Promise<void>;
  listIndices(): Promise<Array<{ name?: string; columns?: ReadonlyArray<string> }>>;
  optimize(options?: { cleanupOlderThan?: Date; deleteUnverified?: boolean }): Promise<unknown>;
  mergeInsert(on: string | string[]): {
    whenMatchedUpdateAll(): {
      whenNotMatchedInsertAll(): {
        execute(records: ReadonlyArray<Record<string, unknown>>): Promise<unknown>;
      };
    };
  };
  query(): LanceQueryBuilder;
  search(vector: ReadonlyArray<number>): {
    distanceType(t: "l2" | "cosine" | "dot"): {
      where(predicate: string): {
        limit(n: number): { toArray(): Promise<Array<Record<string, unknown>>> };
      };
      limit(n: number): { toArray(): Promise<Array<Record<string, unknown>>> };
    };
  };
}

/** Chainable non-vector scan (lancedb `table.query()`), minimally sketched. */
interface LanceQueryBuilder {
  where(predicate: string): LanceQueryBuilder;
  select(columns: ReadonlyArray<string>): LanceQueryBuilder;
  limit(n: number): LanceQueryBuilder;
  toArray(): Promise<Array<Record<string, unknown>>>;
  /**
   * Streaming execution: an async iterable of Arrow record batches with
   * backpressure. Declared `protected` in the 0.27.2 typings but public
   * at runtime; it is the only entry point that takes `maxBatchLength`
   * (`[Symbol.asyncIterator]` always uses Lance's default of 1024).
   */
  execute(options?: { readonly maxBatchLength?: number }): AsyncIterable<LanceRecordBatch>;
}

/** The slice of an Arrow `RecordBatch` the archive export reads. */
interface LanceRecordBatch {
  readonly numRows: number;
  toArray(): Array<Record<string, unknown>>;
}

interface LanceConnection {
  tableNames(): Promise<string[]>;
  openTable(name: string): Promise<LanceTable>;
  createEmptyTable(name: string, schema: Schema): Promise<LanceTable>;
}

interface LanceModule {
  connect(uri: string): Promise<LanceConnection>;
}

/**
 * Closure-bound factory for a vector store. The only persistent state is
 * the lazily-opened Lance table reference, which lives in the closure
 * rather than on a class instance — `this` ceremony bought nothing here.
 */
export interface VectorStore {
  readonly count: () => Promise<number>;
  readonly upsertChunks: (chunks: ReadonlyArray<EmbeddedChunk>) => Promise<void>;
  readonly deleteFileChunks: (projectId: ProjectId, relPath: string) => Promise<void>;
  readonly deleteProjectChunks: (projectId: ProjectId) => Promise<void>;
  readonly query: (request: VectorQuery) => Promise<VectorMatch[]>;
  /**
   * Non-vector scan returning chunk identities WITH their embeddings,
   * for query-time analysis over the stored vectors (semantic
   * near-duplicates, #523). Row-capped by `limit` — callers must treat
   * a full page as "possibly truncated" and say so. Read-only; does not
   * take the writer mutex.
   */
  readonly scanChunks: (opts: {
    readonly projectId?: ProjectId;
    /** Narrow to one file's chunks (doc-drift, #527). */
    readonly fileId?: string;
    readonly limit: number;
  }) => Promise<ScannedChunk[]>;
  /**
   * Build a vector index (LanceDB picks the kind — typically IVF_PQ
   * or HNSW depending on dimension) when the corpus has grown past
   * `minRowsForIndex`. No-op when the corpus is small enough that
   * flat scan is faster than the index, or when an index is already
   * present. Cheap to call repeatedly — protected by a "last
   * checked" gate. See #210.
   */
  readonly ensureVectorIndex: (
    minRowsForIndex?: number,
  ) => Promise<{ built: boolean; rows: number }>;
  /**
   * Compact the Lance dataset: merge the per-upsert fragments and prune old
   * version manifests (#index-size). LanceDB is append-only — every
   * upsert/delete writes a new fragment + version, and nothing is reclaimed
   * until this runs. On a long-lived daemon the `_versions` history dwarfs
   * the live data (observed 5.9 GB of history over 179 MB of data). Runs
   * through the writer mutex so it's serialized with upserts/deletes; the
   * daemon is the sole writer, so `deleteUnverified` is safe here.
   */
  readonly compact: () => Promise<void>;
  /**
   * Every vector row of one project, in batches of at most
   * `maxBatchLength` rows (#594 R9), with no row limit. Streams with
   * Lance's backpressure, so only the batch in hand is materialised.
   * Read-only; does not take the writer mutex.
   */
  readonly scanProjectVectors: (
    projectId: ProjectId,
    maxBatchLength?: number,
  ) => AsyncIterable<ReadonlyArray<VectorRecord>>;
  /**
   * Append rows as given (restore, #594). `add`, not `mergeInsert`: the
   * caller deletes the project's rows first. Under the writer mutex.
   */
  readonly insertVectorRecords: (rows: ReadonlyArray<VectorRecord>) => Promise<void>;
  /** Vector rows for one project in the current collection. */
  readonly countProjectVectors: (projectId: ProjectId) => Promise<number>;
}

export function createVectorStore(
  vectorDir: string,
  identity: EmbeddingIdentity,
  state: StateStore,
): VectorStore {
  mkdirSync(vectorDir, { recursive: true });
  const collectionName = collectionNameFor(identity);
  state.registerCollection(collectionName, identity);

  let table: LanceTable | null = null;
  let openPromise: Promise<LanceTable> | null = null;

  // LanceDB's merge-insert / delete paths grab a writer lock per call and
  // give up with "Too many concurrent writers" after a short retry budget
  // (#142). The integrated daemon issues writes from two streams — the
  // watcher (debounced indexFile) and the reconciler (periodic indexProject)
  // — and on a workspace with N projects those streams race. Serialising
  // every write through this mutex turns the race into a clean queue;
  // reads stay parallel because they don't take a writer. Declared before
  // ready() because the legacy column drop on open is a write too (#587).
  const writeMutex = new AsyncMutex();

  /**
   * Lazy: opens (or creates) the Lance table on first use. Concurrent
   * first-callers share the same Promise — otherwise two of them race
   * to `createEmptyTable` and Lance throws "Table already exists".
   */
  const ready = (): Promise<LanceTable> => {
    if (table !== null) return Promise.resolve(table);
    if (openPromise !== null) return openPromise;
    openPromise = (async () => {
      const lancedb = (await import("@lancedb/lancedb")) as unknown as LanceModule;
      const db = await lancedb.connect(vectorDir);
      const names = await db.tableNames();
      const opened = names.includes(collectionName)
        ? await writeMutex.runExclusive(async () =>
            openWithoutLegacyDocument(db, collectionName, await db.openTable(collectionName)),
          )
        : await db.createEmptyTable(collectionName, buildSchema(identity.dimension));
      table = opened;
      return opened;
    })();
    return openPromise;
  };

  const api: VectorStore = {
    count: async () => (await ready()).countRows(),

    upsertChunks: async (chunks) => {
      if (chunks.length === 0) return;
      const t = await ready();
      const records = chunks.map(toRecord);
      // mergeInsert on chunk_id gives "upsert by id" semantics: a re-indexed
      // chunk replaces its old row; new chunks are appended.
      await writeMutex.runExclusive(() =>
        t.mergeInsert("chunk_id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(records),
      );
    },

    deleteFileChunks: async (projectId, relPath) => {
      const t = await ready();
      await writeMutex.runExclusive(() =>
        t.delete(`project_id = ${quote(projectId)} AND rel_path = ${quote(relPath)}`),
      );
    },

    deleteProjectChunks: async (projectId) => {
      const t = await ready();
      await writeMutex.runExclusive(() => t.delete(`project_id = ${quote(projectId)}`));
    },

    query: async (request) => {
      const t = await ready();
      const limit = Math.max(1, request.k ?? 10);
      // Embeddings from Xenova/all-MiniLM-L6-v2 (and most sentence-transformers
      // models) are L2-normalized, so cosine ≡ dot ≡ 1 - L2²/2. We pin cosine
      // explicitly so the score below is interpretable across providers, even
      // ones that don't normalize.
      const search = t.search([...request.embedding]).distanceType("cosine");
      const stage = request.where !== undefined ? search.where(request.where) : search;
      const rows = await stage.limit(limit).toArray();
      return rows.map(toMatch);
    },

    scanChunks: async (opts) => {
      const t = await ready();
      const limit = Math.max(1, opts.limit);
      let builder = t
        .query()
        .select(["chunk_id", "file_id", "rel_path", "start_line", "end_line", "vector"]);
      const predicates: string[] = [];
      if (opts.projectId !== undefined) predicates.push(`project_id = ${quote(opts.projectId)}`);
      if (opts.fileId !== undefined) predicates.push(`file_id = ${quote(opts.fileId)}`);
      if (predicates.length > 0) builder = builder.where(predicates.join(" AND "));
      const rows = await builder.limit(limit).toArray();
      // Lance has no ORDER BY on plain scans; sort by chunk_id so the
      // same fetched set always yields the same output order.
      return rows.map(toScannedChunk).sort((a, b) => a.chunkId.localeCompare(b.chunkId));
    },

    ensureVectorIndex: async (minRowsForIndex = 10_000) => {
      const t = await ready();
      const rows = await t.countRows();
      if (rows < minRowsForIndex) return { built: false, rows };
      try {
        const indices = await t.listIndices();
        const alreadyIndexed = indices.some((ix) => ix.columns?.includes("vector") ?? false);
        if (alreadyIndexed) return { built: false, rows };
        // `replace: false` so a concurrent caller doesn't blow away
        // an in-progress build. Goes through the writer mutex
        // because LanceDB serializes index work behind the same
        // lock as inserts/deletes.
        await writeMutex.runExclusive(() => t.createIndex("vector", { replace: false }));
        return { built: true, rows };
      } catch (err) {
        // Index build can fail if the data is too small for the
        // chosen algorithm, or if the version of LanceDB rejects
        // the call shape. Log and continue — search still works
        // via flat scan.
        console.error(`[vectors] createIndex skipped: ${(err as Error).message}`);
        return { built: false, rows };
      }
    },

    compact: async () => {
      const t = await ready();
      await writeMutex.runExclusive(() =>
        // cleanupOlderThan: now → prune every version except the current one.
        // deleteUnverified: true → also remove files < 7 days old (the whole
        // point — that's where the bloat is). Safe because we hold the writer
        // mutex and the daemon is the only process writing this dataset.
        t.optimize({ cleanupOlderThan: new Date(), deleteUnverified: true }),
      );
    },

    scanProjectVectors: (projectId, maxBatchLength = VECTOR_SCAN_BATCH) => ({
      async *[Symbol.asyncIterator]() {
        const max = Math.max(1, Math.min(maxBatchLength, VECTOR_SCAN_BATCH));
        const t = await ready();
        const batches = t
          .query()
          .where(`project_id = ${quote(projectId)}`)
          .select(RECORD_COLUMNS)
          .execute({ maxBatchLength: max });
        for await (const batch of batches) {
          const rows = batch.toArray().map((row) => toVectorRecord(row, projectId));
          // Lance honours maxBatchLength; re-slice anyway so the bound
          // holds even if a future version hands back a larger batch.
          for (let i = 0; i < rows.length; i += max) yield rows.slice(i, i + max);
        }
      },
    }),

    insertVectorRecords: async (rows) => {
      if (rows.length === 0) return;
      const t = await ready();
      const records = rows.map(fromVectorRecord);
      await writeMutex.runExclusive(() => t.add(records));
    },

    countProjectVectors: async (projectId) =>
      (await ready()).countRows(`project_id = ${quote(projectId)}`),
  };
  return api;
}

/**
 * Delete a project's vector rows from every named collection that
 * actually exists on disk. Identity-free: the collection names come
 * from the state DB's registry (`StateStore.listCollections()`), so
 * callers never need an embedding model to derive a table name. That
 * makes it the right delete for maintenance paths like the CLI's
 * no-daemon `purge` (#448) — and unlike an identity-derived delete, it
 * also reaches rows written under a previous embedding model.
 *
 * Returns the number of collections a delete ran against.
 */
export async function purgeProjectVectors(
  vectorDir: string,
  collectionNames: ReadonlyArray<string>,
  projectId: ProjectId,
): Promise<number> {
  if (collectionNames.length === 0) return 0;
  const lancedb = (await import("@lancedb/lancedb")) as unknown as LanceModule;
  let db: LanceConnection;
  try {
    db = await lancedb.connect(vectorDir);
  } catch {
    // No vector directory yet — nothing indexed, nothing to purge.
    return 0;
  }
  const existing = new Set(await db.tableNames());
  let touched = 0;
  for (const name of collectionNames) {
    if (!existing.has(name)) continue;
    const table = await db.openTable(name);
    await table.delete(`project_id = ${quote(projectId)}`);
    touched += 1;
  }
  return touched;
}

// ---- helpers -----------------------------------------------------------

const hasDocumentColumn = async (t: LanceTable): Promise<boolean> =>
  (await t.schema()).fields.some((f) => f.name === "document");

/**
 * #587: chunk text moved to SQLite (chunk_text). dropColumns is
 * metadata-only and Lance's compaction skips a table that is one
 * compacted fragment, so rewrite one row to give the next compact()
 * fragments to merge; that compaction is what frees the text's bytes.
 * No re-embedding, no table copy. Returns early once the column is gone,
 * so an already-migrated table gets one schema read and no new version.
 */
async function dropLegacyDocumentColumn(t: LanceTable): Promise<void> {
  if (!(await hasDocumentColumn(t))) return;
  await t.dropColumns(["document"]);
  const [row] = await t.query().limit(1).toArray();
  if (row === undefined) return;
  await t
    .mergeInsert("chunk_id")
    .whenMatchedUpdateAll()
    .whenNotMatchedInsertAll()
    .execute([{ ...row, vector: Array.from(row["vector"] as Iterable<number>, Number) }]);
}

/**
 * Run {@link dropLegacyDocumentColumn}, tolerating a second process that
 * opened the same vector dir and dropped the column first: its drop makes
 * ours throw, so reopen, re-check the schema, and carry on when the
 * column is gone. Any other failure propagates.
 */
async function openWithoutLegacyDocument(
  db: LanceConnection,
  name: string,
  t: LanceTable,
): Promise<LanceTable> {
  try {
    await dropLegacyDocumentColumn(t);
    return t;
  } catch (err) {
    const reopened = await db.openTable(name);
    if (await hasDocumentColumn(reopened)) throw err;
    return reopened;
  }
}

function buildSchema(dimension: number): Schema {
  // FixedSizeList<Float32>[dim] is the canonical Lance vector layout. The
  // remaining columns are flat, not nested, so SQL `where` predicates work
  // without `unnest`.
  return new Schema([
    new Field("chunk_id", new Utf8(), false),
    new Field("project_id", new Utf8(), false),
    new Field("file_id", new Utf8(), false),
    new Field("rel_path", new Utf8(), false),
    new Field("language", new Utf8(), true),
    new Field("kind", new Utf8(), true),
    new Field("symbols", new Utf8(), true),
    new Field("start_line", new Int32(), true),
    new Field("end_line", new Int32(), true),
    new Field(
      "vector",
      new FixedSizeList(dimension, new Field("item", new Float32(), true)),
      false,
    ),
  ]);
}

function toRecord(c: EmbeddedChunk): Record<string, unknown> {
  const meta = c.metadata;
  return {
    chunk_id: c.chunkId,
    project_id: c.projectId,
    file_id: c.fileId,
    rel_path: c.relPath,
    language: stringOrNull(meta["language"]),
    kind: stringOrNull(meta["kind"]),
    symbols: stringOrNull(meta["symbols"]),
    start_line: numberOrNull(meta["start_line"]),
    end_line: numberOrNull(meta["end_line"]),
    vector: Array.from(c.embedding, Number),
  };
}

function toMatch(row: Record<string, unknown>): VectorMatch {
  // LanceDB returns `_distance` for vector queries — lower is closer.
  // With distanceType=cosine the value is in [0, 2]; map to [-1, 1] in the
  // same direction as the original implementation (`1 - distance`).
  const distance = typeof row["_distance"] === "number" ? (row["_distance"] as number) : 0;
  // Defensive: should a `document` column ever be present (a table from a
  // pre-#587 build), chunk text must not leak into metadata.
  const { chunk_id, document, vector, _distance, ...rest } = row as Record<string, unknown> & {
    chunk_id?: unknown;
    document?: unknown;
  };
  void document;
  void vector;
  void _distance;
  return {
    chunkId: String(chunk_id ?? ""),
    score: 1 - distance,
    metadata: Object.freeze(rest),
  };
}

function stringOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/**
 * Map a scan row to {@link ScannedChunk}. Lance surfaces the
 * FixedSizeList vector as an iterable (typed array or Arrow vector
 * depending on version) — Array.from normalizes either.
 */
function toScannedChunk(row: Record<string, unknown>): ScannedChunk {
  return {
    chunkId: String(row["chunk_id"] ?? ""),
    fileId: String(row["file_id"] ?? ""),
    relPath: String(row["rel_path"] ?? ""),
    startLine: numberOrNull(row["start_line"]) ?? 0,
    endLine: numberOrNull(row["end_line"]) ?? 0,
    vector: toFloat32(row["vector"]),
  };
}

/** Zero-copy when Lance already hands back a Float32Array; one copy otherwise. */
function toFloat32(vec: unknown): Float32Array {
  if (vec instanceof Float32Array) return vec;
  if (
    vec !== null &&
    vec !== undefined &&
    typeof (vec as Iterable<number>)[Symbol.iterator] === "function"
  ) {
    return Float32Array.from(vec as Iterable<number>);
  }
  return new Float32Array(0);
}

/**
 * Map a full scan row to {@link VectorRecord}. The vector arrives as an
 * Arrow vector whose `toArray()` is a Float32Array view into the batch;
 * copy it so the record does not pin the whole batch's memory.
 */
function toVectorRecord(row: Record<string, unknown>, projectId: ProjectId): VectorRecord {
  const raw = row["vector"] as { toArray?: () => unknown } | null | undefined;
  const values = typeof raw?.toArray === "function" ? raw.toArray() : raw;
  return {
    chunkId: String(row["chunk_id"] ?? ""),
    projectId,
    fileId: String(row["file_id"] ?? ""),
    relPath: String(row["rel_path"] ?? ""),
    language: stringOrNull(row["language"]),
    kind: stringOrNull(row["kind"]),
    symbols: stringOrNull(row["symbols"]),
    startLine: numberOrNull(row["start_line"]),
    endLine: numberOrNull(row["end_line"]),
    vector: values instanceof Float32Array ? values.slice() : toFloat32(values),
  };
}

function fromVectorRecord(r: VectorRecord): Record<string, unknown> {
  return {
    chunk_id: r.chunkId,
    project_id: r.projectId,
    file_id: r.fileId,
    rel_path: r.relPath,
    language: r.language,
    kind: r.kind,
    symbols: r.symbols,
    start_line: r.startLine,
    end_line: r.endLine,
    // A Float32Array lands in the FixedSizeList<Float32> column bit for bit.
    vector: r.vector,
  };
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
