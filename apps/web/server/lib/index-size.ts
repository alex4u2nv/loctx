/**
 * On-disk index size, and its attribution to projects. The helpers live
 * in core (`storage/disk.ts`, #595) next to the archive sizing the
 * lifecycle scheduler needs; this module keeps the web app's
 * `indexSizeBytes(config)` call shape and re-exports the rest.
 *
 * Shared by /api/status (total only) and /api/projects (per row).
 */

import {
  archiveSizeBytes as archiveSizeBytesForPaths,
  type Config,
  indexSizeBytes as indexSizeBytesForPaths,
} from "@loctx/core";

export { attributeIndexBytes, pathSizeBytes } from "@loctx/core";

/** On-disk index size: vector store plus the SQLite state DB and its sidecars. */
export function indexSizeBytes(config: Config): number {
  return indexSizeBytesForPaths(config.paths);
}

/** Bytes held by project archives (#596); measured apart from the index. */
export function archiveSizeBytes(config: Config): number {
  return archiveSizeBytesForPaths(config.paths);
}
