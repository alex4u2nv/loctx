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
import type {
  CleanupPayload,
  LifecycleAccepted,
  LifecycleBulkResponse,
  LifecyclePayload,
} from "../../../shared/contracts.js";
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
      missingFolder: "archive",
      missingGraceMinutes: 60,
      missingPurgeAfterDays: 30,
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

// ---- #616: bulk archive / purge and the cleanup panel -------------------

describe("POST /api/projects/bulk and GET /api/lifecycle/cleanup (#616)", () => {
  /** Three recorded projects whose folders are gone (one pinned, one archived) plus a present one. */
  function world() {
    const rec = (name: string, over: Partial<ProjectRecord> = {}): ProjectRecord => {
      const p = makeProject(join(root, name));
      return {
        ...p,
        lastIndexedAt: null,
        lastReconciledAt: null,
        active: true,
        lifecycle: "awake",
        lifecycleChangedAt: null,
        pinned: false,
        lastActivityAt: null,
        lifecycleOp: null,
        archiveBytes: null,
        rebuildPendingAt: null,
        missingSince: "2026-11-28T09:00:00.000Z",
        archiveReason: null,
        ...over,
      } as ProjectRecord;
    };
    const records = [
      rec("gone-a"),
      rec("gone-b"),
      rec("gone-pinned", { pinned: true }),
      rec("gone-archived", {
        lifecycle: "archived",
        archiveBytes: 500,
        archiveReason: "folder-missing",
      }),
      { ...rec("demo"), root: demoRoot, id: demoId, missingSince: null } as ProjectRecord,
    ];
    const byId = new Map(records.map((r) => [r.id as string, r]));
    const chunks = new Map(
      records.map((r, i) => [r.id, r.lifecycle === "archived" ? 0 : 10 * (i + 1)]),
    );
    const runtime = fakeRuntime({
      state: {
        listProjects: () => records,
        getProjectRecord: (id: string) => byId.get(id) ?? null,
        chunkCountsByProject: () => chunks,
        fileStatsByProject: () =>
          new Map(records.map((r) => [r.id, { files: 3, errors: 0, lastIndexed: null }])),
      } as never,
    });
    return { records, runtime, ids: Object.fromEntries(records.map((r) => [r.name, r.id])) };
  }

  function bulkLifecycle() {
    const calls: string[] = [];
    const busy = new Set<string>();
    const service = {
      ...fakeLifecycle(calls).service,
      preflight: (id: string, verb: LifecycleVerb) => {
        calls.push(`preflight:${verb}:${id}`);
        if (busy.has(id)) throw new LifecycleError("busy", "archiving already in flight");
      },
      archive: async (id: string, opts: { reason: string }) => {
        calls.push(`archive:${id}:${opts.reason}`);
        return { ...RESULT, verb: "archive", projectId: id };
      },
      preflightPurge: (id: string) => {
        if (busy.has(id)) throw new LifecycleError("busy", "purge already in flight");
      },
      purge: async (id: string, opts: { reason: string }) => {
        calls.push(`purge:${id}:${opts.reason}`);
        return { projectId: id, projectName: "x", files: 0, chunks: 0, archiveBytes: null };
      },
      lastPurgeError: () => null,
      inflight: () => [],
    } as unknown as ProjectLifecycle;
    return { service, calls, busy };
  }

  it("archive by paths: accepted, pinned skipped and named, unknown and forbidden refused", async () => {
    const { runtime, records, ids } = world();
    const { service, calls } = bulkLifecycle();
    const app = appFor({ lifecycle: service, runtime });
    const paths = [
      records[0]?.root,
      records[2]?.root,
      join(root, "never-recorded"),
      "/etc/passwd-outside-roots",
    ];
    const res = await postJson(app, "/api/projects/bulk", { verb: "archive", paths });
    expect(res.status).toBe(202);
    const body = res.body as LifecycleBulkResponse;
    expect(body.verb).toBe("archive");
    expect(body.results.map((r) => [r.name, r.accepted, r.error])).toEqual([
      ["gone-a", true, null],
      ["gone-pinned", false, "pinned"],
      [null, false, "not_found"],
      [null, false, "forbidden"],
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.startsWith("archive:"))).toEqual([
      `archive:${ids["gone-a"]}:user`,
    ]);
  });

  it("missing: true picks every missing folder (archive: live ones only; purge: all) and reports busy", async () => {
    const { runtime, ids } = world();
    const { service, calls, busy } = bulkLifecycle();
    busy.add(ids["gone-b"] as string);
    const app = appFor({ lifecycle: service, runtime });

    const archived = (await postJson(app, "/api/projects/bulk", { verb: "archive", missing: true }))
      .body as LifecycleBulkResponse;
    expect(archived.results.map((r) => [r.name, r.accepted, r.error])).toEqual([
      ["gone-a", true, null],
      ["gone-b", false, "busy"],
      ["gone-pinned", false, "pinned"],
    ]);

    const purged = (await postJson(app, "/api/projects/bulk", { verb: "purge", missing: true }))
      .body as LifecycleBulkResponse;
    expect(purged.results.map((r) => [r.name, r.accepted, r.error])).toEqual([
      ["gone-a", true, null],
      ["gone-b", false, "busy"],
      ["gone-pinned", false, "pinned"],
      ["gone-archived", true, null],
    ]);
    // The archived project's archive counts toward the bytes a purge frees.
    expect(purged.results[3]?.bytes).toBe(500);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.startsWith("purge:")).sort()).toEqual(
      [`purge:${ids["gone-a"]}:user`, `purge:${ids["gone-archived"]}:user`].sort(),
    );
  });

  it("rejects a bad verb or body; 503 without a lifecycle service", async () => {
    const { runtime } = world();
    const app = appFor({ lifecycle: bulkLifecycle().service, runtime });
    expect(
      (await postJson(app, "/api/projects/bulk", { verb: "sleep", missing: true })).status,
    ).toBe(400);
    expect((await postJson(app, "/api/projects/bulk", { verb: "archive" })).status).toBe(400);
    expect(
      (
        await postJson(appFor({ runtime }), "/api/projects/bulk", {
          verb: "archive",
          missing: true,
        })
      ).status,
    ).toBe(503);
  });

  it("cleanup lists missing folders with their outlook and bytes; present projects are not listed", async () => {
    const { runtime } = world();
    const app = appFor({ lifecycle: bulkLifecycle().service, runtime });
    const res = await app.request("/api/lifecycle/cleanup");
    expect(res.status).toBe(200);
    const body = (await res.json()) as CleanupPayload;
    expect(body.policy).toEqual({
      mode: "suggest",
      missingFolder: "archive",
      missingGraceMinutes: 60,
      missingPurgeAfterDays: 30,
    });
    expect(body.missing.map((m) => [m.name, m.state, m.outlook?.verb ?? null])).toEqual([
      ["gone-a", "awake", "archive"],
      ["gone-b", "awake", "archive"],
      ["gone-pinned", "awake", null],
      ["gone-archived", "archived", "purge"],
    ]);
    expect(body.missing.find((m) => m.name === "gone-a")?.outlook?.at).toBe(
      "2026-11-28T10:00:00.000Z",
    );
    expect(body.missing.find((m) => m.name === "gone-archived")?.bytes).toBe(500);
    expect(body.reclaimableBytes).toBe(
      body.missing.filter((m) => m.state !== "archived").reduce((s, m) => s + m.bytes, 0),
    );
    expect(body.maintenance.reclaimDueAt).toBeNull();
  });
});
