/**
 * Operational endpoints: index, rebuild, refresh, reset, restart, stop.
 *
 * Index runs synchronously and returns a per-project summary. The web UI
 * disables the button while the request is in flight rather than
 * streaming progress — keeps the surface tight; revisit if real-time
 * progress is needed.
 *
 * Rebuild is the destructive sibling of index: it clears the project's
 * vectors + SQLite rows first, then re-indexes from scratch. This is
 * the only path that triggers analyzer enrichment (lizard, duplicates,
 * semgrep, ast-grep) for already-indexed files — `indexProject` alone
 * content-sha-skips unchanged files and never fires `afterFileIndexed`.
 *
 * Rebuild is **async**: the endpoint returns 202 immediately and runs
 * the indexer in the background. Progress is surfaced via the
 * RebuildTracker, which feeds /api/projects (per-row state) and the SSE
 * event bus (so the UI can refresh without polling). A synchronous
 * endpoint here would lock the connection for minutes on a CPU-only
 * embedder and the page would look hung.
 *
 * Reset endpoints refuse while a daemon is running, mirroring the CLI
 * (a live runtime holds the SQLite + LanceDB handles open).
 *
 * Restart and stop terminate the calling daemon process. The current
 * page will lose its server; the client must surface a "reconnecting"
 * state and let the user re-launch.
 */

import { rmSync } from "node:fs";
import {
  assertNotReconciling,
  type Config,
  deleteArchiveFiles,
  inventoryProjects,
  LifecycleError,
  makeProject,
  ProjectFrozenError,
  type ProjectId,
  type ProjectLifecycle,
  ReconcileInFlightError,
  type Runtime,
  readActiveDaemon,
  stopActiveDaemon,
} from "@loctx/core";
import type { Context, Hono } from "hono";
import { confinedPath } from "../lib/confined-path.js";
import { jsonBody, jsonBodyOrEmpty } from "../lib/http-errors.js";
import type { RebuildTracker } from "../lib/rebuild-tracker.js";

/**
 * Map core's write-safety gate to the wire: 409 with the live progress
 * so the caller knows why and what to wait on. Returns null when idle.
 */
function reconcileConflict(c: Context, rt: Runtime, opName: string): Response | null {
  try {
    assertNotReconciling(rt.reconciler, opName);
    return null;
  } catch (err) {
    if (!(err instanceof ReconcileInFlightError)) throw err;
    const s = err.status;
    return c.json(
      {
        error: err.message,
        currentProject: s.currentProjectName,
        completed: s.completed,
        total: s.total,
        currentProjectIndexed: s.currentProjectIndexed,
        currentProjectTotal: s.currentProjectTotal,
      },
      409,
    );
  }
}

/** The 409 body for an index request on an archived or mid-op project (#594 R13). */
function frozenConflict(c: Context, err: ProjectFrozenError): Response {
  return c.json(
    {
      error: err.message,
      projectId: err.projectId,
      lifecycle: err.lifecycle,
      op: err.op,
      hint: "restore the project first",
    },
    409,
  );
}

/**
 * Drop a project's archive before its data is purged or rebuilt (#594
 * R17). Through the lifecycle service when the daemon has one (it
 * refuses while an archive or restore runs: the message comes back);
 * otherwise delete the files and un-archive the row directly.
 */
function discardArchive(
  lifecycle: ProjectLifecycle | undefined,
  config: Config,
  rt: Runtime,
  id: ProjectId,
): string | null {
  if (lifecycle === undefined) {
    deleteArchiveFiles(config.paths, id);
    rt.state.discardArchiveState(id, new Date());
    return null;
  }
  try {
    lifecycle.discardArchive(id);
    return null;
  } catch (err) {
    if (err instanceof LifecycleError) return err.message;
    throw err;
  }
}

export function mountOps(
  app: Hono,
  config: Config,
  getRuntime: () => Promise<Runtime>,
  rebuildTracker: RebuildTracker,
  lifecycle?: ProjectLifecycle,
): void {
  app.post("/api/index", async (c) => {
    // Body-less POST means "index everything" — keep that trigger
    // convention working for scripted callers.
    const body = await jsonBodyOrEmpty(c);
    const path = typeof body["path"] === "string" ? body["path"].trim() : "";
    const rt = await getRuntime();
    const conflict = reconcileConflict(c, rt, "index");
    if (conflict !== null) return conflict;
    // An index request exists to pick up new/changed projects — never
    // serve the project list from the discovery cache (#443).
    rt.discovery.invalidate();
    let projects: ReturnType<typeof rt.discovery.discoverProjects>;
    if (path !== "") {
      const confined = confinedPath(config, path);
      const resolved = rt.discovery.resolveProject(confined);
      projects = resolved !== null ? [resolved] : [];
    } else {
      // No path → index every ACTIVE project, the same scope as
      // `loctx index` and /api/rebuild. discoverProjects() would also
      // return deactivated ones, and indexProject flips whatever it
      // touches back to active — so "index all" silently undid every
      // deactivate. Explicit-path requests keep activating on purpose.
      projects = inventoryProjects(rt.discovery, rt.state).active.map((a) => a.project);
    }
    const summaries: Array<{
      projectId: string;
      name: string;
      indexed: number;
      skipped: number;
      failed: number;
      elapsedSeconds: number;
    }> = [];
    for (const project of projects) {
      let summary: Awaited<ReturnType<typeof rt.indexer.indexProject>>;
      try {
        summary = await rt.indexer.indexProject(project);
      } catch (err) {
        if (!(err instanceof ProjectFrozenError)) throw err;
        // An explicit path names the project: say why. "Index all" skips
        // archived and mid-op projects (#594 R13).
        if (path !== "") return frozenConflict(c, err);
        continue;
      }
      summaries.push({
        projectId: project.id,
        name: project.name,
        indexed: summary.indexed,
        skipped: summary.skipped,
        failed: summary.failed,
        elapsedSeconds: summary.elapsedSeconds,
      });
    }
    return c.json({ ok: true, summaries });
  });

  app.post("/api/refresh", async (c) => {
    const rt = await getRuntime();
    const conflict = reconcileConflict(c, rt, "refresh");
    if (conflict !== null) return conflict;
    rt.discovery.invalidate();
    const projects = rt.discovery.discoverProjects();
    const summaries = await rt.reconciler.reconcileAll(projects);
    return c.json({
      ok: true,
      summaries: summaries.map((s, i) => ({
        projectId: projects[i]?.id ?? "",
        name: projects[i]?.name ?? "",
        pruned: s.pruned,
        reindexed: s.reindexed,
      })),
    });
  });

  // Reclaim disk: compact the vector store (merge Lance fragments + prune the
  // version history that's never freed otherwise — #index-size). Refuse during
  // a reconcile so we don't fight the indexer for the writer lock.
  app.post("/api/compact", async (c) => {
    const rt = await getRuntime();
    const conflict = reconcileConflict(c, rt, "compact");
    if (conflict !== null) return conflict;
    const { beforeBytes, afterBytes } = await rt.compactVectors();
    return c.json({
      ok: true,
      beforeBytes,
      afterBytes,
      freedBytes: Math.max(0, beforeBytes - afterBytes),
    });
  });

  app.post("/api/reset/index", (c) => {
    if (readActiveDaemon(config.paths.dataDir) !== null) {
      return c.json({ error: "daemon is running; stop it first" }, 409);
    }
    rmSync(config.paths.vectorDir, { recursive: true, force: true });
    rmSync(config.paths.stateDb, { force: true });
    rmSync(`${config.paths.stateDb}-wal`, { force: true });
    rmSync(`${config.paths.stateDb}-shm`, { force: true });
    // Archives (#594) belong to the state they were cut from.
    rmSync(config.paths.archiveDir, { recursive: true, force: true });
    return c.json({
      ok: true,
      cleared: [config.paths.vectorDir, config.paths.stateDb, config.paths.archiveDir],
    });
  });

  app.post("/api/reset/project", async (c) => {
    const body = await jsonBody(c);
    const path = typeof body["path"] === "string" ? body["path"].trim() : "";
    if (path === "") return c.json({ error: "path required" }, 400);

    const confined = confinedPath(config, path);

    // We're inside the daemon — use its open Runtime rather than building
    // a second one (which would race on SQLite + LanceDB handles). The
    // CLI `loctx purge` retains a file-deletion path for the no-daemon case.
    const rt = await getRuntime();
    const project = makeProject(confined);
    const busy = discardArchive(lifecycle, config, rt, project.id);
    if (busy !== null) return c.json({ error: busy }, 409);
    await rt.vectors.deleteProjectChunks(project.id);
    rt.state.deleteProject(project.id);
    // #616: reclaim the freed space about a minute after the last purge.
    rt.reclaim.request("purge");
    return c.json({
      ok: true,
      project: { id: project.id, name: project.name, root: project.root },
    });
  });

  app.post("/api/rebuild", async (c) => {
    // Body-less POST means "rebuild every active project" — keep that
    // trigger convention working for scripted callers.
    const body = await jsonBodyOrEmpty(c);
    const path = typeof body["path"] === "string" ? body["path"].trim() : "";
    const rt = await getRuntime();
    let projects: ReturnType<typeof rt.discovery.discoverProjects>;
    if (path !== "") {
      const confined = confinedPath(config, path);
      const resolved = rt.discovery.resolveProject(confined);
      // Fall back to a synthetic Project if discovery didn't find it
      // (orphaned, or never registered) — we still want to be able to
      // wipe its stored data on disk.
      projects = resolved !== null ? [resolved] : [makeProject(confined)];
    } else {
      // No path → rebuild every ACTIVE project. discoverProjects() also
      // returns inactive ones (anything under workspace_roots with a
      // marker) — a user who never opted those projects in shouldn't
      // pay the ~minutes-to-hours embedding cost on them. Active-only
      // matches the contract `loctx rebuild --all --force` documents
      // and aligns with /api/refresh, which the reconciler scopes to
      // active rows.
      const active = inventoryProjects(rt.discovery, rt.state).active;
      projects = active.map((a) => a.project);
    }

    // Claim a tracker slot per project before kicking work off. A second
    // /api/rebuild for the same project while one is running gets 409 —
    // wiping vectors twice would race the in-flight indexer's mergeInsert.
    // Also reject if the reconciler is currently walking this exact
    // project: deleteProjectChunks would race the reconciler's writes
    // on the same LanceDB table. Different projects in the same call
    // are fine (the reconciler is sequential).
    const reconcileStatus = rt.reconciler.status();
    const reconcilingProjectId = reconcileStatus.running ? reconcileStatus.currentProjectId : null;
    const accepted: Array<{ projectId: string; name: string }> = [];
    const rejected: Array<{ projectId: string; name: string; reason: string }> = [];
    for (const project of projects) {
      if (reconcilingProjectId === project.id) {
        rejected.push({
          projectId: project.id,
          name: project.name,
          reason:
            "reconciler is currently walking this project — wait for it to finish (visible on the bell + /projects)",
        });
        continue;
      }
      // An archived project is rebuilt from disk; its archive goes first
      // (#594 R17). Refused while an archive or restore runs.
      const busy = discardArchive(lifecycle, config, rt, project.id);
      if (busy !== null) {
        rejected.push({ projectId: project.id, name: project.name, reason: busy });
        continue;
      }
      const job = rebuildTracker.start(project.id, project.name);
      if (job === null) {
        rejected.push({
          projectId: project.id,
          name: project.name,
          reason: "rebuild already in progress for this project",
        });
        continue;
      }
      accepted.push({ projectId: project.id, name: project.name });
    }

    // Fire background work per accepted project. We deliberately don't
    // await — the endpoint's job is to enqueue, not to drive the
    // embedder to completion. Errors land on the tracker entry (visible
    // via /api/projects) and on stderr.
    for (const project of projects) {
      if (!accepted.some((a) => a.projectId === project.id)) continue;
      // Persist the rebuild intent BEFORE the destructive purge so a
      // daemon crash mid-operation leaves a recoverable marker. The
      // next `loctx start` reads this and resumes the rebuild with
      // priority over other projects' reconciles.
      rt.state.upsertProjectWithActive(project, true);
      rt.state.markProjectRebuildPending(project.id);
      void (async () => {
        try {
          await rt.vectors.deleteProjectChunks(project.id);
          // Keep the project row (with active=1 + rebuild_pending_at)
          // alive so a crash leaves us recoverable. Only the file /
          // chunk / symbol-ref rows get wiped.
          rt.state.purgeProjectContents(project.id);
          await rt.indexer.indexProject(project, {
            onProgress: ({ indexed, total }) => {
              rebuildTracker.recordProgress(project.id, indexed, total);
            },
          });
          // A rebuild does a full walk + write of every file in the
          // project, which is a strict superset of what the reconciler
          // does (prune-deleted + content-sha walk). Stamping
          // last_reconciled_at here keeps doctor + the projects page from
          // showing a stale "reconciled —" right after a clean rebuild.
          rt.state.markProjectReconciled(project.id);
          rt.state.clearProjectRebuildPending(project.id);
          rebuildTracker.finish(project.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          rebuildTracker.fail(project.id, message);
          console.error(`[rebuild] ${project.name} (${project.id}) failed: ${message}`);
        }
      })();
    }

    return c.json(
      {
        ok: true,
        accepted,
        ...(rejected.length > 0 ? { rejected } : {}),
      },
      accepted.length === 0 && rejected.length > 0 ? 409 : 202,
    );
  });

  app.post("/api/restart", async (c) => {
    const lock = readActiveDaemon(config.paths.dataDir);
    if (lock === null) return c.json({ error: "no active daemon" }, 409);
    // Caller must re-launch; we just stop. Doing the relaunch from inside
    // the dying process is a known footgun (orphan PIDs on signal races).
    setTimeout(() => {
      void stopActiveDaemon(config.paths.dataDir);
    }, 100);
    return c.json({
      ok: true,
      stopped: lock.pid,
      message: "daemon stopping; relaunch with `loctx start`",
    });
  });

  app.post("/api/stop", async (c) => {
    const lock = readActiveDaemon(config.paths.dataDir);
    if (lock === null) return c.json({ error: "no active daemon" }, 409);
    setTimeout(() => {
      void stopActiveDaemon(config.paths.dataDir);
    }, 100);
    return c.json({ ok: true, stopped: lock.pid });
  });
}
