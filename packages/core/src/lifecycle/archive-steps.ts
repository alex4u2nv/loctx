/**
 * The archive and restore sequences (#594), step by step, plus boot
 * recovery. `ProjectLifecycle` owns de-duplication, the one-at-a-time
 * mutex and the follow-up reconcile; this module owns every write.
 *
 * Commit points: archive A6 (`commitArchive`) and restore R7
 * (`commitRestore`). Before one, any failure rolls back to the previous
 * state; after one, the remaining steps are idempotent cleanup that
 * `recover()` finishes at the next boot.
 *
 * `afterStep` (tests only) runs after each named step. A throw from it
 * stands in for the process dying there: it propagates as-is and no
 * rollback or cleanup runs, exactly as after a crash.
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { type EmbeddingIdentity, identityToString, type ProjectId } from "../models.js";
import type { StoragePaths } from "../paths.js";
import { readPackageVersion } from "../pkg-version.js";
import { SCHEMA_VERSION, type StateStore } from "../storage/state.js";
import type { ProjectRecord } from "../storage/state-types.js";
import { collectionNameFor, type VectorStore } from "../storage/vectors.js";
import {
  archivePathsFor,
  DISK_RESERVE_BYTES,
  extractArchiveBody,
  FILE_BATCH,
  fileSize,
  listArchiveDir,
  VECTOR_EXPORT_BATCH,
  VECTOR_IMPORT_BATCH,
  writeArchiveFile,
} from "./archive.js";
import {
  ARCHIVE_FORMAT,
  ArchiveFormatError,
  type ArchiveManifest,
  readArchiveManifest,
} from "./archive-format.js";
import {
  LifecycleError,
  type LifecycleState,
  type LifecycleVerb,
  type RestoreFallback,
  type WatcherPort,
} from "./types.js";

const LOCTX_VERSION = readPackageVersion(new URL("../../package.json", import.meta.url));

export interface ArchiveStepDeps {
  readonly state: StateStore;
  readonly vectors: VectorStore;
  readonly identity: EmbeddingIdentity;
  readonly paths: StoragePaths;
  readonly watchers: WatcherPort;
  /** `currentProjectId` of a running reconcile (R2). */
  readonly reconcilingProjectId: () => string | null;
  readonly clock: () => Date;
  readonly log: (line: string) => void;
  readonly freeBytes: (dir: string) => number;
  /** #616: a fallback re-index needs the project's folder. */
  readonly rootExists: (path: string) => boolean;
  readonly afterStep: (verb: LifecycleVerb, step: string) => void;
}

export interface ArchiveOutcome {
  readonly from: LifecycleState;
  readonly archiveBytes: number;
  readonly warnings: ReadonlyArray<string>;
}

export interface RestoreOutcome {
  /** The record as restore found it (archived). */
  readonly record: ProjectRecord;
  readonly fallback: RestoreFallback | null;
  readonly warnings: ReadonlyArray<string>;
}

/** Wraps a throw from `afterStep` so no handler mistakes it for a failure to roll back. */
class SimulatedDeath {
  constructor(readonly cause: unknown) {}
}

/** Raised inside the restore sequence to switch to the re-index fallback. */
class FallbackSignal extends Error {
  constructor(
    readonly fallback: RestoreFallback,
    message: string,
  ) {
    super(message);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const mib = (n: number): string => `${Math.ceil(n / (1024 * 1024))} MiB`;

export class ArchiveSteps {
  constructor(private readonly deps: ArchiveStepDeps) {}

  // ---- preconditions ----------------------------------------------------

  /**
   * R2: awake or sleeping, at least one file row, no persisted op, no
   * pending rebuild, and not the project the reconciler is walking.
   * Inactive (not opted-in) projects with rows are allowed (#595).
   */
  checkArchivable(id: ProjectId): ProjectRecord {
    const { state } = this.deps;
    const rec = state.getProjectRecord(id);
    if (rec === null) throw new LifecycleError("not_found", `no project ${id}`);
    if (rec.lifecycle === "archived") {
      throw new LifecycleError("wrong_state", `${rec.name} is already archived`);
    }
    if (rec.lifecycleOp !== null) {
      throw new LifecycleError("busy", `${rec.lifecycleOp} in progress for ${rec.name}`);
    }
    if (rec.rebuildPendingAt !== null) {
      throw new LifecycleError("busy", `a rebuild is pending for ${rec.name}`);
    }
    if (this.deps.reconcilingProjectId() === id) {
      throw new LifecycleError("busy", `${rec.name} is being reconciled`);
    }
    if (state.countProjectRows(id).files === 0) {
      throw new LifecycleError("wrong_state", `${rec.name} has no indexed files to archive`);
    }
    return rec;
  }

  /** Restore's record checks (R0): archived, no op. */
  checkRestorable(id: ProjectId): ProjectRecord {
    const rec = this.deps.state.getProjectRecord(id);
    if (rec === null) throw new LifecycleError("not_found", `no project ${id}`);
    if (rec.lifecycleOp !== null) {
      throw new LifecycleError("busy", `${rec.lifecycleOp} in progress for ${rec.name}`);
    }
    if (rec.lifecycle !== "archived") {
      throw new LifecycleError("wrong_state", `${rec.name} is ${rec.lifecycle}, not archived`);
    }
    return rec;
  }

  /** R11 for archive, as A0 runs it: the estimate of the project's payload (#596 preflight). */
  checkArchiveHeadroom(rec: ProjectRecord): void {
    const { state, identity } = this.deps;
    this.assertHeadroom(
      state.archive.estimateArchiveBytes(rec.id, identity.dimension),
      "archive",
      rec.name,
    );
  }

  /**
   * R11 for restore, as R0 runs it (#596 preflight). An archive that is
   * missing, unreadable or incompatible takes a fallback, which needs no
   * headroom, so only a usable manifest is checked.
   */
  checkRestoreHeadroom(rec: ProjectRecord): void {
    const path = archivePathsFor(this.deps.paths, rec.id).archive;
    if (!existsSync(path)) return;
    let manifest: ArchiveManifest;
    try {
      manifest = readArchiveManifest(path);
    } catch {
      return;
    }
    if (incompatibility(manifest, rec.id, this.deps.identity) !== null) return;
    this.assertHeadroom(manifest.payloadBytes, "restore", rec.name);
  }

  /** R11: refuse unless `2 × bytes + 256 MiB` is free in the data dir. */
  private assertHeadroom(bytes: number, verb: LifecycleVerb, name: string): void {
    const required = 2 * bytes + DISK_RESERVE_BYTES;
    const available = this.deps.freeBytes(this.deps.paths.dataDir);
    if (available >= required) return;
    throw new LifecycleError(
      "insufficient_disk",
      `${verb} of ${name} needs ${mib(required)} free in ${this.deps.paths.dataDir}; ${mib(available)} is available`,
    );
  }

  private step(verb: LifecycleVerb, name: string): void {
    try {
      this.deps.afterStep(verb, name);
    } catch (err) {
      throw new SimulatedDeath(err);
    }
  }

  // ---- archive ----------------------------------------------------------

  async archive(id: ProjectId, reason: string | null = null): Promise<ArchiveOutcome> {
    const { state, vectors, identity, paths, watchers } = this.deps;
    // A0: re-read under the mutex; the row may have changed while queued.
    const rec = this.checkArchivable(id);
    this.assertHeadroom(
      state.archive.estimateArchiveBytes(id, identity.dimension),
      "archive",
      rec.name,
    );
    const files = archivePathsFor(paths, id);
    mkdirSync(paths.archiveDir, { recursive: true });

    let archiveBytes: number;
    try {
      // A1, synchronous after A0's checks: no reconcile can start in
      // between, and every indexer write that has not yet passed its
      // guard is refused from here on.
      state.setLifecycleOp(id, "archiving");
      // The counts A4 compares against, read under the freeze.
      const live = state.countProjectRows(id);
      await watchers.detach(id);
      this.step("archive", "A1");

      // A2: rows, 500 files per transaction, yielding between batches.
      rmSync(files.payloadTmp, { force: true });
      rmSync(files.archiveTmp, { force: true });
      state.archive.attachArchive(files.payloadTmp, "create");
      for (let after = ""; ; ) {
        const batch = state.archive.exportFileBatch(id, after, FILE_BATCH);
        if (batch.lastFileId === null) break;
        after = batch.lastFileId;
        await yieldToEventLoop();
        if (batch.files < FILE_BATCH) break;
      }
      state.archive.exportProjectHealth(id);
      this.step("archive", "A2");

      // A3: vectors, one Lance batch (<= 1024 rows) in memory at a time.
      for await (const rows of vectors.scanProjectVectors(id, VECTOR_EXPORT_BATCH)) {
        state.archive.insertArchivedVectors(rows);
      }
      this.step("archive", "A3");

      // A4: reconcile the payload with itself, then with A0's live counts.
      state.archive.dropVectorsWithoutChunks();
      const filesWithoutVectors = state.archive.markFilesWithoutVectors();
      state.archive.markFilesWithoutText();
      // The payload must match A0's live counts, and so must the live
      // tables now: a writer that slipped past the freeze guard, before or
      // after its file's batch was copied, fails the archive.
      const counts = state.archive.archiveCounts();
      const now = state.countProjectRows(id);
      if (
        counts.files !== live.files ||
        counts.chunks !== live.chunks ||
        now.files !== live.files ||
        now.chunks !== live.chunks
      ) {
        throw new Error(
          `${rec.name} changed during export (files ${live.files} → ${now.files}, chunks ${live.chunks} → ${now.chunks}; exported ${counts.files} / ${counts.chunks}); try again`,
        );
      }
      this.step("archive", "A4");

      // A5: compress into the temp file, rename into place.
      state.archive.detachArchive();
      const written = await writeArchiveFile(
        files.payloadTmp,
        files.archiveTmp,
        files.archive,
        paths.archiveDir,
        (body): ArchiveManifest => ({
          format: ARCHIVE_FORMAT,
          codec: "br",
          loctxVersion: LOCTX_VERSION,
          schemaVersion: SCHEMA_VERSION,
          projectId: id,
          projectName: rec.name,
          archivedAt: this.deps.clock().toISOString(),
          embeddingIdentity: identityToString(identity),
          collection: collectionNameFor(identity),
          dimension: identity.dimension,
          counts,
          filesWithoutVectors,
          ...body,
        }),
      );
      archiveBytes = written.bytes;
      rmSync(files.payloadTmp, { force: true });
      this.step("archive", "A5");
    } catch (err) {
      if (err instanceof SimulatedDeath) throw err.cause;
      await this.rollbackArchive(rec, true);
      throw err;
    }

    try {
      // A6: commit point.
      // #616: a root missing at commit time makes the reason folder-missing,
      // so the folder coming back restores it (an idle archive does not).
      const why = this.deps.rootExists(rec.root) ? reason : "folder-missing";
      state.commitArchive(id, this.deps.clock(), archiveBytes, why);
      this.step("archive", "A6");
      const warnings: string[] = [];
      try {
        await this.finishArchive(id);
      } catch (err) {
        if (err instanceof SimulatedDeath) throw err;
        // The project is archived and hidden. Clear the op so restore is
        // not refused as busy: leftover rows and vectors of an archived
        // project are removed by restore's own cleanup (R2) and by boot
        // recovery (step 4) either way.
        this.clearOpQuietly(id);
        warnings.push(
          `cleanup after archive incomplete (${errorMessage(err)}); the next start finishes it`,
        );
        this.deps.log(
          `[loctx lifecycle] archive cleanup for ${rec.name} failed: ${errorMessage(err)}`,
        );
      }
      return { from: rec.lifecycle, archiveBytes, warnings };
    } catch (err) {
      if (err instanceof SimulatedDeath) throw err.cause;
      throw err;
    }
  }

  /** A7..A9: idempotent removal of an archived project's live rows and vectors. */
  private async finishArchive(id: ProjectId): Promise<void> {
    const { state, vectors } = this.deps;
    await vectors.deleteProjectChunks(id); // A7
    this.step("archive", "A7");
    while (state.archive.purgeFileBatch(id, FILE_BATCH) > 0) {
      await yieldToEventLoop(); // A8
    }
    state.archive.purgeProjectTail(id);
    this.step("archive", "A8");
    state.setLifecycleOp(id, null); // A9
    this.step("archive", "A9");
  }

  /**
   * Undo everything before A6: payload, temp and (if A5 renamed it) final
   * file, then the op. Rows and vectors were never touched. The watcher
   * comes back only in-process for an awake, opted-in project (boot
   * attaches its own).
   */
  private async rollbackArchive(rec: ProjectRecord, reattach: boolean): Promise<void> {
    const { state, paths, watchers } = this.deps;
    const files = archivePathsFor(paths, rec.id);
    try {
      state.archive.detachArchive();
    } catch (err) {
      this.deps.log(`[loctx lifecycle] detach during archive rollback: ${errorMessage(err)}`);
    }
    try {
      for (const f of [files.payloadTmp, files.archiveTmp, files.archive]) {
        rmSync(f, { force: true });
      }
    } finally {
      // Always: a stray file next to an unarchived row is swept at boot,
      // and a stuck op would refuse every later archive or index write.
      state.setLifecycleOp(rec.id, null);
    }
    // Re-read `active`: the user may have deactivated the project meanwhile.
    if (reattach && rec.lifecycle === "awake" && state.getProjectRecord(rec.id)?.active === true) {
      try {
        await watchers.attach({ id: rec.id, name: rec.name, root: rec.root });
      } catch (err) {
        this.deps.log(`[loctx lifecycle] watcher re-attach for ${rec.name}: ${errorMessage(err)}`);
      }
    }
  }

  // ---- restore ----------------------------------------------------------

  async restore(id: ProjectId): Promise<RestoreOutcome> {
    const { state, vectors, identity, paths } = this.deps;
    // R0
    const rec = this.checkRestorable(id);
    const files = archivePathsFor(paths, id);
    if (!existsSync(files.archive)) {
      return this.fallback(rec, "missing", `the archive file ${files.archive} is missing`);
    }
    let manifest: ArchiveManifest;
    try {
      manifest = readArchiveManifest(files.archive);
    } catch (err) {
      if (err instanceof ArchiveFormatError) return this.fallback(rec, err.fallback, err.message);
      throw err;
    }
    const incompatible = incompatibility(manifest, id, identity);
    if (incompatible !== null)
      return this.fallback(rec, incompatible.fallback, incompatible.message);
    this.assertHeadroom(manifest.payloadBytes, "restore", rec.name);

    try {
      state.setLifecycleOp(id, "restoring"); // R1
      this.step("restore", "R1");

      // R2: idempotent cleanup; an archived project has no live rows.
      await vectors.deleteProjectChunks(id);
      state.purgeProjectContents(id);
      this.step("restore", "R2");

      // R3: inflate and verify both hashes.
      rmSync(files.payloadTmp, { force: true });
      await extractArchiveBody(files.archive, manifest, files.payloadTmp);
      this.step("restore", "R3");

      // R4
      state.archive.attachArchive(files.payloadTmp, "read");
      const columns = state.archive.compatibleColumns();
      if (!columns.ok) {
        throw new FallbackSignal(
          "columns",
          `archived ${columns.table} lacks required column(s) ${columns.missing.join(", ")}`,
        );
      }
      if (state.archive.foreignPayloadFiles(id) > 0) {
        throw new FallbackSignal("corrupt", "the archive holds files of another project");
      }
      this.step("restore", "R4");

      // R5: vectors first, while the project is still archived and hidden.
      let vectorRows = 0;
      for (let after = ""; ; ) {
        const rows = state.archive.readArchivedVectors(
          after,
          VECTOR_IMPORT_BATCH,
          identity.dimension,
        );
        const last = rows.at(-1);
        if (last === undefined) break;
        await vectors.insertVectorRecords(rows.map((r) => ({ ...r, projectId: id })));
        vectorRows += rows.length;
        after = last.chunkId;
        if (rows.length < VECTOR_IMPORT_BATCH) break;
      }
      if (vectorRows !== manifest.counts.vectors) {
        throw new Error(
          `restored ${vectorRows} vectors; the manifest lists ${manifest.counts.vectors}`,
        );
      }
      this.step("restore", "R5");

      // R6: rows, 500 files per transaction, yielding between batches.
      let fileRows = 0;
      for (let after = ""; ; ) {
        const batch = state.archive.importFileBatch(after, FILE_BATCH);
        if (batch.lastFileId === null) break;
        fileRows += batch.files;
        after = batch.lastFileId;
        await yieldToEventLoop();
        if (batch.files < FILE_BATCH) break;
      }
      if (fileRows !== manifest.counts.files) {
        throw new Error(`restored ${fileRows} files; the manifest lists ${manifest.counts.files}`);
      }
      this.step("restore", "R6");
    } catch (err) {
      if (err instanceof SimulatedDeath) throw err.cause;
      if (err instanceof FallbackSignal || err instanceof ArchiveFormatError) {
        return this.fallback(rec, err.fallback, err.message);
      }
      await this.rollbackRestore(id);
      throw err;
    }

    try {
      // R7: commit point.
      state.archive.commitRestore(id, this.deps.clock());
      this.step("restore", "R7");
      // R8: the archive has served its purpose; the boot sweep retries a failure.
      const warnings: string[] = [];
      try {
        state.archive.detachArchive();
        rmSync(files.payloadTmp, { force: true });
        rmSync(files.archive, { force: true });
      } catch (err) {
        warnings.push(
          `archive cleanup incomplete (${errorMessage(err)}); the next start finishes it`,
        );
      }
      this.step("restore", "R8");
      return { record: rec, fallback: null, warnings };
    } catch (err) {
      if (err instanceof SimulatedDeath) throw err.cause;
      throw err;
    }
  }

  /**
   * R8 fallback: discard the archive, mark the project awake with a
   * pending rebuild (so an interrupted re-index resumes at boot), and let
   * the caller's reconcile index every file from disk.
   *
   * #616: with the folder missing there is nothing to re-index from, so
   * an archive that still exists is kept and the restore refused
   * (`wrong_state`) instead of discarding the only copy of the index.
   */
  private async fallback(
    rec: ProjectRecord,
    reason: RestoreFallback,
    message: string,
  ): Promise<RestoreOutcome> {
    const { state, vectors, paths } = this.deps;
    const files = archivePathsFor(paths, rec.id);
    if (!this.deps.rootExists(rec.root)) {
      if (reason !== "missing") {
        await this.rollbackRestore(rec.id);
        throw new LifecycleError(
          "wrong_state",
          `the archive of ${rec.name} cannot be restored (${reason}: ${message}) and its folder is missing, so there is nothing to re-index from; the archive is kept`,
        );
      }
      return this.unrecoverable(rec, message);
    }
    state.archive.detachArchive();
    rmSync(files.payloadTmp, { force: true });
    await vectors.deleteProjectChunks(rec.id);
    state.purgeProjectContents(rec.id);
    state.fallbackRestore(rec.id, this.deps.clock());
    rmSync(files.archive, { force: true });
    this.deps.log(
      `[loctx lifecycle] archive of ${rec.name} not used (${reason}): ${message}; re-indexing`,
    );
    return {
      record: rec,
      fallback: reason,
      warnings: [`archive not used (${reason}): ${message}; re-indexing from disk`],
    };
  }

  /**
   * #616: archive file and project folder both gone. Nothing can come
   * back, so the project ends awake and empty with no op and no pending
   * rebuild (a pending rebuild would keep it busy for the planner
   * forever, with no folder to rebuild from).
   */
  private async unrecoverable(rec: ProjectRecord, message: string): Promise<RestoreOutcome> {
    const { state, vectors, paths } = this.deps;
    const files = archivePathsFor(paths, rec.id);
    state.archive.detachArchive();
    rmSync(files.payloadTmp, { force: true });
    await vectors.deleteProjectChunks(rec.id);
    state.purgeProjectContents(rec.id);
    state.discardArchiveState(rec.id, this.deps.clock());
    this.deps.log(
      `[loctx lifecycle] ${rec.name}: archive and folder both missing; nothing was recoverable`,
    );
    return {
      record: rec,
      fallback: "missing",
      warnings: [
        `nothing was recoverable: ${message} and the project folder is missing; the project is empty, purge it to remove the record`,
      ],
    };
  }

  /** Undo everything before R7. The archive file is untouched. */
  private async rollbackRestore(id: ProjectId): Promise<void> {
    const { state, vectors, paths } = this.deps;
    const files = archivePathsFor(paths, id);
    try {
      state.archive.detachArchive();
    } catch (err) {
      this.deps.log(`[loctx lifecycle] detach during restore rollback: ${errorMessage(err)}`);
    }
    try {
      rmSync(files.payloadTmp, { force: true });
      await vectors.deleteProjectChunks(id);
      state.purgeProjectContents(id);
    } finally {
      // Always: the project is still archived, so anything left behind is
      // hidden from reads and removed by the next restore's cleanup (R2)
      // or boot recovery (step 4). A stuck op would refuse the restore.
      state.setLifecycleOp(id, null);
    }
  }

  private clearOpQuietly(id: ProjectId): void {
    try {
      this.deps.state.setLifecycleOp(id, null);
    } catch (err) {
      this.deps.log(`[loctx lifecycle] clearing the op for ${id}: ${errorMessage(err)}`);
    }
  }

  // ---- recovery ---------------------------------------------------------

  /** Boot-time recovery (R18). Never throws; each project is handled on its own. */
  async recover(): Promise<void> {
    const { state, vectors, paths, log } = this.deps;
    const attempt = async (what: string, fn: () => Promise<void>): Promise<void> => {
      try {
        await fn();
      } catch (err) {
        log(`[loctx lifecycle] recovery: ${what} failed: ${errorMessage(err)}`);
      }
    };

    // 1, 2: finish or roll back persisted ops.
    for (const rec of state.listArchivingOrRestoring()) {
      if (rec.lifecycleOp === "archiving") {
        await attempt(`archive of ${rec.name}`, () =>
          rec.lifecycle === "archived"
            ? this.finishArchive(rec.id)
            : this.rollbackArchive(rec, false),
        );
      } else {
        await attempt(`restore of ${rec.name}`, async () => {
          if (rec.lifecycle === "archived") await this.rollbackRestore(rec.id);
          else state.setLifecycleOp(rec.id, null);
        });
      }
    }

    // 3: sweep temp files and archives nothing refers to.
    for (const entry of listArchiveDir(paths.archiveDir)) {
      if (entry.kind === "other") continue;
      const rec =
        entry.kind === "archive" && entry.projectId !== null
          ? state.getProjectRecord(entry.projectId as ProjectId)
          : null;
      if (entry.kind === "tmp" || rec === null || rec.lifecycle !== "archived") {
        await attempt(`removing ${entry.path}`, async () => rmSync(entry.path, { force: true }));
      }
    }

    // 4, 5: archived projects hold no live rows or vectors, and have a file.
    for (const rec of state.listProjects()) {
      if (rec.lifecycle !== "archived" || rec.lifecycleOp !== null) continue;
      await attempt(`cleanup of archived ${rec.name}`, async () => {
        if ((await vectors.countProjectVectors(rec.id)) > 0)
          await vectors.deleteProjectChunks(rec.id);
        // Indexed deletes; a no-op for a cleanly archived project.
        state.purgeProjectContents(rec.id);
      });
      if (fileSize(archivePathsFor(paths, rec.id).archive) === null) {
        log(
          `[loctx lifecycle] ${rec.name} is archived but its archive file is missing; restore will re-index it`,
        );
      }
    }
  }
}

/** R0 compatibility checks beyond the format reader's own. */
export function incompatibility(
  manifest: ArchiveManifest,
  id: ProjectId,
  identity: EmbeddingIdentity,
): { readonly fallback: RestoreFallback; readonly message: string } | null {
  if (manifest.projectId !== id) {
    return { fallback: "corrupt", message: `the archive belongs to project ${manifest.projectId}` };
  }
  const current = identityToString(identity);
  if (manifest.embeddingIdentity !== current || manifest.dimension !== identity.dimension) {
    return {
      fallback: "identity",
      message: `archived under ${manifest.embeddingIdentity}; the current model is ${current}`,
    };
  }
  if (manifest.schemaVersion > SCHEMA_VERSION) {
    return {
      fallback: "schema",
      message: `archived by schema ${manifest.schemaVersion}; this build knows ${SCHEMA_VERSION}`,
    };
  }
  return null;
}
