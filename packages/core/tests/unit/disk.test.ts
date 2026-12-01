/**
 * storage/disk.ts sizing helpers (#595): one module for the web app's
 * index size, the container's compaction measurement and the lifecycle
 * scheduler's footprint. The web re-export keeps its own test
 * (`apps/web/tests/unit/index-size.test.ts`).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveSizeBytes,
  attributeIndexBytes,
  freeDiskBytes,
  indexSizeBytes,
  pathSizeBytes,
} from "../../src/storage/disk.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;

beforeEach(() => {
  tmp = mkTmpDir("loctx-disk-");
});

afterEach(() => {
  rmTmpDir(tmp);
});

describe("disk sizing", () => {
  it("archiveSizeBytes sums the archive dir, temp files included", () => {
    const archiveDir = join(tmp, "archives");
    mkdirSync(archiveDir);
    writeFileSync(join(archiveDir, "a.loctxarc"), Buffer.alloc(300));
    writeFileSync(join(archiveDir, "b.loctxarc"), Buffer.alloc(200));
    writeFileSync(join(archiveDir, "b.loctxarc.tmp"), Buffer.alloc(5));
    expect(archiveSizeBytes({ archiveDir })).toBe(505);
  });

  it("archiveSizeBytes is 0 for a missing dir", () => {
    expect(archiveSizeBytes({ archiveDir: join(tmp, "nope") })).toBe(0);
  });

  it("indexSizeBytes sums vectors, the state DB and its sidecars, nothing else", () => {
    const vectorDir = join(tmp, "vectors");
    mkdirSync(join(vectorDir, "t"), { recursive: true });
    writeFileSync(join(vectorDir, "t", "frag"), Buffer.alloc(100));
    const stateDb = join(tmp, "state.sqlite3");
    writeFileSync(stateDb, Buffer.alloc(10));
    writeFileSync(`${stateDb}-wal`, Buffer.alloc(3));
    writeFileSync(join(tmp, "unrelated"), Buffer.alloc(999));
    expect(indexSizeBytes({ vectorDir, stateDb })).toBe(113);
    expect(pathSizeBytes(vectorDir)).toBe(100);
  });

  it("attributeIndexBytes splits by chunk count", () => {
    const shares = attributeIndexBytes(
      900,
      new Map([
        ["a", 1],
        ["b", 2],
      ]),
    );
    expect([...shares]).toEqual([
      ["a", 300],
      ["b", 600],
    ]);
  });

  it("freeDiskBytes reports a positive number for a real dir", () => {
    expect(freeDiskBytes(tmp)).toBeGreaterThan(0);
  });
});
