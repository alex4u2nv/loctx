/**
 * Archive file format 1 (#594): magic, Brotli body, trailing manifest,
 * uint32 manifest length, end magic. Round trip plus every rejection the
 * reader promises, each with the fallback reason restore would report.
 */

import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ARCHIVE_BODY_OFFSET,
  ARCHIVE_MAGIC,
  ArchiveFormatError,
  type ArchiveManifest,
  MAX_MANIFEST_BYTES,
  readArchiveManifest,
  writeArchiveTrailer,
} from "../../src/lifecycle/archive-format.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let file: string;

beforeEach(() => {
  tmp = mkTmpDir("loctx-arcfmt-");
  file = join(tmp, "p.loctxarc");
});

afterEach(() => rmTmpDir(tmp));

const BODY = Buffer.from("not really brotli, but the reader never inflates it");

function manifest(over: Partial<Record<keyof ArchiveManifest, unknown>> = {}): ArchiveManifest {
  return {
    format: 1,
    codec: "br",
    loctxVersion: "0.7.0",
    schemaVersion: 14,
    projectId: "abcd",
    projectName: "demo",
    archivedAt: "2026-11-28T00:00:00.000Z",
    embeddingIdentity: "fake:hash:8:1",
    collection: "loctx_x",
    dimension: 8,
    counts: {
      files: 1,
      chunks: 2,
      chunk_text: 2,
      symbol_refs: 0,
      file_links: 0,
      file_enrichments: 0,
      duplicate_windows: 0,
      project_health: 0,
      vectors: 2,
    },
    filesWithoutVectors: 0,
    payloadBytes: 4096,
    payloadSha256: "a".repeat(64),
    bodyBytes: BODY.length,
    bodySha256: "b".repeat(64),
    ...over,
  } as ArchiveManifest;
}

function write(m: ArchiveManifest, body: Buffer = BODY): void {
  const fd = openSync(file, "w");
  writeSync(fd, ARCHIVE_MAGIC, 0, 8, 0);
  writeSync(fd, body, 0, body.length, ARCHIVE_BODY_OFFSET);
  writeArchiveTrailer(fd, m);
  closeSync(fd);
}

function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ArchiveFormatError) return err.fallback;
    throw err;
  }
  throw new Error("expected an ArchiveFormatError");
}

describe("archive format 1", () => {
  it("round trip: the same manifest back, and the body at [8, 8 + B)", () => {
    const m = manifest();
    write(m);
    expect(readArchiveManifest(file)).toEqual(m);
    const bytes = readFileSync(file);
    expect(bytes.subarray(ARCHIVE_BODY_OFFSET, ARCHIVE_BODY_OFFSET + m.bodyBytes)).toEqual(BODY);
    expect(bytes.subarray(-8).toString("latin1")).toBe("LCTXEND1");
    const len = bytes.readUInt32LE(bytes.length - 12);
    expect(bytes.length).toBe(8 + BODY.length + len + 12);
  });

  it("rejects a bad start magic", () => {
    write(manifest());
    const bytes = readFileSync(file);
    bytes[0] = 0x58;
    writeFileSync(file, bytes);
    expect(reasonOf(() => readArchiveManifest(file))).toBe("format");
  });

  it("rejects a bad end magic", () => {
    write(manifest());
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] = 0x30;
    writeFileSync(file, bytes);
    expect(reasonOf(() => readArchiveManifest(file))).toBe("format");
  });

  it("rejects a manifest length over 1 MiB", () => {
    write(manifest());
    const bytes = readFileSync(file);
    bytes.writeUInt32LE(MAX_MANIFEST_BYTES + 1, bytes.length - 12);
    writeFileSync(file, bytes);
    expect(reasonOf(() => readArchiveManifest(file))).toBe("corrupt");
  });

  it("rejects a manifest length larger than the file", () => {
    write(manifest());
    const bytes = readFileSync(file);
    bytes.writeUInt32LE(bytes.length, bytes.length - 12);
    writeFileSync(file, bytes);
    expect(reasonOf(() => readArchiveManifest(file))).toBe("corrupt");
  });

  it("rejects a bodyBytes that does not match the body", () => {
    // Frame by hand: the manifest claims one byte more than the body has.
    const json = Buffer.from(JSON.stringify(manifest({ bodyBytes: BODY.length + 1 })), "utf-8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(json.length, 0);
    writeFileSync(
      file,
      Buffer.concat([ARCHIVE_MAGIC, BODY, json, len, Buffer.from("LCTXEND1", "latin1")]),
    );
    expect(reasonOf(() => readArchiveManifest(file))).toBe("corrupt");
  });

  it("rejects an unknown format", () => {
    write(manifest({ format: 2 }));
    expect(reasonOf(() => readArchiveManifest(file))).toBe("format");
  });

  it("rejects an unknown codec", () => {
    write(manifest({ codec: "zstd" }));
    expect(reasonOf(() => readArchiveManifest(file))).toBe("format");
  });

  it.each([
    ["schemaVersion", "14"],
    ["dimension", -1],
    ["payloadSha256", "xyz"],
    ["projectId", 7],
    ["counts", { files: 1 }],
  ] as const)("rejects a manifest field of the wrong type (%s)", (key, value) => {
    write(manifest({ [key]: value }));
    expect(reasonOf(() => readArchiveManifest(file))).toBe("corrupt");
  });

  it("rejects a file too small to hold the frame", () => {
    writeFileSync(file, Buffer.from("LCTXARC1"));
    expect(reasonOf(() => readArchiveManifest(file))).toBe("format");
  });
});
