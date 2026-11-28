/**
 * FTS5 test probes for `chunks_fts` (#610).
 *
 * `ftsStats` decodes the table's averages record: the `chunks_fts_data`
 * row with id 1 holds `[nRow, tokens in column 0, tokens in column 1, …]`
 * as FTS5 varints. Those are the statistics `bm25()` uses for IDF and
 * average document length, so they must equal a freshly built index's
 * after any sequence of writes.
 */

import type Database from "better-sqlite3";

/** Decode a buffer of FTS5 varints (big-endian 7-bit groups, high bit = more). */
function varints(buf: Buffer): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < buf.length) {
    let v = 0n;
    let b: number;
    do {
      b = buf[i++] ?? 0;
      v = (v << 7n) | BigInt(b & 0x7f);
    } while ((b & 0x80) !== 0 && i < buf.length);
    out.push(Number(v));
  }
  return out;
}

/** `[nRow, tokens per indexed column]` of `chunks_fts`; `[]` before the first write. */
export function ftsStats(db: Database.Database): number[] {
  const row = db.prepare("SELECT block FROM chunks_fts_data WHERE id = 1").get() as
    | { block: Buffer }
    | undefined;
  return row === undefined ? [] : varints(row.block);
}

/**
 * FTS5 `integrity-check` with rank = 1: also compares the index against
 * the content table, so an FTS `'delete'` issued with the wrong values,
 * or a chunk_text row the index lacks, throws SQLITE_CORRUPT_VTAB.
 */
export function checkFtsIntegrity(db: Database.Database): void {
  db.prepare("INSERT INTO chunks_fts(chunks_fts, rank) VALUES('integrity-check', 1)").run();
}

/** Every StateStore / StateArchive method that writes chunks_fts. */
const STORE_WRITES = [
  "replaceChunks",
  "deleteFile",
  "deleteProject",
  "purgeProjectContents",
] as const;
const ARCHIVE_WRITES = ["importFileBatch", "purgeFileBatch"] as const;

type Method = (...args: unknown[]) => unknown;

/**
 * Run {@link checkFtsIntegrity} after every FTS write path call made
 * through `StateStore` or `StateArchive` (#610 R5), so a test file
 * checks each mutation it performs without naming them one by one.
 * Install in `beforeAll`; call the returned function in `afterAll`.
 * Calls that throw are left alone: their transaction rolled back.
 */
export async function auditFtsIntegrity(): Promise<() => void> {
  const { StateStore } = await import("../../src/storage/state.js");
  const { StateArchive } = await import("../../src/storage/state-archive.js");
  const restores: Array<() => void> = [];
  const wrap = (proto: object, names: ReadonlyArray<string>): void => {
    const target = proto as Record<string, Method>;
    for (const name of names) {
      const original = target[name];
      if (original === undefined) throw new Error(`no method ${name} to audit`);
      target[name] = function audited(this: { db: Database.Database }, ...args: unknown[]) {
        const out = original.apply(this, args);
        checkFtsIntegrity(this.db);
        return out;
      };
      restores.push(() => {
        target[name] = original;
      });
    }
  };
  wrap(StateStore.prototype, STORE_WRITES);
  wrap(StateArchive.prototype, ARCHIVE_WRITES);
  return () => {
    for (const restore of restores.splice(0)) restore();
  };
}
