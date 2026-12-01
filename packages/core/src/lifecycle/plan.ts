/**
 * The lifecycle scheduler's decision (#595): a pure function from a
 * snapshot of the workspace to a plan of wakes, sleeps and archives.
 *
 * `planLifecycle` reads nothing but its input: no I/O, no clock, no
 * randomness. The same input gives a deep-equal plan, which is what
 * makes the rules table-testable without a daemon. All measurement
 * (inventory, mtimes, disk sizes) happens in `buildPlanInput`
 * (`scheduler.ts`); all execution in `LifecycleScheduler.tick`.
 */

import type { ProjectId } from "../models.js";
import type { LifecycleState } from "./types.js";

export type LifecycleMode = "off" | "suggest" | "auto";

export const LIFECYCLE_MODES: ReadonlyArray<LifecycleMode> = Object.freeze([
  "off",
  "suggest",
  "auto",
]);

export interface LifecyclePolicy {
  readonly mode: LifecycleMode;
  readonly sleepAfterDays: number;
  readonly archiveAfterDays: number;
  readonly diskBudgetMb: number;
}

export interface PlanCandidate {
  readonly id: ProjectId;
  readonly name: string;
  /** `projects.active`: the user's opt-in. */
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
   * #616: the recorded root is not an existing directory (an orphan whose
   * folder was deleted, moved or sits on an unmounted volume). Never
   * slept or woken; archived after the grace in `Thresholds.missingMs`.
   */
  readonly missing: boolean;
}

export interface LifecyclePlanInput {
  readonly now: Date;
  readonly policy: LifecyclePolicy;
  readonly candidates: ReadonlyArray<PlanCandidate>;
  /** vectors + state DB + sidecars + archives, bytes. */
  readonly footprintBytes: number;
}

export type PlanReason = "idle" | "idle-inactive" | "budget" | "changed-on-disk" | "folder-missing";

export type PlanVerb = "wake" | "sleep" | "archive";

export interface PlannedAction {
  readonly verb: PlanVerb;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly reason: PlanReason;
  /** Whole days idle (`Math.floor`). */
  readonly idleDays: number;
  /** Estimated bytes an archive frees; 0 for wake and sleep. */
  readonly freesBytes: number;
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
/** A budget archive never takes a project used within this window. */
export const BUDGET_MIN_IDLE_MS = DAY_MS;
/** Expected archive size as a share of live bytes (#594 estimate). */
export const ARCHIVE_SIZE_RATIO = 0.4;
/** `disk_budget_mb` unit: MiB, like every other size loctx prints. */
export const BYTES_PER_MB = 1024 * 1024;

/** The two age thresholds in ms after the 0-disables and clamp rules (R6, R7). */
export interface Thresholds {
  readonly sleepMs: number;
  readonly archiveMs: number;
  /**
   * #616: idle time before a missing-root project is archived; null for
   * never. `suggest` suggests at once (0); `auto` waits
   * `sleep_after_days`, else `archive_after_days` (the grace for an
   * unmounted volume or a move in progress), never when both are 0.
   */
  readonly missingMs: number | null;
}

/** #616 grace for a missing root (see {@link Thresholds.missingMs}). */
function missingGraceMs(mode: LifecycleMode, sleepMs: number, rawArchiveMs: number): number | null {
  if (mode === "suggest") return 0;
  if (sleepMs > 0) return sleepMs;
  return rawArchiveMs > 0 ? rawArchiveMs : null;
}

export function thresholdsOf(policy: LifecyclePolicy): Thresholds {
  const sleepMs = Math.max(0, policy.sleepAfterDays) * DAY_MS;
  const rawArchiveMs = Math.max(0, policy.archiveAfterDays) * DAY_MS;
  const archiveMs =
    sleepMs > 0 && rawArchiveMs > 0 ? Math.max(rawArchiveMs, sleepMs) : rawArchiveMs;
  return { sleepMs, archiveMs, missingMs: missingGraceMs(policy.mode, sleepMs, rawArchiveMs) };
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

/** Estimated bytes freed by archiving a candidate. */
export function freesBytesOf(c: Pick<PlanCandidate, "indexBytes">): number {
  return Math.round(Math.max(0, c.indexBytes) * (1 - ARCHIVE_SIZE_RATIO));
}

type Rule = { readonly verb: PlanVerb; readonly reason: PlanReason } | null;

/**
 * #616: a missing root is archived once idle for the grace, opted in or
 * not, without the sleeping stage (sleeping it frees nothing).
 */
function missingRule(c: PlanCandidate, t: Thresholds, idleMs: number): Rule {
  if (c.lifecycle === "archived" || !c.hasData || t.missingMs === null) return null;
  return idleMs >= t.missingMs ? { verb: "archive", reason: "folder-missing" } : null;
}

/**
 * The age rules a..e of the spec, first match wins; null for no action.
 * Busy candidates are excluded by the caller (and by this function, so
 * the executor's re-check can reuse it). A missing root (#616) gets only
 * its own archive rule after the pin check.
 */
export function ruleFor(c: PlanCandidate, t: Thresholds, idleMs: number): Rule {
  if (c.busy) return null;
  // a: a sleeping project changed on disk wakes, pinned or not (R9).
  if (!c.missing && c.optedIn && c.lifecycle === "sleeping" && c.changedOnDisk) {
    return { verb: "wake", reason: "changed-on-disk" };
  }
  // b: a pin exempts from automatic sleep and archive.
  if (c.pinned) return null;
  if (c.missing) return missingRule(c, t, idleMs);
  // c: opted-in, idle past the (effective) archive threshold.
  if (
    c.optedIn &&
    c.lifecycle !== "archived" &&
    c.hasData &&
    t.archiveMs > 0 &&
    idleMs >= t.archiveMs
  ) {
    return { verb: "archive", reason: "idle" };
  }
  // d: opted-in and awake, idle past the sleep threshold.
  if (c.optedIn && c.lifecycle === "awake" && t.sleepMs > 0 && idleMs >= t.sleepMs) {
    return { verb: "sleep", reason: "idle" };
  }
  // e: deactivated but still holding data (audit finding S6).
  if (
    !c.optedIn &&
    c.lifecycle !== "archived" &&
    c.hasData &&
    t.archiveMs > 0 &&
    idleMs >= t.archiveMs
  ) {
    return { verb: "archive", reason: "idle-inactive" };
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

interface Scored {
  readonly c: PlanCandidate;
  readonly idleMs: number;
}

/** Most idle first, then id: a total order, so the plan is stable. */
function byIdleThenId(a: Scored, b: Scored): number {
  if (a.idleMs !== b.idleMs) return b.idleMs - a.idleMs;
  return a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0;
}

function action(s: Scored, verb: PlanVerb, reason: PlanReason): PlannedAction {
  return Object.freeze({
    verb,
    projectId: s.c.id,
    projectName: s.c.name,
    reason,
    idleDays: Math.floor(s.idleMs / DAY_MS),
    freesBytes: verb === "archive" ? freesBytesOf(s.c) : 0,
  });
}

const BUDGET_TIERS = [0, 1, 2] as const;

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

  // 1. off plans nothing (R2).
  if (policy.mode === "off") return finish([], footprintBytes);

  // 2-3. age rules over the non-busy candidates.
  const t = thresholdsOf(policy);
  const scored: Scored[] = input.candidates
    .filter((c) => !c.busy)
    .map((c) => ({ c, idleMs: idleMsOf(c, now) }));
  const wakes: Scored[] = [];
  const sleeps: Scored[] = [];
  const ageArchives: Array<Scored & { readonly reason: PlanReason }> = [];
  for (const s of scored) {
    const rule = ruleFor(s.c, t, s.idleMs);
    if (rule === null) continue;
    if (rule.verb === "wake") wakes.push(s);
    else if (rule.verb === "sleep") sleeps.push(s);
    else ageArchives.push({ ...s, reason: rule.reason });
  }

  // 4. projection after the age archives.
  let projected = footprintBytes - ageArchives.reduce((sum, s) => sum + freesBytesOf(s.c), 0);

  // 5. budget archives, tier by tier, least recently active first (R10).
  // A candidate whose estimate frees nothing cannot help and is skipped.
  const budgetPicks: Scored[] = [];
  if (budgetBytes !== null && projected > budgetBytes) {
    const taken = new Set<ProjectId>([...wakes, ...ageArchives].map((s) => s.c.id));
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

  // 6. order: wakes, sleeps (minus those a budget archive replaced),
  // age archives, then budget archives in pick order.
  const picked = new Set(budgetPicks.map((s) => s.c.id));
  const actions = [
    ...wakes.sort(byIdleThenId).map((s) => action(s, "wake", "changed-on-disk")),
    ...sleeps
      .filter((s) => !picked.has(s.c.id))
      .sort(byIdleThenId)
      .map((s) => action(s, "sleep", "idle")),
    ...ageArchives.sort(byIdleThenId).map((s) => action(s, "archive", s.reason)),
    ...budgetPicks.map((s) => action(s, "archive", "budget")),
  ];
  return finish(actions, projected);
}
