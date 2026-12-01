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
  LifecycleError,
  type LifecycleErrorCode,
  type LifecycleScheduler,
  type LifecycleVerb,
  makeProject,
  type Project,
  type ProjectLifecycle,
  type Runtime,
} from "@loctx/core";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { LifecycleAccepted, LifecyclePayload } from "../../shared/contracts.js";
import { confinedPath } from "../lib/confined-path.js";
import { BadRequestError, jsonBody } from "../lib/http-errors.js";
import {
  lifecycleSummary,
  makePlanRefresher,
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

function logDetached(verb: LifecycleVerb, project: Project): (err: unknown) => void {
  return (err) =>
    console.error(
      `[loctx lifecycle] ${verb} of ${project.name} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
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
