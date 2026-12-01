/**
 * Shared pieces of the multi-target analyzer runners (#591).
 *
 * A batch runner spawns one tool process over many files and splits
 * the output back into per-file results. lizard, semgrep and ast-grep
 * echo absolute targets verbatim (semgrep also normalises `./a.ts` to
 * `a.ts`), so both sides are keyed by `resolve(path)`.
 */

import { resolve } from "node:path";

/** stdout cap for one batch invocation; 50 files of findings fit easily. */
export const BATCH_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Group `items` by the target each one belongs to. Every target gets an
 * entry (empty when the tool reported nothing for it). Items whose path
 * matches no target are dropped and reported with one stderr line.
 */
export function groupByTarget<T>(
  label: string,
  targets: ReadonlyArray<string>,
  items: ReadonlyArray<T>,
  pathOf: (item: T) => string,
): ReadonlyMap<string, T[]> {
  const byResolved = new Map<string, T[]>();
  const out = new Map<string, T[]>();
  for (const target of targets) {
    const key = resolve(target);
    const bucket = byResolved.get(key) ?? [];
    byResolved.set(key, bucket);
    out.set(target, bucket);
  }
  let dropped = 0;
  for (const item of items) {
    const bucket = byResolved.get(resolve(pathOf(item)));
    if (bucket === undefined) dropped += 1;
    else bucket.push(item);
  }
  if (dropped > 0) {
    console.error(
      `[enrichment] ${label} batch: dropped ${dropped} result(s) for paths outside the ${targets.length} target(s)`,
    );
  }
  return out;
}
