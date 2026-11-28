/**
 * /api/projects/activate + /api/projects/deactivate — the audit
 * (2026-08-06, "Tests") flagged the activation lifecycle (concurrency
 * guard, background index kickoff, abort plumbing) as untested. Runs
 * without a watcher registry — watcher attach/detach has its own
 * service-level tests; here we drive the route contract.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActivitySource,
  buildRuntime,
  type LifecycleScheduler,
  makeProject,
  type ProjectId,
  type ProjectLifecycle,
  type Runtime,
  WatcherRegistry,
} from "@loctx/core";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestConfig } from "../../../../../packages/core/tests/helpers/config.js";
import { mountDuplicates } from "../../../server/api/duplicates.js";
import { mountHealth } from "../../../server/api/health.js";
import { mountProjects } from "../../../server/api/projects.js";
import { mountQuality } from "../../../server/api/quality.js";
import { registerErrorBoundary } from "../../../server/lib/http-errors.js";
import { createRebuildTracker, type RebuildTracker } from "../../../server/lib/rebuild-tracker.js";
import type { ProjectsPayload } from "../../../shared/contracts.js";
import { fakeConfig, fakeRuntime, postJson, recordingActivity } from "../helpers/harness.js";

let root: string;
let demoRoot: string;
let demoId: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "loctx-lifecycle-")));
  demoRoot = join(root, "demo");
  mkdirSync(demoRoot, { recursive: true });
  demoId = makeProject(demoRoot).id;
});

function lifecycleApp(
  parts: Parameters<typeof fakeRuntime>[0] = {},
  options: {
    tracker?: RebuildTracker;
    getRuntime?: () => Promise<Runtime>;
    lifecycle?: ProjectLifecycle;
  } = {},
): { app: Hono; tracker: RebuildTracker } {
  const tracker = options.tracker ?? createRebuildTracker();
  const runtime = fakeRuntime(parts);
  const app = new Hono();
  registerErrorBoundary(app);
  mountProjects(
    app,
    fakeConfig({ workspaceRoots: [root] }),
    undefined,
    options.getRuntime ?? (async () => runtime),
    tracker,
    options.lifecycle,
  );
  return { app, tracker };
}

describe("POST /api/projects/activate", () => {
  it("400s without a path and 403s outside workspace_roots", async () => {
    const { app } = lifecycleApp();
    expect((await postJson(app, "/api/projects/activate", {})).status).toBe(400);
    expect((await postJson(app, "/api/projects/activate", { path: "/etc" })).status).toBe(403);
  });

  it("persists the active row and queues the initial index pass", async () => {
    const upserts: Array<{ id: string; active: boolean }> = [];
    const { app, tracker } = lifecycleApp({
      state: {
        upsertProjectWithActive: (p: { id: string }, active: boolean) => {
          upserts.push({ id: p.id, active });
        },
      } as Partial<Runtime["state"]>,
    });

    const { status, body } = await postJson(app, "/api/projects/activate", { path: demoRoot });
    expect(status).toBe(200);
    const b = body as { ok: boolean; queuedForIndex: boolean; project: { id: string } };
    expect(b.ok).toBe(true);
    expect(b.queuedForIndex).toBe(true);
    expect(b.project.id).toBe(demoId);
    expect(upserts).toEqual([{ id: demoId, active: true }]);

    // The initial index runs detached but registers with the tracker so
    // the UI's five rebuild surfaces show it (#309-#320); it must settle.
    await vi.waitFor(() => {
      expect(tracker.snapshot().get(demoId)?.status).toBe("done");
    });
  });

  it("409s a concurrent activate for the same project (#191)", async () => {
    // Gate getRuntime so the first request parks mid-handler while
    // holding the `activating` guard; the second must bounce.
    let release: (rt: Runtime) => void = () => undefined;
    const gated = new Promise<Runtime>((resolve) => {
      release = resolve;
    });
    const { app } = lifecycleApp({}, { getRuntime: () => gated });

    const first = postJson(app, "/api/projects/activate", { path: demoRoot });
    // Give the first request a tick to enter the handler and take the guard.
    await new Promise((r) => setTimeout(r, 10));
    const second = await postJson(app, "/api/projects/activate", { path: demoRoot });
    expect(second.status).toBe(409);
    expect((second.body as { error: string }).error).toContain("already in progress");

    release(fakeRuntime());
    expect((await first).status).toBe(200);
  });
});

describe("POST /api/projects/activate activity (#592)", () => {
  it("touches the activated project with source user, after the upsert", async () => {
    const order: string[] = [];
    const { activity, touches } = recordingActivity();
    const { app } = lifecycleApp({
      state: {
        upsertProjectWithActive: () => {
          order.push("upsert");
        },
      } as Partial<Runtime["state"]>,
      activity: {
        touch: (id: ProjectId, source: ActivitySource) => {
          order.push("touch");
          activity.touch(id, source);
        },
      },
    });
    expect((await postJson(app, "/api/projects/activate", { path: demoRoot })).status).toBe(200);
    expect(touches).toEqual([{ projectId: demoId, source: "user" }]);
    expect(order).toEqual(["upsert", "touch"]);
  });
});

describe("POST /api/projects/activate on a sleeping project (#593)", () => {
  function sleepingParts(indexed: string[], lifecycleWrites: string[]) {
    return {
      state: {
        getProjectRecord: () => ({ lifecycle: "sleeping" }),
        setProjectLifecycle: (_id: string, lifecycle: string) => {
          lifecycleWrites.push(lifecycle);
          return true;
        },
      } as unknown as Partial<Runtime["state"]>,
      indexer: {
        indexProject: (async (p: { id: string; name: string; root: string }) => {
          indexed.push(p.id);
          return {
            project: p,
            indexed: 0,
            skipped: 0,
            failed: 0,
            elapsedSeconds: 0,
            failures: [],
            total: 0,
          };
        }) as unknown as Runtime["indexer"]["indexProject"],
      },
    };
  }

  it("wakes through the lifecycle with reason user and starts no second index pass", async () => {
    const indexed: string[] = [];
    const writes: string[] = [];
    const wakes: Array<{ id: string; reason: string }> = [];
    const lifecycle = {
      wake: async (id: string, opts: { reason: string }) => {
        wakes.push({ id, reason: opts.reason });
        return {};
      },
    } as unknown as ProjectLifecycle;
    const { app, tracker } = lifecycleApp(sleepingParts(indexed, writes), { lifecycle });

    const { status, body } = await postJson(app, "/api/projects/activate", { path: demoRoot });
    expect(status).toBe(200);
    expect((body as { ok: boolean }).ok).toBe(true);
    expect(wakes).toEqual([{ id: demoId, reason: "user" }]);
    expect(indexed).toEqual([]);
    expect(writes).toEqual([]); // the wake owns the state flip
    expect(tracker.snapshot().get(demoId)).toBeUndefined();
  });

  it("without a lifecycle service, sets the row awake and activates as before", async () => {
    const indexed: string[] = [];
    const writes: string[] = [];
    const { app } = lifecycleApp(sleepingParts(indexed, writes));
    expect((await postJson(app, "/api/projects/activate", { path: demoRoot })).status).toBe(200);
    expect(writes).toEqual(["awake"]);
    await vi.waitFor(() => expect(indexed).toEqual([demoId]));
  });
});

describe("POST /api/projects/deactivate", () => {
  it("400s without a path, 404s an unknown project, 200s a known one", async () => {
    const flips: Array<{ id: string; active: boolean }> = [];
    let known = false;
    const { app } = lifecycleApp({
      state: {
        setProjectActive: (id: string, active: boolean) => {
          flips.push({ id, active });
          return known;
        },
      } as Partial<Runtime["state"]>,
    });

    expect((await postJson(app, "/api/projects/deactivate", {})).status).toBe(400);

    expect((await postJson(app, "/api/projects/deactivate", { path: demoRoot })).status).toBe(404);

    known = true;
    const { status, body } = await postJson(app, "/api/projects/deactivate", { path: demoRoot });
    expect(status).toBe(200);
    expect((body as { project: { id: string } }).project.id).toBe(demoId);
    expect(flips).toEqual([
      { id: demoId, active: false },
      { id: demoId, active: false },
    ]);
  });

  it("aborts the in-flight initial index from a prior activate (#217)", async () => {
    let sawAbort = false;
    const { app } = lifecycleApp({
      indexer: {
        indexProject: (async (
          p: { id: string; name: string; root: string },
          opts?: { signal?: AbortSignal },
        ) => {
          // Park until deactivate trips the signal.
          await new Promise<void>((resolve) => {
            opts?.signal?.addEventListener("abort", () => {
              sawAbort = true;
              resolve();
            });
          });
          return {
            project: p,
            indexed: 0,
            skipped: 0,
            failed: 0,
            elapsedSeconds: 0,
            failures: [],
            total: 0,
          };
        }) as unknown as Runtime["indexer"]["indexProject"],
      },
    });

    expect((await postJson(app, "/api/projects/activate", { path: demoRoot })).status).toBe(200);
    expect((await postJson(app, "/api/projects/deactivate", { path: demoRoot })).status).toBe(200);
    await vi.waitFor(() => {
      expect(sawAbort).toBe(true);
    });
  });
});

/**
 * #592 against a real runtime (fake embeddings) and a real state DB: the
 * lifecycle object on every projects row, admin page reads that never
 * touch, and the watcher attached by activate touching on an accepted
 * event. New rows start with last_activity_at NULL, so a stray touch
 * shows up as a non-null value.
 */
describe("project lifecycle surfaces on a real runtime (#592)", () => {
  let tmp: string;
  let workspace: string;
  let runtime: Runtime;
  let registry: WatcherRegistry;
  let app: Hono;
  let tracker: RebuildTracker;
  let sources: string[];
  const saved: Record<string, string | undefined> = {};

  const dirs = (name: string): string => {
    const root = join(workspace, name);
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, "src", "app.ts"), "export const answer = 42;\n");
    return root;
  };

  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "loctx-lifecycle-real-")));
    for (const key of ["LOCTX_DATA_DIR", "LOCTX_CONFIG_DIR"]) saved[key] = process.env[key];
    process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
    process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
    workspace = join(tmp, "ws");
    const config = makeTestConfig(workspace, join(tmp, "data"));
    runtime = await buildRuntime(config);
    sources = [];
    runtime.activity.onTouch((id, source) => sources.push(`${id}:${source}`));
    registry = new WatcherRegistry();
    tracker = createRebuildTracker();
    app = new Hono();
    registerErrorBoundary(app);
    mountProjects(app, config, registry, async () => runtime, tracker);
    mountQuality(app, async () => runtime);
    mountHealth(app, async () => runtime);
    mountDuplicates(app, async () => runtime);
  });

  afterEach(async () => {
    for (const snap of registry.list()) await registry.get(snap.projectId)?.watcher.stop();
    await runtime.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  async function get(path: string): Promise<{ status: number; body: unknown }> {
    const res = await app.request(path);
    return { status: res.status, body: await res.json() };
  }

  function lastActivity(id: string): string | null {
    return runtime.state.getProjectRecord(id as ProjectId)?.lastActivityAt ?? null;
  }

  it("rows carry lifecycle on active, inactive and orphaned; admin reads never touch", async () => {
    const demo = makeProject(dirs("demo"));
    const idle = makeProject(dirs("idle"));
    dirs("fresh"); // discovered, never recorded
    const gone = { id: "gone-1" as ProjectId, name: "gone", root: join(tmp, "elsewhere") };
    runtime.state.upsertProjectWithActive(demo, true);
    runtime.state.upsertProjectWithActive(idle, false);
    runtime.state.upsertProjectWithActive(gone, true);
    runtime.state.setProjectPinned(demo.id, true);
    await runtime.indexer.indexProject(demo);

    const list = await get("/api/projects");
    expect(list.status).toBe(200);
    const payload = list.body as ProjectsPayload;
    const fresh = {
      state: "awake",
      pinned: false,
      lastActivityAt: null,
      changedAt: null,
      // #596 extension: no service in this harness, so nothing in flight.
      op: null,
      archive: null,
      suggestion: null,
      lastResult: null,
    };
    expect(payload.active.map((r) => [r.id, r.lifecycle])).toEqual([
      [demo.id, { ...fresh, pinned: true }],
    ]);
    const inactive = new Map(payload.inactive.map((r) => [r.name, r.lifecycle]));
    expect(inactive.get("idle")).toEqual(fresh);
    expect(inactive.get("fresh")).toBeNull();
    expect(payload.orphaned.map((r) => [r.id, r.lifecycle])).toEqual([[gone.id, fresh]]);

    const detail = await get(`/api/projects/${demo.id}`);
    expect(detail.status).toBe(200);
    expect((detail.body as { project: { lifecycle: unknown } }).project.lifecycle).toEqual({
      ...fresh,
      pinned: true,
    });
    expect((await get(`/api/projects/${demo.id}/quality`)).status).toBe(200);
    expect((await get(`/api/projects/${demo.id}/health`)).status).toBe(200);
    expect((await get(`/api/find-duplicates?project=${demo.id}`)).status).toBe(200);

    expect(sources).toEqual([]);
    for (const id of [demo.id, idle.id, gone.id]) expect(lastActivity(id)).toBeNull();
  });

  it("activate touches with source user, and its watcher touches on an accepted event", async () => {
    const root = dirs("demo");
    const demo = makeProject(root);
    const before = new Date().toISOString();
    const res = await postJson(app, "/api/projects/activate", { path: root });
    expect(res.status).toBe(200);
    expect(sources).toEqual([`${demo.id}:user`]);
    expect((lastActivity(demo.id) ?? "") >= before).toBe(true);
    await vi.waitFor(() => expect(tracker.snapshot().get(demo.id)?.status).toBe("done"));
    expect(registry.get(demo.id)).not.toBeNull();

    writeFileSync(join(root, "src", "new.ts"), "export const fresh = 1;\n");
    await vi.waitFor(() => expect(sources).toContain(`${demo.id}:watch`), { timeout: 5_000 });
  });
});

describe("POST /api/projects/activate on an archived project (#596 R6)", () => {
  it("restores through the lifecycle and skips the attach and index pass", async () => {
    const indexed: string[] = [];
    const calls: string[] = [];
    const lifecycle = {
      restore: async (id: string, opts: { reason: string }) => {
        calls.push(`restore:${id}:${opts.reason}`);
        return {};
      },
      wake: async () => {
        calls.push("wake");
        return {};
      },
    } as unknown as ProjectLifecycle;
    const { app, tracker } = lifecycleApp(
      {
        state: {
          getProjectRecord: () => ({ lifecycle: "archived" }),
        } as unknown as Partial<Runtime["state"]>,
        indexer: {
          indexProject: (async (p: { id: string }) => {
            indexed.push(p.id);
            return {};
          }) as unknown as Runtime["indexer"]["indexProject"],
        },
      },
      { lifecycle },
    );
    const { status, body } = await postJson(app, "/api/projects/activate", { path: demoRoot });
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, queuedForIndex: false, restoring: true });
    expect(calls).toEqual([`restore:${demoId}:user`]);
    expect(indexed).toEqual([]);
    expect(tracker.snapshot().get(demoId)).toBeUndefined();
  });
});

/**
 * #596 rows on a real runtime and state DB, with a fake lifecycle
 * service and scheduler: in-flight op, archive info, suggestion, last
 * result, and the health precedence op > archived > sleeping > watcher.
 */
describe("/api/projects lifecycle rows (#596)", () => {
  let tmp: string;
  let workspace: string;
  let runtime: Runtime;
  let config: ReturnType<typeof makeTestConfig>;
  const saved: Record<string, string | undefined> = {};

  const dirs = (name: string): string => {
    const r = join(workspace, name);
    mkdirSync(join(r, "src"), { recursive: true });
    mkdirSync(join(r, ".git"), { recursive: true });
    writeFileSync(join(r, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(r, "src", "app.ts"), "export const answer = 42;\n");
    return r;
  };

  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "loctx-lifecycle-rows-")));
    for (const key of ["LOCTX_DATA_DIR", "LOCTX_CONFIG_DIR"]) saved[key] = process.env[key];
    process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
    process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
    workspace = join(tmp, "ws");
    config = makeTestConfig(workspace, join(tmp, "data"));
    runtime = await buildRuntime(config);
  });

  afterEach(async () => {
    await runtime.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  function appWithLifecycle(lifecycle: unknown, scheduler: unknown): Hono {
    const app = new Hono();
    registerErrorBoundary(app);
    mountProjects(
      app,
      config,
      new WatcherRegistry(),
      async () => runtime,
      createRebuildTracker(),
      lifecycle as ProjectLifecycle,
      scheduler as LifecycleScheduler,
    );
    return app;
  }

  it("carries op, archive, suggestion and last result; health follows the lifecycle", async () => {
    const waking = makeProject(dirs("waking"));
    const archived = makeProject(dirs("archived"));
    const sleeping = makeProject(dirs("sleeping"));
    const idle = makeProject(dirs("idle"));
    for (const p of [waking, archived, sleeping, idle]) {
      runtime.state.upsertProjectWithActive(p, true);
      await runtime.indexer.indexProject(p);
    }
    const now = new Date("2026-11-20T08:00:00.000Z");
    // A sleeping row with an in-flight wake reads `waking`, not `sleeping`.
    runtime.state.setProjectLifecycle(waking.id, "sleeping", now);
    runtime.state.setProjectLifecycle(archived.id, "archived", now);
    runtime.state.setProjectLifecycle(sleeping.id, "sleeping", now);
    const lastResult = {
      projectId: idle.id,
      verb: "wake",
      from: "sleeping",
      to: "awake",
      reason: "user",
      startedAt: "2026-11-28T10:00:00.000Z",
      finishedAt: "2026-11-28T10:00:02.000Z",
      reindexed: 0,
      fallback: null,
      archiveBytes: null,
      warnings: [],
    };
    const lifecycle = {
      inflight: () => [
        { projectId: waking.id, op: "waking", reason: "use", startedAt: now.toISOString() },
      ],
      archiveInfo: (id: string) =>
        id === archived.id
          ? { bytes: 2048, archivedAt: now.toISOString(), files: 1, chunks: 1, restorable: true }
          : null,
      lastResult: (id: string) => (id === idle.id ? lastResult : null),
    };
    const action = (verb: string, p: { id: string; name: string }) => ({
      verb,
      projectId: p.id,
      projectName: p.name,
      reason: "idle",
      idleDays: 12,
      freesBytes: 0,
    });
    const scheduler = {
      lastPlan: () => ({
        computedAt: now.toISOString(),
        mode: "suggest",
        // idle: applies (awake). sleeping: a planned sleep no longer
        // applies once the row is asleep. waking: busy, hidden.
        actions: [action("sleep", idle), action("sleep", sleeping), action("archive", waking)],
        footprintBytes: 10,
        budgetBytes: null,
        projectedBytes: 10,
        overBudget: false,
      }),
      tick: async () => ({}),
    };
    const res = await appWithLifecycle(lifecycle, scheduler).request("/api/projects");
    expect(res.status).toBe(200);
    const payload = (await res.json()) as ProjectsPayload;
    const rows = new Map(payload.active.map((r) => [r.name, r]));

    expect(rows.get("waking")?.health).toBe("waking");
    expect(rows.get("waking")?.lifecycle).toMatchObject({ op: "waking", suggestion: null });

    expect(rows.get("archived")?.health).toBe("archived");
    expect(rows.get("archived")?.healthHint).toContain("2 KB");
    expect(rows.get("archived")?.lifecycle?.archive).toEqual({
      bytes: 2048,
      archivedAt: now.toISOString(),
      files: 1,
      chunks: 1,
      restorable: true,
    });

    // Sleeping has no watcher; it must never fall through to `ready`.
    expect(rows.get("sleeping")?.health).toBe("sleeping");
    expect(rows.get("sleeping")?.healthHint).toContain("asleep since 2026-11-20");
    expect(rows.get("sleeping")?.lifecycle?.suggestion).toBeNull();

    expect(rows.get("idle")?.lifecycle).toMatchObject({
      op: null,
      archive: null,
      suggestion: { verb: "sleep", reason: "idle", idleDays: 12 },
      lastResult: { ok: true, verb: "wake", reindexed: 0, finishedAt: lastResult.finishedAt },
    });
    expect(rows.get("idle")?.health).toBe("ready");

    expect(payload.lifecycle).toMatchObject({
      mode: "suggest",
      footprintBytes: 10,
      overBudget: false,
      planComputedAt: now.toISOString(),
    });
    expect(typeof payload.archiveSizeBytes).toBe("number");
  });
});
