/**
 * Disk measurement shared across the daemon: free space next to a path
 * (#587, reused by #594) and the on-disk size of the index and the
 * project archives (#595, moved here from the web app's
 * `lib/index-size.ts` when the lifecycle scheduler became their third
 * caller).
 *
 * The LanceDB store keeps every project's vectors in shared per-model
 * tables, so there is no per-project file to stat. What can be measured
 * exactly is the total (vector dir + SQLite state and its sidecars);
 * per-project figures are that total split in proportion to each
 * project's chunk count ({@link attributeIndexBytes}).
 */

import { readdirSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StoragePaths } from "../paths.js";

/** `bavail * bsize` for the volume holding `path` (Node 18.15+). */
export function freeDiskBytes(path: string): number {
  const fs = statfsSync(path);
  return Number(fs.bavail) * Number(fs.bsize);
}

/**
 * Recursively sum the byte size of a file or directory. Best-effort:
 * any path that can't be stat'd (vanished mid-walk, permission denied)
 * contributes 0 rather than throwing, so callers always get a number.
 */
export function pathSizeBytes(path: string): number {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return 0;
  }
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  try {
    return readdirSync(path, { withFileTypes: true }).reduce(
      (total, entry) => total + pathSizeBytes(join(path, entry.name)),
      0,
    );
  } catch {
    return 0;
  }
}

/**
 * On-disk index size: the LanceDB vector store plus the SQLite state DB
 * and its WAL/SHM sidecars. `vectorDir` and `stateDb` are siblings under
 * `dataDir`, so summing them double-counts nothing.
 */
export function indexSizeBytes(paths: Pick<StoragePaths, "vectorDir" | "stateDb">): number {
  return [paths.vectorDir, paths.stateDb, `${paths.stateDb}-wal`, `${paths.stateDb}-shm`].reduce(
    (total, path) => total + pathSizeBytes(path),
    0,
  );
}

/** Bytes held by project archives and their temp files (`<dataDir>/archives`, #594). */
export function archiveSizeBytes(paths: Pick<StoragePaths, "archiveDir">): number {
  return pathSizeBytes(paths.archiveDir);
}

/**
 * Split `totalBytes` across projects in proportion to their chunk
 * counts. Pure. A project with no chunks gets 0; with no chunks anywhere
 * every project gets 0 (the on-disk bytes are then schema/overhead that
 * belongs to nobody). Shares sum to the total up to rounding.
 */
export function attributeIndexBytes<K extends string>(
  totalBytes: number,
  chunkCounts: ReadonlyMap<K, number>,
): ReadonlyMap<K, number> {
  const totalChunks = [...chunkCounts.values()].reduce((sum, n) => sum + n, 0);
  if (totalChunks <= 0 || totalBytes <= 0) {
    return new Map([...chunkCounts.keys()].map((id) => [id, 0]));
  }
  return new Map(
    [...chunkCounts].map(([id, chunks]) => [id, Math.round((totalBytes * chunks) / totalChunks)]),
  );
}
