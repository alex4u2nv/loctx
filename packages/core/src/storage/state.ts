/**
 * SQLite-backed state for projects, files, chunks, and collection identity.
 */

import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { LifecycleState, PersistedLifecycleOp } from "../lifecycle/types.js";
import {
  type AnalyzerMetadata,
  analyzerMetadataFromJson,
  analyzerMetadataToJson,
  type EmbeddingIdentity,
  type FileId,
  identityToString,
  type Project,
  type ProjectId,
  parseIdentityString,
  fileId as toFileId,
  projectId as toProjectId,
} from "../models.js";
import { loadQueries } from "../sql/loader.js";
import type { UsageDelta, UsageStatRow } from "../usage.js";
import { freeDiskBytes } from "./disk.js";
import { StateArchive } from "./state-archive.js";
import {
  type ChunkRow,
  chunkStateFromRow,
  escapeLikePattern,
  extractLineMatches,
  type FileRow,
  type FileStatsRow,
  fileStateFromRow,
  fileStatsFromRow,
  type LexicalRow,
  type LiteralMatch,
  type LiteralMatchRow,
  lexicalMatchFromRow,
  type McpRequestRow,
  mcpRequestEntryFromRow,
  type ProjectHealthDbRow,
  type ProjectRecordRow,
  projectRecordFromRow,
  rowToProjectHealth,
  type SymbolRefRow,
  symbolRefHitFromRow,
  type UsageStatDbRow,
} from "./state-rows.js";
import type {
  ChunkInsert,
  ChunkState,
  DuplicateGroup,
  DuplicateMember,
  DuplicateWindowRow,
  FileEnrichmentRow,
  FileState,
  LexicalMatch,
  LexicalQuery,
  McpRequestLogEntry,
  McpRequestLogInput,
  ProjectFileStats,
  ProjectHealthSnapshot,
  ProjectRecord,
  SymbolRefHit,
} from "./state-types.js";

export const SCHEMA_VERSION = 16;

/** Snapshots kept per project by recordProjectHealth (#health). */
export const HEALTH_HISTORY_KEEP = 100;

/**
 * Raised when the on-disk schema version is newer than this build's
 * `SCHEMA_VERSION` — i.e. the user downgraded loctx. We refuse to open
 * the DB rather than blindly write through it, because newer schemas
 * may have columns this build doesn't know to populate.
 */
export class SchemaTooNewError extends Error {}

/**
 * Raised before a long-running migration rung writes anything when the
 * data dir's volume has less free space than the rung may need (#587).
 * Refusing up front beats SQLITE_FULL halfway through a large
 * transaction; the database is left exactly as it was.
 */
export class MigrationHeadroomError extends Error {}

/**
 * Raised by {@link StateStore.probeFts5} when `chunks_fts` is queryable
 * but fails the FTS5 integrity check against chunk_text (#610): an FTS
 * `'delete'` was issued with values other than the indexed ones, or the
 * index and its content table disagree. Lexical ranking is then wrong
 * until the index is rebuilt.
 */
export class FtsIntegrityError extends Error {}

const QUERIES = loadQueries("../sql/state.sql", import.meta.url);

/**
 * One rung of the schema ladder. Applied in order by
 * {@link StateStore.migrate}; each section lives in `sql/state.sql`
 * (CORE-2 — the ladder used to be ten hand-written if-blocks with the
 * v3 CREATE TABLE SQL inlined in TypeScript).
 */
interface Migration {
  readonly version: number;
  /** Named section in state.sql to exec. */
  readonly section: string;
  /**
   * Columns this migration ALTER-adds. When all of them already exist
   * (user_version walked backwards — see #196), the section is skipped
   * and `alreadyAppliedSection` (if any) runs instead.
   */
  readonly addsColumns?: ReadonlyArray<{ readonly table: string; readonly column: string }>;
  /** Idempotent (IF NOT EXISTS) subset to run when the ALTERs already applied. */
  readonly alreadyAppliedSection?: string;
  /**
   * Shape test for rungs that rebuild tables rather than add columns
   * (#587); true = skip the section. Covers a user_version walked back
   * over a rung whose section is not safe to replay.
   */
  readonly isApplied?: (probe: SchemaProbe) => boolean;
  /**
   * Refuse the rung (before any write) when free disk is below the
   * estimate in {@link StateStore.assertMigrationHeadroom}. For rungs
   * that rewrite a large share of the database in one transaction.
   */
  readonly checkDiskHeadroom?: boolean;
}

/** Read-only schema questions a {@link Migration.isApplied} test may ask. */
interface SchemaProbe {
  /** PRAGMA table_info; works on FTS5 virtual tables too. */
  columnExists(table: string, column: string): boolean;
  tableExists(name: string): boolean;
}

const MIGRATIONS: ReadonlyArray<Migration> = [
  { version: 1, section: "schema_v1" },
  // BM25 / FTS5 lexical index over chunks.
  { version: 2, section: "schema_v2" },
  // Analyzer metadata + symbol cross-reference graph (#58). ALTERs
  // chunks and CREATEs symbol_refs; when the columns already exist the
  // IF NOT EXISTS CREATEs still need to run — schema_v3_tables is that
  // subset.
  {
    version: 3,
    section: "schema_v3",
    addsColumns: [
      { table: "chunks", column: "metadata_json" },
      { table: "chunks", column: "symbol_def" },
    ],
    alreadyAppliedSection: "schema_v3_tables",
  },
  // Reconciliation tracking (#14).
  {
    version: 4,
    section: "schema_v4",
    addsColumns: [{ table: "projects", column: "last_reconciled_at" }],
  },
  // Background analyzer enrichments (#61).
  { version: 5, section: "schema_v5" },
  // Project activation.
  { version: 6, section: "schema_v6", addsColumns: [{ table: "projects", column: "active" }] },
  // Rebuild-pending flag (#299).
  {
    version: 7,
    section: "schema_v7",
    addsColumns: [{ table: "projects", column: "rebuild_pending_at" }],
  },
  // mcp_requests log table + index (IF NOT EXISTS, safe to re-run).
  { version: 8, section: "schema_v8" },
  // file_links doc cross-link graph (#427; IF NOT EXISTS, safe to re-run).
  { version: 9, section: "schema_v9" },
  // usage_stats value-served accounting (IF NOT EXISTS, safe to re-run).
  { version: 10, section: "schema_v10" },
  // project_health code-health snapshots (#health; IF NOT EXISTS, safe to re-run).
  { version: 11, section: "schema_v11" },
  // duplicate_windows winnowed-window table (#586; IF NOT EXISTS, safe to
  // re-run). Also deletes the old json `duplicates` enrichment rows so the
  // startup backfill re-derives them into the new table.
  { version: 12, section: "schema_v12" },
  // Single copy of chunk text (#587): chunk_text + contentless-delete
  // chunks_fts. Rewrites every chunk's text and FTS row in one
  // transaction, so it checks disk headroom first. The section drops and
  // recreates chunks_fts, so a walk-back is detected by shape.
  {
    version: 13,
    section: "schema_v13",
    isApplied: (p) => p.tableExists("chunk_text") && !p.columnExists("chunks_fts", "chunk_id"),
    checkDiskHeadroom: true,
  },
  // Project lifecycle columns (#592). Plain ALTERs plus one UPDATE that
  // stamps existing rows with the migration time.
  {
    version: 14,
    section: "schema_v14",
    addsColumns: [
      { table: "projects", column: "lifecycle" },
      { table: "projects", column: "lifecycle_changed_at" },
      { table: "projects", column: "lifecycle_pinned" },
      { table: "projects", column: "last_activity_at" },
      { table: "projects", column: "lifecycle_op" },
      { table: "projects", column: "archive_bytes" },
    ],
  },
  // External-content chunks_fts over chunk_text (#610): BM25 statistics
  // stay exact across deletes. Adds chunk_text.symbols, drops the
  // contentless table and rebuilds the index from chunk_text in one
  // transaction, so it checks disk headroom first. The rung is atomic, so
  // the added column alone tells a walk-back that it already ran.
  {
    version: 15,
    section: "schema_v15",
    isApplied: (p) => p.columnExists("chunk_text", "symbols"),
    checkDiskHeadroom: true,
  },
  // Missing project folders (#616): two plain ALTERs, like v14. ADD
  // COLUMN only edits the schema record, so no disk headroom check.
  {
    version: 16,
    section: "schema_v16",
    addsColumns: [
      { table: "projects", column: "missing_since" },
      { table: "projects", column: "archive_reason" },
    ],
  },
];

/** better-sqlite3's default busy timeout; restored after migrate(). */
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
/**
 * Busy timeout while migrating (#587). A second process (stdio MCP, CLI)
 * that opens the DB during the daemon's v13 rung waits for it instead of
 * failing with SQLITE_BUSY after 5 s.
 */
const MIGRATION_BUSY_TIMEOUT_MS = 120_000;
/** Slack added to the migration disk estimate (WAL index, temp files). */
const MIGRATION_HEADROOM_SLACK_BYTES = 64 * 1024 * 1024;

export class CollectionIdentityMismatch extends Error {}

const MCP_LOG_FIELD_MAX = 256 * 1024; // 256 KB per field

function capLogField(value: string | null): string | null {
  if (value === null || value.length <= MCP_LOG_FIELD_MAX) return value;
  return `${value.slice(0, MCP_LOG_FIELD_MAX)}\n…[truncated ${value.length - MCP_LOG_FIELD_MAX} chars]`;
}

/** WAL size cap applied after each checkpoint (#582). Mirrors state.sql. */
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** `maintain()` vacuums once free pages exceed this share of the file. */
const VACUUM_FREE_RATIO = 0.2;

export interface StateMaintenanceResult {
  /** Database + WAL bytes before the pass. */
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly vacuumed: boolean;
  /** Enrichment rows removed because their file row was gone. */
  readonly orphanEnrichments: number;
}

export class StateStore {
  private readonly db: Database.Database;
  private readonly stmts = new Map<string, Database.Statement>();
  /** Archive payload operations on this connection (#594). */
  readonly archive: StateArchive;

  constructor(public readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec(QUERIES["pragma_enable_foreign_keys"] ?? "PRAGMA foreign_keys = ON");
    this.db.exec(QUERIES["pragma_journal_wal"] ?? "PRAGMA journal_mode = WAL");
    this.db.exec(
      QUERIES["pragma_journal_size_limit"] ?? `PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`,
    );
    this.db.exec(QUERIES["pragma_synchronous_normal"] ?? "PRAGMA synchronous = NORMAL");
    this.migrate();
    this.archive = new StateArchive(this.db);
  }

  close(): void {
    // Fold the WAL back into the main file and truncate it so a stopped
    // daemon leaves no multi-hundred-MB sidecar behind (#582). Best
    // effort: a second connection (stdio MCP, CLI) can keep the
    // checkpoint from completing, and close must still succeed.
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // busy or read-only — nothing to reclaim this time
    }
    this.db.close();
  }

  /**
   * Periodic upkeep (#582, #583), run from the daemon's maintenance pass:
   *
   *   1. sweep enrichment rows whose file no longer exists,
   *   2. `VACUUM` when more than {@link VACUUM_FREE_RATIO} of the file is
   *      free pages (deletes never shrink the file on their own),
   *   3. FTS5 `'optimize'` on chunks_fts, once per pass (#610): merges
   *      the index into one segment and drops the `'delete'` markers
   *      every re-index leaves behind, before the free-page check so a
   *      VACUUM can reclaim the pages it frees,
   *   4. `PRAGMA optimize` + a truncating WAL checkpoint.
   *
   * Synchronous like everything else on better-sqlite3: a `VACUUM`
   * rewrites the whole database and blocks the event loop while it
   * runs, which is why it is threshold-gated and belongs in the
   * maintenance window rather than on a write path.
   */
  maintain(): StateMaintenanceResult {
    const beforeBytes = this.diskBytes();
    const orphanEnrichments = this.write("delete_orphan_file_enrichments").changes;
    this.write("fts_optimize");
    const pages = Number(this.db.pragma("page_count", { simple: true }));
    const free = Number(this.db.pragma("freelist_count", { simple: true }));
    const vacuumed = pages > 0 && free / pages > VACUUM_FREE_RATIO;
    if (vacuumed) this.db.exec("VACUUM");
    this.db.pragma("optimize");
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    return Object.freeze({
      beforeBytes,
      afterBytes: this.diskBytes(),
      vacuumed,
      orphanEnrichments,
    });
  }

  /** On-disk size of the database plus its WAL sidecar, in bytes. */
  diskBytes(): number {
    return [this.path, `${this.path}-wal`].reduce((total, file) => {
      try {
        return total + statSync(file).size;
      } catch {
        return total; // no WAL right after a truncating checkpoint
      }
    }, 0);
  }

  // ---- internals ------------------------------------------------------

  private prepare(name: string): Database.Statement {
    const cached = this.stmts.get(name);
    if (cached !== undefined) return cached;
    const text = QUERIES[name];
    if (text === undefined) throw new Error(`Unknown SQL section: ${name}`);
    const stmt = this.db.prepare(text);
    this.stmts.set(name, stmt);
    return stmt;
  }

  private write(name: string, params: ReadonlyArray<unknown> = []): { changes: number } {
    const result = this.prepare(name).run(...params);
    return { changes: typeof result.changes === "number" ? result.changes : 0 };
  }

  private readOne<T>(name: string, params: ReadonlyArray<unknown> = []): T | undefined {
    return this.prepare(name).get(...params) as T | undefined;
  }

  private readAll<T>(name: string, params: ReadonlyArray<unknown> = []): T[] {
    return this.prepare(name).all(...params) as T[];
  }

  // ---- schema ---------------------------------------------------------

  private migrate(): void {
    const pragmaText = QUERIES["pragma_get_user_version"] ?? "PRAGMA user_version";
    const row = this.db.prepare(pragmaText).get() as { user_version: number } | undefined;
    const current = row?.user_version ?? 0;
    if (current > SCHEMA_VERSION) {
      // A previous, newer loctx opened this DB and migrated the schema
      // forward. Writing through with an older codebase would silently
      // skip columns / tables that we don't know exist. Refuse with a
      // recovery hint instead of corrupting data.
      throw new SchemaTooNewError(
        `state DB schema is version ${current}; this build only knows up to ${SCHEMA_VERSION}. You're running an older loctx than the one that last touched this data dir. Upgrade loctx, or reset the index with \`loctx reset index --force\` and re-run \`loctx index\`.`,
      );
    }
    // Sanity check on partial migrations: if user_version says we've
    // been here before but a required table is missing, the DB has
    // been hand-edited or partially corrupted. ALTERing a missing
    // table yields a cryptic error; refuse upfront with a clearer
    // recovery hint. Skips the brand-new case (current === 0).
    // See #187.
    if (current > 0) {
      const missing = this.missingRequiredTables();
      if (missing.length > 0) {
        throw new Error(
          `state DB at user_version=${current} is missing tables: ${missing.join(", ")}. Run \`loctx reset index --force\` to recreate, or restore from backup.`,
        );
      }
    }
    if (current === SCHEMA_VERSION) return;

    this.db.pragma(`busy_timeout = ${MIGRATION_BUSY_TIMEOUT_MS}`);
    try {
      for (const m of MIGRATIONS) {
        if (current >= m.version) continue;
        // One IMMEDIATE transaction per rung (#587): the write lock is
        // taken before the rung reads anything, a crash leaves the
        // previous rung's user_version, and user_version commits with
        // the rung's own changes (PRAGMA user_version is transactional).
        this.db.transaction(() => this.applyMigration(m)).immediate();
      }
    } finally {
      this.db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    }
  }

  /** One rung, inside its IMMEDIATE transaction. */
  private applyMigration(m: Migration): void {
    // Another process may have migrated while this one waited on the lock.
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (row.user_version >= m.version) return;
    const sql = QUERIES[m.section];
    if (sql === undefined) throw new Error(`Missing ${m.section} in state.sql`);
    // SQLite has no `ADD COLUMN IF NOT EXISTS`, and a column may
    // already exist when the DB was opened by a newer build then
    // walked back via PRAGMA user_version (test-suite scenario, plus
    // possible downgrade). Migrations that ALTER-add columns declare
    // them in `addsColumns`; when every declared column is present we
    // skip the section (running the optional `alreadyAppliedSection`
    // instead — v3 still needs its IF NOT EXISTS CREATEs). See #196.
    // Rungs that rebuild tables declare `isApplied` instead (#587).
    const probe: SchemaProbe = {
      columnExists: (table, column) => this.columnExists(table, column),
      tableExists: (name) => this.tableExists(name),
    };
    const alreadyApplied =
      (m.addsColumns?.every((c) => this.columnExists(c.table, c.column)) ?? false) ||
      (m.isApplied?.(probe) ?? false);
    if (!alreadyApplied) {
      if (m.checkDiskHeadroom === true) this.assertMigrationHeadroom(m.version);
      this.db.exec(sql);
    } else if (m.alreadyAppliedSection !== undefined) {
      const fallback = QUERIES[m.alreadyAppliedSection];
      if (fallback === undefined) {
        throw new Error(`Missing ${m.alreadyAppliedSection} in state.sql`);
      }
      this.db.exec(fallback);
    }
    this.db.exec(`PRAGMA user_version = ${m.version}`);
  }

  /**
   * Worst-case extra disk for a rung that rewrites most of the database
   * in one transaction (#587). Every live page may be rewritten into the
   * WAL, and the main file can grow by up to the live size again; free
   * pages already in the file absorb part of that growth. Measured at
   * about 1.7x the live data on a reference-sized synthetic DB.
   */
  private assertMigrationHeadroom(version: number): void {
    const pageSize = Number(this.db.pragma("page_size", { simple: true }));
    const pages = Number(this.db.pragma("page_count", { simple: true }));
    const free = Number(this.db.pragma("freelist_count", { simple: true }));
    const live = (pages - free) * pageSize;
    const freeBytes = free * pageSize;
    const required = Math.max(live, 2 * live - freeBytes) + MIGRATION_HEADROOM_SLACK_BYTES;
    const available = freeDiskBytes(dirname(this.path));
    if (available >= required) return;
    const mib = (n: number): string => `${Math.ceil(n / (1024 * 1024))} MiB`;
    throw new MigrationHeadroomError(
      `state DB migration to schema ${version} needs about ${mib(required)} of free disk next to ${this.path}, but only ${mib(available)} is available. Nothing was changed. Free some disk space and restart loctx, or run \`loctx reset index --force\` and re-run \`loctx index\`.`,
    );
  }

  private tableExists(name: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined
    );
  }

  private columnExists(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.some((r) => r.name === column);
  }

  /**
   * Subset of expected tables for a partially-migrated DB. The list is
   * the v1 baseline (`projects`, `files`, `chunks`, `collections`) —
   * tables added in later migrations are checked by `columnExists`
   * lower down. Returning a non-empty list means the DB has been
   * tampered with or partially corrupted. See #187.
   */
  private missingRequiredTables(): string[] {
    const required = ["projects", "files", "chunks", "collections"];
    const present = new Set(
      (
        this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    return required.filter((t) => !present.has(t));
  }

  // ---- projects -------------------------------------------------------

  upsertProject(project: Project): void {
    this.write("upsert_project", [project.id, project.name, project.root]);
  }

  getProject(id: ProjectId): Project | null {
    type Row = { id: string; name: string; root: string };
    const row = this.readOne<Row>("get_project", [id]);
    if (row === undefined) return null;
    return { id: toProjectId(row.id), name: row.name, root: row.root };
  }

  /**
   * Every project ever known to this store, ordered by root path.
   * `lastIndexedAt` is null when the project row exists but has not been
   * marked indexed (e.g. discovered then aborted).
   *
   * `active` distinguishes user-activated projects from inactive ones
   * (discovered but never opted in). Pre-v6 rows migrate to active=1;
   * new rows default to active=0 until `setProjectActive(id, true)`.
   * The lifecycle fields (#592) are unrelated to `active`.
   */
  listProjects(): ProjectRecord[] {
    return this.readAll<ProjectRecordRow>("list_projects").map(projectRecordFromRow);
  }

  getProjectRecord(id: ProjectId): ProjectRecord | null {
    const row = this.readOne<ProjectRecordRow>("get_project_record", [id]);
    return row === undefined ? null : projectRecordFromRow(row);
  }

  /**
   * Record use of a project (#592). Only moves `last_activity_at`
   * forward: an older `at` (a lagging second process) is ignored.
   * Returns whether a row changed; false for an unknown id too.
   * Callers go through `ProjectActivity`, which throttles this.
   */
  touchProject(id: ProjectId, at: Date): boolean {
    return this.write("touch_project", [{ at: at.toISOString(), id }]).changes > 0;
  }

  /** Set the lifecycle state and stamp when it changed (#593 onward). */
  setProjectLifecycle(id: ProjectId, lifecycle: LifecycleState, at: Date): boolean {
    return this.write("set_project_lifecycle", [lifecycle, at.toISOString(), id]).changes > 0;
  }

  // ---- archive / restore bookkeeping (#594) ---------------------------

  /** Persist (or clear, with null) the in-flight archive / restore op. */
  setLifecycleOp(id: ProjectId, op: PersistedLifecycleOp | null): boolean {
    return this.write("set_project_lifecycle_op", [op, id]).changes > 0;
  }

  /**
   * Archive commit point (A6): archived, with the archive's size and why
   * (#616 `archive_reason`); the op stays set.
   */
  commitArchive(id: ProjectId, at: Date, archiveBytes: number, reason: string | null = null): void {
    this.archive.durably(() =>
      this.write("commit_project_archive", [at.toISOString(), archiveBytes, reason, id]),
    );
  }

  /**
   * #616: record whether the project's root is missing. `missingAt` stamps
   * the first sighting (later calls keep it); null clears it. Returns
   * whether the row changed.
   */
  setProjectMissing(id: ProjectId, missingAt: Date | null): boolean {
    return missingAt === null
      ? this.write("clear_project_missing_since", [id]).changes > 0
      : this.write("set_project_missing_since", [missingAt.toISOString(), id]).changes > 0;
  }

  /** Restore fallback (R8): awake, op cleared, re-index from disk pending. */
  fallbackRestore(id: ProjectId, at: Date): void {
    this.write("fallback_project_restore", [{ at: at.toISOString(), id }]);
  }

  /**
   * Un-archive without restoring (purge, rebuild): awake, op and
   * archive size cleared. No-op for a project that is neither archived
   * nor mid-op. Returns whether a row changed.
   */
  discardArchiveState(id: ProjectId, at: Date): boolean {
    return this.write("discard_project_archive", [at.toISOString(), id]).changes > 0;
  }

  /** Records with a persisted archive / restore op, for boot recovery. */
  listArchivingOrRestoring(): ReadonlyArray<ProjectRecord> {
    return this.listProjects().filter((r) => r.lifecycleOp !== null);
  }

  /** Live `files` and `chunks` row counts for one project. */
  countProjectRows(id: ProjectId): { readonly files: number; readonly chunks: number } {
    const files = this.readOne<{ n: number }>("count_project_files", [id]);
    const chunks = this.readOne<{ n: number }>("count_project_chunks", [id]);
    return { files: Number(files?.n ?? 0), chunks: Number(chunks?.n ?? 0) };
  }

  setProjectPinned(id: ProjectId, pinned: boolean): boolean {
    return this.write("set_project_lifecycle_pinned", [pinned ? 1 : 0, id]).changes > 0;
  }

  markProjectIndexed(id: ProjectId, at: Date = new Date()): void {
    this.write("mark_project_indexed", [at.toISOString(), id]);
  }

  markProjectReconciled(id: ProjectId, at: Date = new Date()): void {
    this.write("mark_project_reconciled", [at.toISOString(), id]);
  }

  /**
   * Persist a "rebuild was requested for this project" marker so the
   * intent survives daemon restart. The startup reconciler reads
   * `listProjectsWithRebuildPending()` and reorders its queue so these
   * projects go first; the in-memory RebuildTracker is pre-populated so
   * the UI shows "resuming rebuild…" instead of a stale idle button.
   * Cleared by `clearProjectRebuildPending()` once the post-rebuild
   * indexProject pass succeeds.
   */
  markProjectRebuildPending(id: ProjectId, at: Date = new Date()): void {
    this.write("mark_project_rebuild_pending", [at.toISOString(), id]);
  }

  clearProjectRebuildPending(id: ProjectId): void {
    this.write("clear_project_rebuild_pending", [id]);
  }

  listProjectsWithRebuildPending(): ReadonlyArray<{
    readonly id: ProjectId;
    readonly name: string;
    readonly root: string;
    readonly rebuildPendingAt: string;
  }> {
    const rows = this.readAll<{
      id: string;
      name: string;
      root: string;
      rebuild_pending_at: string;
    }>("list_projects_with_rebuild_pending");
    return rows.map((r) => ({
      id: toProjectId(r.id),
      name: r.name,
      root: r.root,
      rebuildPendingAt: r.rebuild_pending_at,
    }));
  }

  /**
   * Flip the active flag for an existing project row. Returns true when
   * a row was updated, false when the project id didn't exist (caller
   * should upsert first if it wants to activate a brand-new project).
   */
  setProjectActive(id: ProjectId, active: boolean): boolean {
    const r = this.write("set_project_active", [active ? 1 : 0, id]);
    return r.changes > 0;
  }

  /**
   * Upsert a project and stamp its active state in one go. Used by
   * `loctx activate <path>` and the `/api/projects/activate` endpoint
   * — both want a newly-discovered project to materialise + activate
   * atomically.
   */
  upsertProjectWithActive(project: Project, active: boolean): void {
    this.write("upsert_project_active", [project.id, project.name, project.root, active ? 1 : 0]);
  }

  /**
   * Delete every row associated with a project: chunks_fts, chunk_text,
   * chunks, files, and the project itself, in one transaction. The
   * vector store is the caller's responsibility (see
   * VectorStore.deleteProjectChunks).
   */
  deleteProject(id: ProjectId): void {
    const tx = this.db.transaction(() => {
      // FTS rows are found through chunk_text, and chunk_text rows through
      // chunks + files (#587): delete in that order.
      this.write("delete_chunks_fts_for_project", [id]);
      this.write("delete_chunk_text_for_project", [id]);
      this.write("delete_chunks_for_project", [id]);
      this.write("delete_symbol_refs_for_project", [id]);
      this.write("delete_file_links_for_project", [id]);
      this.write("delete_file_enrichments_for_project", [id]);
      this.write("delete_files_for_project", [id]);
      this.write("delete_project_health_for_project", [id]);
      this.write("delete_project", [id]);
    });
    tx();
  }

  /**
   * Purge a project's contents (chunks_fts, chunk_text, chunks,
   * symbol_refs, files)
   * but keep the project row itself + its active/rebuild_pending_at
   * columns. Used by `/api/rebuild`: dropping the project row would
   * delete a persisted rebuild_pending_at marker that the next daemon
   * start needs to find. Also closes the "rebuild crash window" where
   * a daemon dying between deleteProject and indexProject leaves the
   * project stranded as "inactive" until manual re-activation.
   */
  purgeProjectContents(id: ProjectId): void {
    const tx = this.db.transaction(() => {
      // Same order as deleteProject (#587).
      this.write("delete_chunks_fts_for_project", [id]);
      this.write("delete_chunk_text_for_project", [id]);
      this.write("delete_chunks_for_project", [id]);
      this.write("delete_symbol_refs_for_project", [id]);
      this.write("delete_file_links_for_project", [id]);
      this.write("delete_file_enrichments_for_project", [id]);
      this.write("delete_files_for_project", [id]);
      this.write("delete_project_health_for_project", [id]);
    });
    tx();
  }

  // ---- doc cross-link graph (#427) ------------------------------------

  /**
   * Replace the outbound markdown links recorded for a file. Called on each
   * (re-)index of a markdown file; one transaction so a file is never left
   * with a partial link set. Targets are absolute resolved paths.
   */
  replaceFileLinks(
    fileId: string,
    links: ReadonlyArray<{ readonly toPath: string; readonly text: string }>,
  ): void {
    const tx = this.db.transaction(() => {
      this.write("delete_file_links_for_file", [fileId]);
      for (const l of links) this.write("insert_file_link", [fileId, l.toPath, l.text]);
    });
    tx();
  }

  /** Inbound-link count for an absolute path — distinct files that link to it. */
  inboundCount(absPath: string): number {
    const row = this.readOne<{ n: number }>("inbound_count_for_path", [absPath]);
    return row?.n ?? 0;
  }

  /**
   * Batched {@link inboundCount}: distinct inbound-link counts for many
   * paths in one `GROUP BY` query instead of one round-trip per file
   * (#446). The ranking loop over the over-fetched candidate set (~100
   * chunks) was issuing a query per unique file; this collapses it to a
   * single prepared statement. Paths absent from the result linked
   * nowhere — callers default those to 0. Dynamic IN placeholder count,
   * same shape as {@link getAnalyzersByChunkIds}.
   */
  inboundCounts(absPaths: ReadonlyArray<string>): Map<string, number> {
    const out = new Map<string, number>();
    const unique = [...new Set(absPaths)];
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(",");
    const sql = `SELECT to_path, COUNT(DISTINCT from_file_id) AS n
                 FROM file_links WHERE to_path IN (${placeholders}) GROUP BY to_path`;
    const rows = this.db.prepare(sql).all(...unique) as Array<{ to_path: string; n: number }>;
    for (const r of rows) out.set(r.to_path, Number(r.n));
    return out;
  }

  // ---- files ----------------------------------------------------------

  upsertFile(state: FileState): void {
    this.write("upsert_file", [
      state.fileId,
      state.projectId,
      state.relPath,
      state.size,
      state.mtime,
      state.contentSha,
      state.indexedAt,
      state.embeddingIdentity,
      state.error,
    ]);
  }

  getFile(projectId: ProjectId, relPath: string): FileState | null {
    const row = this.readOne<FileRow>("get_file", [projectId, relPath]);
    return row === undefined ? null : fileStateFromRow(row);
  }

  listFiles(projectId: ProjectId): FileState[] {
    return this.readAll<FileRow>("list_files", [projectId]).map(fileStateFromRow);
  }

  /**
   * Files in a project lacking an up-to-date `complete` enrichment for the
   * given analyzer (matched on the file's current content_sha). Powers the
   * analyzer backfill: when a feature is enabled after the index is built,
   * we re-run only this analyzer over just these files — no re-embedding.
   */
  listFilesMissingEnrichment(
    projectId: ProjectId,
    analyzer: string,
    analyzerVersion: number,
  ): Array<{ readonly fileId: FileId; readonly relPath: string; readonly contentSha: string }> {
    const rows = this.readAll<{ file_id: string; rel_path: string; content_sha: string }>(
      "list_files_missing_enrichment",
      [projectId, analyzer, analyzerVersion],
    );
    return rows.map((r) => ({
      fileId: toFileId(r.file_id),
      relPath: r.rel_path,
      contentSha: r.content_sha,
    }));
  }

  /**
   * Drop a project's `failed` enrichments (#616); returns rows removed.
   * For a project whose folder is missing: its analyzer tasks failed
   * with ENOENT, and without the rows the backfill re-enqueues those
   * files once the folder is back (a failed row never counted as done).
   */
  deleteFailedEnrichmentsForProject(projectId: ProjectId): number {
    return this.write("delete_failed_file_enrichments_for_project", [projectId]).changes;
  }

  /**
   * Per-project chunk counts. Used by the admin projects table — single
   * GROUP BY join instead of per-row queries, so the page stays cheap on
   * workspaces with many projects.
   */
  chunkCountsByProject(): Map<ProjectId, number> {
    const rows = this.readAll<{ project_id: string; n: number }>("count_chunks_by_project");
    return new Map(rows.map((r) => [toProjectId(r.project_id), Number(r.n)]));
  }

  /**
   * Per-project file stats in one GROUP BY: file count, error count,
   * newest indexed_at. Replaces the `listFiles().filter().length`
   * pattern that pulled every file row per project just to derive
   * three scalars — the /api/projects endpoint is polled every 3-8s,
   * so that N+1 scaled with projects × files (#455). Same shape as
   * {@link chunkCountsByProject}.
   */
  fileStatsByProject(): Map<ProjectId, ProjectFileStats> {
    const rows = this.readAll<FileStatsRow>("file_stats_by_project");
    return new Map(rows.map((r) => [toProjectId(r.project_id), fileStatsFromRow(r)]));
  }

  /** Single-project variant of {@link fileStatsByProject} for detail views. */
  fileStatsForProject(projectId: ProjectId): ProjectFileStats {
    const row = this.readOne<FileStatsRow>("file_stats_for_project", [projectId]);
    return row === undefined || row.files === 0
      ? { files: 0, errors: 0, lastIndexed: null }
      : fileStatsFromRow(row);
  }

  /**
   * One row per successfully-indexed file (error IS NULL) with its chunk
   * count and indexed_at stamp. The admin /api/projects/:id route
   * aggregates byExtension, topFiles, and recentFiles from this single
   * pass in JS.
   */
  listIndexedFilesWithChunks(
    projectId: ProjectId,
  ): Array<{ relPath: string; indexedAt: string | null; chunks: number }> {
    const rows = this.readAll<{ rel_path: string; indexed_at: string | null; chunks: number }>(
      "list_indexed_files_with_chunks",
      [projectId],
    );
    return rows.map((r) => ({
      relPath: r.rel_path,
      indexedAt: r.indexed_at,
      chunks: Number(r.chunks),
    }));
  }

  /**
   * Count files committed for `projectId` at or after `since`. Used by
   * /api/projects to derive live rebuild progress from the files table
   * — the RebuildTracker isn't updated when the boot reconciler is the
   * one doing the rebuild work, so the tracker count is unreliable on
   * its own (#365).
   */
  countFilesIndexedSince(projectId: ProjectId, since: string): number {
    const row = this.readOne<{ n: number }>("count_files_indexed_since", [projectId, since]);
    return row === undefined ? 0 : Number(row.n);
  }

  /**
   * Files whose last index attempt errored (error IS NOT NULL). Listed
   * by /api/projects/:id so operators can see which files won't appear
   * in search until the underlying problem is fixed.
   */
  listFailingFiles(projectId: ProjectId): Array<{ relPath: string; error: string }> {
    const rows = this.readAll<{ rel_path: string; error: string }>("list_failing_files", [
      projectId,
    ]);
    return rows.map((r) => ({ relPath: r.rel_path, error: r.error }));
  }

  /**
   * Literal substring search over indexed chunk text. Distinct from
   * `searcher.search` (ranked / fused vector + lexical) and from
   * `findSymbol` (exact symbol cross-ref). This is the audit-shape
   * tool — every line in the indexed chunks that contains `pattern`,
   * with no ranking, no token splitting, no embedding. See #357.
   *
   * `pattern` is matched as a substring; the SQL LIKE wildcards `%`
   * and `_` and the escape `\` get pre-escaped so callers pass plain
   * text. Pass `regex` patterns through `findLiteralMatchesRegex`
   * (slower, JS-side filter); this path stays SQL-native for speed.
   *
   * Returns one row per matched line, not per chunk. A chunk that
   * contains the pattern on three different lines produces three
   * rows.
   */
  findLiteralMatches(
    pattern: string,
    opts: { readonly projectId?: ProjectId; readonly relPathPrefix?: string } = {},
  ): Array<LiteralMatch> {
    if (pattern.length === 0) return [];
    const like = `%${escapeLikePattern(pattern)}%`;
    // Push project / subtree scope into SQL (#446) instead of loading
    // every project's matches and dropping the wrong ones host-side.
    let rows: LiteralMatchRow[];
    if (opts.projectId !== undefined && opts.relPathPrefix !== undefined) {
      const prefixLike = `${escapeLikePattern(opts.relPathPrefix)}%`;
      rows = this.readAll<LiteralMatchRow>("find_literal_matches_subtree", [
        like,
        opts.projectId,
        prefixLike,
      ]);
    } else if (opts.projectId !== undefined) {
      rows = this.readAll<LiteralMatchRow>("find_literal_matches_project", [like, opts.projectId]);
    } else {
      rows = this.readAll<LiteralMatchRow>("find_literal_matches", [like]);
    }
    const out: LiteralMatch[] = [];
    for (const r of rows) {
      // Defensive: a relPathPrefix without a projectId can't use the
      // subtree query (which is project-scoped); fall back to a host-side
      // prefix check for that (contract-violating) case only.
      if (
        opts.projectId === undefined &&
        opts.relPathPrefix !== undefined &&
        !r.rel_path.startsWith(opts.relPathPrefix)
      ) {
        continue;
      }
      for (const m of extractLineMatches(r.document, pattern, r.start_line)) {
        out.push({
          projectId: toProjectId(r.project_id),
          projectName: r.project_name,
          relPath: r.rel_path,
          chunkId: r.chunk_id,
          chunkKind: r.kind,
          chunkStartLine: r.start_line,
          chunkEndLine: r.end_line,
          line: m.line,
          column: m.column,
          lineText: m.lineText,
        });
      }
    }
    return out;
  }

  /**
   * Delete a file row + cascade to chunks, chunk_text and chunks_fts in
   * one transaction.
   * Without the cascade, watcher "unlink" events would leave orphaned chunk
   * and FTS rows that no later replaceChunks call could clean up (the file_id
   * is unrecoverable once the file row is gone).
   */
  deleteFile(projectId: ProjectId, relPath: string): void {
    const file = this.getFile(projectId, relPath);
    if (file === null) return;
    const tx = this.db.transaction(() => {
      this.write("delete_chunks_fts_for_file", [file.fileId]);
      this.write("delete_chunk_text_for_file", [file.fileId]);
      this.write("delete_chunks_for_file", [file.fileId]);
      this.write("delete_symbol_refs_for_file", [file.fileId]);
      this.write("delete_file_enrichments_for_file", [file.fileId]);
      this.write("delete_file", [projectId, relPath]);
    });
    tx();
  }

  // ---- chunks ---------------------------------------------------------

  /**
   * Replace every chunk row for `fileId` in a single transaction. Writes
   * the chunks bookkeeping table, the chunk_text body (the only copy of
   * the text, #587) and the chunks_fts BM25 index so lexical search
   * stays consistent with vector search.
   */
  replaceChunks(fileId: FileId, chunks: Iterable<ChunkInsert>): void {
    const chunkArr = [...chunks];
    const insertChunk = this.prepare("insert_chunk");
    const insertText = this.prepare("insert_chunk_text");
    const insertFts = this.prepare("insert_chunk_fts");
    const insertSymbolRef = this.prepare("insert_symbol_ref");
    const tx = this.db.transaction(() => {
      // FTS rows are found through chunk_text + chunks: delete them first.
      this.write("delete_chunks_fts_for_file", [fileId]);
      this.write("delete_chunk_text_for_file", [fileId]);
      this.write("delete_chunks_for_file", [fileId]);
      this.write("delete_symbol_refs_for_file", [fileId]);
      for (const c of chunkArr) {
        const symbolsJoined = c.symbols.length > 0 ? c.symbols.join(",") : null;
        // metadata_json + symbol_def written inline. The chunker (#59)
        // populates analyzer when tree-sitter has a profile for the
        // language; non-code chunks (markdown, line-window) leave it
        // undefined and we store NULL.
        const metadataJson = c.analyzer !== undefined ? analyzerMetadataToJson(c.analyzer) : null;
        const symbolDef = c.symbolDef ?? c.symbols[0] ?? null;
        const inserted = insertChunk.run(
          c.chunkId,
          c.fileId,
          c.startLine,
          c.endLine,
          c.kind,
          symbolsJoined,
          metadataJson,
          symbolDef,
        );
        // Text + FTS only for a row that was actually inserted (#587): an
        // ignored duplicate chunk_id used to leave a second FTS row. Test
        // `changes`, not lastInsertRowid, which an ignored insert leaves
        // at the previous row's value.
        if (inserted.changes === 1) {
          // FTS5 has no nullable distinction; index '' rather than NULL. The
          // chunk_text row carries the same values: the FTS 'delete' command
          // reads them back from it and must see exactly what was indexed (#610).
          const ftsSymbols = symbolsJoined ?? "";
          const text = insertText.run(c.chunkId, c.document, ftsSymbols);
          insertFts.run(text.lastInsertRowid, c.document, ftsSymbols);
        }
        if (c.symbolRefs !== undefined) {
          for (const ref of c.symbolRefs) {
            insertSymbolRef.run(ref.symbol, c.projectId, c.fileId, c.chunkId, ref.line, ref.kind);
          }
        }
      }
    });
    tx();
  }

  listChunks(fileId: FileId): ChunkState[] {
    return this.readAll<ChunkRow>("list_chunks", [fileId]).map(chunkStateFromRow);
  }

  /**
   * Chunk bodies by id (#587), one query for the whole batch. Missing ids
   * are absent from the map. Same inline-placeholder shape as
   * {@link getAnalyzersByChunkIds}; ids come from search results.
   */
  getChunkDocuments(chunkIds: ReadonlyArray<string>): Map<string, string> {
    const result = new Map<string, string>();
    const unique = [...new Set(chunkIds)];
    if (unique.length === 0) return result;
    const placeholders = unique.map(() => "?").join(",");
    const sql = `SELECT chunk_id, document FROM chunk_text WHERE chunk_id IN (${placeholders})`;
    const rows = this.db.prepare(sql).all(...unique) as Array<{
      chunk_id: string;
      document: string;
    }>;
    for (const row of rows) result.set(row.chunk_id, row.document);
    return result;
  }

  // ---- lexical search (FTS5 / BM25) -----------------------------------

  /**
   * BM25-ranked match over chunks_fts joined to chunk_text, chunks and
   * files (#587). The FTS5 MATCH expression is the user's query; project + path-prefix predicates are pushed into
   * SQL so subtree-scoped queries don't lose the top-ranked global hits the
   * way a host-side post-filter does.
   *
   * Lower `rank` = better match (SQLite BM25 returns negative weights; the
   * fewer the better). Callers that fuse with vector results should
   * normalize via reciprocal rank — see WorkspaceSearcher.
   */
  searchLexical(query: LexicalQuery): LexicalMatch[] {
    const limit = Math.max(1, query.limit ?? 50);
    if (query.relPathPrefix !== undefined) {
      const params = [query.query, query.projectId ?? "", `${query.relPathPrefix}%`, limit];
      return this.readAll<LexicalRow>("search_lexical_subtree", params).map(lexicalMatchFromRow);
    }
    if (query.projectId !== undefined) {
      const params = [query.query, query.projectId, limit];
      return this.readAll<LexicalRow>("search_lexical_project", params).map(lexicalMatchFromRow);
    }
    return this.readAll<LexicalRow>("search_lexical_all", [query.query, limit]).map(
      lexicalMatchFromRow,
    );
  }

  // ---- health probes --------------------------------------------------

  /**
   * Run a benign FTS5 MATCH + count against `chunks_fts` to confirm the
   * lexical search layer is actually usable. Called by `loctx doctor`
   * to distinguish "schema looks healthy" from "search will work" —
   * those can diverge if SQLite was rebuilt without FTS5 (some
   * embedded/musl builds drop it), or if a power-loss left the virtual
   * table corrupt. Returns the chunks_fts row count on success; throws
   * the underlying SQLite error verbatim on failure so doctor can
   * render an actionable message, or {@link FtsIntegrityError} when the
   * table answers queries but fails the FTS5 integrity check (#610).
   */
  probeFts5(): { rows: number } {
    this.prepare("probe_fts5_match").get();
    const row = this.readOne<{ n: number }>("probe_fts5_count");
    // #610: queryable is not the same as consistent. The integrity check
    // reads the whole index and chunk_text once; doctor-only cost. Only a
    // corruption verdict is an integrity failure; anything else (a busy
    // daemon holding the write lock) propagates as a plain probe error.
    try {
      this.write("fts_integrity_check");
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (typeof code === "string" && code.startsWith("SQLITE_CORRUPT")) {
        throw new FtsIntegrityError((err as Error).message);
      }
      throw err;
    }
    return { rows: row?.n ?? 0 };
  }

  // ---- symbol cross-references (#96) ---------------------------------

  /**
   * Look up a symbol's definitions and references inside a single project.
   * Definitions are kind=`def`; everything else (call/import/reference)
   * lands in `refs`. Both arrays come back sorted by file/line so
   * consumers can render them top-to-bottom without re-sorting. Empty
   * arrays when nothing matches — never throws on "not found".
   *
   * `relPath` and the chunk's surrounding line range come back joined
   * from `files` + `chunks` so the find_usages MCP tool can emit jump
   * targets without an extra round-trip.
   */
  findSymbol(
    projectId: ProjectId,
    symbol: string,
  ): { defs: ReadonlyArray<SymbolRefHit>; refs: ReadonlyArray<SymbolRefHit> } {
    const rows = this.readAll<SymbolRefRow>("find_symbol_in_project", [projectId, symbol]);
    const defs: SymbolRefHit[] = [];
    const refs: SymbolRefHit[] = [];
    for (const row of rows) {
      const hit = symbolRefHitFromRow(row);
      if (hit.kind === "def") defs.push(hit);
      else refs.push(hit);
    }
    return { defs: Object.freeze(defs), refs: Object.freeze(refs) };
  }

  // ---- analyzer metadata ----------------------------------------------

  /**
   * Batch-fetch analyzer metadata for the given chunk ids. Returns a map
   * keyed by chunk_id; missing chunks (or chunks indexed before v3) map
   * to null. SQLite has no array bind, so we materialise N positional
   * placeholders inline. The id list is internally generated (chunk ids
   * from a search result), not user input — no injection surface.
   */
  getAnalyzersByChunkIds(chunkIds: ReadonlyArray<string>): Map<string, AnalyzerMetadata | null> {
    const result = new Map<string, AnalyzerMetadata | null>();
    if (chunkIds.length === 0) return result;
    const placeholders = chunkIds.map(() => "?").join(",");
    const sql = `SELECT chunk_id, metadata_json FROM chunks WHERE chunk_id IN (${placeholders})`;
    const rows = this.db.prepare(sql).all(...chunkIds) as Array<{
      chunk_id: string;
      metadata_json: string | null;
    }>;
    for (const row of rows) {
      result.set(row.chunk_id, analyzerMetadataFromJson(row.metadata_json));
    }
    return result;
  }

  /**
   * One file's chunk ranges with parsed AST metadata, in file order.
   * Feeds the quality analyzer's reader port (#522); chunks indexed
   * before v3 carry null metadata and the rules skip them. Shares the
   * `list_chunks` statement with {@link listChunks} — different
   * projection, same rows.
   */
  listChunksWithMetadata(
    fileId: FileId,
  ): Array<{ startLine: number; endLine: number; metadata: AnalyzerMetadata | null }> {
    const rows = this.readAll<{
      start_line: number;
      end_line: number;
      metadata_json: string | null;
    }>("list_chunks", [fileId]);
    return rows.map((r) => ({
      startLine: r.start_line,
      endLine: r.end_line,
      metadata: analyzerMetadataFromJson(r.metadata_json),
    }));
  }

  // ---- duplicates aggregation (#65) -----------------------------------

  /**
   * Cross-file duplicate groups, hash-grouped in SQL over the winnowed
   * `duplicate_windows` table (#586), so we never materialise every
   * window in JS. `projectId` scopes to one project; null spans the
   * whole workspace. Output is capped (top groups by member count,
   * members per group) so a heavily-duplicated workspace can't produce
   * an unbounded response. `hash` arrives as 16 hex chars from SQL.
   */
  findDuplicateGroups(minMembers = 2, projectId: string | null = null): DuplicateGroup[] {
    const MAX_GROUPS = 200;
    const MAX_MEMBERS_PER_GROUP = 50;
    const min = Math.max(2, minMembers);
    const rows =
      projectId === null
        ? this.readAll<{ hash: string; file_id: string; start_line: number; end_line: number }>(
            "find_duplicate_groups_all",
            [min],
          )
        : this.readAll<{ hash: string; file_id: string; start_line: number; end_line: number }>(
            "find_duplicate_groups_in_project",
            [projectId, min],
          );

    // Rows arrive ordered by hash; group contiguously, capping members so
    // one pathological group can't dominate memory or the response.
    const byHash = new Map<string, DuplicateMember[]>();
    for (const row of rows) {
      const list = byHash.get(row.hash) ?? [];
      if (list.length < MAX_MEMBERS_PER_GROUP) {
        list.push({
          fileId: toFileId(row.file_id),
          startLine: row.start_line,
          endLine: row.end_line,
        });
      }
      byHash.set(row.hash, list);
    }
    const groups: DuplicateGroup[] = [];
    for (const [hash, members] of byHash.entries()) {
      groups.push({ hash, members: Object.freeze(members) });
    }
    return groups.sort((a, b) => b.members.length - a.members.length).slice(0, MAX_GROUPS);
  }

  // ---- file enrichments (#61, #62) ------------------------------------

  /**
   * Persist a background analyzer's result for a single (file, analyzer)
   * pair. Upserts on conflict so re-running the analyzer overwrites
   * the previous payload. Caller serialises the payload to JSON.
   */
  upsertFileEnrichment(row: FileEnrichmentRow): void {
    this.write("upsert_file_enrichment", [
      row.fileId,
      row.analyzer,
      row.analyzerVersion,
      row.contentSha,
      row.status,
      row.payloadJson ?? null,
      row.error ?? null,
      row.enqueuedAt ?? null,
      row.completedAt ?? null,
    ]);
  }

  /**
   * Drop one (file, analyzer) enrichment row (#547). Backfill calls
   * this when the analyzer's buildTask now SKIPS the file, so stale
   * rows from before a skip rule can't feed query-time aggregations.
   */
  deleteFileEnrichment(fileId: FileId, analyzer: string): void {
    if (analyzer !== "duplicates") {
      this.write("delete_file_enrichment", [fileId, analyzer]);
      return;
    }
    // The duplicates result lives in two places (#586); drop both together
    // so a skipped file can't keep feeding duplicate groups.
    this.db.transaction(() => {
      this.write("delete_duplicate_windows_for_file", [fileId]);
      this.write("delete_file_enrichment", [fileId, analyzer]);
    })();
  }

  /**
   * Replace a file's duplicate windows and upsert its `duplicates`
   * enrichment row in one transaction (#586). No-op when the file row is
   * gone (the analyzer finished after a delete): the FK would reject the
   * windows, and an orphan enrichment row has no use.
   */
  replaceDuplicateWindows(
    row: FileEnrichmentRow,
    windows: ReadonlyArray<DuplicateWindowRow>,
  ): void {
    this.db.transaction(() => {
      if (this.readOne<{ ok: number }>("file_exists", [row.fileId]) === undefined) return;
      this.write("delete_duplicate_windows_for_file", [row.fileId]);
      const insert = this.prepare("insert_duplicate_window");
      for (const w of windows) insert.run(w.hash, row.fileId, w.startLine, w.endLine);
      this.upsertFileEnrichment(row);
    })();
  }

  getFileEnrichment(fileId: FileId, analyzer: string): FileEnrichmentRow | null {
    const row = this.readOne<{
      analyzer: string;
      analyzer_version: number;
      content_sha: string;
      status: string;
      payload_json: string | null;
      error: string | null;
      enqueued_at: string | null;
      completed_at: string | null;
    }>("get_file_enrichment", [fileId, analyzer]);
    if (row === undefined) return null;
    const out: FileEnrichmentRow = {
      fileId,
      analyzer: row.analyzer,
      analyzerVersion: row.analyzer_version,
      contentSha: row.content_sha,
      status: row.status as FileEnrichmentRow["status"],
      ...(row.payload_json !== null ? { payloadJson: row.payload_json } : {}),
      ...(row.error !== null ? { error: row.error } : {}),
      ...(row.enqueued_at !== null ? { enqueuedAt: row.enqueued_at } : {}),
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    };
    return out;
  }

  /**
   * Path-suffix lookup for docs-shorthand references (quality/stale-ref):
   * the indexed relPath that this ref resolves to, or null. Exact match
   * beats suffix; shortest suffix match wins.
   */
  resolveFileSuffix(projectId: ProjectId, refPath: string): string | null {
    const escaped = refPath.replace(/[\\%_]/g, (m) => `\\${m}`);
    const row = this.readOne<{ rel_path: string }>("resolve_file_suffix", [
      projectId,
      refPath,
      escaped,
    ]);
    return row === undefined ? null : row.rel_path;
  }

  /**
   * Complete `quality` payloads for one project (#525). One join; the
   * report parses payload JSON in JS with per-row error isolation.
   */
  listQualityEnrichments(
    projectId: ProjectId,
  ): Array<{ readonly fileId: string; readonly payloadJson: string }> {
    const rows = this.readAll<{ file_id: string; payload_json: string }>(
      "list_quality_enrichments_for_project",
      [projectId],
    );
    return rows.map((r) => ({ fileId: r.file_id, payloadJson: r.payload_json }));
  }

  /**
   * Live inbound-reference counts per defining file (#525,
   * `quality/high-fan-in`). One batch GROUP BY per report call instead
   * of a query per file.
   */
  fanInCounts(projectId: ProjectId): Map<string, number> {
    const rows = this.readAll<{ file_id: string; n: number }>("fan_in_counts_for_project", [
      projectId,
    ]);
    return new Map(rows.map((r) => [r.file_id, Number(r.n)]));
  }

  // ---- MCP request log (#380-era) -------------------------------------

  /**
   * Append one MCP `tools/call` to the request log and trim the table
   * back to the newest `maxRows` entries, both in a single transaction.
   * `maxRows <= 0` is a no-op (logging disabled via `mcp.log_max_rows: 0`)
   * — callers that respect that knob shouldn't reach here, but guarding
   * keeps a misconfigured caller from inserting then immediately deleting
   * its own row. Best-effort by contract: callers wrap this so a logging
   * failure never affects the tool response.
   */
  logMcpRequest(entry: McpRequestLogInput, maxRows: number): void {
    if (maxRows <= 0) return;
    const requestedAt = entry.requestedAt ?? new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.write("insert_mcp_request", [
        requestedAt,
        entry.tool,
        capLogField(entry.argumentsJson),
        capLogField(entry.responseJson),
        entry.error,
        entry.ok ? 1 : 0,
        entry.elapsedMs,
      ]);
      this.write("trim_mcp_requests", [maxRows]);
    });
    tx();
  }

  /** Newest-first MCP request rows, capped at `limit`. */
  listMcpRequests(limit: number): McpRequestLogEntry[] {
    return this.readAll<McpRequestRow>("list_mcp_requests", [Math.max(1, limit)]).map(
      mcpRequestEntryFromRow,
    );
  }

  countMcpRequests(): number {
    const row = this.readOne<{ n: number }>("count_mcp_requests");
    return row === undefined ? 0 : Number(row.n);
  }

  clearMcpRequests(): void {
    this.write("delete_all_mcp_requests");
  }

  // ---- value-served accounting (#value-metrics) -----------------------

  /**
   * Accumulate the value of one retrieval query into `usage_stats`. Each
   * delta is added to its project's running totals (`""` = workspace
   * roll-up). Best-effort and cheap; called off the hot path.
   */
  applyUsageDeltas(deltas: ReadonlyArray<UsageDelta>): void {
    if (deltas.length === 0) return;
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      for (const d of deltas) {
        this.write("upsert_usage", [
          d.projectId,
          d.queries,
          d.resultsBytes,
          d.baselineBytes,
          d.filesReadAvoided,
          d.zeroHitQueries,
          d.elapsedMs,
          now,
        ]);
      }
    });
    tx();
  }

  // ---- code-health snapshots (#health) --------------------------------

  /**
   * Append a snapshot unless it is identical to the project's latest one
   * (same model version and payload), then prune the project's history
   * to HEALTH_HISTORY_KEEP rows. Returns whether a row was written, so
   * callers can distinguish "rescored, unchanged" from "changed".
   */
  recordProjectHealth(row: ProjectHealthSnapshot): boolean {
    const latest = this.listProjectHealth(row.projectId, 1)[0];
    if (
      latest !== undefined &&
      latest.version === row.version &&
      latest.payloadJson === row.payloadJson
    ) {
      return false;
    }
    const tx = this.db.transaction(() => {
      this.write("insert_project_health", [
        row.projectId,
        row.computedAt,
        row.version,
        row.score,
        row.grade,
        row.payloadJson,
      ]);
      this.write("prune_project_health", [row.projectId, row.projectId, HEALTH_HISTORY_KEEP]);
    });
    tx();
    return true;
  }

  /** Newest-first snapshots for one project. */
  listProjectHealth(projectId: ProjectId, limit: number): ProjectHealthSnapshot[] {
    return this.readAll<ProjectHealthDbRow>("list_project_health", [projectId, limit]).map(
      rowToProjectHealth,
    );
  }

  /**
   * Newest-first snapshots for every project, capped per project in SQL.
   * One query for the projects table (latest score + the one before it).
   */
  recentProjectHealth(perProject: number): ReadonlyMap<ProjectId, ProjectHealthSnapshot[]> {
    const grouped = new Map<ProjectId, ProjectHealthSnapshot[]>();
    for (const row of this.readAll<ProjectHealthDbRow>("list_project_health_recent", [
      perProject,
    ])) {
      const snapshot = rowToProjectHealth(row);
      grouped.set(snapshot.projectId, [...(grouped.get(snapshot.projectId) ?? []), snapshot]);
    }
    return grouped;
  }

  /** All accumulated usage rows (the `""` roll-up plus one per project). */
  readUsageStats(): UsageStatRow[] {
    return this.readAll<UsageStatDbRow>("list_usage_stats").map((r) => ({
      projectId: r.project_id,
      queries: Number(r.queries),
      resultsBytes: Number(r.results_bytes),
      baselineBytes: Number(r.baseline_bytes),
      filesReadAvoided: Number(r.files_read_avoided),
      zeroHitQueries: Number(r.zero_hit_queries),
      elapsedMs: Number(r.elapsed_ms),
    }));
  }

  clearUsageStats(): void {
    this.write("delete_all_usage_stats");
  }

  // ---- collections ----------------------------------------------------

  registerCollection(name: string, identity: EmbeddingIdentity): void {
    const target = identityToString(identity);
    const existing = this.getCollectionIdentity(name);
    if (existing === null) {
      this.write("insert_collection", [name, target, new Date().toISOString()]);
      return;
    }
    if (existing !== target) {
      throw new CollectionIdentityMismatch(
        `Collection '${name}' is registered with identity '${existing}'; refusing to reuse with '${target}'. Run \`loctx reset index --force\` then \`loctx index\` to rebuild, or pick a different model.`,
      );
    }
  }

  getCollectionIdentity(name: string): string | null {
    const row = this.readOne<{ identity: string }>("get_collection_identity", [name]);
    return row === undefined ? null : row.identity;
  }

  /**
   * Every Lance collection this state DB has ever registered. Lets
   * maintenance paths (`purge` without a daemon) reach vector rows in
   * ALL tables — including ones written under a previous embedding
   * model — without loading a model to derive the current identity.
   */
  listCollections(): string[] {
    return this.readAll<{ name: string }>("list_collections").map((r) => r.name);
  }

  /**
   * Most recently registered identity for this provider/model/normalize,
   * or null. Lets the runtime learn an off-catalog model's dimension
   * without loading the model (#588).
   */
  findCollectionIdentity(
    provider: string,
    model: string,
    normalize: boolean,
  ): EmbeddingIdentity | null {
    const rows = this.readAll<{ identity: string }>("list_collection_identities");
    for (const row of rows) {
      const parsed = parseIdentityString(row.identity);
      if (
        parsed !== null &&
        parsed.provider === provider &&
        parsed.model === model &&
        parsed.normalize === normalize
      ) {
        return parsed;
      }
    }
    return null;
  }
}

export type { LiteralMatch } from "./state-rows.js";
// Re-exports (#542 split): existing importers keep working through
// state.ts.
export * from "./state-types.js";
