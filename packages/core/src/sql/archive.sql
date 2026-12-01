-- Project archive payload queries (#594).
--
-- The payload is a plain SQLite file ATTACHed to the state connection as
-- `lifecycle_arc` while an archive or restore runs. Every row copy is an
-- INSERT ... SELECT inside SQLite, so no value (in particular the 64-bit
-- duplicate_windows.hash) ever passes through a JavaScript number.
--
-- Work is batched by file: `temp.lifecycle_batch` holds one batch of
-- file ids, and every per-file statement joins on it. Generic imports
-- (column intersection of live and payload tables) are built in
-- storage/state-archive.ts; everything with a fixed shape lives here.

-- :name lifecycle_batch_create
CREATE TEMP TABLE IF NOT EXISTS lifecycle_batch (file_id TEXT PRIMARY KEY);

-- :name lifecycle_batch_clear
DELETE FROM temp.lifecycle_batch;

-- :name lifecycle_batch_fill_project
-- Params: project_id, after file_id, limit.
INSERT INTO temp.lifecycle_batch (file_id)
SELECT file_id FROM main.files WHERE project_id = ? AND file_id > ?
ORDER BY file_id LIMIT ?;

-- :name lifecycle_batch_fill_project_first
-- Purge batches always take the first N: the previous batch is gone.
-- Params: project_id, limit.
INSERT INTO temp.lifecycle_batch (file_id)
SELECT file_id FROM main.files WHERE project_id = ? ORDER BY file_id LIMIT ?;

-- :name lifecycle_batch_fill_archive
-- Params: after file_id, limit.
INSERT INTO temp.lifecycle_batch (file_id)
SELECT file_id FROM lifecycle_arc.files WHERE file_id > ? ORDER BY file_id LIMIT ?;

-- :name lifecycle_batch_summary
SELECT MAX(file_id) AS last_file_id, COUNT(*) AS n FROM temp.lifecycle_batch;

-- :name archive_create_tables
-- CREATE TABLE ... AS SELECT copies column names and declared types, not
-- keys or constraints. duplicate_windows becomes an ordinary rowid table
-- here; the live table's WITHOUT ROWID key is enforced again on import.
-- Its declared INTEGER type keeps `hash` a 64-bit integer.
CREATE TABLE lifecycle_arc.files AS SELECT * FROM main.files WHERE 0;
CREATE TABLE lifecycle_arc.chunks AS SELECT * FROM main.chunks WHERE 0;
CREATE TABLE lifecycle_arc.symbol_refs AS SELECT * FROM main.symbol_refs WHERE 0;
CREATE TABLE lifecycle_arc.file_links AS SELECT * FROM main.file_links WHERE 0;
CREATE TABLE lifecycle_arc.file_enrichments AS SELECT * FROM main.file_enrichments WHERE 0;
CREATE TABLE lifecycle_arc.duplicate_windows AS SELECT * FROM main.duplicate_windows WHERE 0;
CREATE TABLE lifecycle_arc.project_health AS SELECT * FROM main.project_health WHERE 0;
-- chunk_text without its integer id (restore hands out fresh ids) or its
-- symbols column (#610; restore re-derives it from chunks.symbols).
CREATE TABLE lifecycle_arc.chunk_text (chunk_id TEXT PRIMARY KEY, document TEXT NOT NULL);
-- Every Lance column except project_id; vector = dimension x float32 LE.
CREATE TABLE lifecycle_arc.vectors (
  chunk_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, rel_path TEXT NOT NULL,
  language TEXT, kind TEXT, symbols TEXT, start_line INTEGER, end_line INTEGER,
  vector BLOB NOT NULL
);

-- :name archive_export_files_batch
INSERT INTO lifecycle_arc.files
SELECT t.* FROM main.files t JOIN temp.lifecycle_batch b ON b.file_id = t.file_id;

-- :name archive_export_chunks_batch
INSERT INTO lifecycle_arc.chunks
SELECT t.* FROM main.chunks t JOIN temp.lifecycle_batch b ON b.file_id = t.file_id;

-- :name archive_export_symbol_refs_batch
INSERT INTO lifecycle_arc.symbol_refs
SELECT t.* FROM main.symbol_refs t JOIN temp.lifecycle_batch b ON b.file_id = t.file_id;

-- :name archive_export_file_links_batch
INSERT INTO lifecycle_arc.file_links
SELECT t.* FROM main.file_links t JOIN temp.lifecycle_batch b ON b.file_id = t.from_file_id;

-- :name archive_export_file_enrichments_batch
INSERT INTO lifecycle_arc.file_enrichments
SELECT t.* FROM main.file_enrichments t JOIN temp.lifecycle_batch b ON b.file_id = t.file_id;

-- :name archive_export_duplicate_windows_batch
INSERT INTO lifecycle_arc.duplicate_windows
SELECT t.* FROM main.duplicate_windows t JOIN temp.lifecycle_batch b ON b.file_id = t.file_id;

-- :name archive_export_chunk_text_batch
INSERT INTO lifecycle_arc.chunk_text (chunk_id, document)
SELECT t.chunk_id, t.document
FROM main.chunks c
JOIN temp.lifecycle_batch b ON b.file_id = c.file_id
JOIN main.chunk_text t ON t.chunk_id = c.chunk_id;

-- :name archive_export_project_health
INSERT INTO lifecycle_arc.project_health
SELECT t.* FROM main.project_health t WHERE t.project_id = ?;

-- :name archive_insert_vector
-- OR REPLACE: Lance has no unique key; a duplicate chunk_id keeps one row.
INSERT OR REPLACE INTO lifecycle_arc.vectors
  (chunk_id, file_id, rel_path, language, kind, symbols, start_line, end_line, vector)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- :name archive_drop_vectors_without_chunks
DELETE FROM lifecycle_arc.vectors
WHERE chunk_id NOT IN (SELECT chunk_id FROM lifecycle_arc.chunks);

-- :name archive_mark_files_without_vectors
-- content_sha = '' alone is not enough: the restore reconcile trusts
-- size + mtime (#585) and would skip the file without hashing it. A
-- size of -1 can never match a stat, so the file is read and re-embedded.
UPDATE lifecycle_arc.files SET content_sha = '', size = -1, mtime = 0
WHERE file_id IN (
  SELECT c.file_id FROM lifecycle_arc.chunks c
  WHERE NOT EXISTS (SELECT 1 FROM lifecycle_arc.vectors v WHERE v.chunk_id = c.chunk_id)
);

-- :name archive_mark_files_without_text
-- Same stat invalidation as archive_mark_files_without_vectors.
UPDATE lifecycle_arc.files SET content_sha = '', size = -1, mtime = 0
WHERE file_id IN (
  SELECT c.file_id FROM lifecycle_arc.chunks c
  WHERE NOT EXISTS (SELECT 1 FROM lifecycle_arc.chunk_text t WHERE t.chunk_id = c.chunk_id)
);

-- :name archive_read_vectors
-- Keyset page over the payload's vectors. Params: after chunk_id, limit.
SELECT chunk_id, file_id, rel_path, language, kind, symbols, start_line, end_line, vector
FROM lifecycle_arc.vectors WHERE chunk_id > ? ORDER BY chunk_id LIMIT ?;

-- :name archive_import_chunk_text_batch
-- Plain INSERT, not OR IGNORE: the batch's stale rows were cleared first,
-- so a conflict means something is wrong and must roll the batch back.
-- symbols (#610) is re-derived from the payload's chunks row exactly as
-- replaceChunks derives it (NULL -> ''), so the payload format is the one
-- #594 shipped and older archives import unchanged.
INSERT INTO main.chunk_text (chunk_id, document, symbols)
SELECT t.chunk_id, t.document, COALESCE(c.symbols, '')
FROM lifecycle_arc.chunks c
JOIN temp.lifecycle_batch b ON b.file_id = c.file_id
JOIN lifecycle_arc.chunk_text t ON t.chunk_id = c.chunk_id;

-- :name archive_import_chunks_fts_batch
-- Set-based twin of state.sql's per-chunk insert_chunk_fts. Indexes the
-- chunk_text row's own values, the ones the FTS 'delete' command will
-- read back (#610). Must run after the chunk_text insert above, in the
-- same transaction as the chunks and chunk_text inserts.
INSERT INTO chunks_fts (rowid, document, symbols)
SELECT t.id, t.document, t.symbols
FROM main.chunks c
JOIN temp.lifecycle_batch b ON b.file_id = c.file_id
JOIN main.chunk_text t ON t.chunk_id = c.chunk_id;

-- :name archive_import_duplicate_windows_batch
-- Explicit columns: the primary key is part of the live table's identity.
INSERT INTO main.duplicate_windows (hash, file_id, start_line, end_line)
SELECT d.hash, d.file_id, d.start_line, d.end_line
FROM lifecycle_arc.duplicate_windows d
JOIN temp.lifecycle_batch b ON b.file_id = d.file_id;

-- :name lifecycle_purge_fts_batch
-- Batch purge, in #587's order: FTS rows are found through chunk_text,
-- chunk_text rows through chunks. Used by the archive purge (A8) and to
-- clear stale rows for a batch before restore imports it. Same FTS5
-- 'delete' protocol as state.sql's delete_chunks_fts_for_file (#610).
INSERT INTO chunks_fts (chunks_fts, rowid, document, symbols)
SELECT 'delete', t.id, t.document, t.symbols
FROM main.chunks c
JOIN temp.lifecycle_batch b ON b.file_id = c.file_id
JOIN main.chunk_text t ON t.chunk_id = c.chunk_id;

-- :name lifecycle_purge_chunk_text_batch
DELETE FROM main.chunk_text WHERE chunk_id IN (
  SELECT c.chunk_id FROM main.chunks c JOIN temp.lifecycle_batch b ON b.file_id = c.file_id
);

-- :name lifecycle_purge_chunks_batch
DELETE FROM main.chunks WHERE file_id IN (SELECT file_id FROM temp.lifecycle_batch);

-- :name lifecycle_purge_symbol_refs_batch
DELETE FROM main.symbol_refs WHERE file_id IN (SELECT file_id FROM temp.lifecycle_batch);

-- :name lifecycle_purge_file_enrichments_batch
DELETE FROM main.file_enrichments WHERE file_id IN (SELECT file_id FROM temp.lifecycle_batch);

-- :name lifecycle_purge_files_batch
-- file_links and duplicate_windows go by ON DELETE CASCADE.
DELETE FROM main.files WHERE file_id IN (SELECT file_id FROM temp.lifecycle_batch);

-- :name lifecycle_purge_project_symbol_refs
-- After the last purge batch: refs whose file row was already gone.
DELETE FROM main.symbol_refs WHERE project_id = ?;

-- :name lifecycle_purge_project_health
DELETE FROM main.project_health WHERE project_id = ?;

-- :name commit_project_restore
-- Restore commit point (#594 R7); runs in one transaction with the
-- project_health import.
UPDATE projects
   SET lifecycle = 'awake', lifecycle_op = NULL, lifecycle_changed_at = @at,
       last_activity_at = @at, archive_bytes = NULL, archive_reason = NULL
 WHERE id = @id;

-- :name estimate_project_archive_bytes
-- Inputs for the archive size estimate (#594 R11). LENGTH(CAST(x AS BLOB))
-- is bytes, not characters. Named parameter: @pid.
SELECT
  (SELECT COALESCE(SUM(LENGTH(CAST(t.document AS BLOB))), 0)
     FROM files f JOIN chunks c ON c.file_id = f.file_id
     JOIN chunk_text t ON t.chunk_id = c.chunk_id
    WHERE f.project_id = @pid) AS text_bytes,
  (SELECT COALESCE(SUM(COALESCE(LENGTH(CAST(c.metadata_json AS BLOB)), 0)
                     + COALESCE(LENGTH(CAST(c.symbols AS BLOB)), 0)), 0)
     FROM files f JOIN chunks c ON c.file_id = f.file_id
    WHERE f.project_id = @pid) AS chunk_meta_bytes,
  (SELECT COUNT(*) FROM files f JOIN chunks c ON c.file_id = f.file_id
    WHERE f.project_id = @pid) AS chunks,
  (SELECT COALESCE(SUM(COALESCE(LENGTH(CAST(e.payload_json AS BLOB)), 0)), 0)
     FROM files f JOIN file_enrichments e ON e.file_id = f.file_id
    WHERE f.project_id = @pid) AS enrichment_bytes,
  (SELECT COUNT(*) FROM files f JOIN file_enrichments e ON e.file_id = f.file_id
    WHERE f.project_id = @pid) AS enrichments,
  (SELECT COUNT(*) FROM files WHERE project_id = @pid) AS files,
  (SELECT COUNT(*) FROM symbol_refs WHERE project_id = @pid) AS symbol_refs;
