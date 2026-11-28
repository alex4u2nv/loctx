/**
 * Archive file format 1 (#594). One little-endian file per project:
 *
 *   offset 0          8 bytes  magic "LCTXARC1"
 *   offset 8          B bytes  body: the payload SQLite file, one Brotli stream
 *   offset 8 + B      M bytes  manifest: UTF-8 JSON, no BOM
 *   offset 8 + B + M  4 bytes  M as uint32
 *   offset 12 + B + M 8 bytes  end magic "LCTXEND1"
 *
 * The manifest trails the body because its hashes are known only after
 * the body is written. Readers find it from the end of the file.
 */

import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import type { ArchiveTable } from "../storage/state-archive.js";
import { ARCHIVE_TABLES } from "../storage/state-archive.js";
import type { RestoreFallback } from "./types.js";

export const ARCHIVE_FORMAT = 1;
export const ARCHIVE_MAGIC = Buffer.from("LCTXARC1", "latin1");
export const ARCHIVE_END_MAGIC = Buffer.from("LCTXEND1", "latin1");
/** Start magic length; the body starts here. */
export const ARCHIVE_BODY_OFFSET = 8;
/** uint32 length + end magic. */
const TRAILER_FIXED_BYTES = 12;
export const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface ArchiveManifest {
  readonly format: 1;
  readonly codec: "br";
  /** readPackageVersion of @loctx/core. */
  readonly loctxVersion: string;
  /** SCHEMA_VERSION at archive time. */
  readonly schemaVersion: number;
  readonly projectId: string;
  readonly projectName: string;
  /** ISO-8601. */
  readonly archivedAt: string;
  /** identityToString(identity). */
  readonly embeddingIdentity: string;
  /** collectionNameFor(identity). */
  readonly collection: string;
  readonly dimension: number;
  readonly counts: Readonly<Record<ArchiveTable | "vectors", number>>;
  /** Files whose chunks lacked vectors; exported with content_sha = ''. */
  readonly filesWithoutVectors: number;
  readonly payloadBytes: number;
  /** Hex, uncompressed payload. */
  readonly payloadSha256: string;
  readonly bodyBytes: number;
  /** Hex, compressed body. */
  readonly bodySha256: string;
}

/**
 * An archive that cannot be read as format 1. `fallback` is the reason
 * restore reports when it discards the archive and re-indexes instead.
 */
export class ArchiveFormatError extends Error {
  constructor(
    readonly fallback: RestoreFallback,
    message: string,
  ) {
    super(message);
    this.name = "ArchiveFormatError";
  }
}

/**
 * Append the manifest, its length and the end magic after the body. The
 * body must already occupy `[8, 8 + manifest.bodyBytes)`.
 */
export function writeArchiveTrailer(fd: number, manifest: ArchiveManifest): void {
  const json = Buffer.from(JSON.stringify(manifest), "utf-8");
  if (json.length > MAX_MANIFEST_BYTES) {
    throw new Error(`archive manifest is ${json.length} bytes; the limit is ${MAX_MANIFEST_BYTES}`);
  }
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  const trailer = Buffer.concat([json, len, ARCHIVE_END_MAGIC]);
  let position = ARCHIVE_BODY_OFFSET + manifest.bodyBytes;
  let offset = 0;
  while (offset < trailer.length) {
    const n = writeSync(fd, trailer, offset, trailer.length - offset, position);
    offset += n;
    position += n;
  }
}

function readExactly(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buf, offset, length - offset, position + offset);
    if (n === 0) throw new ArchiveFormatError("corrupt", "archive ended early");
    offset += n;
  }
  return buf;
}

/** Read and validate the manifest of a format-1 archive. Throws {@link ArchiveFormatError}. */
export function readArchiveManifest(path: string): ArchiveManifest {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < ARCHIVE_BODY_OFFSET + TRAILER_FIXED_BYTES) {
      throw new ArchiveFormatError("format", `${path} is too small to be an archive`);
    }
    if (!readExactly(fd, ARCHIVE_BODY_OFFSET, 0).equals(ARCHIVE_MAGIC)) {
      throw new ArchiveFormatError("format", `${path} does not start with LCTXARC1`);
    }
    const tail = readExactly(fd, TRAILER_FIXED_BYTES, size - TRAILER_FIXED_BYTES);
    if (!tail.subarray(4).equals(ARCHIVE_END_MAGIC)) {
      throw new ArchiveFormatError("format", `${path} does not end with LCTXEND1`);
    }
    const m = tail.readUInt32LE(0);
    if (m > MAX_MANIFEST_BYTES || ARCHIVE_BODY_OFFSET + TRAILER_FIXED_BYTES + m > size) {
      throw new ArchiveFormatError("corrupt", `${path} has a manifest length of ${m} bytes`);
    }
    const raw = readExactly(fd, m, size - TRAILER_FIXED_BYTES - m);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf-8"));
    } catch {
      throw new ArchiveFormatError("corrupt", `${path} has an unreadable manifest`);
    }
    const manifest = validateManifest(parsed);
    const bodyBytes = size - ARCHIVE_BODY_OFFSET - TRAILER_FIXED_BYTES - m;
    if (manifest.bodyBytes !== bodyBytes) {
      throw new ArchiveFormatError(
        "corrupt",
        `${path} body is ${bodyBytes} bytes; the manifest says ${manifest.bodyBytes}`,
      );
    }
    return manifest;
  } finally {
    closeSync(fd);
  }
}

// ---- validation ----------------------------------------------------------

type Check = (v: unknown) => boolean;
const isString: Check = (v) => typeof v === "string";
const isCount: Check = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isHex64: Check = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

const FIELDS: ReadonlyArray<readonly [keyof ArchiveManifest, Check]> = [
  ["loctxVersion", isString],
  ["schemaVersion", isCount],
  ["projectId", isString],
  ["projectName", isString],
  ["archivedAt", isString],
  ["embeddingIdentity", isString],
  ["collection", isString],
  ["dimension", isCount],
  ["filesWithoutVectors", isCount],
  ["payloadBytes", isCount],
  ["payloadSha256", isHex64],
  ["bodyBytes", isCount],
  ["bodySha256", isHex64],
];

function validateManifest(value: unknown): ArchiveManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ArchiveFormatError("corrupt", "archive manifest is not an object");
  }
  const rec = value as Record<string, unknown>;
  // Format and codec first: a newer format may change every other field.
  if (rec["format"] !== ARCHIVE_FORMAT) {
    throw new ArchiveFormatError("format", `unknown archive format ${String(rec["format"])}`);
  }
  if (rec["codec"] !== "br") {
    throw new ArchiveFormatError("format", `unknown archive codec ${String(rec["codec"])}`);
  }
  for (const [key, check] of FIELDS) {
    if (!check(rec[key])) {
      throw new ArchiveFormatError("corrupt", `archive manifest field ${key} is invalid`);
    }
  }
  const counts = rec["counts"];
  if (typeof counts !== "object" || counts === null) {
    throw new ArchiveFormatError("corrupt", "archive manifest field counts is invalid");
  }
  for (const t of [...ARCHIVE_TABLES, "vectors"]) {
    if (!isCount((counts as Record<string, unknown>)[t])) {
      throw new ArchiveFormatError("corrupt", `archive manifest count ${t} is invalid`);
    }
  }
  return Object.freeze(rec) as unknown as ArchiveManifest;
}
