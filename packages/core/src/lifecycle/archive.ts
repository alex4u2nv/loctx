/**
 * Archive files on disk (#594): where they live, how the payload is
 * compressed into one and read back out, and how they are deleted.
 * The archive and restore sequences themselves are in service.ts.
 */

import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliCompress, createBrotliDecompress, constants as zlib } from "node:zlib";
import type { ProjectId } from "../models.js";
import type { StoragePaths } from "../paths.js";
import {
  ARCHIVE_BODY_OFFSET,
  ARCHIVE_MAGIC,
  ArchiveFormatError,
  type ArchiveManifest,
  writeArchiveTrailer,
} from "./archive-format.js";

export const FILE_BATCH = 500;
export const VECTOR_EXPORT_BATCH = 1024;
export const VECTOR_IMPORT_BATCH = 1000;
export const DISK_RESERVE_BYTES = 256 * 1024 * 1024;

/** Brotli parameters for the body (quality 5: seconds, not minutes, per 100 MB). */
export function brotliParams(payloadBytes: number): Record<number, number> {
  return {
    [zlib.BROTLI_PARAM_QUALITY]: 5,
    [zlib.BROTLI_PARAM_LGWIN]: 22,
    [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_GENERIC,
    [zlib.BROTLI_PARAM_SIZE_HINT]: Math.min(payloadBytes, 0xffffffff),
  };
}

const ARCHIVE_SUFFIX = ".loctxarc";
const ARCHIVE_TMP_SUFFIX = ".loctxarc.tmp";
const PAYLOAD_TMP_SUFFIX = ".payload.sqlite3.tmp";

export interface ArchivePaths {
  /** Committed archive. */
  readonly archive: string;
  /** Archive being written. */
  readonly archiveTmp: string;
  /** Uncompressed payload during archive or restore. */
  readonly payloadTmp: string;
}

/**
 * File names keyed by the project id. Ids are hex digests in practice;
 * anything that could escape the directory is refused.
 */
export function archivePathsFor(
  paths: Pick<StoragePaths, "archiveDir">,
  id: ProjectId,
): ArchivePaths {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`project id ${id} is not a safe file name`);
  return Object.freeze({
    archive: join(paths.archiveDir, `${id}${ARCHIVE_SUFFIX}`),
    archiveTmp: join(paths.archiveDir, `${id}${ARCHIVE_TMP_SUFFIX}`),
    payloadTmp: join(paths.archiveDir, `${id}${PAYLOAD_TMP_SUFFIX}`),
  });
}

/** No-daemon helper (local `loctx purge`): remove a project's archive and temp files. */
export function deleteArchiveFiles(paths: Pick<StoragePaths, "archiveDir">, id: ProjectId): void {
  const p = archivePathsFor(paths, id);
  for (const file of [p.archive, p.archiveTmp, p.payloadTmp]) rmSync(file, { force: true });
}

/** Entries of the archive dir, classified for the boot sweep. */
export interface ArchiveDirEntry {
  readonly path: string;
  readonly kind: "archive" | "tmp" | "other";
  /** Project id for a committed archive. */
  readonly projectId: string | null;
}

export function listArchiveDir(archiveDir: string): ReadonlyArray<ArchiveDirEntry> {
  let names: string[];
  try {
    names = readdirSync(archiveDir);
  } catch {
    return [];
  }
  return names.map((name) => {
    const path = join(archiveDir, name);
    if (name.endsWith(".tmp")) return { path, kind: "tmp", projectId: null } as const;
    if (name.endsWith(ARCHIVE_SUFFIX)) {
      return { path, kind: "archive", projectId: name.slice(0, -ARCHIVE_SUFFIX.length) } as const;
    }
    return { path, kind: "other", projectId: null } as const;
  });
}

export function fileSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** fsync a directory so a rename in it is durable. Best effort (Windows refuses). */
export function fsyncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EISDIR" && code !== "EPERM" && code !== "EACCES") throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ---- streams ---------------------------------------------------------------

/** Pass-through that hashes and counts what flows through it, with an optional byte cap. */
class HashTap extends Transform {
  readonly hash: Hash = createHash("sha256");
  bytes = 0;

  constructor(private readonly maxBytes: number = Number.POSITIVE_INFINITY) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) {
      done(new ArchiveFormatError("corrupt", `stream exceeded ${this.maxBytes} bytes`));
      return;
    }
    this.hash.update(chunk);
    done(null, chunk);
  }
}

export interface WrittenBody {
  readonly payloadBytes: number;
  readonly payloadSha256: string;
  readonly bodyBytes: number;
  readonly bodySha256: string;
}

/**
 * Write `<magic><brotli(payload)>` into `fd`, hashing both sides. The
 * trailer is appended separately once the manifest is known.
 */
export async function writeArchiveBody(fd: number, payloadPath: string): Promise<WrittenBody> {
  const payloadSize = statSync(payloadPath).size;
  writeSync(fd, ARCHIVE_MAGIC, 0, ARCHIVE_MAGIC.length, 0);
  const plain = new HashTap();
  const packed = new HashTap();
  await pipeline(
    createReadStream(payloadPath),
    plain,
    createBrotliCompress({ params: brotliParams(payloadSize) }),
    packed,
    createWriteStream("", { fd, autoClose: false, start: ARCHIVE_BODY_OFFSET }),
  );
  return {
    payloadBytes: plain.bytes,
    payloadSha256: plain.hash.digest("hex"),
    bodyBytes: packed.bytes,
    bodySha256: packed.hash.digest("hex"),
  };
}

/**
 * Write the archive to `tmpPath`, fsync it, rename it to `finalPath` and
 * fsync the directory. Returns the manifest written and the file size.
 */
export async function writeArchiveFile(
  payloadPath: string,
  tmpPath: string,
  finalPath: string,
  dir: string,
  manifestOf: (body: WrittenBody) => ArchiveManifest,
): Promise<{ readonly manifest: ArchiveManifest; readonly bytes: number }> {
  const fd = openSync(tmpPath, "w");
  let manifest: ArchiveManifest;
  try {
    const body = await writeArchiveBody(fd, payloadPath);
    manifest = manifestOf(body);
    writeArchiveTrailer(fd, manifest);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, finalPath);
  fsyncDir(dir);
  return { manifest, bytes: statSync(finalPath).size };
}

/**
 * Decompress an archive's body into `outPath` and check both hashes and
 * the payload size against the manifest. Throws {@link ArchiveFormatError}
 * (`corrupt`) on any mismatch, including a body that inflates past the
 * manifest's payload size (no decompression bomb fills the disk).
 */
export async function extractArchiveBody(
  archivePath: string,
  manifest: ArchiveManifest,
  outPath: string,
): Promise<void> {
  const packed = new HashTap();
  const plain = new HashTap(manifest.payloadBytes);
  const inflate = createBrotliDecompress();
  // Any error the decompressor raises means a damaged body. Its codes
  // vary (Z_BUF_ERROR, ERR__ERROR_FORMAT_*), so tag the stream instead.
  let inflateFailed = false;
  inflate.once("error", () => {
    inflateFailed = true;
  });
  try {
    await pipeline(
      createReadStream(archivePath, {
        start: ARCHIVE_BODY_OFFSET,
        end: ARCHIVE_BODY_OFFSET + manifest.bodyBytes - 1,
      }),
      packed,
      inflate,
      plain,
      createWriteStream(outPath),
    );
  } catch (err) {
    if (err instanceof ArchiveFormatError) throw err;
    if (inflateFailed) {
      throw new ArchiveFormatError(
        "corrupt",
        `archive body does not decompress: ${(err as Error).message}`,
      );
    }
    throw err;
  }
  const mismatch: ArchiveFormatError | null =
    packed.hash.digest("hex") !== manifest.bodySha256
      ? new ArchiveFormatError("corrupt", "archive body hash does not match its manifest")
      : plain.bytes !== manifest.payloadBytes
        ? new ArchiveFormatError(
            "corrupt",
            `archive payload is ${plain.bytes} bytes; the manifest says ${manifest.payloadBytes}`,
          )
        : plain.hash.digest("hex") !== manifest.payloadSha256
          ? new ArchiveFormatError("corrupt", "archive payload hash does not match its manifest")
          : null;
  if (mismatch !== null) throw mismatch;
}
