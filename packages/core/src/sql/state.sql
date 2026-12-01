-- loctx state-DB queries.
--
-- Sections are loaded by ``loctx.sql.load_queries`` and addressed by the name
-- in the ``-- :name <ident>`` marker. Bodies may span multiple statements;
-- ``schema_v1`` is run with ``executescript``, single-statement queries with
-- ``execute``.

-- :name schema_v1
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root TEXT NOT NULL,
    last_indexed_at TEXT
);

CREATE TABLE IF NOT EXISTS files (
    file_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    content_sha TEXT NOT NULL,
    indexed_at TEXT NOT NULL,
    embedding_identity TEXT NOT NULL,
    error TEXT,
    UNIQUE(project_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id);

CREATE TABLE IF NOT EXISTS chunks (
    chunk_id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    kind TEXT NOT NULL,
    symbols TEXT
);

CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);

CREATE TABLE IF NOT EXISTS collections (
    name TEXT PRIMARY KEY,
    identity TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
);

-- :name schema_v2
-- BM25 / FTS5 lexical index over chunks. Coexists with the LanceDB vector
-- store; together they back hybrid retrieval (vector + lexical + RRF).
--
-- Columns:
--   chunk_id, file_id, project_id, rel_path  — stored but not indexed
--                                              (UNINDEXED keeps them out of
--                                              the term dictionary; we use
--                                              them for filtering + join).
--   document                                  — chunk body, BM25-ranked.
--   symbols                                   — function/class names or
--                                              markdown heading path; lets
--                                              symbol queries land at the top.
--
-- Tokenizer: porter for English stemming, unicode61 for Unicode normalization.
-- Reasonable default for the mixed code+prose corpus loctx targets.
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    chunk_id UNINDEXED,
    file_id UNINDEXED,
    project_id UNINDEXED,
    rel_path UNINDEXED,
    document,
    symbols,
    tokenize = 'porter unicode61'
);

-- :name schema_v3
-- Analyzer metadata + symbol cross-reference graph (#58).
--
-- chunks gains two columns:
--   metadata_json  — JSON-encoded AnalyzerMetadata (imports/calls/depth
--                    /etc.). NULL for chunks indexed before v3.
--   symbol_def     — primary symbol the chunk defines (function/class
--                    name). Indexed for fast symbol-lookup queries.
--
-- symbol_refs is the cross-reference graph that #96 populates: every
-- definition + call site discoverable per (project, symbol, kind).
ALTER TABLE chunks ADD COLUMN metadata_json TEXT;
ALTER TABLE chunks ADD COLUMN symbol_def TEXT;
CREATE INDEX IF NOT EXISTS idx_chunks_symbol_def ON chunks(symbol_def);

CREATE TABLE IF NOT EXISTS symbol_refs (
    symbol TEXT NOT NULL,
    project_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    chunk_id TEXT NOT NULL,
    line INTEGER NOT NULL,
    kind TEXT NOT NULL  -- 'def' | 'call' | 'import' | 'reference'
);
CREATE INDEX IF NOT EXISTS idx_symbol_refs_lookup
    ON symbol_refs(project_id, symbol, kind);
CREATE INDEX IF NOT EXISTS idx_symbol_refs_chunk ON symbol_refs(chunk_id);

-- :name schema_v3_tables
-- The CREATE-only half of schema_v3, run when the `chunks` ALTERs have
-- already been applied (downgrade-then-reupgrade, or a test sandbox that
-- walks user_version backwards — see #196). Everything here is
-- IF NOT EXISTS so it is safe to re-run; it exists as a separate section
-- because the ALTERs above would fail on re-run and SQLite has no
-- ALTER ... IF NOT EXISTS. Keep in sync with schema_v3.
-- (Previously inline TypeScript in state.ts:migrate — CORE-2.)
CREATE TABLE IF NOT EXISTS symbol_refs (
    symbol TEXT NOT NULL,
    project_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    chunk_id TEXT NOT NULL,
    line INTEGER NOT NULL,
    kind TEXT NOT NULL  -- 'def' | 'call' | 'import' | 'reference'
);
CREATE INDEX IF NOT EXISTS idx_symbol_refs_lookup
    ON symbol_refs(project_id, symbol, kind);
CREATE INDEX IF NOT EXISTS idx_symbol_refs_chunk ON symbol_refs(chunk_id);
CREATE INDEX IF NOT EXISTS idx_chunks_symbol_def ON chunks(symbol_def);

-- :name schema_v4
-- Reconciliation tracking (#14). One column on `projects`; null until
-- the first reconciliation pass writes a timestamp. Surfaced in
-- `loctx doctor` and the MCP `workspace_status` payload.
ALTER TABLE projects ADD COLUMN last_reconciled_at TEXT;

-- :name schema_v5
-- Background analyzer enrichments (#61, #62, #64, #65). One row per
-- (file, analyzer) — analyzers store their findings against the file
-- they ran on, keyed by content_sha so stale entries are easy to
-- detect during reconciliation.
CREATE TABLE IF NOT EXISTS file_enrichments (
    file_id TEXT NOT NULL,
    analyzer TEXT NOT NULL,
    analyzer_version INTEGER NOT NULL,
    content_sha TEXT NOT NULL,
    status TEXT NOT NULL,           -- 'complete' | 'failed' | 'skipped'
    payload_json TEXT,
    error TEXT,
    enqueued_at TEXT,
    completed_at TEXT,
    PRIMARY KEY (file_id, analyzer)
);
CREATE INDEX IF NOT EXISTS idx_file_enrichments_analyzer
    ON file_enrichments(analyzer);

-- :name schema_v6
-- Project activation. Discovery still walks workspace_roots and finds
-- every project marker, but the indexer / watcher / reconciler only
-- operate on rows where active=1. New projects default to inactive;
-- existing rows migrate to active=1 to preserve behaviour for users
-- who already had their workspace indexed.
ALTER TABLE projects ADD COLUMN active INTEGER NOT NULL DEFAULT 0;
UPDATE projects SET active = 1;

-- :name schema_v7
-- Rebuild intent persistence. /api/rebuild and `loctx rebuild` set this
-- column to the kickoff ISO timestamp. The startup reconciler reorders
-- its queue so pending-rebuild projects go first, and pre-populates the
-- in-memory RebuildTracker so the UI immediately shows "resuming
-- rebuild…". Cleared by the indexer on a successful pass.
ALTER TABLE projects ADD COLUMN rebuild_pending_at TEXT;

-- :name schema_v8
-- MCP request log (#380-era). One row per `tools/call` an agent issues,
-- captured in the shared registry dispatch so both the stdio binary and
-- the web /mcp transport feed the same table. Powers the admin "logs"
-- page for quality-tuning tool descriptions against real agent traffic.
--
--   tool            — wire tool name (search_workspace, find_usages, ...).
--   arguments_json  — the full request arguments the agent sent.
--   response_json   — the full result payload returned (NULL on error).
--   error           — error message when the call failed (NULL on success).
--   ok              — 1 success / 0 error, so the UI can filter without
--                     re-parsing the payload.
--   elapsed_ms      — wall-clock handler time.
--
-- Bounded by `mcp.log_max_rows` (default 200): each insert trims the
-- table back to the newest N rows by `id` (see trim_mcp_requests).
CREATE TABLE IF NOT EXISTS mcp_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requested_at TEXT NOT NULL,
    tool TEXT NOT NULL,
    arguments_json TEXT NOT NULL,
    response_json TEXT,
    error TEXT,
    ok INTEGER NOT NULL,
    elapsed_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_requests_at ON mcp_requests(requested_at);

-- :name schema_v9
-- Document cross-link graph (#427). One row per internal markdown link a
-- file contains, resolved to the absolute target path. Powers authority
-- ranking: a file's inbound-link count (how many other docs reference it)
-- is a primacy signal — the canonical doc is the one everything links to.
--
--   from_file_id  — the file containing the link (FK to files; cascades).
--   to_path       — resolved absolute path of the link target.
--   link_text     — the link's display text (e.g. "Full process"), kept so
--                   ranking can weight canonical phrasings higher.
--
-- Rows for a file are replaced wholesale on re-index. IF NOT EXISTS so the
-- block is safe to re-run on a sandbox that walks user_version backwards.
CREATE TABLE IF NOT EXISTS file_links (
    from_file_id TEXT NOT NULL,
    to_path TEXT NOT NULL,
    link_text TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (from_file_id) REFERENCES files(file_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_file_links_from ON file_links(from_file_id);
CREATE INDEX IF NOT EXISTS idx_file_links_to ON file_links(to_path);

-- :name schema_v10
-- "Value served" accounting (#value-metrics). One row per project plus a
-- '' roll-up row for the whole workspace. Accumulated at query time in the
-- MCP record path so the numbers survive the rolling mcp_requests log.
--
--   project_id        — '' for the workspace roll-up (authoritative for
--                       total queries / zero-hit / latency), else a project.
--   queries           — retrieval calls that touched this project.
--   results_bytes     — snippet content loctx returned for it.
--   baseline_bytes    — full size of the matched files (grep+read baseline).
--   files_read_avoided— unique files surfaced, i.e. reads not made.
--   zero_hit_queries  — queries that returned nothing (roll-up row only).
--   elapsed_ms        — summed response time (roll-up row only).
--
-- Tokens saved ≈ (baseline_bytes − results_bytes) / chars-per-token, floored
-- at 0, computed at read time. IF NOT EXISTS so it's safe to re-run.
CREATE TABLE IF NOT EXISTS usage_stats (
    project_id TEXT NOT NULL PRIMARY KEY,
    queries INTEGER NOT NULL DEFAULT 0,
    results_bytes INTEGER NOT NULL DEFAULT 0,
    baseline_bytes INTEGER NOT NULL DEFAULT 0,
    files_read_avoided INTEGER NOT NULL DEFAULT 0,
    zero_hit_queries INTEGER NOT NULL DEFAULT 0,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

-- :name schema_v11
-- Code-health snapshots (#health). One row per (project, computed_at),
-- written only when the score or a dimension changed since the latest
-- row, so the table stays small and history reads as a change log.
--
--   version       — HEALTH_VERSION of the scoring model that produced it.
--   score / grade — denormalised from payload_json for cheap list reads.
--   payload_json  — the full CodeHealth (dimensions, basis, notes).
--
-- IF NOT EXISTS so the block is safe to re-run on a sandbox that walks
-- user_version backwards.
CREATE TABLE IF NOT EXISTS project_health (
    project_id TEXT NOT NULL,
    computed_at TEXT NOT NULL,
    version INTEGER NOT NULL,
    score INTEGER NOT NULL,
    grade TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (project_id, computed_at)
);

-- :name schema_v12
-- Winnowed duplicate windows (#586). One row per selected window. The
-- WITHOUT ROWID primary key doubles as the hash index used by grouping;
-- idx_duplicate_windows_file serves per-file replace and project scope.
-- Rows cascade away with their files row. IF NOT EXISTS so the block is
-- safe to re-run on a sandbox that walks user_version backwards.
CREATE TABLE IF NOT EXISTS duplicate_windows (
    hash INTEGER NOT NULL,
    file_id TEXT NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    PRIMARY KEY (hash, file_id, start_line)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_duplicate_windows_file ON duplicate_windows(file_id);
-- Old stride-1 payloads (345 MB on the reference workspace) are dropped,
-- not converted: they omit filtered windows, so winnowing spans cannot be
-- rebuilt from them. The startup backfill re-runs the analyzer.
DELETE FROM file_enrichments WHERE analyzer = 'duplicates';

-- :name schema_v13
-- Single copy of chunk text (#587). Text moves from the old FTS5 content
-- table into chunk_text; chunks_fts becomes contentless-delete keyed by
-- chunk_text.id, so deletes find FTS rows by rowid instead of scanning.
-- chunk_text.id is an INTEGER PRIMARY KEY (a rowid alias), so VACUUM
-- never renumbers it; chunks' implicit rowid would not survive VACUUM.
-- Runs inside one IMMEDIATE transaction (StateStore.migrate).
CREATE TABLE IF NOT EXISTS chunk_text (
    id INTEGER PRIMARY KEY,
    chunk_id TEXT NOT NULL UNIQUE,
    document TEXT NOT NULL
);
-- No-op on a real v12 DB (the table is new). On a user_version walked
-- back over this rung it clears text left for chunks that no longer
-- exist, which would otherwise block insert_chunk_text for that id.
DELETE FROM chunk_text
WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.chunk_id = chunk_text.chunk_id);
-- One text per live chunk; scans the old FTS once, probes chunks by PK.
-- Duplicate FTS rows for one chunk_id keep the first; rows without a chunk drop.
INSERT OR IGNORE INTO chunk_text (chunk_id, document)
SELECT x.chunk_id, x.document FROM chunks_fts x JOIN chunks c ON c.chunk_id = x.chunk_id;
-- Chunks with no recoverable text: force their files through re-index.
UPDATE files SET content_sha = '' WHERE file_id IN (
  SELECT c.file_id FROM chunks c
  WHERE NOT EXISTS (SELECT 1 FROM chunk_text t WHERE t.chunk_id = c.chunk_id)
);
DROP TABLE chunks_fts;
CREATE VIRTUAL TABLE chunks_fts USING fts5(
    document, symbols, content = '', contentless_delete = 1, tokenize = 'porter unicode61'
);
INSERT INTO chunks_fts (rowid, document, symbols)
SELECT t.id, t.document, COALESCE(c.symbols, '') FROM chunk_text t JOIN chunks c ON c.chunk_id = t.chunk_id;

-- :name schema_v14
-- Project lifecycle (#581, #592). `active` stays the user's opt-in; these
-- columns record what the lifecycle system did with an opted-in project.
-- Existing rows start their idle clock at the upgrade time, never at
-- last_indexed_at (every reconcile rewrites it) or usage_stats.updated_at
-- (only projects that returned hits have one). New rows keep
-- last_activity_at NULL until their first touch.
ALTER TABLE projects ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'awake'
    CHECK (lifecycle IN ('awake', 'sleeping', 'archived'));
ALTER TABLE projects ADD COLUMN lifecycle_changed_at TEXT;
ALTER TABLE projects ADD COLUMN lifecycle_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN last_activity_at TEXT;
ALTER TABLE projects ADD COLUMN lifecycle_op TEXT
    CHECK (lifecycle_op IS NULL OR lifecycle_op IN ('archiving', 'restoring'));
ALTER TABLE projects ADD COLUMN archive_bytes INTEGER;
UPDATE projects
   SET last_activity_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       lifecycle_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE last_activity_at IS NULL;

-- :name schema_v16
-- Missing project folders (#616). `missing_since`: when the lifecycle
-- tick first saw the recorded root not be a directory; cleared when it
-- is one again, so the grace survives daemon restarts. `archive_reason`:
-- 'folder-missing' when the root was missing as the archive committed,
-- else the transition reason; the folder coming back restores only the
-- former. Plain ALTERs: no table rewrite.
ALTER TABLE projects ADD COLUMN missing_since TEXT;
ALTER TABLE projects ADD COLUMN archive_reason TEXT;

-- :name schema_v15
-- External-content chunks_fts (#610). #587's contentless-delete table
-- never decremented its row count or token totals on delete, so bm25()
-- statistics grew with every re-indexed chunk. An external-content table
-- over chunk_text keeps them exact, provided every delete issues the FTS5
-- 'delete' command with the values that were indexed: those are read
-- back from chunk_text itself, so chunk_text carries the indexed symbols
-- string ('' when the chunk has none, as #587 indexed it). Text is still
-- stored once; the FTS table holds only the index.
-- Runs inside one IMMEDIATE transaction (StateStore.migrate).
ALTER TABLE chunk_text ADD COLUMN symbols TEXT NOT NULL DEFAULT '';
-- Text whose chunk is gone is unreachable by every query, but 'rebuild'
-- would index it and skew the statistics. Normally none exist.
DELETE FROM chunk_text
WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.chunk_id = chunk_text.chunk_id);
UPDATE chunk_text SET symbols = c.symbols
FROM chunks c
WHERE c.chunk_id = chunk_text.chunk_id AND c.symbols IS NOT NULL AND c.symbols <> '';
DROP TABLE chunks_fts;
CREATE VIRTUAL TABLE chunks_fts USING fts5(
    document, symbols,
    content = 'chunk_text', content_rowid = 'id',
    tokenize = 'porter unicode61'
);
INSERT INTO chunks_fts (chunks_fts) VALUES ('rebuild');

-- :name pragma_enable_foreign_keys
PRAGMA foreign_keys = ON;

-- :name pragma_journal_wal
PRAGMA journal_mode = WAL;

-- :name pragma_journal_size_limit
-- Cap the WAL file at 64 MB after each checkpoint (#582). Without a limit
-- the WAL keeps its high-water size forever (252 MB observed).
PRAGMA journal_size_limit = 67108864;

-- :name pragma_synchronous_normal
-- NORMAL is the recommended pairing with WAL: a power loss can drop the
-- most recent transactions but cannot corrupt the database, and every
-- row here is re-derivable from disk by the reconciler.
PRAGMA synchronous = NORMAL;

-- :name pragma_get_user_version
PRAGMA user_version;

-- :name upsert_project
INSERT INTO projects (id, name, root)
VALUES (?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    root = excluded.root;

-- :name get_project
SELECT id, name, root FROM projects WHERE id = ?;

-- :name list_projects
SELECT id, name, root, last_indexed_at, last_reconciled_at, active,
       lifecycle, lifecycle_changed_at, lifecycle_pinned, last_activity_at,
       lifecycle_op, archive_bytes, rebuild_pending_at, missing_since, archive_reason
FROM projects ORDER BY root;

-- :name get_project_record
SELECT id, name, root, last_indexed_at, last_reconciled_at, active,
       lifecycle, lifecycle_changed_at, lifecycle_pinned, last_activity_at,
       lifecycle_op, archive_bytes, rebuild_pending_at, missing_since, archive_reason
FROM projects WHERE id = ?;

-- :name touch_project
-- Monotonic: an older timestamp from a lagging process never rewinds it.
-- ISO-8601 UTC strings of one fixed width compare correctly as text.
-- Named parameters: better-sqlite3 binds `?1`/`?2` only from an object,
-- so the reused timestamp is spelled `@at` (bound as { at, id }).
UPDATE projects SET last_activity_at = @at
 WHERE id = @id AND (last_activity_at IS NULL OR last_activity_at < @at);

-- :name set_project_lifecycle
UPDATE projects SET lifecycle = ?, lifecycle_changed_at = ? WHERE id = ?;

-- :name set_project_lifecycle_op
-- Persisted archive / restore op (#594); NULL clears it.
UPDATE projects SET lifecycle_op = ? WHERE id = ?;

-- :name commit_project_archive
-- Archive commit point (#594 A6). The op stays 'archiving' until the
-- purge after it finishes (A9).
UPDATE projects
   SET lifecycle = 'archived', lifecycle_changed_at = ?, archive_bytes = ?,
       archive_reason = ?
 WHERE id = ?;

-- :name fallback_project_restore
-- Restore fallback (#594 R8): awake, and the next reconcile (or boot)
-- re-indexes every file from disk.
UPDATE projects
   SET lifecycle = 'awake', lifecycle_op = NULL, lifecycle_changed_at = @at,
       archive_bytes = NULL, archive_reason = NULL, rebuild_pending_at = @at
 WHERE id = @id;

-- :name discard_project_archive
-- Un-archive without restoring (#594 discardArchive: purge, rebuild).
UPDATE projects
   SET lifecycle = 'awake', lifecycle_op = NULL, lifecycle_changed_at = ?,
       archive_bytes = NULL, archive_reason = NULL
 WHERE id = ? AND (lifecycle = 'archived' OR lifecycle_op IS NOT NULL);

-- :name set_project_missing_since
-- #616: stamp the first tick that saw the root missing; later ticks keep it.
UPDATE projects SET missing_since = ? WHERE id = ? AND missing_since IS NULL;

-- :name clear_project_missing_since
UPDATE projects SET missing_since = NULL WHERE id = ? AND missing_since IS NOT NULL;

-- :name count_project_files
SELECT COUNT(*) AS n FROM files WHERE project_id = ?;

-- :name count_project_chunks
SELECT COUNT(*) AS n FROM files f JOIN chunks c ON c.file_id = f.file_id WHERE f.project_id = ?;

-- :name set_project_lifecycle_pinned
UPDATE projects SET lifecycle_pinned = ? WHERE id = ?;

-- :name set_project_active
UPDATE projects SET active = ? WHERE id = ?;

-- :name upsert_project_active
INSERT INTO projects (id, name, root, active)
VALUES (?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    root = excluded.root,
    active = excluded.active;

-- :name mark_project_indexed
UPDATE projects SET last_indexed_at = ? WHERE id = ?;

-- :name mark_project_reconciled
UPDATE projects SET last_reconciled_at = ? WHERE id = ?;

-- :name mark_project_rebuild_pending
UPDATE projects SET rebuild_pending_at = ? WHERE id = ?;

-- :name clear_project_rebuild_pending
UPDATE projects SET rebuild_pending_at = NULL WHERE id = ?;

-- :name list_projects_with_rebuild_pending
SELECT id, name, root, rebuild_pending_at FROM projects
WHERE rebuild_pending_at IS NOT NULL
ORDER BY rebuild_pending_at;

-- :name upsert_file
INSERT INTO files (
    file_id, project_id, rel_path, size, mtime, content_sha,
    indexed_at, embedding_identity, error
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(file_id) DO UPDATE SET
    size = excluded.size,
    mtime = excluded.mtime,
    content_sha = excluded.content_sha,
    indexed_at = excluded.indexed_at,
    embedding_identity = excluded.embedding_identity,
    error = excluded.error;

-- :name get_file
SELECT file_id, project_id, rel_path, size, mtime, content_sha,
       indexed_at, embedding_identity, error
FROM files
WHERE project_id = ? AND rel_path = ?;

-- :name list_files
SELECT file_id, project_id, rel_path, size, mtime, content_sha,
       indexed_at, embedding_identity, error
FROM files
WHERE project_id = ?
ORDER BY rel_path;

-- :name list_files_missing_enrichment
-- Files in a project that have no up-to-date `complete` enrichment for a
-- given analyzer+version (matched on the file's current content_sha).
-- Drives the analyzer backfill when a feature is enabled after indexing:
-- only the gaps are re-run, and only that analyzer — embeddings untouched.
-- Params: project_id, analyzer, analyzer_version.
SELECT f.file_id, f.rel_path, f.content_sha
FROM files f
WHERE f.project_id = ?
  AND NOT EXISTS (
    SELECT 1 FROM file_enrichments e
    WHERE e.file_id = f.file_id
      AND e.analyzer = ?
      AND e.analyzer_version = ?
      AND e.content_sha = f.content_sha
      AND e.status = 'complete'
  )
ORDER BY f.rel_path;

-- :name delete_file
DELETE FROM files WHERE project_id = ? AND rel_path = ?;

-- :name delete_chunks_for_file
DELETE FROM chunks WHERE file_id = ?;

-- :name insert_chunk
INSERT OR IGNORE INTO chunks (
    chunk_id, file_id, start_line, end_line, kind, symbols,
    metadata_json, symbol_def
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- quality/stale-ref suffix resolution: does any indexed file of the
-- project end with this path (exact match or '/'-boundary suffix)?
-- Caller escapes LIKE metacharacters; shortest match wins so a
-- shorthand resolves to the most specific plausible file.
-- :name resolve_file_suffix
SELECT rel_path FROM files
WHERE project_id = ?
  AND (rel_path = ? OR rel_path LIKE '%/' || ? ESCAPE '\')
ORDER BY LENGTH(rel_path) ASC
LIMIT 1;

-- Serves both StateStore.listChunks and listChunksWithMetadata (#522);
-- one statement so the two projections can't drift.
-- :name list_chunks
SELECT chunk_id, file_id, start_line, end_line, kind, symbols, metadata_json
FROM chunks
WHERE file_id = ?
ORDER BY start_line;

-- :name insert_chunk_text
-- The one copy of a chunk's body (#587). id is the chunks_fts rowid;
-- document and symbols are the chunks_fts content columns (#610) and
-- must be exactly what insert_chunk_fts indexes.
INSERT INTO chunk_text (chunk_id, document, symbols) VALUES (?, ?, ?);

-- :name delete_chunk_text_for_file
-- Run after delete_chunks_fts_for_file (which reads the indexed values
-- from these rows) and before delete_chunks_for_file (which this joins).
DELETE FROM chunk_text WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE file_id = ?);

-- :name delete_chunk_text_for_project
-- Same ordering rule as delete_chunk_text_for_file, at project scope.
DELETE FROM chunk_text WHERE chunk_id IN (
  SELECT c.chunk_id FROM files f JOIN chunks c ON c.file_id = f.file_id WHERE f.project_id = ?
);

-- :name insert_chunk_fts
-- rowid = chunk_text.id; same values as that chunk_text row (#610).
-- External content: the FTS table keeps only the index.
INSERT INTO chunks_fts (rowid, document, symbols) VALUES (?, ?, ?);

-- :name delete_chunks_fts_for_file
-- FTS5 'delete' command (#610): removes exactly the tokens indexed for
-- each row, so the row count and token totals bm25() uses stay exact.
-- The values come from chunk_text, the content table, so they are the
-- ones insert_chunk_fts indexed. Must run before chunk_text changes.
-- Driven by idx_chunks_file and chunk_text's unique index; never a scan
-- of chunks_fts or chunk_text.
INSERT INTO chunks_fts (chunks_fts, rowid, document, symbols)
SELECT 'delete', t.id, t.document, t.symbols
FROM chunks c JOIN chunk_text t ON t.chunk_id = c.chunk_id
WHERE c.file_id = ?;

-- :name delete_chunks_fts_for_project
-- Same protocol as delete_chunks_fts_for_file, through idx_files_project.
INSERT INTO chunks_fts (chunks_fts, rowid, document, symbols)
SELECT 'delete', t.id, t.document, t.symbols
FROM files f
JOIN chunks c ON c.file_id = f.file_id
JOIN chunk_text t ON t.chunk_id = c.chunk_id
WHERE f.project_id = ?;

-- :name probe_fts5_match
-- Benign FTS5 MATCH used by `loctx doctor` to confirm SQLite was built
-- with FTS5 support AND the chunks_fts virtual table is queryable. The
-- token "_loctx_probe_" is unlikely to appear in real content; returns
-- 0 rows on a healthy index regardless of size, and throws if the
-- FTS5 module is missing or the table is corrupt.
SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH '_loctx_probe_' LIMIT 1;

-- :name probe_fts5_count
SELECT count(*) AS n FROM chunks_fts;

-- :name fts_integrity_check
-- Verifies the index against itself and (rank = 1) against chunk_text
-- (#610). Throws SQLITE_CORRUPT_VTAB when a 'delete' was issued with the
-- wrong values or a chunk_text row is missing from the index.
INSERT INTO chunks_fts (chunks_fts, rank) VALUES ('integrity-check', 1);

-- :name fts_optimize
-- Merges every segment into one and drops 'delete' markers (#610).
INSERT INTO chunks_fts (chunks_fts) VALUES ('optimize');

-- :name delete_chunks_for_project
DELETE FROM chunks WHERE file_id IN (SELECT file_id FROM files WHERE project_id = ?);

-- :name delete_files_for_project
DELETE FROM files WHERE project_id = ?;

-- :name delete_project
DELETE FROM projects WHERE id = ?;

-- :name upsert_file_enrichment
INSERT INTO file_enrichments (
    file_id, analyzer, analyzer_version, content_sha, status,
    payload_json, error, enqueued_at, completed_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(file_id, analyzer) DO UPDATE SET
    analyzer_version = excluded.analyzer_version,
    content_sha = excluded.content_sha,
    status = excluded.status,
    payload_json = excluded.payload_json,
    error = excluded.error,
    enqueued_at = excluded.enqueued_at,
    completed_at = excluded.completed_at;

-- :name get_file_enrichment
SELECT analyzer, analyzer_version, content_sha, status, payload_json, error,
       enqueued_at, completed_at
FROM file_enrichments
WHERE file_id = ? AND analyzer = ?;

-- Quality report (#525): complete quality payloads for one project.
-- :name list_quality_enrichments_for_project
SELECT fe.file_id, fe.payload_json
FROM file_enrichments fe
JOIN files f ON f.file_id = fe.file_id
WHERE f.project_id = ?
  AND fe.analyzer = 'quality'
  AND fe.status = 'complete'
  AND fe.payload_json IS NOT NULL;

-- Quality report (#525): live inbound-reference counts per defining
-- file, one batch query per report call. Walks the
-- (project_id, symbol, kind) index on both sides.
-- :name fan_in_counts_for_project
SELECT d.file_id AS file_id, COUNT(DISTINCT r.file_id) AS n
FROM symbol_refs d
JOIN symbol_refs r
  ON r.project_id = d.project_id
 AND r.symbol = d.symbol
WHERE d.project_id = ?
  AND d.kind = 'def'
  AND r.kind != 'def'
  AND r.file_id != d.file_id
GROUP BY d.file_id;

-- :name list_file_enrichments_by_analyzer
SELECT file_id, analyzer_version, content_sha, status, payload_json, error,
       enqueued_at, completed_at
FROM file_enrichments
WHERE analyzer = ?
ORDER BY file_id;

-- :name find_duplicate_groups_in_project
-- Cross-file duplicate groups within ONE project, from the winnowed
-- duplicate_windows table (#586). Drives from `files` filtered by
-- project_id (idx_files_project), reaches each file's windows through
-- idx_duplicate_windows_file, and MATERIALIZEs them once for the HAVING
-- pass. `hash` is a signed 64-bit INTEGER: printf renders it as hex in
-- SQL because better-sqlite3 would read it as a lossy double. ORDER BY
-- names win.hash so it sorts on the integer, not the hex alias. Returns
-- only members of hashes spanning >= ? distinct files.
-- Params: projectId, minMembers.
WITH win AS MATERIALIZED (
  SELECT dw.hash, dw.file_id, dw.start_line, dw.end_line
  FROM files f
  JOIN duplicate_windows dw ON dw.file_id = f.file_id
  WHERE f.project_id = ?
)
SELECT printf('%016x', hash) AS hash, file_id, start_line, end_line
FROM win
WHERE hash IN (SELECT hash FROM win GROUP BY hash HAVING COUNT(DISTINCT file_id) >= ?)
ORDER BY win.hash, file_id, start_line;

-- :name find_duplicate_groups_all
-- Workspace-wide variant (no project scope). Streams the primary key in
-- hash order; same hex rendering as the scoped query. Params: minMembers.
SELECT printf('%016x', hash) AS hash, file_id, start_line, end_line
FROM duplicate_windows
WHERE hash IN (
  SELECT hash FROM duplicate_windows GROUP BY hash HAVING COUNT(DISTINCT file_id) >= ?
)
ORDER BY duplicate_windows.hash, file_id, start_line;

-- :name insert_duplicate_window
-- OR IGNORE: two selected windows with identical tokens can start on the
-- same line, which would collide on the primary key.
INSERT OR IGNORE INTO duplicate_windows (hash, file_id, start_line, end_line)
VALUES (?, ?, ?, ?);

-- :name delete_duplicate_windows_for_file
DELETE FROM duplicate_windows WHERE file_id = ?;

-- :name file_exists
SELECT 1 AS ok FROM files WHERE file_id = ?;

-- Skip-rule cleanup (#547): when an analyzer's buildTask now returns
-- null for a file that has a stored row (e.g. license files after the
-- DUPLICATES v2 skip), backfill deletes the stale row so query-time
-- aggregations stop reading it.
-- :name delete_file_enrichment
DELETE FROM file_enrichments WHERE file_id = ? AND analyzer = ?;

-- :name delete_file_enrichments_for_file
DELETE FROM file_enrichments WHERE file_id = ?;

-- :name delete_file_enrichments_for_project
-- Must run BEFORE delete_files_for_project: it finds the project's
-- enrichments through the files rows (#583).
DELETE FROM file_enrichments
WHERE file_id IN (SELECT file_id FROM files WHERE project_id = ?);

-- :name delete_failed_file_enrichments_for_project
-- #616: `failed` enrichments of one project. Run for projects whose root
-- folder is missing, where every task failed with ENOENT; the backfill
-- re-enqueues those files once the folder is back.
DELETE FROM file_enrichments
WHERE status = 'failed'
  AND file_id IN (SELECT file_id FROM files WHERE project_id = ?);

-- :name delete_orphan_file_enrichments
-- Self-heal for installs that predate #583, where file/project deletes
-- left enrichment rows behind. Run from StateStore.maintain().
DELETE FROM file_enrichments
WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.file_id = file_enrichments.file_id);

-- :name insert_symbol_ref
INSERT INTO symbol_refs (symbol, project_id, file_id, chunk_id, line, kind)
VALUES (?, ?, ?, ?, ?, ?);

-- :name delete_symbol_refs_for_file
DELETE FROM symbol_refs WHERE file_id = ?;

-- :name delete_symbol_refs_for_project
DELETE FROM symbol_refs WHERE project_id = ?;

-- :name find_symbol_in_project
-- Definitions + references (calls/imports/reference) for a single symbol
-- in a single project. Caller splits into defs + refs by `kind`. Files
-- joined for rel_path; chunks for line range; chunk_text for the chunk
-- body (#587: a unique-index lookup, where the old chunks_fts join
-- scanned the FTS table once per ref) so the UI can show a snippet
-- modal in one round-trip.
SELECT s.symbol, s.project_id, s.file_id, s.chunk_id, s.line, s.kind,
       f.rel_path AS rel_path,
       c.start_line AS chunk_start, c.end_line AS chunk_end,
       t.document AS document
FROM symbol_refs s
INNER JOIN files f ON s.file_id = f.file_id
INNER JOIN chunks c ON s.chunk_id = c.chunk_id
INNER JOIN chunk_text t ON t.chunk_id = s.chunk_id
WHERE s.project_id = ? AND s.symbol = ?
ORDER BY s.kind, f.rel_path, s.line;

-- :name search_lexical_all
-- MATCH-driven: CROSS JOIN pins chunks_fts as the outer loop (#587).
-- Without it the planner can pick idx_files_project as the outer loop
-- and run the MATCH once per file. The text comes from chunk_text, and
-- project_id / rel_path from files. Output column names are unchanged.
SELECT c.chunk_id, c.file_id, f.project_id, f.rel_path,
       t.document, c.symbols,
       c.start_line, c.end_line, c.kind,
       bm25(chunks_fts) AS rank
FROM chunks_fts
CROSS JOIN chunk_text t ON t.id = chunks_fts.rowid
CROSS JOIN chunks c ON c.chunk_id = t.chunk_id
CROSS JOIN files f ON f.file_id = c.file_id
WHERE chunks_fts MATCH ?
ORDER BY bm25(chunks_fts)
LIMIT ?;

-- :name search_lexical_project
SELECT c.chunk_id, c.file_id, f.project_id, f.rel_path,
       t.document, c.symbols,
       c.start_line, c.end_line, c.kind,
       bm25(chunks_fts) AS rank
FROM chunks_fts
CROSS JOIN chunk_text t ON t.id = chunks_fts.rowid
CROSS JOIN chunks c ON c.chunk_id = t.chunk_id
CROSS JOIN files f ON f.file_id = c.file_id
WHERE chunks_fts MATCH ?
  AND f.project_id = ?
ORDER BY bm25(chunks_fts)
LIMIT ?;

-- :name search_lexical_subtree
SELECT c.chunk_id, c.file_id, f.project_id, f.rel_path,
       t.document, c.symbols,
       c.start_line, c.end_line, c.kind,
       bm25(chunks_fts) AS rank
FROM chunks_fts
CROSS JOIN chunk_text t ON t.id = chunks_fts.rowid
CROSS JOIN chunks c ON c.chunk_id = t.chunk_id
CROSS JOIN files f ON f.file_id = c.file_id
WHERE chunks_fts MATCH ?
  AND f.project_id = ?
  AND f.rel_path LIKE ?
ORDER BY bm25(chunks_fts)
LIMIT ?;

-- :name get_collection_identity
SELECT identity FROM collections WHERE name = ?;

-- :name list_collections
SELECT name FROM collections ORDER BY name;

-- :name list_collection_identities
-- Newest first, so the first identity that matches a model wins (#588).
SELECT name, identity, created_at FROM collections ORDER BY created_at DESC;

-- :name insert_collection
INSERT INTO collections (name, identity, created_at) VALUES (?, ?, ?);

-- :name count_chunks_by_project
-- Aggregate chunk counts per project. Used by the admin projects table.
SELECT files.project_id AS project_id,
       COUNT(chunks.chunk_id) AS n
FROM chunks
INNER JOIN files ON chunks.file_id = files.file_id
GROUP BY files.project_id;

-- :name file_stats_by_project
-- Per-project file count, error count, and newest indexed_at in one
-- GROUP BY. Backs the admin projects table + doctor (#455) — replaces
-- loading every file row per project to derive three scalars.
SELECT project_id,
       COUNT(*) AS files,
       SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors,
       MAX(indexed_at) AS last_indexed
FROM files
GROUP BY project_id;

-- :name file_stats_for_project
-- Single-project variant of file_stats_by_project for detail views.
SELECT project_id,
       COUNT(*) AS files,
       SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors,
       MAX(indexed_at) AS last_indexed
FROM files
WHERE project_id = ?;

-- :name list_indexed_files_with_chunks
-- One row per successfully-indexed file with its chunk count and
-- indexed_at timestamp. Used by /api/projects/:id stats (byExtension,
-- topFiles, recentFiles).
SELECT files.rel_path AS rel_path,
       files.indexed_at AS indexed_at,
       COUNT(chunks.chunk_id) AS chunks
FROM files
LEFT JOIN chunks ON chunks.file_id = files.file_id
WHERE files.project_id = ?
  AND files.error IS NULL
GROUP BY files.file_id;

-- :name list_failing_files
-- Files whose last index attempt errored. Used by /api/projects/:id
-- "files that failed to index" panel.
SELECT rel_path, error
FROM files
WHERE project_id = ?
  AND error IS NOT NULL
ORDER BY rel_path;

-- :name find_literal_matches
-- Substring scan over indexed chunk text (chunk_text.document, #587).
-- Used by find_literal — the audit-shape tool that complements ranked
-- search_workspace. The escape character is '\' so callers that want
-- to match a literal %, _, or \ can pre-escape them. ORDER BY keeps
-- consumers' line-merge logic simple.
--
-- Constraint: this scans the stored chunk bodies. Lines outside any
-- chunk (chunker gaps — see #360) are not searched. Callers needing
-- total file coverage should supplement with a direct fs scan.
--
-- Unscoped, so it drives from chunk_text (a full scan of the text).
-- All three variants drop archived projects on the projects join (#594
-- R14): their rows may exist only mid-restore, and are never results.
SELECT c.chunk_id   AS chunk_id,
       c.file_id    AS file_id,
       f.project_id AS project_id,
       f.rel_path   AS rel_path,
       t.document   AS document,
       c.start_line AS start_line,
       c.end_line   AS end_line,
       c.kind       AS kind,
       p.name       AS project_name
FROM chunk_text t
JOIN chunks c   ON c.chunk_id = t.chunk_id
JOIN files f    ON f.file_id = c.file_id
JOIN projects p ON p.id = f.project_id AND p.lifecycle != 'archived'
WHERE t.document LIKE ? ESCAPE '\'
  AND f.error IS NULL
ORDER BY f.rel_path, c.start_line;

-- :name find_literal_matches_project
-- Project-scoped variant of find_literal_matches (#446): pushes the
-- project filter into SQL instead of loading every project's matches
-- and dropping the wrong ones host-side. Drives from files through
-- idx_files_project then idx_chunks_file, so it reads only this
-- project's text (#587). Bind order: document LIKE, project_id.
SELECT c.chunk_id   AS chunk_id,
       c.file_id    AS file_id,
       f.project_id AS project_id,
       f.rel_path   AS rel_path,
       t.document   AS document,
       c.start_line AS start_line,
       c.end_line   AS end_line,
       c.kind       AS kind,
       p.name       AS project_name
FROM files f
JOIN chunks c     ON c.file_id = f.file_id
JOIN chunk_text t ON t.chunk_id = c.chunk_id
JOIN projects p   ON p.id = f.project_id AND p.lifecycle != 'archived'
WHERE t.document LIKE ? ESCAPE '\'
  AND f.project_id = ?
  AND f.error IS NULL
ORDER BY f.rel_path, c.start_line;

-- :name find_literal_matches_subtree
-- Project + path-prefix scoped variant (#446). rel_path LIKE 'prefix%'
-- pushes the subtree filter into SQL. Same drive order as the project
-- variant. Bind order: document LIKE, project_id, rel_path LIKE (prefix
-- already `%`-suffixed + escaped).
SELECT c.chunk_id   AS chunk_id,
       c.file_id    AS file_id,
       f.project_id AS project_id,
       f.rel_path   AS rel_path,
       t.document   AS document,
       c.start_line AS start_line,
       c.end_line   AS end_line,
       c.kind       AS kind,
       p.name       AS project_name
FROM files f
JOIN chunks c     ON c.file_id = f.file_id
JOIN chunk_text t ON t.chunk_id = c.chunk_id
JOIN projects p   ON p.id = f.project_id AND p.lifecycle != 'archived'
WHERE t.document LIKE ? ESCAPE '\'
  AND f.project_id = ?
  AND f.rel_path LIKE ? ESCAPE '\'
  AND f.error IS NULL
ORDER BY f.rel_path, c.start_line;

-- :name count_files_indexed_since
-- Number of file rows in a project whose `indexed_at` is at or after
-- `since`. Used by /api/projects to derive live rebuild progress
-- from committed work when the in-memory RebuildTracker isn't being
-- driven (e.g. when the boot reconciler resumes a rebuild_pending
-- project — the reconciler lives in @loctx/core and doesn't know
-- about the tracker which lives in apps/web).
SELECT COUNT(*) AS n
FROM files
WHERE project_id = ?
  AND indexed_at IS NOT NULL
  AND indexed_at >= ?;

-- :name insert_mcp_request
INSERT INTO mcp_requests (requested_at, tool, arguments_json, response_json, error, ok, elapsed_ms)
VALUES (?, ?, ?, ?, ?, ?, ?);

-- :name trim_mcp_requests
-- Keep only the newest `?` rows (highest ids). Run after every insert so
-- the table never grows past `mcp.log_max_rows`. Cheap: the subquery
-- scans an already-tiny table ordered by the integer primary key.
DELETE FROM mcp_requests
WHERE id NOT IN (
    SELECT id FROM mcp_requests ORDER BY id DESC LIMIT ?
);

-- :name list_mcp_requests
SELECT id, requested_at, tool, arguments_json, response_json, error, ok, elapsed_ms
FROM mcp_requests
ORDER BY id DESC
LIMIT ?;

-- :name count_mcp_requests
SELECT COUNT(*) AS n FROM mcp_requests;

-- :name delete_all_mcp_requests
DELETE FROM mcp_requests;

-- :name upsert_usage
-- Accumulate one project's (or the '' roll-up's) share of a query's value.
INSERT INTO usage_stats (
    project_id, queries, results_bytes, baseline_bytes,
    files_read_avoided, zero_hit_queries, elapsed_ms, updated_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(project_id) DO UPDATE SET
    queries = queries + excluded.queries,
    results_bytes = results_bytes + excluded.results_bytes,
    baseline_bytes = baseline_bytes + excluded.baseline_bytes,
    files_read_avoided = files_read_avoided + excluded.files_read_avoided,
    zero_hit_queries = zero_hit_queries + excluded.zero_hit_queries,
    elapsed_ms = elapsed_ms + excluded.elapsed_ms,
    updated_at = excluded.updated_at;

-- :name list_usage_stats
SELECT project_id, queries, results_bytes, baseline_bytes,
       files_read_avoided, zero_hit_queries, elapsed_ms
FROM usage_stats;

-- :name delete_all_usage_stats
DELETE FROM usage_stats;

-- :name delete_file_links_for_file
DELETE FROM file_links WHERE from_file_id = ?;

-- :name insert_file_link
INSERT INTO file_links (from_file_id, to_path, link_text) VALUES (?, ?, ?);

-- :name inbound_count_for_path
-- Distinct files that link to this absolute path — the inbound-link count.
SELECT COUNT(DISTINCT from_file_id) AS n FROM file_links WHERE to_path = ?;

-- :name delete_file_links_for_project
DELETE FROM file_links
WHERE from_file_id IN (SELECT file_id FROM files WHERE project_id = ?);

-- :name insert_project_health
INSERT INTO project_health (project_id, computed_at, version, score, grade, payload_json)
VALUES (?, ?, ?, ?, ?, ?);

-- :name list_project_health
SELECT project_id, computed_at, version, score, grade, payload_json
FROM project_health
WHERE project_id = ?
ORDER BY computed_at DESC
LIMIT ?;

-- :name list_project_health_recent
-- The newest N snapshots per project in one query (window function), so
-- the projects table pays for what it shows, not the whole history.
SELECT project_id, computed_at, version, score, grade, payload_json
FROM (
  SELECT project_id, computed_at, version, score, grade, payload_json,
         ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY computed_at DESC) AS rn
  FROM project_health
)
WHERE rn <= ?
ORDER BY project_id, computed_at DESC;

-- :name prune_project_health
-- Keep the newest N snapshots for a project; the change log is bounded
-- even for a project that flaps between two scores forever.
DELETE FROM project_health
WHERE project_id = ?
  AND computed_at NOT IN (
    SELECT computed_at FROM project_health
    WHERE project_id = ?
    ORDER BY computed_at DESC
    LIMIT ?
  );

-- :name delete_project_health_for_project
DELETE FROM project_health WHERE project_id = ?;
