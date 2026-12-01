/**
 * Lifecycle HTTP surface (#596): POST /api/projects/{sleep,wake,archive,
 * restore,pin}, GET /api/lifecycle, POST /api/lifecycle/plan. Drives the
 * real handlers against a fake runtime, a fake ProjectLifecycle and a
 * fake LifecycleScheduler.
 */

import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LifecycleError,
  type LifecycleErrorCode,
  type LifecyclePlan,
  type LifecycleScheduler,
  type LifecycleVerb,
  makeProject,
  type ProjectLifecycle,
  type ProjectRecord,
  type Runtime,
} from "@loctx/core";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { mountProjectLifecycle } from "../../../server/api/project-lifecycle.js";
import { registerErrorBoundary } from "../../../server/lib/http-errors.js";
import type { LifecycleAccepted, LifecyclePayload } from "../../../shared/contracts.js";
import { fakeConfig, fakeRuntime, postJson, recordingActivity } from "../helpers/harness.js";

let root: string;
let demoRoot: string;
let demoId: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "loctx-lc-routes-")));
  demoRoot = join(root, "demo");
  mkdirSync(demoRoot, { recursive: true });
  demoId = makeProject(demoRoot).id;
});

const RESULT = Object.freeze({
  projectId: "x",
  verb: "sleep" as const,
  from: "awake" as const,
  to: "sleeping" as const,
  reason: "user" as const,
  startedAt: "2026-11-28T10:00:00.000Z",
  finishedAt: "2026-11-28T10:00:01.000Z",
  reindexed: null,
  fallback: null,
  archiveBytes: null,
  warnings: [],
});

interface FakeLifecycle {
  readonly service: ProjectLifecycle;
  readonly calls: string[];
  /** Code the next preflight throws, per verb. */
  readonly refuse: Partial<Record<LifecycleVerb, LifecycleErrorCode>>;
}

function fakeLifecycle(events: string[] = []): FakeLifecycle {
  const calls = events;
  const refuse: FakeLifecycle["refuse"] = {};
  const run = (verb: LifecycleVerb) => async (id: string, opts: { reason: string }) => {
    calls.push(`${verb}:${id}:${opts.reason}`);
    return { ...RESULT, verb, projectId: id };
  };
  const service = {
    preflight: (id: string, verb: LifecycleVerb) => {
      calls.push(`preflight:${verb}:${id}`);
      const code = refuse[verb];
      if (code !== undefined) throw new LifecycleError(code, `refused ${verb}`);
    },
    sleep: run("sleep"),
    wake: run("wake"),
    archive: run("archive"),
    restore: run("restore"),
    setPinned: (id: string, pinned: boolean) => {
      calls.push(`pin:${id}:${pinned}`);
      if (refuse.sleep === "not_found") throw new LifecycleError("not_found", "no project");
    },
    inflight: () => [
      { projectId: "p-1", op: "archiving", reason: "user", startedAt: "2026-11-28T09:00:00.000Z" },
    ],
    lastResult: () => null,
    archiveInfo: () => null,
  } as unknown as ProjectLifecycle;
  return { service, calls, refuse };
}

const PLAN: LifecyclePlan = Object.freeze({
  computedAt: "2026-11-28T08:00:00.000Z",
  mode: "suggest",
  actions: [
    {
      verb: "sleep",
      projectId: "p-2" as ProjectRecord["id"],
      projectName: "old",
      reason: "idle",
      idleDays: 9,
      freesBytes: 0,
    },
  ],
  footprintBytes: 4096,
  budgetBytes: null,
  projectedBytes: 4096,
  overBudget: false,
});

function fakeScheduler(): { scheduler: LifecycleScheduler; ticks: unknown[] } {
  const ticks: unknown[] = [];
  const scheduler = {
    lastPlan: () => PLAN,
    tick: async (opts: unknown) => {
      ticks.push(opts);
      return { plan: PLAN };
    },
  } as unknown as LifecycleScheduler;
  return { scheduler, ticks };
}

function appFor(
  opts: { lifecycle?: ProjectLifecycle; scheduler?: LifecycleScheduler; runtime?: Runtime } = {},
): Hono {
  const app = new Hono();
  registerErrorBoundary(app);
  const runtime = opts.runtime ?? fakeRuntime();
  mountProjectLifecycle(
    app,
    fakeConfig({ workspaceRoots: [root] }),
    async () => runtime,
    opts.lifecycle,
    opts.scheduler,
  );
  return app;
}

const MUTATING = [
  ["/api/projects/sleep", {}],
  ["/api/projects/wake", {}],
  ["/api/projects/archive", {}],
  ["/api/projects/restore", {}],
  ["/api/projects/pin", { pinned: true }],
] as const;

describe("lifecycle routes: request validation", () => {
  it.each(MUTATING)(
    "%s: 400 without a path, 403 outside the roots, 503 without a service",
    async (route, extra) => {
      const withService = appFor({ lifecycle: fakeLifecycle().service });
      expect((await postJson(withService, route, { ...extra })).status).toBe(400);
      expect((await postJson(withService, route, { ...extra, path: "/etc" })).status).toBe(403);
      const bare = await postJson(appFor(), route, { ...extra, path: demoRoot });
      expect(bare.status).toBe(503);
      expect(bare.body).toMatchObject({ error: "unavailable" });
    },
  );

  it("pin requires a boolean pinned", async () => {
    const app = appFor({ lifecycle: fakeLifecycle().service });
    const res = await postJson(app, "/api/projects/pin", { path: demoRoot, pinned: "yes" });
    expect(res.status).toBe(400);
  });
});

describe("lifecycle routes: error mapping (R5)", () => {
  it.each([
    ["not_found", 404],
    ["not_activated", 409],
    ["wrong_state", 409],
    ["busy", 409],
    ["pinned", 409],
    ["insufficient_disk", 507],
  ] as const)("preflight %s → %i with { error, detail }, nothing started", async (code, status) => {
    for (const verb of ["sleep", "wake", "archive", "restore"] as const) {
      const fake = fakeLifecycle();
      fake.refuse[verb] = code;
      const res = await postJson(appFor({ lifecycle: fake.service }), `/api/projects/${verb}`, {
        path: demoRoot,
      });
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: code, detail: `refused ${verb}` });
      // Precondition failures reply before anything is accepted (R4).
      expect(fake.calls).toEqual([`preflight:${verb}:${demoId}`]);
    }
  });

  it("pin of an unknown project is a 404", async () => {
    const fake = fakeLifecycle();
    fake.refuse.sleep = "not_found";
    const res = await postJson(appFor({ lifecycle: fake.service }), "/api/projects/pin", {
      path: demoRoot,
      pinned: true,
    });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "not_found" });
  });
});

describe("lifecycle routes: accepted ops", () => {
  it.each(["wake", "archive", "restore"] as const)(
    "%s replies 202 and starts the op once",
    async (verb) => {
      const fake = fakeLifecycle();
      const before = new Date().toISOString();
      const res = await postJson(appFor({ lifecycle: fake.service }), `/api/projects/${verb}`, {
        path: demoRoot,
      });
      expect(res.status).toBe(202);
      const body = res.body as LifecycleAccepted;
      expect(body).toMatchObject({ accepted: true, verb, project: { id: demoId, root: demoRoot } });
      expect(body.acceptedAt >= before).toBe(true);
      expect(fake.calls).toEqual([`preflight:${verb}:${demoId}`, `${verb}:${demoId}:user`]);
    },
  );

  it("wake on an archived project is a restore and says so", async () => {
    const fake = fakeLifecycle();
    const runtime = fakeRuntime({
      state: {
        getProjectRecord: () => ({ lifecycle: "archived" }) as unknown as ProjectRecord,
      },
    });
    const res = await postJson(appFor({ lifecycle: fake.service, runtime }), "/api/projects/wake", {
      path: demoRoot,
    });
    expect(res.status).toBe(202);
    expect((res.body as LifecycleAccepted).verb).toBe("restore");
    expect(fake.calls).toEqual([`preflight:restore:${demoId}`, `restore:${demoId}:user`]);
  });

  it("sleep and pin reply 200 with their outcome", async () => {
    const fake = fakeLifecycle();
    const app = appFor({ lifecycle: fake.service });
    const slept = await postJson(app, "/api/projects/sleep", { path: demoRoot });
    expect(slept.status).toBe(200);
    expect(slept.body).toMatchObject({
      ok: true,
      project: { id: demoId },
      result: { ok: true, verb: "sleep", from: "awake", to: "sleeping" },
    });
    const pinned = await postJson(app, "/api/projects/pin", { path: demoRoot, pinned: false });
    expect(pinned.status).toBe(200);
    expect(pinned.body).toMatchObject({ ok: true, pinned: false, project: { id: demoId } });
    expect(fake.calls).toContain(`pin:${demoId}:false`);
  });
});

describe("lifecycle routes: activity", () => {
  it("every transition touches with source user, after the op has started", async () => {
    const order: string[] = [];
    const { activity, touches } = recordingActivity();
    const fake = fakeLifecycle(order);
    const runtime = fakeRuntime({
      activity: {
        touch: (id, source) => {
          order.push(`touch:${source}`);
          activity.touch(id, source);
        },
      },
    });
    const app = appFor({ lifecycle: fake.service, runtime });
    for (const verb of ["sleep", "wake", "archive", "restore"] as const) {
      order.length = 0;
      expect(
        (await postJson(app, `/api/projects/${verb}`, { path: demoRoot })).status,
      ).toBeLessThan(300);
      // Started first, so the touch's wake-on-use sees the op in flight.
      expect(order).toEqual([
        `preflight:${verb}:${demoId}`,
        `${verb}:${demoId}:user`,
        "touch:user",
      ]);
    }
    expect(touches).toHaveLength(4);
    expect(new Set(touches.map((t) => `${t.projectId}:${t.source}`))).toEqual(
      new Set([`${demoId}:user`]),
    );
  });

  it("pin records use without the wake listeners", async () => {
    const stamped: string[] = [];
    const { activity, touches } = recordingActivity();
    const runtime = fakeRuntime({
      activity,
      state: {
        touchProject: (id: string) => {
          stamped.push(id);
          return true;
        },
      } as Partial<Runtime["state"]>,
    });
    const app = appFor({ lifecycle: fakeLifecycle().service, runtime });
    expect(
      (await postJson(app, "/api/projects/pin", { path: demoRoot, pinned: true })).status,
    ).toBe(200);
    expect(stamped).toEqual([demoId]);
    expect(touches).toEqual([]);
  });
});

describe("GET /api/lifecycle and POST /api/lifecycle/plan", () => {
  it("returns policy, plan and in-flight ops", async () => {
    const { scheduler } = fakeScheduler();
    const res = await appFor({ lifecycle: fakeLifecycle().service, scheduler }).request(
      "/api/lifecycle",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as LifecyclePayload;
    expect(body.policy).toEqual({
      mode: "suggest",
      sleepAfterDays: 7,
      archiveAfterDays: 30,
      diskBudgetMb: 0,
      footprintBytes: 4096,
      budgetBytes: null,
      overBudget: false,
      planComputedAt: PLAN.computedAt,
    });
    expect(body.plan?.actions).toEqual([
      {
        verb: "sleep",
        projectId: "p-2",
        projectName: "old",
        reason: "idle",
        idleDays: 9,
        freesBytes: 0,
      },
    ]);
    expect(body.inflight).toEqual([
      { projectId: "p-1", op: "archiving", startedAt: "2026-11-28T09:00:00.000Z" },
    ]);
  });

  it("plan previews through tick({ execute: false })", async () => {
    const { scheduler, ticks } = fakeScheduler();
    const res = await postJson(appFor({ scheduler }), "/api/lifecycle/plan", {});
    expect(res.status).toBe(200);
    expect(ticks).toEqual([{ execute: false }]);
    expect((res.body as { plan: { computedAt: string } }).plan.computedAt).toBe(PLAN.computedAt);
  });

  it("plan without a scheduler is 503", async () => {
    expect((await postJson(appFor(), "/api/lifecycle/plan", {})).status).toBe(503);
  });
});
