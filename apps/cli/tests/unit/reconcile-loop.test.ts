/**
 * The daemon's reconcile loop after #593: the project list is read when
 * each pass starts (R9), the loop runs with nothing active at boot
 * (R10), and the behaviour it had before stays: rebuild-pending projects
 * go first, failures back off exponentially, the verify clock decides
 * hash vs stat passes, and the battery gate defers periodic passes only.
 *
 * Fake timers drive the setTimeout chain; the stub reconciler resolves
 * or rejects on demand. Nothing waits on wall-clock time.
 */

import {
  POWER_RECHECK_MS,
  type Project,
  projectId,
  type Runtime,
  WatcherRegistry,
  type WatcherService,
} from "@loctx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awakeOptedIn, startReconciliation, stopAllWatchers } from "../../src/start.js";

const p = (id: string): Project => Object.freeze({ id: projectId(id), name: id, root: `/w/${id}` });
const A = p("a");
const B = p("b");
const C = p("c");

interface Call {
  readonly ids: ReadonlyArray<string>;
  readonly trustStat: boolean;
}

interface Loop {
  readonly calls: Call[];
  readonly gateCalls: string[];
  readonly logs: string[];
  /** Projects returned by the provider; mutate between passes. */
  list: Project[];
  /** Ids reported by listProjectsWithRebuildPending. */
  pending: string[];
  /** Whether the next reconcileAll rejects. */
  failNext: number;
  /** What the battery gate answers. */
  allow: boolean;
  readonly config: {
    reconciliation: { runOnStart: boolean; intervalSeconds: number; verifyIntervalHours: number };
  };
  stop: () => void;
}

let loops: Loop[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "Date"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00.000Z"));
});

afterEach(() => {
  for (const l of loops) l.stop();
  loops = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function startLoop(
  reconciliation: Partial<Loop["config"]["reconciliation"]> = {},
  initial: Partial<Pick<Loop, "list" | "pending" | "allow">> = {},
): Loop {
  const logs: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
  const loop: Loop = {
    calls: [],
    gateCalls: [],
    logs,
    list: initial.list ?? [A, B],
    pending: initial.pending ?? [],
    failNext: 0,
    allow: initial.allow ?? true,
    config: {
      reconciliation: {
        runOnStart: true,
        intervalSeconds: 10,
        verifyIntervalHours: 24,
        ...reconciliation,
      },
    },
    stop: () => undefined,
  };
  const runtime = {
    reconciler: {
      reconcileAll: async (projects: ReadonlyArray<Project>, opts?: { trustStat?: boolean }) => {
        loop.calls.push({ ids: projects.map((x) => x.id), trustStat: opts?.trustStat === true });
        if (loop.failNext > 0) {
          loop.failNext -= 1;
          throw new Error("lance writer poisoned");
        }
        return projects.map((project) => ({
          project,
          pruned: 0,
          reindexed: 0,
          skipped: 0,
          failed: 0,
          elapsedSeconds: 0,
        }));
      },
    },
    state: {
      listProjectsWithRebuildPending: () =>
        loop.pending.map((id) => ({
          id: projectId(id),
          name: id,
          root: `/w/${id}`,
          rebuildPendingAt: "2026-11-27T00:00:00.000Z",
        })),
    },
    backgroundGate: {
      allow: async (what: string) => {
        loop.gateCalls.push(what);
        return loop.allow;
      },
    },
  } as unknown as Pick<Runtime, "reconciler" | "state" | "backgroundGate">;
  loop.stop = startReconciliation(
    runtime,
    () => loop.list,
    loop.config as unknown as Parameters<typeof startReconciliation>[2],
  );
  loops.push(loop);
  return loop;
}

/** Run the startup setImmediate and let its promise chain settle. */
async function bootPass(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe("reconcile loop: project list per pass (#593 R9, R10)", () => {
  it("reads the list when each pass starts: later activations join, removed ones drop", async () => {
    const loop = startLoop();
    await bootPass();
    expect(loop.calls).toEqual([{ ids: ["a", "b"], trustStat: false }]);

    loop.list = [A, C]; // b slept or was deactivated; c activated after boot
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls[1]?.ids).toEqual(["a", "c"]);
  });

  it("runs with nothing active at boot and picks up the first activation", async () => {
    const loop = startLoop({}, { list: [] });
    await bootPass();
    expect(loop.calls).toEqual([]);
    expect(loop.logs.some((l) => /startup starting/.test(l))).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls).toEqual([]); // still empty: skipped, rescheduled

    loop.list = [A];
    await vi.advanceTimersByTimeAsync(10_000);
    // The first real pass hashes: no verify pass has run yet.
    expect(loop.calls).toEqual([{ ids: ["a"], trustStat: false }]);
  });

  it("with run_on_start off, the first pass is the periodic one", async () => {
    const loop = startLoop({ runOnStart: false });
    await bootPass();
    expect(loop.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls).toEqual([{ ids: ["a", "b"], trustStat: false }]);
  });

  it("does nothing at all when both run_on_start and the interval are off", async () => {
    const loop = startLoop({ runOnStart: false, intervalSeconds: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loop.calls).toEqual([]);
    expect(loop.gateCalls).toEqual([]);
  });

  it("stop() ends the chain", async () => {
    const loop = startLoop();
    await bootPass();
    loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loop.calls).toHaveLength(1);
  });
});

describe("reconcile loop: behaviour kept from before #593", () => {
  it("puts rebuild-pending projects first, re-read on every pass", async () => {
    const loop = startLoop({}, { list: [A, B, C], pending: ["c"] });
    await bootPass();
    expect(loop.calls[0]?.ids).toEqual(["c", "a", "b"]);
    expect(loop.logs).toContain("[loctx reconcile] resuming rebuild for: c");

    loop.pending = []; // cleared by reconcileProject on success
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls[1]?.ids).toEqual(["a", "b", "c"]);

    loop.pending = ["b"]; // a rebuild requested after boot is prioritised too
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls[2]?.ids).toEqual(["b", "a", "c"]);
  });

  it("backs off exponentially on failure and resets on success", async () => {
    const loop = startLoop();
    loop.failNext = 2;
    await bootPass(); // fails → next in 2 × 10 s
    expect(loop.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(loop.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(loop.calls).toHaveLength(2); // fails → next in 4 × 10 s
    expect(loop.logs.some((l) => /backing off after 2 failure\(s\)/.test(l))).toBe(true);

    await vi.advanceTimersByTimeAsync(39_999);
    expect(loop.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(loop.calls).toHaveLength(3); // succeeds → back to 10 s

    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls).toHaveLength(4);
  });

  it("caps the backoff at one hour", async () => {
    const loop = startLoop({ intervalSeconds: 1_000 });
    loop.failNext = 3;
    await bootPass(); // fails → next in 2 000 s
    await vi.advanceTimersByTimeAsync(2_000_000); // fails → 4 000 s, capped at 3 600 s
    await vi.advanceTimersByTimeAsync(3_600_000); // uncapped, this pass would wait until 6 000 s
    expect(loop.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(loop.calls).toHaveLength(4);
  });

  it("hashes at startup and when the verify clock runs out; a failed hash pass does not reset it", async () => {
    const loop = startLoop({ intervalSeconds: 1_000, verifyIntervalHours: 1 });
    await bootPass(); // t=0, hash
    await vi.advanceTimersByTimeAsync(1_000_000); // t=1000 s
    await vi.advanceTimersByTimeAsync(1_000_000); // t=2000 s
    await vi.advanceTimersByTimeAsync(1_000_000); // t=3000 s
    expect(loop.calls.map((c) => c.trustStat)).toEqual([false, true, true, true]);

    loop.failNext = 1;
    await vi.advanceTimersByTimeAsync(1_000_000); // t=4000 s: verify due, fails
    expect(loop.calls[4]?.trustStat).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000_000); // t=6000 s (backoff): still due
    expect(loop.calls[5]?.trustStat).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000_000); // t=7000 s: verified at 6000 s
    expect(loop.calls[6]?.trustStat).toBe(true);
  });

  it("a zero verify interval hashes on every pass", async () => {
    const loop = startLoop({ verifyIntervalHours: 0 });
    await bootPass();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loop.calls.map((c) => c.trustStat)).toEqual([false, false, false]);
  });

  it("never gates the startup pass; defers periodic passes on battery without touching backoff", async () => {
    const loop = startLoop({ intervalSeconds: 600 }, { allow: false });
    await bootPass();
    expect(loop.calls).toHaveLength(1);
    expect(loop.gateCalls).toEqual([]);

    await vi.advanceTimersByTimeAsync(600_000);
    expect(loop.gateCalls).toEqual(["periodic reconcile"]);
    expect(loop.calls).toHaveLength(1);

    // Re-checks every POWER_RECHECK_MS while deferred.
    await vi.advanceTimersByTimeAsync(POWER_RECHECK_MS);
    expect(loop.gateCalls).toHaveLength(2);
    expect(loop.calls).toHaveLength(1);

    loop.allow = true;
    await vi.advanceTimersByTimeAsync(POWER_RECHECK_MS);
    expect(loop.calls).toHaveLength(2);
    // No failure was counted: the next pass is one plain interval away.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(loop.calls).toHaveLength(3);
    expect(loop.logs.some((l) => /backing off/.test(l))).toBe(false);
  });

  it("re-checks a deferral sooner on a short interval, but not under one second", async () => {
    const loop = startLoop({ intervalSeconds: 0.2 }, { allow: false });
    await bootPass();
    await vi.advanceTimersByTimeAsync(200);
    expect(loop.gateCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(loop.gateCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(loop.gateCalls).toHaveLength(2);
  });
});

describe("awakeOptedIn (#593 R9)", () => {
  it("keeps discovered projects that are opted in and awake, in discovery order", () => {
    const rows = [
      { id: A.id, active: true, lifecycle: "awake" },
      { id: B.id, active: true, lifecycle: "sleeping" },
      { id: C.id, active: false, lifecycle: "awake" },
      { id: projectId("gone"), active: true, lifecycle: "awake" },
    ];
    const runtime = {
      state: { listProjects: () => rows },
      discovery: { discoverProjects: () => [C, B, A] },
    } as unknown as Pick<Runtime, "discovery" | "state">;
    expect(awakeOptedIn(runtime).map((x) => x.id)).toEqual(["a"]);
  });
});

describe("stopAllWatchers (#593 R13)", () => {
  it("stops and unregisters every entry, including ones attached after boot", async () => {
    const registry = new WatcherRegistry();
    const stopped: string[] = [];
    for (const id of ["boot", "later"]) {
      registry.register({
        projectId: projectId(id),
        projectName: id,
        projectRoot: `/w/${id}`,
        startedAt: new Date().toISOString(),
        watcher: {
          stop: async () => {
            stopped.push(id);
          },
        } as unknown as WatcherService,
      });
    }
    await stopAllWatchers(registry);
    expect(stopped.sort()).toEqual(["boot", "later"]);
    expect(registry.list()).toEqual([]);
  });
});
