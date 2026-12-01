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
  missingOutlookOf,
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
  missingFolder: "archive",
  missingGraceMinutes: 60,
  missingPurgeAfterDays: 30,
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
    missingSince: null,
    archiveReason: null,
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
    /** `verb:name:reason:auto|listed` */
    readonly want: ReadonlyArray<string>;
  }
  const minsAgo = (m: number): string => ago(m * 60_000);
  /** Missing for `m` minutes. */
  const gone = (m: number, over: Partial<PlanCandidate> = {}): Partial<PlanCandidate> => ({
    missing: true,
    missingSince: minsAgo(m),
    ...over,
  });
  const full = (actions: ReadonlyArray<PlannedAction>): string[] =>
    actions.map((a) => `${a.verb}:${a.projectName}:${a.reason}:${a.automatic ? "auto" : "listed"}`);

  const MODES = ["suggest", "auto"] as const;
  const rows: ReadonlyArray<Row> = [
    // mode off disables the missing-folder policy too.
    ...(["archive", "purge", "suggest", "ignore"] as const).map((missingFolder) => ({
      name: `off × ${missingFolder}: nothing`,
      c: gone(10_000),
      policy: { mode: "off" as const, missingFolder },
      want: [],
    })),
    // archive: grace boundary, in suggest and auto alike, automatic.
    ...MODES.flatMap((mode) => [
      {
        name: `${mode} × archive: one minute short of the grace: nothing (never a sleep)`,
        c: gone(59, { lastActivityAt: daysAgo(90) }),
        policy: { mode },
        want: [],
      },
      {
        name: `${mode} × archive: at the grace: automatic archive`,
        c: gone(60),
        policy: { mode },
        want: ["archive:p:folder-missing:auto"],
      },
      {
        name: `${mode} × purge: at the grace: automatic purge`,
        c: gone(60),
        policy: { mode, missingFolder: "purge" as const },
        want: ["purge:p:folder-missing:auto"],
      },
      {
        name: `${mode} × purge: short of the grace: nothing`,
        c: gone(59),
        policy: { mode, missingFolder: "purge" as const },
        want: [],
      },
      {
        name: `${mode} × suggest: listed at once, not automatic`,
        c: gone(0),
        policy: { mode, missingFolder: "suggest" as const },
        want: ["archive:p:folder-missing:listed"],
      },
      {
        name: `${mode} × ignore: nothing, ever`,
        c: gone(100_000, { lastActivityAt: daysAgo(400) }),
        policy: { mode, missingFolder: "ignore" as const },
        want: [],
      },
    ]),
    {
      name: "grace 0: archived on the first tick",
      c: gone(0),
      policy: { missingGraceMinutes: 0 },
      want: ["archive:p:folder-missing:auto"],
    },
    {
      name: "not yet stamped (missingSince null) counts as missing for 0 minutes",
      c: { missing: true },
      want: [],
    },
    {
      name: "not opted in still archives",
      c: gone(120, { optedIn: false }),
      want: ["archive:p:folder-missing:auto"],
    },
    {
      name: "sleeping and changed on disk: archive, never a wake",
      c: gone(120, { lifecycle: "sleeping", changedOnDisk: true }),
      want: ["archive:p:folder-missing:auto"],
    },
    { name: "pinned: left alone", c: gone(100_000, { pinned: true }), want: [] },
    {
      name: "pinned under purge: left alone",
      c: gone(100_000, { pinned: true }),
      policy: { missingFolder: "purge" },
      want: [],
    },
    { name: "busy: left alone", c: gone(100_000, { busy: true }), want: [] },
    { name: "no data: nothing to archive", c: gone(120, { hasData: false }), want: [] },
    {
      name: "no data under purge: the record is purged",
      c: gone(120, { hasData: false }),
      policy: { missingFolder: "purge" },
      want: ["purge:p:folder-missing:auto"],
    },
    // Retention of an archive whose folder stays missing.
    {
      name: "archived, missing one minute short of 30 days: kept",
      c: gone(30 * 24 * 60 - 1, { lifecycle: "archived", indexBytes: 0 }),
      want: [],
    },
    {
      name: "archived, missing 30 days: purged (missing-retention)",
      c: gone(30 * 24 * 60, { lifecycle: "archived", indexBytes: 0 }),
      want: ["purge:p:missing-retention:auto"],
    },
    {
      name: "missing_purge_after_days 0 keeps the archive forever",
      c: gone(10_000_000, { lifecycle: "archived", indexBytes: 0 }),
      policy: { missingPurgeAfterDays: 0 },
      want: [],
    },
    {
      name: "pinned archive past retention: kept",
      c: gone(10_000_000, { lifecycle: "archived", indexBytes: 0, pinned: true }),
      want: [],
    },
    // Folder back.
    {
      name: "archived while missing, folder back: automatic restore",
      c: { lifecycle: "archived", archiveReason: "folder-missing", indexBytes: 0 },
      want: ["restore:p:folder-returned:auto"],
    },
    {
      name: "folder back restores a pinned project too",
      c: { lifecycle: "archived", archiveReason: "folder-missing", pinned: true, indexBytes: 0 },
      want: ["restore:p:folder-returned:auto"],
    },
    {
      name: "an idle-archived project is not restored when its folder is present",
      c: {
        lifecycle: "archived",
        archiveReason: "schedule",
        indexBytes: 0,
        lastActivityAt: daysAgo(90),
      },
      want: [],
    },
    {
      name: "archived while missing, still missing: no restore",
      c: gone(60, { lifecycle: "archived", archiveReason: "folder-missing", indexBytes: 0 }),
      want: [],
    },
    {
      name: "folder back but busy: nothing yet",
      c: { lifecycle: "archived", archiveReason: "folder-missing", busy: true, indexBytes: 0 },
      want: [],
    },
  ];

  it.each(rows)("$name", ({ c, policy, want }) => {
    expect(full(plan([cand("p", c)], policy).actions)).toEqual(want);
  });

  it("idle rules stay listed in suggest; a missing archive is automatic next to them", () => {
    const p = plan([
      cand("old", { lastActivityAt: daysAgo(40), indexBytes: 1_000 }),
      cand("gone", { ...gone(120), lastActivityAt: daysAgo(50), indexBytes: 2_000 }),
    ]);
    expect(full(p.actions)).toEqual([
      "archive:gone:folder-missing:auto",
      "archive:old:idle:listed",
    ]);
    expect(p.actions[0]?.missingMinutes).toBe(120);
    expect(p.actions[1]?.missingMinutes).toBeNull();
  });

  it("a purge frees the whole index share; a restore comes before sleeps", () => {
    const p = plan(
      [
        cand("drop", { ...gone(120), indexBytes: 5_000 }),
        cand("back", { lifecycle: "archived", archiveReason: "folder-missing", indexBytes: 0 }),
        cand("idle", { lastActivityAt: daysAgo(8) }),
      ],
      { missingFolder: "purge" },
      10_000,
    );
    expect(full(p.actions)).toEqual([
      "restore:back:folder-returned:auto",
      "sleep:idle:idle:listed",
      "purge:drop:folder-missing:auto",
    ]);
    expect(p.projectedBytes).toBe(5_000);
  });

  it("missingOutlookOf says what happens and when", () => {
    const at = (m: number): string => new Date(NOW.getTime() + m * 60_000).toISOString();
    const base = { missing: true, pinned: false, lifecycle: "awake" as const, hasData: true };
    const policy = { ...POLICY };
    expect(missingOutlookOf({ ...base, missingSince: minsAgo(17) }, policy, NOW)).toEqual({
      verb: "archive",
      reason: "folder-missing",
      at: at(43),
    });
    expect(
      missingOutlookOf({ ...base, lifecycle: "archived", missingSince: minsAgo(60) }, policy, NOW),
    ).toEqual({ verb: "purge", reason: "missing-retention", at: at(30 * 24 * 60 - 60) });
    expect(
      missingOutlookOf(
        { ...base, missingSince: null },
        { ...policy, missingFolder: "suggest" },
        NOW,
      ),
    ).toEqual({ verb: "archive", reason: "folder-missing", at: null });
    expect(missingOutlookOf({ ...base, missingSince: null }, { ...policy, mode: "off" }, NOW)).toBe(
      null,
    );
    expect(missingOutlookOf({ ...base, pinned: true, missingSince: null }, policy, NOW)).toBe(null);
    expect(
      missingOutlookOf(
        { ...base, lifecycle: "archived", missingSince: null },
        { ...policy, missingPurgeAfterDays: 0 },
        NOW,
      ),
    ).toBe(null);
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
  // #616: sleeping, waking or restoring a missing folder frees or brings nothing.
  if (c.missing && a.verb !== "archive" && a.verb !== "purge") return "missing";
  // #616: purge takes any state; restore needs an archive.
  if (a.verb === "purge") return null;
  if (a.verb === "restore") return c.lifecycle === "archived" ? null : "wrong_state";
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
          missingSince: r() < 0.9 ? ago(Math.floor(r() * 40 * DAY_MS)) : null,
          archiveReason:
            lifecycle === "archived" ? pick([null, "folder-missing", "schedule", "user"]) : null,
        });
      });
      const policy: LifecyclePolicy = {
        mode: pick(MODES),
        sleepAfterDays: pick([0, 1, 3, 7, 14]),
        archiveAfterDays: pick([0, 1, 3, 7, 30]),
        diskBudgetMb: pick([0, 1, 50, 200]),
        missingFolder: pick(["archive", "purge", "suggest", "ignore"] as const),
        missingGraceMinutes: pick([0, 30, 60, 1440]),
        missingPurgeAfterDays: pick([0, 1, 30]),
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
        if (a.verb !== "wake" && a.verb !== "restore") expect(c.pinned, ctx).toBe(false);
        expect(rejection(a, c), `${ctx} ${a.verb} ${a.projectName}`).toBeNull();
        // #616: the missing-folder actions, and only they, are automatic.
        const missingAction =
          a.reason === "folder-missing" ||
          a.reason === "missing-retention" ||
          a.reason === "folder-returned";
        const acting = policy.missingFolder === "archive" || policy.missingFolder === "purge";
        expect(a.automatic, ctx).toBe(missingAction && acting);
        if (a.reason === "folder-missing" || a.reason === "missing-retention") {
          expect(c.missing, ctx).toBe(true);
          expect(policy.missingFolder, ctx).not.toBe("ignore");
          const missingMs =
            c.missingSince === null ? 0 : NOW.getTime() - Date.parse(c.missingSince);
          if (a.automatic && a.reason === "folder-missing") {
            expect(missingMs, ctx).toBeGreaterThanOrEqual(policy.missingGraceMinutes * 60_000);
          }
          if (a.reason === "missing-retention") {
            expect(policy.missingPurgeAfterDays, ctx).toBeGreaterThan(0);
            expect(missingMs, ctx).toBeGreaterThanOrEqual(policy.missingPurgeAfterDays * DAY_MS);
          }
        }
        if (a.reason === "folder-returned") {
          expect(c.missing, ctx).toBe(false);
          expect(c.archiveReason, ctx).toBe("folder-missing");
        }
      }
      if (p.budgetBytes !== null) {
        expect(p.overBudget, ctx).toBe(p.projectedBytes > p.budgetBytes);
      }
    }
  });
});
