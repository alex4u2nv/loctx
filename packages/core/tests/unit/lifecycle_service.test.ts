/**
 * ProjectLifecycle (#593): sleep, wake and wake-on-use against a real
 * StateStore, a fake WatcherPort and a stub reconciler that records its
 * calls. Concurrency cases park the stub on a promise the test resolves;
 * nothing here sleeps on a timer.
 */

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReconciliationSummary } from "../../src/indexing/reconciler.js";
import { type LifecycleDeps, ProjectLifecycle } from "../../src/lifecycle/service.js";
import { LifecycleError, type WatcherPort } from "../../src/lifecycle/types.js";
import { type Project, type ProjectId, projectId } from "../../src/models.js";
import type { StoragePaths } from "../../src/paths.js";
import { StateStore } from "../../src/storage/state.js";
import type { VectorStore } from "../../src/storage/vectors.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let state: StateStore;
let events: string[];

const DEMO: Project = Object.freeze({ id: projectId("demo-1"), name: "demo", root: "/w/demo" });

beforeEach(() => {
  tmp = mkTmpDir("loctx-lifecycle-svc-");
  state = new StateStore(join(tmp, "state.sqlite3"));
  events = [];
  state.upsertProjectWithActive(DEMO, true);
});

afterEach(() => {
  state.close();
  rmTmpDir(tmp);
});

/** A deferred: a promise plus its resolve / reject, for parking a stub. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function summary(project: Project, reindexed: number): ReconciliationSummary {
  return { project, pruned: 0, reindexed, skipped: 0, failed: 0, elapsedSeconds: 0 };
}

interface Harness {
  readonly lifecycle: ProjectLifecycle;
  readonly reconcileCalls: Array<{ ids: ProjectId[]; trustStat: boolean | undefined }>;
  readonly backfillCalls: Array<ReadonlyArray<ProjectId> | undefined>;
  readonly logs: string[];
}

function harness(
  overrides: {
    watchers?: Partial<WatcherPort>;
    reconcile?: (projects: ReadonlyArray<Project>) => Promise<ReadonlyArray<ReconciliationSummary>>;
  } = {},
): Harness {
  const reconcileCalls: Harness["reconcileCalls"] = [];
  const backfillCalls: Harness["backfillCalls"] = [];
  const logs: string[] = [];
  const watchers: WatcherPort = {
    attach: async (p) => {
      events.push(`attach:${p.id}:${state.getProjectRecord(p.id)?.lifecycle}`);
    },
    detach: async (id) => {
      events.push(`detach:${id}:${state.getProjectRecord(id)?.lifecycle}`);
    },
    ...overrides.watchers,
  };
  const deps: LifecycleDeps = {
    state,
    // Restore (#594) touches only these two; the archive tests use a real store.
    vectors: {
      deleteProjectChunks: async () => undefined,
      countProjectVectors: async () => 0,
    } as unknown as VectorStore,
    reconciler: {
      status: () => {
        throw new Error("not used");
      },
      reconcileAll: async (projects, opts) => {
        reconcileCalls.push({ ids: projects.map((p) => p.id), trustStat: opts?.trustStat });
        events.push("reconcile");
        return overrides.reconcile !== undefined
          ? overrides.reconcile(projects)
          : projects.map((p) => summary(p, 3));
      },
    },
    identity: { provider: "fake", model: "hash", dimension: 4, normalize: true },
    paths: { dataDir: tmp, archiveDir: join(tmp, "archives") } as StoragePaths,
    watchers,
    backfillAnalyzers: async (_targets, opts) => {
      backfillCalls.push(opts?.projectIds);
      events.push("backfill");
      return { enqueued: 0 };
    },
    log: (line) => logs.push(line),
    // The roots here are synthetic (`/w/...`); the missing-folder path
    // (#616) has its own tests on a real runtime (lifecycle_archive_e2e).
    rootExists: () => true,
  };
  return { lifecycle: new ProjectLifecycle(deps), reconcileCalls, backfillCalls, logs };
}

function lifecycleOf(id: ProjectId = DEMO.id): string | undefined {
  return state.getProjectRecord(id)?.lifecycle;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof LifecycleError) return err.code;
    throw err;
  }
  throw new Error("expected a LifecycleError");
}

function markSleeping(id: ProjectId = DEMO.id): void {
  state.setProjectLifecycle(id, "sleeping", new Date("2026-11-01T00:00:00.000Z"));
}

describe("ProjectLifecycle.sleep", () => {
  it("detaches the watcher, then writes sleeping (R1)", async () => {
    const { lifecycle } = harness();
    const result = await lifecycle.sleep(DEMO.id, { reason: "user" });
    // detach saw the row still awake: state flips only after it.
    expect(events).toEqual([`detach:${DEMO.id}:awake`]);
    expect(lifecycleOf()).toBe("sleeping");
    expect(result).toMatchObject({
      projectId: DEMO.id,
      verb: "sleep",
      from: "awake",
      to: "sleeping",
      reason: "user",
      reindexed: null,
      fallback: null,
      archiveBytes: null,
      warnings: [],
    });
  });

  it("a throwing detach leaves the row awake and rejects (R1)", async () => {
    const { lifecycle } = harness({
      watchers: {
        detach: async () => {
          throw new Error("unsubscribe hung");
        },
      },
    });
    await expect(lifecycle.sleep(DEMO.id, { reason: "user" })).rejects.toThrow("unsubscribe hung");
    expect(lifecycleOf()).toBe("awake");
  });

  it("a pinned project rejects pinned for schedule, sleeps for user (R2)", async () => {
    const { lifecycle } = harness();
    lifecycle.setPinned(DEMO.id, true);
    expect(await codeOf(lifecycle.sleep(DEMO.id, { reason: "schedule" }))).toBe("pinned");
    expect(lifecycleOf()).toBe("awake");
    expect(events).toEqual([]);
    await lifecycle.sleep(DEMO.id, { reason: "user" });
    expect(lifecycleOf()).toBe("sleeping");
  });

  it("rejects wrong_state, not_activated and not_found (R2)", async () => {
    const { lifecycle } = harness();
    markSleeping();
    expect(await codeOf(lifecycle.sleep(DEMO.id, { reason: "user" }))).toBe("wrong_state");

    const idle: Project = { id: projectId("idle-1"), name: "idle", root: "/w/idle" };
    state.upsertProjectWithActive(idle, false);
    expect(await codeOf(lifecycle.sleep(idle.id, { reason: "user" }))).toBe("not_activated");

    expect(await codeOf(lifecycle.sleep(projectId("nope"), { reason: "user" }))).toBe("not_found");
    expect(events).toEqual([]);
  });
});

describe("ProjectLifecycle.wake", () => {
  it("writes awake before attach, attaches, reconciles once with trustStat, backfills that project (R3)", async () => {
    const { lifecycle, reconcileCalls, backfillCalls } = harness();
    markSleeping();
    const result = await lifecycle.wake(DEMO.id, { reason: "use" });
    expect(events).toEqual([`attach:${DEMO.id}:awake`, "reconcile", "backfill"]);
    expect(reconcileCalls).toEqual([{ ids: [DEMO.id], trustStat: true }]);
    expect(backfillCalls).toEqual([[DEMO.id]]);
    expect(lifecycleOf()).toBe("awake");
    expect(result).toMatchObject({
      verb: "wake",
      from: "sleeping",
      to: "awake",
      reason: "use",
      reindexed: 3,
      warnings: [],
    });
  });

  it("concurrent wakes share one promise and one reconcile (R4)", async () => {
    const gate = deferred<ReadonlyArray<ReconciliationSummary>>();
    const { lifecycle, reconcileCalls } = harness({ reconcile: () => gate.promise });
    markSleeping();
    const first = lifecycle.wake(DEMO.id, { reason: "use" });
    const second = lifecycle.wake(DEMO.id, { reason: "user" });
    expect(second).toBe(first);
    expect(lifecycle.inflight()).toEqual([
      expect.objectContaining({ projectId: DEMO.id, op: "waking", reason: "use" }),
    ]);
    // A third call after the row already flipped awake still joins.
    await vi.waitFor(() => expect(reconcileCalls).toHaveLength(1));
    expect(lifecycleOf()).toBe("awake");
    expect(lifecycle.wake(DEMO.id, { reason: "use" })).toBe(first);

    gate.resolve([summary(DEMO, 1)]);
    expect((await first).reindexed).toBe(1);
    expect(reconcileCalls).toHaveLength(1);
    expect(lifecycle.inflight()).toEqual([]);
  });

  it("sleep during an in-flight wake rejects busy (R4)", async () => {
    const gate = deferred<ReadonlyArray<ReconciliationSummary>>();
    const { lifecycle } = harness({ reconcile: () => gate.promise });
    markSleeping();
    const waking = lifecycle.wake(DEMO.id, { reason: "use" });
    expect(await codeOf(lifecycle.sleep(DEMO.id, { reason: "user" }))).toBe("busy");
    gate.resolve([summary(DEMO, 0)]);
    await waking;
    expect(lifecycleOf()).toBe("awake");
  });

  it("wake during an in-flight sleep rejects busy (R4)", async () => {
    const gate = deferred<void>();
    const { lifecycle } = harness({ watchers: { detach: () => gate.promise } });
    const sleeping = lifecycle.sleep(DEMO.id, { reason: "user" });
    // The row is still awake here, so without the guard wake would no-op.
    expect(await codeOf(lifecycle.wake(DEMO.id, { reason: "user" }))).toBe("busy");
    // Sleep is short and not listed as in flight.
    expect(lifecycle.inflight()).toEqual([]);
    gate.resolve();
    await sleeping;
    expect(lifecycleOf()).toBe("sleeping");
  });

  it("a throwing attach keeps the row awake and reports one warning (R5)", async () => {
    const { lifecycle, reconcileCalls } = harness({
      watchers: {
        attach: async () => {
          throw new Error("EMFILE: too many open files");
        },
      },
    });
    markSleeping();
    const result = await lifecycle.wake(DEMO.id, { reason: "user" });
    expect(result.warnings).toEqual(["watcher: EMFILE: too many open files"]);
    expect(lifecycleOf()).toBe("awake");
    expect(reconcileCalls).toHaveLength(1);
  });

  it("an awake project resolves without attaching or reconciling (R6)", async () => {
    const { lifecycle, reconcileCalls, backfillCalls } = harness();
    const result = await lifecycle.wake(DEMO.id, { reason: "user" });
    expect(result).toMatchObject({ from: "awake", to: "awake", reindexed: null });
    expect(events).toEqual([]);
    expect(reconcileCalls).toEqual([]);
    expect(backfillCalls).toEqual([]);
  });

  it("an archived project delegates to restore (#594 R16)", async () => {
    const { lifecycle, reconcileCalls } = harness();
    state.setProjectLifecycle(DEMO.id, "archived", new Date());
    const result = await lifecycle.wake(DEMO.id, { reason: "user" });
    // No archive file in this harness: restore takes the `missing` fallback.
    expect(result).toMatchObject({
      verb: "restore",
      from: "archived",
      to: "awake",
      reason: "user",
      fallback: "missing",
      reindexed: 3,
    });
    expect(reconcileCalls).toEqual([{ ids: [DEMO.id], trustStat: true }]);
    expect(lifecycleOf()).toBe("awake");
  });
});

describe("ProjectLifecycle.noteUse (R7)", () => {
  it("a search on a sleeping project starts a wake; the call does not wait", async () => {
    const gate = deferred<ReadonlyArray<ReconciliationSummary>>();
    const { lifecycle, reconcileCalls } = harness({ reconcile: () => gate.promise });
    markSleeping();
    lifecycle.noteUse(DEMO.id, "search");
    expect(lifecycle.inflight()).toEqual([
      expect.objectContaining({ projectId: DEMO.id, op: "waking", reason: "use" }),
    ]);
    await vi.waitFor(() => expect(reconcileCalls).toHaveLength(1));
    // A second use while waking does not start another.
    lifecycle.noteUse(DEMO.id, "tool");
    gate.resolve([summary(DEMO, 0)]);
    await vi.waitFor(() => expect(lifecycle.inflight()).toEqual([]));
    expect(reconcileCalls).toHaveLength(1);
    expect(lifecycleOf()).toBe("awake");
  });

  it("a search on an archived project starts a restore (#594 R16)", async () => {
    const { lifecycle } = harness();
    state.setProjectLifecycle(DEMO.id, "archived", new Date());
    lifecycle.noteUse(DEMO.id, "search");
    expect(lifecycle.inflight()).toEqual([
      expect.objectContaining({ projectId: DEMO.id, op: "restoring", reason: "use" }),
    ]);
    await vi.waitFor(() => expect(lifecycle.inflight()).toEqual([]));
    expect(lifecycle.lastResult(DEMO.id)).toMatchObject({ verb: "restore", reason: "use" });
  });

  it("a watch event never wakes", () => {
    const { lifecycle } = harness();
    markSleeping();
    lifecycle.noteUse(DEMO.id, "watch");
    expect(lifecycle.inflight()).toEqual([]);
    expect(lifecycleOf()).toBe("sleeping");
  });

  it("an inactive, unknown or awake project does nothing", () => {
    const { lifecycle } = harness();
    const idle: Project = { id: projectId("idle-1"), name: "idle", root: "/w/idle" };
    state.upsertProjectWithActive(idle, false);
    state.setProjectLifecycle(idle.id, "sleeping", new Date());
    lifecycle.noteUse(idle.id, "search");
    lifecycle.noteUse(projectId("nope"), "search");
    lifecycle.noteUse(DEMO.id, "search");
    expect(lifecycle.inflight()).toEqual([]);
    expect(lifecycleOf(idle.id)).toBe("sleeping");
    expect(events).toEqual([]);
  });

  it("a rejected wake is logged, never an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { lifecycle, logs } = harness({
        reconcile: async () => {
          throw new Error("lance writer poisoned");
        },
      });
      markSleeping();
      expect(() => lifecycle.noteUse(DEMO.id, "search")).not.toThrow();
      await vi.waitFor(() => expect(logs).toHaveLength(1));
      expect(logs[0]).toContain("lance writer poisoned");
      // Give any stray rejection a macrotask to surface.
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a throwing state read never escapes", () => {
    const { lifecycle } = harness();
    state.close();
    expect(() => lifecycle.noteUse(DEMO.id, "search")).not.toThrow();
    state = new StateStore(join(tmp, "state.sqlite3"));
  });
});

describe("ProjectLifecycle bookkeeping", () => {
  it("lastResult holds the latest success or failure", async () => {
    let fail = false;
    const { lifecycle } = harness({
      reconcile: async (projects) => {
        if (fail) throw new Error("disk full");
        return projects.map((p) => summary(p, 2));
      },
    });
    expect(lifecycle.lastResult(DEMO.id)).toBeNull();

    await lifecycle.sleep(DEMO.id, { reason: "user" });
    expect(lifecycle.lastResult(DEMO.id)).toMatchObject({ verb: "sleep", to: "sleeping" });

    fail = true;
    await expect(lifecycle.wake(DEMO.id, { reason: "use" })).rejects.toThrow("disk full");
    expect(lifecycle.lastResult(DEMO.id)).toMatchObject({
      projectId: DEMO.id,
      verb: "wake",
      reason: "use",
      error: "disk full",
    });
    // The state flip came first, so a failed reconcile leaves the row awake.
    expect(lifecycleOf()).toBe("awake");
    expect(lifecycle.inflight()).toEqual([]);

    fail = false;
    markSleeping();
    await lifecycle.wake(DEMO.id, { reason: "user" });
    expect(lifecycle.lastResult(DEMO.id)).toMatchObject({ verb: "wake", reindexed: 2 });
  });

  it("setPinned writes the flag and throws not_found for an unknown id", () => {
    const { lifecycle } = harness();
    lifecycle.setPinned(DEMO.id, true);
    expect(state.getProjectRecord(DEMO.id)?.pinned).toBe(true);
    lifecycle.setPinned(DEMO.id, false);
    expect(state.getProjectRecord(DEMO.id)?.pinned).toBe(false);
    expect(() => lifecycle.setPinned(projectId("nope"), true)).toThrow(LifecycleError);
  });

  it("recover() resolves with nothing to recover", async () => {
    await expect(harness().lifecycle.recover()).resolves.toBeUndefined();
  });
});
