/**
 * LifecycleScheduler (#595): the executor around planLifecycle. A real
 * StateStore and a real WorkspaceDiscovery over a tmp workspace; a fake
 * ProjectLifecycle that records its calls (and flips the row, like the
 * real one); an injected clock, mtime reader and sizes. Nothing waits
 * on wall-clock time.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeProject, WorkspaceDiscovery } from "../../src/discovery.js";
import { fileIdFor } from "../../src/discovery-ids.js";
import { isDirectory } from "../../src/discovery-inventory.js";
import { BYTES_PER_MB, DAY_MS, type LifecyclePolicy } from "../../src/lifecycle/plan.js";
import {
  buildPlanInput,
  LifecycleScheduler,
  MAX_ARCHIVES_PER_TICK,
  type SchedulerDeps,
} from "../../src/lifecycle/scheduler.js";
import type {
  LifecycleInflight,
  LifecycleResult,
  TransitionReason,
} from "../../src/lifecycle/types.js";
import type { FileId, Project, ProjectId } from "../../src/models.js";
import type { StoragePaths } from "../../src/paths.js";
import { StateStore } from "../../src/storage/state.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const daysAgo = (d: number): Date => new Date(NOW.getTime() - d * DAY_MS);

let tmp: string;
let ws: string;
let state: StateStore;
let paths: StoragePaths;

beforeEach(() => {
  tmp = mkTmpDir("loctx-lifecycle-sched-");
  ws = join(tmp, "ws");
  mkdirSync(ws, { recursive: true });
  paths = {
    dataDir: join(tmp, "data"),
    configDir: join(tmp, "config"),
    vectorDir: join(tmp, "data", "vectors"),
    stateDb: join(tmp, "data", "state.sqlite3"),
    logsDir: join(tmp, "data", "logs"),
    archiveDir: join(tmp, "data", "archives"),
  };
  state = new StateStore(paths.stateDb);
});

afterEach(() => {
  state.close();
  rmTmpDir(tmp);
});

interface Seed {
  readonly active?: boolean;
  readonly lifecycle?: "awake" | "sleeping" | "archived";
  /** Idle days, through lifecycle_changed_at (no activity row). */
  readonly idleDays?: number;
  readonly files?: number;
  readonly pinned?: boolean;
}

/** A discovered `.git` project with a state row. */
function seed(name: string, s: Seed = {}): Project {
  const root = join(ws, name);
  mkdirSync(join(root, ".git"), { recursive: true });
  const project = makeProject(root);
  state.upsertProjectWithActive(project, s.active ?? true);
  state.setProjectLifecycle(project.id, s.lifecycle ?? "awake", daysAgo(s.idleDays ?? 0));
  if (s.pinned === true) state.setProjectPinned(project.id, true);
  for (let i = 0; i < (s.files ?? 1); i += 1) {
    const relPath = `f${i}.ts`;
    const fileId = fileIdFor(project, relPath) as FileId;
    state.upsertFile({
      fileId,
      projectId: project.id,
      relPath,
      size: 1,
      mtime: 1,
      contentSha: `${name}${i}`,
      indexedAt: NOW.toISOString(),
      embeddingIdentity: "fake:hash:8:1",
      error: null,
    });
    state.replaceChunks(fileId, [
      {
        chunkId: `${fileId}:0` as never,
        fileId,
        projectId: project.id,
        relPath,
        startLine: 1,
        endLine: 2,
        kind: "block",
        symbols: [],
        document: "x",
      },
    ]);
  }
  return project;
}

interface FakeLifecycle {
  readonly calls: string[];
  readonly fail: Set<string>;
  inflight: LifecycleInflight[];
  /** Runs before each call resolves (to change the world mid-tick). */
  onCall: (verb: string, id: ProjectId) => void;
  readonly port: SchedulerDeps["lifecycle"];
}

function fakeLifecycle(): FakeLifecycle {
  const f: FakeLifecycle = {
    calls: [],
    fail: new Set(),
    inflight: [],
    onCall: () => undefined,
    port: undefined as never,
  };
  const call =
    (verb: "sleep" | "wake" | "archive" | "restore" | "purge") =>
    async (
      id: ProjectId,
      opts: { readonly reason: TransitionReason; readonly note?: string },
    ): Promise<LifecycleResult> => {
      const rec = state.getProjectRecord(id);
      f.calls.push(
        `${verb}:${rec?.name}:${opts.reason}${opts.note !== undefined ? `:${opts.note}` : ""}`,
      );
      f.onCall(verb, id);
      if (f.fail.has(`${verb}:${rec?.name}`)) {
        throw new Error(`${verb} exploded`);
      }
      // Like the real service: the transition's state change, and for an
      // archive the #616 reason (folder-missing when the root is gone).
      if (verb === "sleep") state.setProjectLifecycle(id, "sleeping", NOW);
      else if (verb === "wake") state.setProjectLifecycle(id, "awake", NOW);
      else if (verb === "restore") state.discardArchiveState(id, NOW);
      else if (verb === "purge") state.deleteProject(id);
      else {
        const why = rec !== null && isDirectory(rec.root) ? opts.reason : "folder-missing";
        state.commitArchive(id, NOW, 1, why);
      }
      return {} as LifecycleResult;
    };
  (f as { port: SchedulerDeps["lifecycle"] }).port = {
    sleep: call("sleep"),
    wake: call("wake"),
    archive: call("archive"),
    restore: call("restore"),
    purge: call("purge") as unknown as SchedulerDeps["lifecycle"]["purge"],
    inflight: () => f.inflight,
  };
  return f;
}

interface Harness {
  readonly scheduler: LifecycleScheduler;
  readonly lifecycle: FakeLifecycle;
  readonly logs: string[];
  readonly gateCalls: string[];
  policy: LifecyclePolicy;
  running: boolean;
  currentProjectId: string | null;
  allow: boolean;
  readonly mtimes: Map<string, number>;
  footprint: number;
  /** The scheduler's clock; tests walk it forward (#616). */
  now: Date;
}

function harness(policy: Partial<LifecyclePolicy> = {}): Harness {
  const lifecycle = fakeLifecycle();
  const h: Harness = {
    scheduler: undefined as never,
    lifecycle,
    logs: [],
    gateCalls: [],
    policy: {
      mode: "auto",
      sleepAfterDays: 7,
      archiveAfterDays: 30,
      diskBudgetMb: 0,
      missingFolder: "archive",
      missingGraceMinutes: 60,
      missingPurgeAfterDays: 30,
      ...policy,
    },
    running: false,
    currentProjectId: null,
    allow: true,
    mtimes: new Map(),
    footprint: 0,
    now: NOW,
  };
  (h as { scheduler: LifecycleScheduler }).scheduler = new LifecycleScheduler({
    lifecycle: lifecycle.port,
    state,
    discovery: new WorkspaceDiscovery([ws], { cacheTtlMs: 0 }),
    reconciler: {
      status: () =>
        ({
          running: h.running,
          currentProjectId: h.currentProjectId,
        }) as never,
    },
    policy: () => h.policy,
    paths,
    backgroundGate: {
      allow: async (label) => {
        h.gateCalls.push(label);
        return h.allow;
      },
    },
    clock: () => h.now,
    mtimeMs: (p) => h.mtimes.get(p) ?? null,
    footprintBytes: () => h.footprint,
    indexBytes: () => 100 * BYTES_PER_MB,
    log: (line) => h.logs.push(line),
  });
  return h;
}

describe("LifecycleScheduler: modes", () => {
  it("suggest stores the plan and calls no lifecycle method", async () => {
    seed("idle", { idleDays: 10 });
    seed("old", { idleDays: 40 });
    const h = harness({ mode: "suggest" });
    const report = await h.scheduler.tick();
    expect(report.plan.actions.map((a) => `${a.verb}:${a.projectName}`)).toEqual([
      "sleep:idle",
      "archive:old",
    ]);
    expect(report).toMatchObject({ deferred: false, executed: [] });
    expect(h.scheduler.lastPlan()).toBe(report.plan);
    expect(h.scheduler.lastReport()).toBeNull();
    expect(h.lifecycle.calls).toEqual([]);
    expect(h.gateCalls).toEqual([]);
  });

  it("auto runs wake, sleep, archive in that order with mapped reasons", async () => {
    seed("old", { idleDays: 40 });
    seed("idle", { idleDays: 10 });
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    seed("gone", { active: false, idleDays: 45 });
    const h = harness();
    h.mtimes.set(join(ws, "sleepy", ".git", "index"), NOW.getTime());
    const report = await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual([
      "wake:sleepy:changed-on-disk",
      "sleep:idle:schedule",
      "archive:gone:schedule",
      "archive:old:schedule",
    ]);
    expect(report.executed.every((e) => e.ok)).toBe(true);
    expect(report.executed.map((e) => `${e.action.verb} ${e.action.projectName}`)).toEqual([
      "wake sleepy",
      "sleep idle",
      "archive gone",
      "archive old",
    ]);
    // The per-transition success line is ProjectLifecycle's (#616), not the scheduler's.
    expect(h.logs.filter((l) => l.endsWith(": ok"))).toEqual([]);
    expect(h.scheduler.lastReport()).toBe(report);
  });

  it(`stops after ${MAX_ARCHIVES_PER_TICK} archives per tick; the next tick takes the rest`, async () => {
    for (const [name, days] of [
      ["a", 50],
      ["b", 40],
      ["c", 35],
    ] as const) {
      seed(name, { idleDays: days });
    }
    const h = harness();
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["archive:a:schedule", "archive:b:schedule"]);
    await h.scheduler.tick();
    expect(h.lifecycle.calls.slice(2)).toEqual(["archive:c:schedule"]);
  });

  it("budget archives carry reason budget", async () => {
    seed("s", { lifecycle: "sleeping", idleDays: 3 });
    const h = harness({ diskBudgetMb: 1 });
    h.footprint = 200 * BYTES_PER_MB;
    const report = await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["archive:s:budget"]);
    expect(report.plan.overBudget).toBe(true);
  });

  it("execute: false plans without running, even in auto", async () => {
    seed("idle", { idleDays: 10 });
    const h = harness();
    const report = await h.scheduler.tick({ execute: false });
    expect(report.plan.actions).toHaveLength(1);
    expect(h.lifecycle.calls).toEqual([]);
  });
});

describe("LifecycleScheduler: deferral", () => {
  it("reconciler running: deferred, nothing called, lastPlan updated (R13)", async () => {
    seed("idle", { idleDays: 10 });
    const h = harness();
    h.running = true;
    const report = await h.scheduler.tick();
    expect(report).toMatchObject({ deferred: true, deferral: "reconcile", executed: [] });
    expect(h.scheduler.lastPlan()?.actions).toHaveLength(1);
    expect(h.lifecycle.calls).toEqual([]);
    h.running = false;
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["sleep:idle:schedule"]);
  });

  it("the reconciler's current project is busy and gets no action", async () => {
    const p = seed("idle", { idleDays: 10 });
    const h = harness({ mode: "suggest" });
    h.running = true;
    h.currentProjectId = p.id;
    expect((await h.scheduler.tick()).plan.actions).toEqual([]);
  });

  it("on battery: wakes still run, sleeps and archives defer (#590)", async () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    seed("idle", { idleDays: 10 });
    seed("old", { idleDays: 40 });
    const h = harness();
    h.allow = false;
    h.mtimes.set(join(ws, "sleepy"), NOW.getTime());
    const report = await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["wake:sleepy:changed-on-disk"]);
    expect(report).toMatchObject({ deferred: true, deferral: "battery" });
    expect(h.gateCalls).toEqual(["lifecycle sleep/archive"]);
    h.allow = true;
    await h.scheduler.tick();
    expect(h.lifecycle.calls.slice(1)).toEqual(["sleep:idle:schedule", "archive:old:schedule"]);
  });

  it("a wake-only plan never consults the battery gate", async () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const h = harness();
    h.allow = false;
    h.mtimes.set(join(ws, "sleepy"), NOW.getTime());
    const report = await h.scheduler.tick();
    expect(h.gateCalls).toEqual([]);
    expect(report.deferred).toBe(false);
    expect(h.lifecycle.calls).toEqual(["wake:sleepy:changed-on-disk"]);
  });

  it("a second tick while one executes plans but does not execute", async () => {
    seed("a", { idleDays: 10 });
    seed("b", { idleDays: 11 });
    const h = harness();
    let second: Promise<unknown> | null = null;
    h.lifecycle.onCall = () => {
      second ??= h.scheduler.tick();
    };
    await h.scheduler.tick();
    await expect(second).resolves.toMatchObject({ deferred: true, deferral: "executing" });
    expect(h.lifecycle.calls).toEqual(["sleep:b:schedule", "sleep:a:schedule"]);
  });
});

describe("LifecycleScheduler: precondition re-check (R12)", () => {
  it("a project pinned between plan and execution is skipped", async () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const idle = seed("idle", { idleDays: 10 });
    const h = harness();
    h.mtimes.set(join(ws, "sleepy"), NOW.getTime());
    h.lifecycle.onCall = (verb) => {
      if (verb === "wake") state.setProjectPinned(idle.id, true);
    };
    const report = await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["wake:sleepy:changed-on-disk"]);
    expect(report.skipped.map((a) => a.projectName)).toEqual(["idle"]);
  });

  it("a project used between plan and execution is skipped", async () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const idle = seed("idle", { idleDays: 10 });
    const h = harness();
    h.mtimes.set(join(ws, "sleepy"), NOW.getTime());
    h.lifecycle.onCall = (verb) => {
      if (verb === "wake") state.touchProject(idle.id, NOW);
    };
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["wake:sleepy:changed-on-disk"]);
  });

  it("a project whose rebuild became pending, or got an op in flight, is skipped", async () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const a = seed("a", { idleDays: 10 });
    const b = seed("b", { idleDays: 11 });
    const h = harness();
    h.mtimes.set(join(ws, "sleepy"), NOW.getTime());
    h.lifecycle.onCall = (verb) => {
      if (verb !== "wake") return;
      state.markProjectRebuildPending(a.id, NOW);
      h.lifecycle.inflight = [
        { projectId: b.id, op: "waking", reason: "use", startedAt: NOW.toISOString() },
      ];
    };
    const report = await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["wake:sleepy:changed-on-disk"]);
    expect(report.skipped.map((x) => x.projectName).sort()).toEqual(["a", "b"]);
  });

  it("a data-less project past the archive age is still slept (re-check sees no data)", async () => {
    seed("empty", { idleDays: 400, files: 0 });
    const h = harness();
    const report = await h.scheduler.tick();
    expect(report.plan.actions.map((x) => x.verb)).toEqual(["sleep"]);
    expect(h.lifecycle.calls).toEqual(["sleep:empty:schedule"]);
    expect(report.skipped).toEqual([]);
  });

  it("a skipped archive does not count toward the cap", async () => {
    const a = seed("a", { idleDays: 50 });
    seed("b", { idleDays: 40 });
    seed("c", { idleDays: 35 });
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const h = harness();
    h.mtimes.set(join(ws, "sleepy"), NOW.getTime());
    h.lifecycle.onCall = (verb) => {
      if (verb === "wake") state.setProjectPinned(a.id, true);
    };
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual([
      "wake:sleepy:changed-on-disk",
      "archive:b:schedule",
      "archive:c:schedule",
    ]);
  });

  it("a lifecycle method that throws is reported and the next action still runs", async () => {
    seed("a", { idleDays: 11 });
    seed("b", { idleDays: 10 });
    const h = harness();
    h.lifecycle.fail.add("sleep:a");
    const report = await h.scheduler.tick();
    expect(report.executed.map((e) => [e.action.projectName, e.ok, e.error])).toEqual([
      ["a", false, "sleep exploded"],
      ["b", true, null],
    ]);
    expect(h.logs).toContain("[loctx lifecycle] sleep a: failed: sleep exploded");
  });

  it("switching away from auto mid-tick stops the remaining actions (R14)", async () => {
    seed("a", { idleDays: 11 });
    seed("b", { idleDays: 10 });
    const h = harness();
    h.lifecycle.onCall = () => {
      h.policy = { ...h.policy, mode: "suggest" };
    };
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["sleep:a:schedule"]);
  });
});

describe("LifecycleScheduler: hot reload (R14)", () => {
  it("mode and thresholds are read on every tick", async () => {
    seed("idle", { idleDays: 5 });
    const h = harness({ mode: "suggest" });
    expect((await h.scheduler.tick()).plan.actions).toEqual([]);
    h.policy = { ...h.policy, sleepAfterDays: 3 };
    expect((await h.scheduler.tick()).plan.actions.map((a) => a.verb)).toEqual(["sleep"]);
    expect(h.lifecycle.calls).toEqual([]);
    h.policy = { ...h.policy, mode: "auto" };
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["sleep:idle:schedule"]);
  });

  it("off plans nothing", async () => {
    seed("idle", { idleDays: 50 });
    const h = harness({ mode: "off" });
    const report = await h.scheduler.tick();
    expect(report.plan.actions).toEqual([]);
    expect(h.lifecycle.calls).toEqual([]);
  });
});

describe("LifecycleScheduler: missing folders (#616)", () => {
  /** A recorded project whose folder was deleted after it was indexed. */
  function seedGone(name: string, s: Seed = {}): Project {
    const p = seed(name, s);
    rmSync(p.root, { recursive: true, force: true });
    return p;
  }

  const MIN = 60_000;
  const at = (h: Harness, ms: number): void => {
    h.now = new Date(NOW.getTime() + ms);
  };

  it("detect → grace → archive → retention → purge, in suggest mode, with a persisted stamp", async () => {
    const p = seedGone("gone", { idleDays: 0 });
    seedGone("pinned", { pinned: true });
    seedGone("asleep", { lifecycle: "sleeping" });
    seed("idle", { idleDays: 10 }); // an idle rule: listed in suggest, never executed
    const h = harness({ mode: "suggest" });

    // Boot tick: stamps missing_since, nothing due yet.
    await h.scheduler.tick();
    expect(state.getProjectRecord(p.id)?.missingSince).toBe(NOW.toISOString());
    expect(h.lifecycle.calls).toEqual([]);

    // A "restarted" scheduler 59 minutes later keeps the stamp: not yet.
    at(h, 59 * MIN);
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual([]);
    expect(state.getProjectRecord(p.id)?.missingSince).toBe(NOW.toISOString());

    // At the grace: both unpinned missing projects archive (sleeping too),
    // with the missing time in the log note; the pinned one and the idle
    // sleep suggestion are left alone in suggest mode.
    at(h, 60 * MIN);
    const report = await h.scheduler.tick();
    expect(h.lifecycle.calls.sort()).toEqual([
      "archive:asleep:folder-missing:folder missing 1h 0m",
      "archive:gone:folder-missing:folder missing 1h 0m",
    ]);
    expect(report.plan.actions.find((a) => a.projectName === "idle")?.automatic).toBe(false);
    expect(state.getProjectRecord(p.id)).toMatchObject({
      lifecycle: "archived",
      archiveReason: "folder-missing",
    });

    // Kept until missing_purge_after_days, then purged (record gone).
    h.lifecycle.calls.length = 0;
    at(h, 30 * 24 * 60 * MIN - MIN);
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual([]);
    at(h, 30 * 24 * 60 * MIN);
    await h.scheduler.tick();
    expect(h.lifecycle.calls.sort()).toEqual([
      "purge:asleep:folder-missing:folder missing 30d 0h",
      "purge:gone:folder-missing:folder missing 30d 0h",
    ]);
    expect(state.getProjectRecord(p.id)).toBeNull();
    expect(
      state
        .listProjects()
        .map((r) => r.name)
        .sort(),
    ).toEqual(["idle", "pinned"]);
  });

  it("more folder-missing archives than MAX_ARCHIVES_PER_TICK all run in one tick", async () => {
    for (const n of ["a", "b", "c", "d"]) seedGone(n);
    const h = harness({ missingGraceMinutes: 0 });
    await h.scheduler.tick();
    expect(h.lifecycle.calls.map((c) => c.split(":")[0])).toEqual([
      "archive",
      "archive",
      "archive",
      "archive",
    ]);
    expect(MAX_ARCHIVES_PER_TICK).toBeLessThan(4);
  });

  it("purge policy: the project is purged at the grace; mode off does nothing at all", async () => {
    seedGone("gone");
    const off = harness({ mode: "off", missingFolder: "purge", missingGraceMinutes: 0 });
    await off.scheduler.tick();
    expect(off.lifecycle.calls).toEqual([]);
    const h = harness({ missingFolder: "purge", missingGraceMinutes: 0 });
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["purge:gone:folder-missing:folder missing 0m"]);
  });

  it("suggest and ignore policies never act on their own", async () => {
    seedGone("gone");
    for (const missingFolder of ["suggest", "ignore"] as const) {
      const h = harness({ missingFolder, missingGraceMinutes: 0 });
      const report = await h.scheduler.tick();
      expect(h.lifecycle.calls).toEqual([]);
      expect(report.plan.actions.map((a) => `${a.verb}:${a.automatic}`)).toEqual(
        missingFolder === "suggest" ? ["archive:false"] : [],
      );
    }
  });

  it("detect → archive → folder back → restore; the stamp clears", async () => {
    const p = seedGone("drift");
    const h = harness({ mode: "suggest", missingGraceMinutes: 0 });
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual(["archive:drift:folder-missing:folder missing 0m"]);
    // The folder comes back (a temp dir in this test).
    mkdirSync(join(p.root, ".git"), { recursive: true });
    at(h, 5 * MIN);
    await h.scheduler.tick();
    expect(h.lifecycle.calls).toEqual([
      "archive:drift:folder-missing:folder missing 0m",
      "restore:drift:folder-returned",
    ]);
    expect(state.getProjectRecord(p.id)).toMatchObject({
      lifecycle: "awake",
      missingSince: null,
      archiveReason: null,
    });
  });

  it("an idle-archived project is not restored when its folder goes away and comes back", async () => {
    const p = seed("idler", { idleDays: 40 });
    state.commitArchive(p.id, NOW, 1, "schedule");
    rmSync(p.root, { recursive: true, force: true });
    const h = harness({ mode: "suggest" });
    await h.scheduler.tick();
    mkdirSync(join(p.root, ".git"), { recursive: true });
    at(h, 5 * MIN);
    const report = await h.scheduler.tick();
    expect(report.plan.actions).toEqual([]);
    expect(h.lifecycle.calls).toEqual([]);
    expect(state.getProjectRecord(p.id)?.lifecycle).toBe("archived");
  });

  it("auto: the re-check drops the archive when the folder came back meanwhile", async () => {
    const p = seedGone("back", { idleDays: 10 });
    const h = harness({ missingGraceMinutes: 0 });
    // The battery gate runs between planning and the first archive: the
    // folder reappears right there (a volume mounted mid-tick).
    const scheduler = new LifecycleScheduler({
      lifecycle: h.lifecycle.port,
      state,
      discovery: new WorkspaceDiscovery([ws], { cacheTtlMs: 0 }),
      reconciler: { status: () => ({ running: false, currentProjectId: null }) as never },
      policy: () => h.policy,
      paths,
      backgroundGate: {
        allow: async () => {
          mkdirSync(join(p.root, ".git"), { recursive: true });
          return true;
        },
      },
      clock: () => NOW,
      footprintBytes: () => 0,
      indexBytes: () => 0,
      log: () => undefined,
    });
    const report = await scheduler.tick();
    expect(report.plan.actions.map((a) => a.reason)).toEqual(["folder-missing"]);
    expect(report.skipped.map((a) => a.projectName)).toEqual(["back"]);
    expect(h.lifecycle.calls).toEqual([]);
  });
});

describe("LifecycleScheduler: orphans outside the roots (#616)", () => {
  /** Recorded and opted in, root still a directory, but no marker: no longer discovered. */
  function seedUnmarked(name: string, s: Seed = {}): Project {
    const p = seed(name, s);
    rmSync(join(p.root, ".git"), { recursive: true, force: true });
    return p;
  }

  it("plans as not opted in: never slept, never woken, archived only by the idle-inactive rule", async () => {
    seedUnmarked("idle", { idleDays: 10 }); // would sleep if opted in
    const changed = seedUnmarked("napping", { lifecycle: "sleeping", idleDays: 2 });
    seedUnmarked("old", { idleDays: 40 });
    const h = harness();
    h.mtimes.set(changed.root, NOW.getTime()); // would wake if opted in
    const built = buildPlanInput(
      {
        lifecycle: h.lifecycle.port,
        state,
        discovery: new WorkspaceDiscovery([ws], { cacheTtlMs: 0 }),
        reconciler: { status: () => ({ running: false, currentProjectId: null }) as never },
        policy: () => h.policy,
        paths,
        mtimeMs: (p) => h.mtimes.get(p) ?? null,
      },
      NOW,
    );
    const byName = new Map(built.candidates.map((c) => [c.name, c]));
    for (const name of ["idle", "napping", "old"]) {
      expect(byName.get(name)).toMatchObject({ optedIn: false, missing: false });
    }
    const report = await h.scheduler.tick();
    expect(report.plan.actions.map((a) => `${a.verb}:${a.projectName}:${a.reason}`)).toEqual([
      "archive:old:idle-inactive",
    ]);
    // The executor's re-check agrees (orphan → not opted in), so it runs.
    expect(h.lifecycle.calls).toEqual(["archive:old:schedule"]);
    expect(report.skipped).toEqual([]);
  });
});

describe("buildPlanInput", () => {
  function input(h: Harness) {
    return buildPlanInput(
      {
        lifecycle: h.lifecycle.port,
        state,
        discovery: new WorkspaceDiscovery([ws], { cacheTtlMs: 0 }),
        reconciler: { status: () => ({ running: false, currentProjectId: null }) as never },
        policy: () => h.policy,
        paths,
        mtimeMs: (p) => h.mtimes.get(p) ?? null,
        footprintBytes: () => 7,
        indexBytes: () => 1_000,
      },
      NOW,
    );
  }

  it("changedOnDisk: .git/index newer than lifecycle_changed_at wakes; older does not", async () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const h = harness({ mode: "suggest" });
    const gitIndex = join(ws, "sleepy", ".git", "index");
    h.mtimes.set(gitIndex, daysAgo(1).getTime());
    expect(input(h).candidates[0]?.changedOnDisk).toBe(true);
    h.mtimes.set(gitIndex, daysAgo(3).getTime());
    expect(input(h).candidates[0]?.changedOnDisk).toBe(false);
    expect((await h.scheduler.tick()).plan.actions).toEqual([]);
  });

  it("changedOnDisk: a missing .git/index falls back to the root mtime", () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    const h = harness();
    h.mtimes.set(join(ws, "sleepy"), daysAgo(1).getTime());
    expect(input(h).candidates[0]?.changedOnDisk).toBe(true);
  });

  it("changedOnDisk is false for an awake project", () => {
    seed("awake", { idleDays: 2 });
    const h = harness();
    h.mtimes.set(join(ws, "awake"), NOW.getTime());
    expect(input(h).candidates[0]?.changedOnDisk).toBe(false);
  });

  it("the default mtime reader stats real files", () => {
    seed("sleepy", { lifecycle: "sleeping", idleDays: 2 });
    writeFileSync(join(ws, "sleepy", ".git", "index"), "x");
    const built = buildPlanInput(
      {
        lifecycle: fakeLifecycle().port,
        state,
        discovery: new WorkspaceDiscovery([ws], { cacheTtlMs: 0 }),
        reconciler: { status: () => ({ running: false, currentProjectId: null }) as never },
        policy: () => harness().policy,
        paths,
      },
      NOW,
    );
    // Written just now, after lifecycle_changed_at (two days ago).
    expect(built.candidates[0]?.changedOnDisk).toBe(true);
  });

  it("never-recorded projects never appear; orphans do, flagged missing when the root is gone (#616)", () => {
    seed("kept", { idleDays: 50 });
    const orphan = seed("orphan", { idleDays: 50 });
    rmSync(orphan.root, { recursive: true, force: true });
    mkdirSync(join(ws, "fresh", ".git"), { recursive: true }); // discovered, no row
    // Recorded, root still a directory, but no marker any more: outside-roots.
    const unmarked = seed("unmarked", { active: false, idleDays: 50 });
    rmSync(join(unmarked.root, ".git"), { recursive: true, force: true });
    const h = harness();
    const byName = new Map(input(h).candidates.map((c) => [c.name, c]));
    expect([...byName.keys()].sort()).toEqual(["kept", "orphan", "unmarked"]);
    expect(byName.get("kept")?.missing).toBe(false);
    expect(byName.get("orphan")).toMatchObject({ missing: true, changedOnDisk: false });
    expect(byName.get("unmarked")?.missing).toBe(false);
  });

  it("not-opted-in known projects are candidates; busy, data and bytes come from state", () => {
    seed("on", { idleDays: 1, files: 3 });
    seed("off", { active: false, idleDays: 1, files: 1 });
    const pending = seed("pending", { idleDays: 1, files: 0 });
    state.markProjectRebuildPending(pending.id, NOW);
    const h = harness();
    const byName = new Map(input(h).candidates.map((c) => [c.name, c]));
    expect(byName.get("on")).toMatchObject({ optedIn: true, hasData: true, indexBytes: 750 });
    expect(byName.get("off")).toMatchObject({ optedIn: false, hasData: true, indexBytes: 250 });
    expect(byName.get("pending")).toMatchObject({ busy: true, hasData: false, indexBytes: 0 });
    expect(input(h).footprintBytes).toBe(7);
  });

  it("a project with an op in flight in the service is busy", () => {
    const p = seed("x", { idleDays: 50 });
    const h = harness();
    h.lifecycle.inflight = [
      { projectId: p.id, op: "restoring", reason: "use", startedAt: NOW.toISOString() },
    ];
    expect(input(h).candidates[0]?.busy).toBe(true);
  });
});

describe("LifecycleScheduler: logging (R15)", () => {
  it("an unchanged plan logs once across ticks; a changed plan logs again", async () => {
    seed("idle", { idleDays: 10 });
    const h = harness({ mode: "suggest" });
    await h.scheduler.tick();
    await h.scheduler.tick();
    expect(h.logs).toEqual(["[loctx lifecycle] suggest: sleep idle (footprint 0 B)"]);
    seed("old", { idleDays: 40 });
    await h.scheduler.tick();
    expect(h.logs).toHaveLength(2);
    expect(h.logs[1]).toBe("[loctx lifecycle] suggest: sleep idle; archive old (footprint 0 B)");
  });

  it("an empty first plan logs nothing; a plan that empties logs once", async () => {
    const p = seed("idle", { idleDays: 1 });
    const h = harness({ mode: "suggest" });
    await h.scheduler.tick();
    expect(h.logs).toEqual([]);
    state.setProjectLifecycle(p.id, "awake", daysAgo(10));
    await h.scheduler.tick();
    state.touchProject(p.id, NOW);
    await h.scheduler.tick();
    await h.scheduler.tick();
    expect(h.logs).toHaveLength(2);
    expect(h.logs[1]).toBe("[loctx lifecycle] suggest: no actions (footprint 0 B)");
  });

  it("the line carries footprint, budget and over-budget", async () => {
    seed("s", { lifecycle: "sleeping", idleDays: 3 });
    const h = harness({ mode: "suggest", diskBudgetMb: 1024 });
    h.footprint = 2 * 1024 * BYTES_PER_MB;
    await h.scheduler.tick();
    // 100 MB attributed to one project frees 60 MB: still over 1 GB.
    expect(h.logs).toEqual([
      "[loctx lifecycle] suggest: archive s (footprint 2.0 GB, budget 1.0 GB, over budget)",
    ]);
  });
});
