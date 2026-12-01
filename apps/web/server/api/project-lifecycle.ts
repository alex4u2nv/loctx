/**
 * Lifecycle HTTP surface (#596): sleep, wake, archive, restore and pin
 * a project, read the policy and plan, and preview a plan.
 *
 * Every mutating route takes `{ path }`, confines it to workspace_roots
 * and derives the project id the way `/api/projects/activate` does.
 * Wake, archive and restore can take minutes, so they validate their
 * preconditions synchronously (`ProjectLifecycle.preflight`), start the
 * op detached and reply 202; the outcome lands in `lastResult`, which
 * `/api/projects` rows carry. Sleep and pin are quick and reply 200.
 */

import {
  type Config,
  isDirectory,
  LifecycleError,
  type LifecycleErrorCode,
  type LifecycleScheduler,
  type LifecycleVerb,
  makeProject,
  missingOutlookOf,
  type Project,
  type ProjectLifecycle,
  type ProjectRecord,
  type Runtime,
} from "@loctx/core";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type {
  CleanupMissingRow,
  CleanupPayload,
  CleanupSuggestion,
  LifecycleAccepted,
  LifecycleBulkItem,
  LifecycleBulkResponse,
  LifecycleOpView,
  LifecyclePayload,
} from "../../shared/contracts.js";
import { confinedPath } from "../lib/confined-path.js";
import { BadRequestError, ForbiddenError, jsonBody } from "../lib/http-errors.js";
import { archiveSizeBytes, attributeIndexBytes, indexSizeBytes } from "../lib/index-size.js";
import {
  lifecycleSummary,
  makePlanRefresher,
  suggestionApplies,
  toPlanView,
  toResultView,
} from "../lib/lifecycle-views.js";

/** R5: lifecycle error code → HTTP status. */
const STATUS_OF: Readonly<Record<LifecycleErrorCode, ContentfulStatusCode>> = Object.freeze({
  not_found: 404,
  not_activated: 409,
  wrong_state: 409,
  busy: 409,
  pinned: 409,
  insufficient_disk: 507,
  unavailable: 503,
});

/** `{ error: <code>, detail: <message> }` with the R5 status; anything else rethrows to the boundary. */
export function lifecycleErrorResponse(c: Context, err: unknown): Response {
  if (!(err instanceof LifecycleError)) throw err;
  return c.json({ error: err.code, detail: err.message }, STATUS_OF[err.code]);
}

function unavailable(c: Context): Response {
  return c.json(
    { error: "unavailable", detail: "this server has no lifecycle service (is it the daemon?)" },
    503,
  );
}

function projectView(p: Project): { id: string; name: string; root: string } {
  return { id: p.id, name: p.name, root: p.root };
}

function logDetached(verb: LifecycleVerb | "purge", project: Project): (err: unknown) => void {
  return (err) =>
    console.error(
      `[loctx lifecycle] ${verb} of ${project.name} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
}

/** #616: recorded projects whose root is not an existing directory, by root. */
function missingRecords(rt: Runtime): ProjectRecord[] {
  return rt.state.listProjects().filter((r) => !isDirectory(r.root));
}

/**
 * #616: bytes a project holds: its share of the live index, plus its
 * archive file once archived. One measurement per call of the factory.
 */
function projectBytes(rt: Runtime): (rec: ProjectRecord) => number {
  const shares = attributeIndexBytes(indexSizeBytes(rt.config), rt.state.chunkCountsByProject());
  return (rec) => (shares.get(rec.id) ?? 0) + (rec.archiveBytes ?? 0);
}

export function mountProjectLifecycle(
  app: Hono,
  config: Config,
  getRuntime: () => Promise<Runtime>,
  lifecycle: ProjectLifecycle | undefined,
  scheduler: LifecycleScheduler | undefined,
): void {
  const plans = makePlanRefresher(scheduler, config);

  /** Body → confined project; 400 without a path, 403 outside the roots. */
  const target = async (
    c: Context,
  ): Promise<{ project: Project; body: Record<string, unknown> }> => {
    const body = await jsonBody(c);
    const path = typeof body["path"] === "string" ? body["path"].trim() : "";
    if (path === "") throw new BadRequestError("path required");
    return { project: makeProject(confinedPath(config, path)), body };
  };

  app.post("/api/projects/sleep", async (c) => {
    const { project } = await target(c);
    if (lifecycle === undefined) return unavailable(c);
    const rt = await getRuntime();
    try {
      lifecycle.preflight(project.id, "sleep");
      // Start before the touch: the touch's wake-on-use then sees the op
      // in flight and leaves the project alone.
      const pending = lifecycle.sleep(project.id, { reason: "user" });
      rt.activity.touch(project.id, "user");
      const result = await pending;
      plans.now();
      return c.json({ ok: true, project: projectView(project), result: toResultView(result) });
    } catch (err) {
      return lifecycleErrorResponse(c, err);
    }
  });

  /** wake / archive / restore: preflight, start detached, 202 (R4). */
  type LongVerb = LifecycleAccepted["verb"];
  const accept = (path: string, verbOf: (project: Project, rt: Runtime) => LongVerb): void => {
    app.post(path, async (c) => {
      const { project } = await target(c);
      if (lifecycle === undefined) return unavailable(c);
      const rt = await getRuntime();
      // A wake of an archived project is a restore (#594 R16); saying so
      // tells the caller which result to wait for.
      const verb = verbOf(project, rt);
      try {
        lifecycle.preflight(project.id, verb);
      } catch (err) {
        return lifecycleErrorResponse(c, err);
      }
      const acceptedAt = new Date().toISOString();
      const run =
        verb === "wake"
          ? lifecycle.wake(project.id, { reason: "user" })
          : verb === "archive"
            ? lifecycle.archive(project.id, { reason: "user" })
            : lifecycle.restore(project.id, { reason: "user" });
      void run.then(() => plans.now(), logDetached(verb, project));
      rt.activity.touch(project.id, "user");
      const accepted: LifecycleAccepted = {
        accepted: true,
        project: projectView(project),
        verb,
        acceptedAt,
      };
      return c.json(accepted, 202);
    });
  };
  accept("/api/projects/wake", (project, rt) =>
    rt.state.getProjectRecord(project.id)?.lifecycle === "archived" ? "restore" : "wake",
  );
  accept("/api/projects/archive", () => "archive");
  accept("/api/projects/restore", () => "restore");

  app.post("/api/projects/pin", async (c) => {
    const { project, body } = await target(c);
    const pinned = body["pinned"];
    if (typeof pinned !== "boolean") throw new BadRequestError("pinned must be a boolean");
    if (lifecycle === undefined) return unavailable(c);
    const rt = await getRuntime();
    try {
      lifecycle.setPinned(project.id, pinned);
    } catch (err) {
      return lifecycleErrorResponse(c, err);
    }
    // Recorded as use without the touch listeners: pinning a sleeping
    // project must not wake it.
    rt.state.touchProject(project.id, new Date());
    plans.now();
    return c.json({ ok: true, project: projectView(project), pinned });
  });

  /**
   * #616: archive or purge several projects in one request: explicit
   * `paths`, or `missing: true` for every recorded project whose folder
   * is gone (archive: only those with live data). Each project is
   * checked on its own; pinned ones are skipped and named. Accepted ops
   * start detached and queue on the archive/restore mutex; there is no
   * per-request cap. 202 with one result per project.
   */
  app.post("/api/projects/bulk", async (c) => {
    const body = await jsonBody(c);
    const verb = body["verb"];
    if (verb !== "archive" && verb !== "purge") {
      throw new BadRequestError("verb must be archive or purge");
    }
    const missingAll = body["missing"] === true;
    const rawPaths = body["paths"];
    if (!missingAll && (!Array.isArray(rawPaths) || rawPaths.some((p) => typeof p !== "string"))) {
      throw new BadRequestError("paths must be an array of strings, or pass missing: true");
    }
    if (lifecycle === undefined) return unavailable(c);
    const rt = await getRuntime();
    const bytesOf = projectBytes(rt);
    const fileStats = rt.state.fileStatsByProject();
    const hasFiles = (r: ProjectRecord): boolean => (fileStats.get(r.id)?.files ?? 0) > 0;
    const roots: string[] = missingAll
      ? missingRecords(rt)
          .filter((r) => verb === "purge" || (r.lifecycle !== "archived" && hasFiles(r)))
          .map((r) => r.root)
      : (rawPaths as string[]).map((p) => p.trim()).filter((p) => p !== "");
    const acceptedAt = new Date().toISOString();
    const results: LifecycleBulkItem[] = roots.map((raw): LifecycleBulkItem => {
      const refuse = (
        error: string,
        detail: string,
        rec: ProjectRecord | null = null,
      ): LifecycleBulkItem => ({
        root: rec?.root ?? raw,
        id: rec?.id ?? null,
        name: rec?.name ?? null,
        accepted: false,
        error,
        detail,
        bytes: rec !== null ? bytesOf(rec) : 0,
      });
      let project: Project;
      try {
        project = makeProject(confinedPath(config, raw));
      } catch (err) {
        if (err instanceof ForbiddenError) return refuse("forbidden", err.message);
        throw err;
      }
      const rec = rt.state.getProjectRecord(project.id);
      if (rec === null) return refuse("not_found", `no project recorded at ${project.root}`);
      if (rec.pinned) return refuse("pinned", `${rec.name} is pinned; unpin it first`, rec);
      try {
        if (verb === "archive") {
          lifecycle.preflight(rec.id, "archive");
          void lifecycle
            .archive(rec.id, { reason: "user" })
            .then(() => plans.now(), logDetached("archive", project));
        } else {
          lifecycle.preflightPurge(rec.id);
          void lifecycle
            .purge(rec.id, { reason: "user" })
            .then(() => plans.now(), logDetached("purge", project));
        }
      } catch (err) {
        if (!(err instanceof LifecycleError)) throw err;
        return refuse(err.code, err.message, rec);
      }
      return {
        root: rec.root,
        id: rec.id,
        name: rec.name,
        accepted: true,
        error: null,
        detail: null,
        bytes: bytesOf(rec),
      };
    });
    const payload: LifecycleBulkResponse = { verb, acceptedAt, results };
    return c.json(payload, 202);
  });

  /** #616: everything the dashboard and /projects cleanup panel render. */
  app.get("/api/lifecycle/cleanup", async (c) => {
    plans.ifMissing();
    const rt = await getRuntime();
    const policy = config.lifecycle;
    const now = new Date();
    const bytesOf = projectBytes(rt);
    const fileStats = rt.state.fileStatsByProject();
    const inflight = new Map<string, LifecycleOpView>(
      (lifecycle?.inflight() ?? []).map((i) => [i.projectId, i.op]),
    );
    const missing: CleanupMissingRow[] = missingRecords(rt).map((rec) => {
      const outlook = missingOutlookOf(
        {
          missing: true,
          missingSince: rec.missingSince,
          pinned: rec.pinned,
          lifecycle: rec.lifecycle,
          hasData: (fileStats.get(rec.id)?.files ?? 0) > 0,
        },
        policy,
        now,
      );
      const last = lifecycle?.lastResult(rec.id) ?? null;
      return {
        id: rec.id,
        name: rec.name,
        root: rec.root,
        state: rec.lifecycle,
        op: inflight.get(rec.id) ?? rec.lifecycleOp,
        pinned: rec.pinned,
        bytes: bytesOf(rec),
        missingSince: rec.missingSince,
        outlook,
        lastError:
          lifecycle?.lastPurgeError(rec.id) ??
          (last !== null && "error" in last ? last.error : null),
      };
    });
    const missingIds = new Set(missing.map((m) => m.id));
    const plan = scheduler?.lastPlan() ?? null;
    const records = new Map(rt.state.listProjects().map((r) => [r.id as string, r]));
    const suggestions: CleanupSuggestion[] = (plan?.actions ?? []).flatMap((a) => {
      const rec = records.get(a.projectId);
      if (rec === undefined || a.automatic || missingIds.has(rec.id)) return [];
      if (inflight.has(rec.id) || rec.lifecycleOp !== null || !suggestionApplies(a.verb, rec)) {
        return [];
      }
      return [
        {
          verb: a.verb,
          reason: a.reason,
          idleDays: a.idleDays,
          freesBytes: a.freesBytes,
          project: { id: rec.id, name: rec.name, root: rec.root },
        },
      ];
    });
    const summary = lifecycleSummary(config, plan);
    const m = rt.maintenanceStatus();
    const payload: CleanupPayload = {
      policy: {
        mode: policy.mode,
        missingFolder: policy.missingFolder,
        missingGraceMinutes: policy.missingGraceMinutes,
        missingPurgeAfterDays: policy.missingPurgeAfterDays,
      },
      missing,
      suggestions: policy.mode === "suggest" ? suggestions : [],
      indexBytes: indexSizeBytes(config),
      archiveBytes: archiveSizeBytes(config),
      reclaimableBytes: missing
        .filter((r) => r.state !== "archived")
        .reduce((sum, r) => sum + r.bytes, 0),
      footprintBytes: summary.footprintBytes,
      budgetBytes: summary.budgetBytes,
      overBudget: summary.overBudget,
      maintenance: {
        running: m.running,
        lastRunAt: m.lastRunAt,
        lastFreedBytes: m.lastFreedBytes,
        reclaimDueAt: m.reclaimDueAt,
      },
    };
    return c.json(payload);
  });

  app.get("/api/lifecycle", (c) => {
    plans.ifMissing();
    const plan = scheduler?.lastPlan() ?? null;
    const payload: LifecyclePayload = {
      policy: lifecycleSummary(config, plan),
      plan: toPlanView(plan),
      inflight: (lifecycle?.inflight() ?? []).map((i) => ({
        projectId: i.projectId,
        op: i.op,
        startedAt: i.startedAt,
      })),
    };
    return c.json(payload);
  });

  app.post("/api/lifecycle/plan", async (c) => {
    if (scheduler === undefined) return unavailable(c);
    const report = await scheduler.tick({ execute: false });
    return c.json({ plan: toPlanView(report.plan) });
  });
}
