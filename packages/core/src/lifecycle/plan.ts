/**
 * The lifecycle scheduler's decision (#595): a pure function from a
 * snapshot of the workspace to a plan of wakes, sleeps, archives,
 * restores and purges.
 *
 * `planLifecycle` reads nothing but its input: no I/O, no clock, no
 * randomness. The same input gives a deep-equal plan, which is what
 * makes the rules table-testable without a daemon. All measurement
 * (inventory, mtimes, disk sizes) happens in `buildPlanInput`
 * (`scheduler.ts`); all execution in `LifecycleScheduler.tick`.
 *
 * Two policies share the plan (#616): `mode` governs the idle rules
 * (sleep, idle archive, disk budget), which `auto` executes and
 * `suggest` only lists; `missing_folder` governs projects whose folder
 * is gone, and its actions are `automatic`: executed in `suggest` and
 * `auto` alike. `mode: off` plans nothing at all.
 */

import type { ProjectId } from "../models.js";
import type { LifecycleState } from "./types.js";

export type LifecycleMode = "off" | "suggest" | "auto";

export const LIFECYCLE_MODES: ReadonlyArray<LifecycleMode> = Object.freeze([
  "off",
  "suggest",
  "auto",
]);

/**
 * #616: what happens to a project whose folder is missing. `archive`
 * and `purge` act once it has been missing for the grace; `suggest`
 * lists an archive at once; `ignore` does nothing.
 */
export type MissingFolderPolicy = "archive" | "purge" | "suggest" | "ignore";

export const MISSING_FOLDER_POLICIES: ReadonlyArray<MissingFolderPolicy> = Object.freeze([
  "archive",
  "purge",
  "suggest",
  "ignore",
]);

export interface LifecyclePolicy {
  readonly mode: LifecycleMode;
  readonly sleepAfterDays: number;
  readonly archiveAfterDays: number;
  readonly diskBudgetMb: number;
  /** #616 */
  readonly missingFolder: MissingFolderPolicy;
  /** #616: minutes a folder must have been missing before archive / purge. */
  readonly missingGraceMinutes: number;
  /** #616: days an archive of a still-missing project is kept; 0 = forever. */
  readonly missingPurgeAfterDays: number;
}

export interface PlanCandidate {
  readonly id: ProjectId;
  readonly name: string;
  /** `projects.active` (false for every orphan, #616): the user's opt-in. */
  readonly optedIn: boolean;
  readonly lifecycle: LifecycleState;
  readonly pinned: boolean;
  /**
   * Reconciler's current project, `rebuild_pending_at` set, or a
   * lifecycle op in flight or persisted (R5).
   */
  readonly busy: boolean;
  readonly lastActivityAt: string | null;
  readonly lifecycleChangedAt: string | null;
  /** files > 0 */
  readonly hasData: boolean;
  /** Attributed live index bytes; 0 when archived. */
  readonly indexBytes: number;
  /** R9: `.git/index` or root mtime newer than `lifecycleChangedAt`; false unless sleeping. */
  readonly changedOnDisk: boolean;
  /**
   * #616: the recorded root is not an existing directory (deleted,
   * moved, or on an unmounted volume). Never slept or woken.
   */
  readonly missing: boolean;
  /** #616: when the root was first seen missing (`projects.missing_since`). */
  readonly missingSince: string | null;
  /** #616: `projects.archive_reason`; `folder-missing` restores when the folder is back. */
  readonly archiveReason: string | null;
}

export interface LifecyclePlanInput {
  readonly now: Date;
  readonly policy: LifecyclePolicy;
  readonly candidates: ReadonlyArray<PlanCandidate>;
  /** vectors + state DB + sidecars + archives, bytes. */
  readonly footprintBytes: number;
}

export type PlanReason =
  | "idle"
  | "idle-inactive"
  | "budget"
  | "changed-on-disk"
  /** #616: the folder is missing (archive, purge or a suggestion). */
  | "folder-missing"
  /** #616: the folder of a project archived while missing is back (restore). */
  | "folder-returned"
  /** #616: an archive of a still-missing project outlived `missing_purge_after_days`. */
  | "missing-retention";

export type PlanVerb = "wake" | "sleep" | "archive" | "restore" | "purge";

export interface PlannedAction {
  readonly verb: PlanVerb;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly reason: PlanReason;
  /** Whole days idle (`Math.floor`). */
  readonly idleDays: number;
  /** Estimated bytes an archive or purge frees; 0 otherwise. */
  readonly freesBytes: number;
  /**
   * #616: the missing-folder policy's own actions (archive, purge,
   * restore on return): executed in `suggest` mode too. Idle and budget
   * actions are not: only `auto` executes them.
   */
  readonly automatic: boolean;
  /** #616: whole minutes the folder has been missing; null unless missing. */
  readonly missingMinutes: number | null;
}

export interface LifecyclePlan {
  readonly computedAt: string;
  readonly mode: LifecycleMode;
  readonly actions: ReadonlyArray<PlannedAction>;
  readonly footprintBytes: number;
  /** null when `disk_budget_mb` is 0. */
  readonly budgetBytes: number | null;
  readonly projectedBytes: number;
  readonly overBudget: boolean;
}

export const DAY_MS = 86_400_000;
export const MINUTE_MS = 60_000;
/** A budget archive never takes a project used within this window. */
export const BUDGET_MIN_IDLE_MS = DAY_MS;
/** Expected archive size as a share of live bytes (#594 estimate). */
export const ARCHIVE_SIZE_RATIO = 0.4;
/** `disk_budget_mb` unit: MiB, like every other size loctx prints. */
export const BYTES_PER_MB = 1024 * 1024;

/** The thresholds in ms after the 0-disables and clamp rules (R6, R7; #616). */
export interface Thresholds {
  readonly sleepMs: number;
  readonly archiveMs: number;
  readonly missingFolder: MissingFolderPolicy;
  /** #616: how long a folder must be missing before archive / purge. */
  readonly missingGraceMs: number;
  /** #616: how long a still-missing archive is kept; null = forever. */
  readonly missingRetentionMs: number | null;
}

export function thresholdsOf(policy: LifecyclePolicy): Thresholds {
  const sleepMs = Math.max(0, policy.sleepAfterDays) * DAY_MS;
  const rawArchiveMs = Math.max(0, policy.archiveAfterDays) * DAY_MS;
  const archiveMs =
    sleepMs > 0 && rawArchiveMs > 0 ? Math.max(rawArchiveMs, sleepMs) : rawArchiveMs;
  const retentionDays = Math.max(0, policy.missingPurgeAfterDays);
  return {
    sleepMs,
    archiveMs,
    missingFolder: policy.missingFolder,
    missingGraceMs: Math.max(0, policy.missingGraceMinutes) * MINUTE_MS,
    missingRetentionMs: retentionDays > 0 ? retentionDays * DAY_MS : null,
  };
}

/**
 * R11: `now - (lastActivityAt ?? lifecycleChangedAt)`; 0 when neither is
 * set or the stamp does not parse. A stamp in the future counts as 0.
 */
export function idleMsOf(
  c: Pick<PlanCandidate, "lastActivityAt" | "lifecycleChangedAt">,
  now: Date,
): number {
  const stamp = c.lastActivityAt ?? c.lifecycleChangedAt;
  if (stamp === null) return 0;
  const at = Date.parse(stamp);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, now.getTime() - at);
}

/**
 * #616: how long the folder has been missing; 0 when present, not yet
 * stamped (`missingSince` null: the first tick stamps it now) or the
 * stamp does not parse.
 */
export function missingMsOf(c: Pick<PlanCandidate, "missing" | "missingSince">, now: Date): number {
  if (!c.missing || c.missingSince === null) return 0;
  const at = Date.parse(c.missingSince);
  return Number.isNaN(at) ? 0 : Math.max(0, now.getTime() - at);
}

/** Estimated bytes freed by archiving a candidate. */
export function freesBytesOf(c: Pick<PlanCandidate, "indexBytes">): number {
  return Math.round(Math.max(0, c.indexBytes) * (1 - ARCHIVE_SIZE_RATIO));
}

type Rule = {
  readonly verb: PlanVerb;
  readonly reason: PlanReason;
  readonly automatic: boolean;
} | null;

const auto = (verb: PlanVerb, reason: PlanReason): Rule => ({ verb, reason, automatic: true });
const listed = (verb: PlanVerb, reason: PlanReason): Rule => ({ verb, reason, automatic: false });

/**
 * #616: the missing-folder policy for an unpinned candidate whose root is
 * gone. Never a sleep or a wake (neither frees anything).
 */
function missingRule(c: PlanCandidate, t: Thresholds, missingMs: number): Rule {
  const archived = c.lifecycle === "archived";
  switch (t.missingFolder) {
    case "ignore":
      return null;
    case "suggest":
      return !archived && c.hasData ? listed("archive", "folder-missing") : null;
    case "purge":
      return missingMs >= t.missingGraceMs ? auto("purge", "folder-missing") : null;
    case "archive":
      if (archived) {
        const keep = t.missingRetentionMs;
        return keep !== null && missingMs >= keep ? auto("purge", "missing-retention") : null;
      }
      return c.hasData && missingMs >= t.missingGraceMs ? auto("archive", "folder-missing") : null;
  }
}

/**
 * The rules, first match wins; null for no action. Busy candidates are
 * excluded by the caller (and by this function, so the executor's
 * re-check can reuse it).
 *
 *   r. (#616) archived while its folder was missing, folder back: restore.
 *   a. sleeping, opted in, changed on disk: wake (pinned or not).
 *   b. pinned: nothing else.
 *   m. (#616) folder missing: the missing-folder policy, nothing else.
 *   c..e. the idle rules.
 */
export function ruleFor(c: PlanCandidate, t: Thresholds, idleMs: number, missingMs = 0): Rule {
  if (c.busy) return null;
  if (!c.missing && c.lifecycle === "archived" && c.archiveReason === "folder-missing") {
    // Automatic where the policy acts on its own; listed under suggest / ignore.
    const acting = t.missingFolder === "archive" || t.missingFolder === "purge";
    return acting ? auto("restore", "folder-returned") : listed("restore", "folder-returned");
  }
  // a: a sleeping project changed on disk wakes, pinned or not (R9).
  if (!c.missing && c.optedIn && c.lifecycle === "sleeping" && c.changedOnDisk) {
    return listed("wake", "changed-on-disk");
  }
  // b: a pin exempts from automatic sleep, archive and purge.
  if (c.pinned) return null;
  if (c.missing) return missingRule(c, t, missingMs);
  // c: opted-in, idle past the (effective) archive threshold.
  if (
    c.optedIn &&
    c.lifecycle !== "archived" &&
    c.hasData &&
    t.archiveMs > 0 &&
    idleMs >= t.archiveMs
  ) {
    return listed("archive", "idle");
  }
  // d: opted-in and awake, idle past the sleep threshold.
  if (c.optedIn && c.lifecycle === "awake" && t.sleepMs > 0 && idleMs >= t.sleepMs) {
    return listed("sleep", "idle");
  }
  // e: deactivated but still holding data (audit finding S6).
  if (
    !c.optedIn &&
    c.lifecycle !== "archived" &&
    c.hasData &&
    t.archiveMs > 0 &&
    idleMs >= t.archiveMs
  ) {
    return listed("archive", "idle-inactive");
  }
  return null;
}

/**
 * R10 tier of a budget candidate: 0 opted-in sleeping, 1 not opted in
 * with data, 2 opted-in awake idle at least `max(sleepMs, 1 day)`; null
 * when the candidate may not be archived for budget.
 */
export function budgetTierOf(c: PlanCandidate, t: Thresholds, idleMs: number): number | null {
  if (c.busy || c.pinned || !c.hasData || c.lifecycle === "archived") return null;
  if (idleMs < BUDGET_MIN_IDLE_MS) return null;
  if (!c.optedIn) return 1;
  if (c.lifecycle === "sleeping") return 0;
  return idleMs >= Math.max(t.sleepMs, DAY_MS) ? 2 : null;
}

/** When the missing-folder policy acts on a candidate, for `loctx lifecycle` and the UI (#616). */
export interface MissingOutlook {
  readonly verb: "archive" | "purge";
  readonly reason: PlanReason;
  /** ISO time the action is due; null for a suggestion (no automatic action). */
  readonly at: string | null;
}

/**
 * #616: what the missing-folder policy will do with a missing project,
 * and when; null when it will do nothing (present, pinned, `ignore`,
 * `mode: off`, nothing to archive, or kept forever). Pure, like the plan.
 */
export function missingOutlookOf(
  c: Pick<PlanCandidate, "missing" | "missingSince" | "pinned" | "lifecycle" | "hasData">,
  policy: LifecyclePolicy,
  now: Date,
): MissingOutlook | null {
  if (!c.missing || c.pinned || policy.mode === "off") return null;
  const t = thresholdsOf(policy);
  const since = c.missingSince !== null ? Date.parse(c.missingSince) : Number.NaN;
  const base = Number.isNaN(since) ? now.getTime() : since;
  const at = (ms: number): string => new Date(base + ms).toISOString();
  const archived = c.lifecycle === "archived";
  switch (t.missingFolder) {
    case "ignore":
      return null;
    case "suggest":
      return !archived && c.hasData
        ? { verb: "archive", reason: "folder-missing", at: null }
        : null;
    case "purge":
      return { verb: "purge", reason: "folder-missing", at: at(t.missingGraceMs) };
    case "archive":
      if (archived) {
        return t.missingRetentionMs === null
          ? null
          : { verb: "purge", reason: "missing-retention", at: at(t.missingRetentionMs) };
      }
      return c.hasData
        ? { verb: "archive", reason: "folder-missing", at: at(t.missingGraceMs) }
        : null;
  }
}

interface Scored {
  readonly c: PlanCandidate;
  readonly idleMs: number;
  readonly missingMs: number;
}

/** Most idle first, then id: a total order, so the plan is stable. */
function byIdleThenId(a: Scored, b: Scored): number {
  if (a.idleMs !== b.idleMs) return b.idleMs - a.idleMs;
  return a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0;
}

function freesOf(verb: PlanVerb, c: PlanCandidate): number {
  if (verb === "archive") return freesBytesOf(c);
  if (verb === "purge") return Math.max(0, c.indexBytes);
  return 0;
}

function action(s: Scored, verb: PlanVerb, reason: PlanReason, automatic: boolean): PlannedAction {
  return Object.freeze({
    verb,
    projectId: s.c.id,
    projectName: s.c.name,
    reason,
    idleDays: Math.floor(s.idleMs / DAY_MS),
    freesBytes: freesOf(verb, s.c),
    automatic,
    missingMinutes: s.c.missing ? Math.floor(s.missingMs / MINUTE_MS) : null,
  });
}

const BUDGET_TIERS = [0, 1, 2] as const;

interface Ruled extends Scored {
  readonly verb: PlanVerb;
  readonly reason: PlanReason;
  readonly automatic: boolean;
}

/** Output order of the verbs: wakes and restores, sleeps, archives, purges. */
const VERB_ORDER: Readonly<Record<PlanVerb, number>> = Object.freeze({
  wake: 0,
  restore: 1,
  sleep: 2,
  archive: 3,
  purge: 4,
});

export function planLifecycle(input: LifecyclePlanInput): LifecyclePlan {
  const { now, policy, footprintBytes } = input;
  const budgetBytes = policy.diskBudgetMb > 0 ? policy.diskBudgetMb * BYTES_PER_MB : null;
  const finish = (actions: ReadonlyArray<PlannedAction>, projectedBytes: number): LifecyclePlan =>
    Object.freeze({
      computedAt: now.toISOString(),
      mode: policy.mode,
      actions: Object.freeze([...actions]),
      footprintBytes,
      budgetBytes,
      projectedBytes,
      overBudget: budgetBytes !== null && projectedBytes > budgetBytes,
    });

  // 1. off plans nothing (R2), the missing-folder policy included (#616).
  if (policy.mode === "off") return finish([], footprintBytes);

  // 2-3. rules over the non-busy candidates.
  const t = thresholdsOf(policy);
  const scored: Scored[] = input.candidates
    .filter((c) => !c.busy)
    .map((c) => ({ c, idleMs: idleMsOf(c, now), missingMs: missingMsOf(c, now) }));
  const ruled: Ruled[] = [];
  for (const s of scored) {
    const rule = ruleFor(s.c, t, s.idleMs, s.missingMs);
    if (rule !== null) ruled.push({ ...s, ...rule });
  }

  // 4. projection after the archives and purges the rules planned.
  let projected = footprintBytes - ruled.reduce((sum, r) => sum + freesOf(r.verb, r.c), 0);

  // 5. budget archives, tier by tier, least recently active first (R10).
  // A candidate whose estimate frees nothing cannot help and is skipped.
  const budgetPicks: Scored[] = [];
  if (budgetBytes !== null && projected > budgetBytes) {
    const taken = new Set<ProjectId>(ruled.filter((r) => r.verb !== "sleep").map((r) => r.c.id));
    const tiers = BUDGET_TIERS.map((tier) =>
      scored
        .filter(
          (s) =>
            !taken.has(s.c.id) && freesBytesOf(s.c) > 0 && budgetTierOf(s.c, t, s.idleMs) === tier,
        )
        .sort(byIdleThenId),
    );
    for (const s of tiers.flat()) {
      if (projected <= budgetBytes) break;
      budgetPicks.push(s);
      projected -= freesBytesOf(s.c);
    }
  }

  // 6. order: wakes, restores, sleeps (minus those a budget archive
  // replaced), archives, purges; most idle first, then id, within each;
  // budget archives last in pick order.
  const picked = new Set(budgetPicks.map((s) => s.c.id));
  const actions = [
    ...ruled
      .filter((r) => !(r.verb === "sleep" && picked.has(r.c.id)))
      .sort((a, b) => VERB_ORDER[a.verb] - VERB_ORDER[b.verb] || byIdleThenId(a, b))
      .map((r) => action(r, r.verb, r.reason, r.automatic)),
    ...budgetPicks.map((s) => action(s, "archive", "budget", false)),
  ];
  return finish(actions, projected);
}
