/**
 * planLifecycle (#595): the pure decision over a snapshot. Table-driven
 * over the age rules (R6..R9, R11), the exclusions (R5), the disk
 * budget (R10) and the output order, with a fixed `now`. A seeded
 * property test checks that no plan ever holds an action the #593 /
 * #594 state machine would reject.
 */

import { describe, expect, it } from "vitest";
import {
  ARCHIVE_SIZE_RATIO,
  BYTES_PER_MB,
  DAY_MS,
  type LifecyclePlanInput,
  type LifecyclePolicy,
  type PlanCandidate,
  type PlannedAction,
  planLifecycle,
} from "../../src/lifecycle/plan.js";
import { projectId } from "../../src/models.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const HOUR_MS = 3_600_000;

/** ISO stamp `ms` before NOW. */
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const daysAgo = (d: number): string => ago(d * DAY_MS);

const POLICY: LifecyclePolicy = Object.freeze({
  mode: "suggest",
  sleepAfterDays: 7,
  archiveAfterDays: 30,
  diskBudgetMb: 0,
});

function cand(name: string, over: Partial<PlanCandidate> = {}): PlanCandidate {
  return Object.freeze({
    id: projectId(name),
    name,
    optedIn: true,
    lifecycle: "awake",
    pinned: false,
    busy: false,
    lastActivityAt: null,
    lifecycleChangedAt: null,
    hasData: true,
    indexBytes: 1_000_000,
    changedOnDisk: false,
    missing: false,
    ...over,
  });
}

function plan(
  candidates: ReadonlyArray<PlanCandidate>,
  policy: Partial<LifecyclePolicy> = {},
  footprintBytes = 0,
) {
  return planLifecycle({ now: NOW, policy: { ...POLICY, ...policy }, candidates, footprintBytes });
}

const brief = (actions: ReadonlyArray<PlannedAction>): string[] =>
  actions.map((a) => `${a.verb}:${a.projectName}:${a.reason}`);

describe("planLifecycle: age rules", () => {
  interface Row {
    readonly name: string;
    readonly c: Partial<PlanCandidate>;
    readonly policy?: Partial<LifecyclePolicy>;
    readonly want: ReadonlyArray<string>;
  }
  const rows: ReadonlyArray<Row> = [
    // R2
    {
      name: "off plans nothing for a project that would otherwise sleep",
      c: { lastActivityAt: daysAgo(10) },
      policy: { mode: "off" },
      want: [],
    },
    // R6
    {
      name: "sleeps at exactly sleep_after_days",
      c: { lastActivityAt: daysAgo(7) },
      want: ["sleep:p:idle"],
    },
    {
      name: "does not sleep one millisecond earlier",
      c: { lastActivityAt: ago(7 * DAY_MS - 1) },
      want: [],
    },
    {
      name: "sleep_after_days: 0 never sleeps",
      c: { lastActivityAt: daysAgo(20) },
      policy: { sleepAfterDays: 0 },
      want: [],
    },
    {
      name: "auto mode plans the same as suggest",
      c: { lastActivityAt: daysAgo(8) },
      policy: { mode: "auto" },
      want: ["sleep:p:idle"],
    },
    // R7
    {
      name: "awake past the archive threshold: one archive, not sleep plus archive",
      c: { lastActivityAt: daysAgo(31) },
      want: ["archive:p:idle"],
    },
    {
      name: "archives at exactly archive_after_days",
      c: { lastActivityAt: daysAgo(30) },
      want: ["archive:p:idle"],
    },
    {
      name: "sleeping past the archive threshold archives",
      c: { lifecycle: "sleeping", lastActivityAt: daysAgo(40) },
      want: ["archive:p:idle"],
    },
    {
      name: "sleeping under the archive threshold: nothing",
      c: { lifecycle: "sleeping", lastActivityAt: daysAgo(20) },
      want: [],
    },
    {
      name: "archive_after_days: 0 never archives by age; the sleep still applies",
      c: { lastActivityAt: daysAgo(400) },
      policy: { archiveAfterDays: 0 },
      want: ["sleep:p:idle"],
    },
    {
      name: "archive_after_days 3 below sleep_after_days 7: no archive at 3 days",
      c: { lastActivityAt: daysAgo(3) },
      policy: { archiveAfterDays: 3, sleepAfterDays: 7 },
      want: [],
    },
    {
      name: "archive_after_days 3 below sleep_after_days 7: archive at 7 days",
      c: { lastActivityAt: daysAgo(7) },
      policy: { archiveAfterDays: 3, sleepAfterDays: 7 },
      want: ["archive:p:idle"],
    },
    {
      name: "sleep disabled: archive_after_days applies unclamped",
      c: { lastActivityAt: daysAgo(3) },
      policy: { archiveAfterDays: 3, sleepAfterDays: 0 },
      want: ["archive:p:idle"],
    },
    {
      name: "an opted-in project without data sleeps but never archives",
      c: { lastActivityAt: daysAgo(90), hasData: false },
      want: ["sleep:p:idle"],
    },
    {
      name: "an archived project gets nothing",
      c: { lifecycle: "archived", lastActivityAt: daysAgo(90), indexBytes: 0 },
      want: [],
    },
    // R8
    {
      name: "not opted in, with data, idle past the threshold: archive idle-inactive",
      c: { optedIn: false, lastActivityAt: daysAgo(30) },
      want: ["archive:p:idle-inactive"],
    },
    {
      name: "not opted in without data: nothing",
      c: { optedIn: false, hasData: false, lastActivityAt: daysAgo(90) },
      want: [],
    },
    {
      name: "not opted in under the threshold: nothing (never slept)",
      c: { optedIn: false, lastActivityAt: daysAgo(29) },
      want: [],
    },
    {
      name: "not opted in and already archived: nothing",
      c: { optedIn: false, lifecycle: "archived", lastActivityAt: daysAgo(90), indexBytes: 0 },
      want: [],
    },
    {
      name: "not opted in with archive_after_days 0: nothing",
      c: { optedIn: false, lastActivityAt: daysAgo(90) },
      policy: { archiveAfterDays: 0 },
      want: [],
    },
    {
      name: "not opted in uses the effective threshold (clamped to sleep)",
      c: { optedIn: false, lastActivityAt: daysAgo(5) },
      policy: { archiveAfterDays: 3, sleepAfterDays: 7 },
      want: [],
    },
    // R9
    {
      name: "a sleeping project changed on disk wakes",
      c: { lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(1) },
      want: ["wake:p:changed-on-disk"],
    },
    {
      name: "wake wins over archive",
      c: { lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(90) },
      want: ["wake:p:changed-on-disk"],
    },
    {
      name: "a pinned sleeping project changed on disk still wakes",
      c: { lifecycle: "sleeping", changedOnDisk: true, pinned: true },
      want: ["wake:p:changed-on-disk"],
    },
    {
      name: "a not-opted-in sleeping project is never woken",
      c: { optedIn: false, lifecycle: "sleeping", changedOnDisk: true, hasData: false },
      want: [],
    },
    // R5
    {
      name: "pinned: no sleep",
      c: { pinned: true, lastActivityAt: daysAgo(10) },
      want: [],
    },
    {
      name: "pinned: no archive",
      c: { pinned: true, lastActivityAt: daysAgo(90) },
      want: [],
    },
    {
      name: "busy: no action of any kind",
      c: { busy: true, lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(90) },
      want: [],
    },
    {
      name: "busy awake project: no sleep",
      c: { busy: true, lastActivityAt: daysAgo(10) },
      want: [],
    },
    // R11
    {
      name: "idle falls back to lifecycleChangedAt",
      c: { lastActivityAt: null, lifecycleChangedAt: daysAgo(8) },
      want: ["sleep:p:idle"],
    },
    {
      name: "lastActivityAt wins over an older lifecycleChangedAt",
      c: { lastActivityAt: daysAgo(1), lifecycleChangedAt: daysAgo(100) },
      want: [],
    },
    {
      name: "neither stamp: idle 0",
      c: { lastActivityAt: null, lifecycleChangedAt: null },
      policy: { sleepAfterDays: 1, archiveAfterDays: 1 },
      want: [],
    },
    {
      name: "a stamp in the future counts as idle 0",
      c: { lastActivityAt: new Date(NOW.getTime() + DAY_MS).toISOString() },
      policy: { sleepAfterDays: 1 },
      want: [],
    },
  ];

  it.each(rows)("$name", ({ c, policy, want }) => {
    expect(brief(plan([cand("p", c)], policy).actions)).toEqual(want);
  });

  it("idleDays is floored and wake/sleep free nothing", () => {
    const p = plan([
      cand("s", { lastActivityAt: ago(7 * DAY_MS + 23 * HOUR_MS) }),
      cand("w", { lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(2) }),
    ]);
    expect(p.actions.map((a) => [a.projectName, a.idleDays, a.freesBytes])).toEqual([
      ["w", 2, 0],
      ["s", 7, 0],
    ]);
  });
});

describe("planLifecycle: missing folders (#616)", () => {
  interface Row {
    readonly name: string;
    readonly c: Partial<PlanCandidate>;
    readonly policy?: Partial<LifecyclePolicy>;
    readonly want: ReadonlyArray<string>;
  }
  const gone = (over: Partial<PlanCandidate> = {}): Partial<PlanCandidate> => ({
    missing: true,
    ...over,
  });
  const rows: ReadonlyArray<Row> = [
    {
      name: "off: nothing",
      c: gone({ lastActivityAt: daysAgo(90) }),
      policy: { mode: "off" },
      want: [],
    },
    // R3: suggest archives at once.
    {
      name: "suggest: archive at once, idle 0",
      c: gone({ lastActivityAt: NOW.toISOString() }),
      want: ["archive:p:folder-missing"],
    },
    {
      name: "suggest: archive even with both thresholds 0",
      c: gone(),
      policy: { sleepAfterDays: 0, archiveAfterDays: 0 },
      want: ["archive:p:folder-missing"],
    },
    {
      name: "suggest: not opted in still archives",
      c: gone({ optedIn: false }),
      want: ["archive:p:folder-missing"],
    },
    {
      name: "suggest: sleeping archives (never a wake, even changed on disk)",
      c: gone({ lifecycle: "sleeping", changedOnDisk: true }),
      want: ["archive:p:folder-missing"],
    },
    { name: "suggest: pinned is left alone", c: gone({ pinned: true }), want: [] },
    { name: "suggest: busy is left alone", c: gone({ busy: true }), want: [] },
    { name: "suggest: no data, nothing to archive", c: gone({ hasData: false }), want: [] },
    {
      name: "suggest: already archived, nothing",
      c: gone({ lifecycle: "archived", indexBytes: 0 }),
      want: [],
    },
    // R4: auto waits for the grace.
    {
      name: "auto: one ms short of sleep_after_days: nothing (no sleep either)",
      c: gone({ lastActivityAt: ago(7 * DAY_MS - 1) }),
      policy: { mode: "auto" },
      want: [],
    },
    {
      name: "auto: archives at exactly sleep_after_days",
      c: gone({ lastActivityAt: daysAgo(7) }),
      policy: { mode: "auto" },
      want: ["archive:p:folder-missing"],
    },
    {
      name: "auto: sleep_after_days 0 falls back to archive_after_days (short)",
      c: gone({ lastActivityAt: daysAgo(29) }),
      policy: { mode: "auto", sleepAfterDays: 0 },
      want: [],
    },
    {
      name: "auto: sleep_after_days 0 falls back to archive_after_days (due)",
      c: gone({ lastActivityAt: daysAgo(30) }),
      policy: { mode: "auto", sleepAfterDays: 0 },
      want: ["archive:p:folder-missing"],
    },
    {
      name: "auto: both thresholds 0 never archives",
      c: gone({ lastActivityAt: daysAgo(900) }),
      policy: { mode: "auto", sleepAfterDays: 0, archiveAfterDays: 0 },
      want: [],
    },
    {
      name: "auto: pinned is left alone past the grace",
      c: gone({ pinned: true, lastActivityAt: daysAgo(90) }),
      policy: { mode: "auto" },
      want: [],
    },
    {
      name: "auto: busy is left alone past the grace",
      c: gone({ busy: true, lastActivityAt: daysAgo(90) }),
      policy: { mode: "auto" },
      want: [],
    },
    {
      name: "auto: a sleeping missing project archives after the grace",
      c: gone({ lifecycle: "sleeping", lastActivityAt: daysAgo(8) }),
      policy: { mode: "auto" },
      want: ["archive:p:folder-missing"],
    },
  ];

  it.each(rows)("$name", ({ c, policy, want }) => {
    expect(brief(plan([cand("p", c)], policy).actions)).toEqual(want);
  });

  it("a missing archive frees bytes like any archive and sorts with the age archives", () => {
    const p = plan(
      [
        cand("old", { lastActivityAt: daysAgo(40), indexBytes: 1_000 }),
        cand("gone", { missing: true, lastActivityAt: daysAgo(50), indexBytes: 2_000 }),
      ],
      {},
      10_000,
    );
    expect(brief(p.actions)).toEqual(["archive:gone:folder-missing", "archive:old:idle"]);
    expect(p.projectedBytes).toBe(
      10_000 -
        Math.round(1_000 * (1 - ARCHIVE_SIZE_RATIO)) -
        Math.round(2_000 * (1 - ARCHIVE_SIZE_RATIO)),
    );
  });
});

describe("planLifecycle: projection", () => {
  it("projectedBytes subtracts the archive estimate (ARCHIVE_SIZE_RATIO)", () => {
    const p = plan(
      [
        cand("a", { lastActivityAt: daysAgo(40), indexBytes: 1_000 }),
        cand("b", { lastActivityAt: daysAgo(50), indexBytes: 333 }),
        cand("c", { lastActivityAt: daysAgo(8), indexBytes: 5_000 }), // sleep: frees nothing
      ],
      {},
      10_000,
    );
    const freesA = Math.round(1_000 * (1 - ARCHIVE_SIZE_RATIO));
    const freesB = Math.round(333 * (1 - ARCHIVE_SIZE_RATIO));
    expect(p.actions.map((a) => [a.projectName, a.freesBytes])).toEqual([
      ["c", 0],
      ["b", freesB],
      ["a", freesA],
    ]);
    expect(p.projectedBytes).toBe(10_000 - freesA - freesB);
    expect(p.footprintBytes).toBe(10_000);
    expect(p.budgetBytes).toBeNull();
    expect(p.overBudget).toBe(false);
  });

  it("off: no actions and the footprint is the projection", () => {
    const p = plan([cand("a", { lastActivityAt: daysAgo(40) })], { mode: "off" }, 42);
    expect(p).toMatchObject({ mode: "off", actions: [], projectedBytes: 42, footprintBytes: 42 });
  });
});

describe("planLifecycle: disk budget (R10)", () => {
  const MB = BYTES_PER_MB;
  /** Each candidate holds 10 MB live, so an archive frees 6 MB. */
  const big = (name: string, over: Partial<PlanCandidate>): PlanCandidate =>
    cand(name, { indexBytes: 10 * MB, ...over });
  const FREES = Math.round(10 * MB * (1 - ARCHIVE_SIZE_RATIO));

  it("tier order: sleeping, then not opted in, then awake", () => {
    const p = plan(
      [
        big("awake", { lastActivityAt: daysAgo(8) }),
        big("inactive", { optedIn: false, lastActivityAt: daysAgo(2) }),
        big("sleepy", { lifecycle: "sleeping", lastActivityAt: daysAgo(3) }),
      ],
      { diskBudgetMb: 1 },
      100 * MB,
    );
    expect(brief(p.actions)).toEqual([
      "archive:sleepy:budget",
      "archive:inactive:budget",
      "archive:awake:budget",
    ]);
    expect(p.projectedBytes).toBe(100 * MB - 3 * FREES);
    expect(p.overBudget).toBe(true);
  });

  it("least recently active first within a tier, stops once within budget", () => {
    const p = plan(
      [
        big("s3", { lifecycle: "sleeping", lastActivityAt: daysAgo(3) }),
        big("s9", { lifecycle: "sleeping", lastActivityAt: daysAgo(9) }),
        big("s5", { lifecycle: "sleeping", lastActivityAt: daysAgo(5) }),
      ],
      { diskBudgetMb: 90 },
      100 * MB,
    );
    // 100 - 6 = 94 > 90; 94 - 6 = 88 <= 90: two picks.
    expect(brief(p.actions)).toEqual(["archive:s9:budget", "archive:s5:budget"]);
    expect(p.overBudget).toBe(false);
    expect(p.budgetBytes).toBe(90 * MB);
  });

  it("ties in last activity break on id", () => {
    const p = plan(
      [
        big("b", { lifecycle: "sleeping", lastActivityAt: daysAgo(4) }),
        big("a", { lifecycle: "sleeping", lastActivityAt: daysAgo(4) }),
        big("c", { lifecycle: "sleeping", lastActivityAt: daysAgo(4) }),
      ],
      { diskBudgetMb: 1 },
      100 * MB,
    );
    expect(p.actions.map((a) => a.projectName)).toEqual(["a", "b", "c"]);
  });

  it("never takes a project active within the last 24 hours (23h59m vs 24h01m)", () => {
    const p = plan(
      [
        big("recent", { optedIn: false, lastActivityAt: ago(23 * HOUR_MS + 59 * 60_000) }),
        big("older", { optedIn: false, lastActivityAt: ago(24 * HOUR_MS + 60_000) }),
      ],
      { diskBudgetMb: 1 },
      100 * MB,
    );
    expect(brief(p.actions)).toEqual(["archive:older:budget"]);
    expect(p.overBudget).toBe(true);
  });

  it("awake tier needs max(sleep_after_days, 1 day) idle", () => {
    const p = plan(
      [big("five", { lastActivityAt: daysAgo(5) }), big("two", { lastActivityAt: daysAgo(2) })],
      { diskBudgetMb: 1, sleepAfterDays: 5 },
      100 * MB,
    );
    // five is planned to sleep; the budget archive replaces it. two is too fresh.
    expect(brief(p.actions)).toEqual(["archive:five:budget"]);
  });

  it("awake tier with sleep disabled still needs a day", () => {
    const p = plan(
      [big("day", { lastActivityAt: ago(DAY_MS) }), big("hour", { lastActivityAt: ago(HOUR_MS) })],
      { diskBudgetMb: 1, sleepAfterDays: 0 },
      100 * MB,
    );
    expect(brief(p.actions)).toEqual(["archive:day:budget"]);
  });

  it("a budget archive replaces a planned sleep", () => {
    const p = plan(
      [big("idle", { lastActivityAt: daysAgo(10) }), big("other", { lastActivityAt: daysAgo(8) })],
      { diskBudgetMb: 95 },
      100 * MB,
    );
    expect(brief(p.actions)).toEqual(["sleep:other:idle", "archive:idle:budget"]);
  });

  it("overBudget when candidates run out; pinned, busy, data-less and archived never picked", () => {
    const p = plan(
      [
        big("pinned", { lifecycle: "sleeping", pinned: true, lastActivityAt: daysAgo(9) }),
        big("busy", { lifecycle: "sleeping", busy: true, lastActivityAt: daysAgo(9) }),
        big("empty", { lifecycle: "sleeping", hasData: false, lastActivityAt: daysAgo(9) }),
        big("gone", { lifecycle: "archived", indexBytes: 0, lastActivityAt: daysAgo(9) }),
      ],
      { diskBudgetMb: 1 },
      100 * MB,
    );
    expect(p.actions).toEqual([]);
    expect(p.overBudget).toBe(true);
    expect(p.projectedBytes).toBe(100 * MB);
  });

  it("an age archive counts toward the budget before any budget pick", () => {
    const p = plan(
      [
        big("old", { lastActivityAt: daysAgo(60) }),
        big("sleepy", { lifecycle: "sleeping", lastActivityAt: daysAgo(3) }),
      ],
      { diskBudgetMb: 95 },
      100 * MB,
    );
    expect(brief(p.actions)).toEqual(["archive:old:idle"]);
    expect(p.overBudget).toBe(false);
  });

  it("a project planned to wake is not archived for budget", () => {
    const p = plan(
      [big("w", { lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(9) })],
      { diskBudgetMb: 1 },
      100 * MB,
    );
    expect(brief(p.actions)).toEqual(["wake:w:changed-on-disk"]);
    expect(p.overBudget).toBe(true);
  });

  it("within budget: no budget archives", () => {
    const p = plan(
      [big("s", { lifecycle: "sleeping", lastActivityAt: daysAgo(9) })],
      { diskBudgetMb: 100 },
      100 * MB,
    );
    expect(p.actions).toEqual([]);
    expect(p.overBudget).toBe(false);
  });
});

describe("planLifecycle: ordering and purity", () => {
  const mixed = (): PlanCandidate[] => [
    cand("arch-b", { lastActivityAt: daysAgo(40) }),
    cand("sleep-b", { lastActivityAt: daysAgo(8) }),
    cand("wake-b", { lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(1) }),
    cand("arch-a", { lastActivityAt: daysAgo(40) }),
    cand("sleep-a", { lastActivityAt: daysAgo(9) }),
    cand("wake-a", { lifecycle: "sleeping", changedOnDisk: true, lastActivityAt: daysAgo(1) }),
    cand("inactive", { optedIn: false, lastActivityAt: daysAgo(45) }),
  ];

  it("wakes, sleeps, age archives; most idle first, then id", () => {
    expect(plan(mixed()).actions.map((a) => a.projectName)).toEqual([
      "wake-a",
      "wake-b",
      "sleep-a",
      "sleep-b",
      "inactive",
      "arch-a",
      "arch-b",
    ]);
  });

  it("is stable under input order", () => {
    const forward = plan(mixed());
    const reversed = plan([...mixed()].reverse());
    expect(reversed).toEqual(forward);
  });

  it("the same input twice gives deep-equal plans; a frozen input is not mutated", () => {
    const candidates = Object.freeze(mixed().map((c) => Object.freeze(c)));
    const input: LifecyclePlanInput = Object.freeze({
      now: NOW,
      policy: Object.freeze({ ...POLICY, diskBudgetMb: 1 }),
      candidates,
      footprintBytes: 50 * BYTES_PER_MB,
    });
    const snapshot = JSON.stringify(input);
    const a = planLifecycle(input);
    const b = planLifecycle(input);
    expect(b).toEqual(a);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(a.computedAt).toBe(NOW.toISOString());
  });
});

// ---- property: never an action the state machine rejects -------------

/** Mulberry32: a tiny seeded PRNG so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * What #593 / #594 would reject for a scheduler-initiated action
 * (reason schedule / budget / changed-on-disk), given the candidate as
 * the row it summarizes. Mirrors ProjectLifecycle.require and
 * ArchiveSteps.checkArchivable; `busy` stands for lifecycle_op,
 * rebuild_pending_at, an in-memory op and the reconciler's project.
 */
function rejection(a: PlannedAction, c: PlanCandidate): string | null {
  if (c.busy) return "busy";
  // #616: sleeping or waking a missing folder frees nothing and wakes nothing.
  if (c.missing && a.verb !== "archive") return "missing";
  if (a.verb === "sleep") {
    if (!c.optedIn) return "not_activated";
    if (c.lifecycle !== "awake") return "wrong_state";
    if (c.pinned) return "pinned";
    return null;
  }
  if (a.verb === "wake") {
    if (!c.optedIn) return "not_activated";
    // An awake wake is a no-op and an archived one a restore; the
    // scheduler only ever means sleeping.
    return c.lifecycle === "sleeping" ? null : "wrong_state";
  }
  if (c.lifecycle === "archived") return "wrong_state";
  if (!c.hasData) return "wrong_state";
  return null;
}

describe("planLifecycle: property", () => {
  const STATES = ["awake", "sleeping", "archived"] as const;
  const MODES = ["off", "suggest", "auto"] as const;

  it("for 500 random workspaces: no pinned (except wake), busy or rejected action; one per project", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const r = rng(seed);
      const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(r() * xs.length)] as T;
      const n = 1 + Math.floor(r() * 12);
      const candidates: PlanCandidate[] = Array.from({ length: n }, (_, i) => {
        const lifecycle = pick(STATES);
        return cand(`p${i}`, {
          optedIn: r() < 0.7,
          lifecycle,
          pinned: r() < 0.2,
          busy: r() < 0.2,
          lastActivityAt: r() < 0.8 ? ago(Math.floor(r() * 60 * DAY_MS)) : null,
          lifecycleChangedAt: r() < 0.8 ? ago(Math.floor(r() * 60 * DAY_MS)) : null,
          hasData: r() < 0.8,
          indexBytes: lifecycle === "archived" ? 0 : Math.floor(r() * 50 * BYTES_PER_MB),
          changedOnDisk: lifecycle === "sleeping" && r() < 0.3,
          missing: r() < 0.25,
        });
      });
      const policy: LifecyclePolicy = {
        mode: pick(MODES),
        sleepAfterDays: pick([0, 1, 3, 7, 14]),
        archiveAfterDays: pick([0, 1, 3, 7, 30]),
        diskBudgetMb: pick([0, 1, 50, 200]),
      };
      const p = planLifecycle({
        now: NOW,
        policy,
        candidates,
        footprintBytes: Math.floor(r() * 400 * BYTES_PER_MB),
      });
      const byId = new Map(candidates.map((c) => [c.id, c]));
      const ctx = `seed ${seed}`;
      if (policy.mode === "off") expect(p.actions, ctx).toEqual([]);
      expect(new Set(p.actions.map((a) => a.projectId)).size, ctx).toBe(p.actions.length);
      for (const a of p.actions) {
        const c = byId.get(a.projectId);
        expect(c, ctx).toBeDefined();
        if (c === undefined) continue;
        expect(c.busy, ctx).toBe(false);
        if (a.verb !== "wake") expect(c.pinned, ctx).toBe(false);
        expect(rejection(a, c), `${ctx} ${a.verb} ${a.projectName}`).toBeNull();
        // #616: a folder-missing archive only for a missing root, and in
        // auto only past the grace (sleep_after_days, else archive_after_days).
        if (a.reason === "folder-missing") {
          expect(c.missing, ctx).toBe(true);
          if (policy.mode === "auto") {
            const graceDays =
              policy.sleepAfterDays > 0 ? policy.sleepAfterDays : policy.archiveAfterDays;
            expect(graceDays, ctx).toBeGreaterThan(0);
            expect(a.idleDays, ctx).toBeGreaterThanOrEqual(graceDays);
          }
        }
      }
      if (p.budgetBytes !== null) {
        expect(p.overBudget, ctx).toBe(p.projectedBytes > p.budgetBytes);
      }
    }
  });
});
