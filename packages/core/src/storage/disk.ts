/**
 * Free disk space next to a path (#587, reused by #594). One definition
 * so the migration headroom check and the archive/restore checks measure
 * the same thing: blocks available to an unprivileged writer.
 */

import { statfsSync } from "node:fs";

/** `bavail * bsize` for the volume holding `path` (Node 18.15+). */
export function freeDiskBytes(path: string): number {
  const fs = statfsSync(path);
  return Number(fs.bavail) * Number(fs.bsize);
}
