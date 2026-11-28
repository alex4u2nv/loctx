/**
 * The daemon's lifecycle loop (#595): first tick two minutes after boot,
 * hourly after that, always armed (so `off → auto` applies on the next
 * tick), retry in 5 minutes when a reconcile deferred execution, and the
 * battery re-check cadence when the gate deferred it.
 *
 * The first block is the default-install safety proof: the loop with a
 * real LifecycleScheduler over a real StateStore and workspace, config
 * from `loadConfig` with no lifecycle section, projects far past both
 * thresholds and over a budget, several ticks on fake timers. Nothing
 * may call a transition and no state row may change.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Config,
  fileIdFor,
  LifecycleScheduler,
  loadConfig,
  makeProject,
  POWER_RECHECK_MS,
  type Project,
  StateStore,
  type TickReport,
  WorkspaceDiscovery,
} from "@loctx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lifecycleTickOverride, startLifecycle } from "../../src/start.js";

const mkTmpDir = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const rmTmpDir = (dir: string): void => rmSync(dir, { recursive: true, force: true });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date("2026-11-28T00:00:00.000Z");

let stops: Array<() => void> = [];
let logs: string[] = [];
const savedTickEnv = process.env["LOCTX_LIFECYCLE_TICK_MS"];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW);
  delete process.env["LOCTX_LIFECYCLE_TICK_MS"];
  logs = [];
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
});

afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedTickEnv === undefined) delete process.env["LOCTX_LIFECYCLE_TICK_MS"];
  else process.env["LOCTX_LIFECYCLE_TICK_MS"] = savedTickEnv;
});

describe("default install moves nothing (#595 quality bar)", () => {
  let tmp: string;
  let state: StateStore;
  const savedEnv = {
    data: process.env["LOCTX_DATA_DIR"],
    cfg: process.env["LOCTX_CONFIG_DIR"],
  };

  beforeEach(() => {
    tmp = mkTmpDir("loctx-lifecycle-default-");
    process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
    process.env["LOCTX_CONFIG_DIR"] = join(tmp, "config");
    state = new StateStore(join(tmp, "data", "state.sqlite3"));
  });

  afterEach(() => {
    state.close();
    for (const [k, v] of [
      ["LOCTX_DATA_DIR", savedEnv.data],
      ["LOCTX_CONFIG_DIR", savedEnv.cfg],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTmpDir(tmp);
  });

  function seed(name: string, opts: { active: boolean; lifecycle: "awake" | "sleeping" }): Project {
    const root = join(tmp, "ws", name);
    mkdirSync(join(root, ".git"), { recursive: true });
    // Fresh `.git/index`: a sleeping project is "changed on disk" too.
    writeFileSync(join(root, ".git", "index"), "x");
    const project = makeProject(root);
    state.upsertProjectWithActive(project, opts.active);
    state.setProjectLifecycle(project.id, opts.lifecycle, new Date(NOW.getTime() - 400 * DAY));
    const fileId = fileIdFor(project, "a.ts");
    state.upsertFile({
      fileId,
      projectId: project.id,
      relPath: "a.ts",
      size: 1,
      mtime: 1,
      contentSha: name,
      indexedAt: NOW.toISOString(),
      embeddingIdentity: "fake:hash:8:1",
      error: null,
    });
    state.replaceChunks(fileId, [
      {
        chunkId: `${fileId}:0` as never,
        fileId,
        projectId: project.id,
        relPath: "a.ts",
        startLine: 1,
        endLine: 1,
        kind: "block",
        symbols: [],
        document: "x",
      },
    ]);
    return project;
  }

  async function runDefaultLoop(yaml: string): Promise<void> {
    seed("awake-old", { active: true, lifecycle: "awake" });
    seed("sleepy-old", { active: true, lifecycle: "sleeping" });
    seed("inactive-old", { active: false, lifecycle: "awake" });
    mkdirSync(join(tmp, "config"), { recursive: true });
    const configPath = join(tmp, "config", "config.yaml");
    writeFileSync(configPath, `workspace_roots:\n  - ${join(tmp, "ws")}\n${yaml}`, "utf-8");
    const config: Config = { ...loadConfig({ configPath }) };
    expect(config.lifecycle.mode).toBe("suggest");

    const transitions: string[] = [];
    const record =
      (verb: string) =>
      async (id: string): Promise<never> => {
        transitions.push(`${verb}:${id}`);
        throw new Error("must not be called");
      };
    const lifecycle = {
      sleep: vi.fn(record("sleep")),
      wake: vi.fn(record("wake")),
      archive: vi.fn(record("archive")),
      restore: vi.fn(record("restore")),
      inflight: () => [],
    };
    const scheduler = new LifecycleScheduler({
      lifecycle,
      state,
      discovery: new WorkspaceDiscovery(config.workspaceRoots, { cacheTtlMs: 0 }),
      reconciler: { status: () => ({ running: false, currentProjectId: null }) as never },
      policy: () => config.lifecycle,
      paths: config.paths,
      backgroundGate: { allow: async () => true },
      // Far over any budget the YAML sets.
      footprintBytes: () => 500 * 1024 * 1024 * 1024,
    });
    const tickSpy = vi.spyOn(scheduler, "tick");
    const before = JSON.stringify(state.listProjects());

    stops.push(startLifecycle(scheduler, config));
    await vi.advanceTimersByTimeAsync(2 * MIN + 5 * HOUR);

    // The loop ran: first tick plus five hourly ticks, each with a plan.
    expect(tickSpy).toHaveBeenCalledTimes(6);
    const plan = scheduler.lastPlan();
    expect(plan?.mode).toBe("suggest");
    expect(plan?.actions.length).toBeGreaterThanOrEqual(3);
    // ...and moved nothing.
    expect(transitions).toEqual([]);
    for (const fn of [lifecycle.sleep, lifecycle.wake, lifecycle.archive, lifecycle.restore]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(JSON.stringify(state.listProjects())).toBe(before);
    expect(scheduler.lastReport()).toBeNull();
    expect(logs.filter((l) => l.startsWith("[loctx lifecycle]"))).toHaveLength(1);
  }

  it("with no lifecycle section at all", async () => {
    await runDefaultLoop("");
  });

  it("with a disk budget set but mode left at its default", async () => {
    await runDefaultLoop("lifecycle:\n  disk_budget_mb: 1\n");
    expect(logs.some((l) => l.includes("over budget"))).toBe(true);
  });
});

// ---- loop cadence with a fake scheduler --------------------------------

interface Loop {
  readonly config: { lifecycle: Config["lifecycle"] };
  readonly ticks: number[];
  next: Partial<TickReport> | Error;
}

function startLoop(mode: Config["lifecycle"]["mode"] = "auto"): Loop {
  const loop: Loop = {
    config: {
      lifecycle: { mode, sleepAfterDays: 7, archiveAfterDays: 30, diskBudgetMb: 0 },
    },
    ticks: [],
    next: { deferred: false, deferral: null },
  };
  const scheduler = {
    tick: async (): Promise<TickReport> => {
      loop.ticks.push(Date.now() - NOW.getTime());
      if (loop.next instanceof Error) throw loop.next;
      return loop.next as TickReport;
    },
  };
  stops.push(startLifecycle(scheduler, loop.config));
  return loop;
}

describe("lifecycle loop cadence", () => {
  it("first tick at 2 minutes, then hourly", async () => {
    const loop = startLoop();
    await vi.advanceTimersByTimeAsync(2 * MIN - 1);
    expect(loop.ticks).toEqual([]);
    await vi.advanceTimersByTimeAsync(1 + 2 * HOUR);
    expect(loop.ticks).toEqual([2 * MIN, 2 * MIN + HOUR, 2 * MIN + 2 * HOUR]);
  });

  it("off never ticks the scheduler but stays armed; off → auto applies on the next tick (R14)", async () => {
    const loop = startLoop("off");
    await vi.advanceTimersByTimeAsync(2 * MIN + 3 * HOUR);
    expect(loop.ticks).toEqual([]);
    loop.config.lifecycle = { ...loop.config.lifecycle, mode: "auto" };
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(loop.ticks).toEqual([2 * MIN + 4 * HOUR]);
  });

  it("a reconcile deferral retries in 5 minutes (R13)", async () => {
    const loop = startLoop();
    loop.next = { deferred: true, deferral: "reconcile" };
    await vi.advanceTimersByTimeAsync(2 * MIN);
    loop.next = { deferred: false, deferral: null };
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(loop.ticks).toEqual([2 * MIN, 7 * MIN]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(loop.ticks).toEqual([2 * MIN, 7 * MIN, 7 * MIN + HOUR]);
  });

  it("a battery deferral re-checks on the power cadence (#590)", async () => {
    const loop = startLoop();
    loop.next = { deferred: true, deferral: "battery" };
    await vi.advanceTimersByTimeAsync(2 * MIN + POWER_RECHECK_MS);
    expect(loop.ticks).toEqual([2 * MIN, 2 * MIN + POWER_RECHECK_MS]);
  });

  it("a throwing tick is logged and the loop keeps its hourly cadence", async () => {
    const loop = startLoop();
    loop.next = new Error("inventory exploded");
    await vi.advanceTimersByTimeAsync(2 * MIN + HOUR);
    expect(loop.ticks).toEqual([2 * MIN, 2 * MIN + HOUR]);
    expect(logs).toContain("[loctx lifecycle] tick failed: inventory exploded");
  });

  it("stop cancels the pending tick", async () => {
    const loop = startLoop();
    const stop = stops.pop();
    stop?.();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(loop.ticks).toEqual([]);
  });

  it("LOCTX_LIFECYCLE_TICK_MS replaces the first delay and the interval", async () => {
    process.env["LOCTX_LIFECYCLE_TICK_MS"] = "500";
    const loop = startLoop();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(loop.ticks).toEqual([500, 1_000, 1_500]);
  });

  it("lifecycleTickOverride accepts positive integers only", () => {
    expect(lifecycleTickOverride({ LOCTX_LIFECYCLE_TICK_MS: "250" })).toBe(250);
    for (const bad of ["0", "-5", "1.5", "abc", "", "01"]) {
      expect(lifecycleTickOverride({ LOCTX_LIFECYCLE_TICK_MS: bad })).toBeNull();
    }
    expect(lifecycleTickOverride({})).toBeNull();
  });
});
