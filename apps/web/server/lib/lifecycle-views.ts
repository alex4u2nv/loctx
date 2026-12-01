/**
 * Core lifecycle objects → wire views (#596). Shared by `/api/projects`,
 * `/api/lifecycle` and `/api/status` so the three never disagree on how
 * a plan, a result or the policy summary reads.
 */

import {
  type ArchiveInfo,
  BYTES_PER_MB,
  type Config,
  type LifecycleFailure,
  type LifecyclePlan,
  type LifecycleResult,
  type LifecycleScheduler,
  type PlanVerb,
  type ProjectId,
  type ProjectLifecycle,
  type ProjectRecord,
} from "@loctx/core";
import type {
  LifecycleFailureView,
  LifecycleOpView,
  LifecyclePlanView,
  LifecycleResultView,
  LifecycleSummary,
  ProjectLifecycleView,
} from "../../shared/contracts.js";
import { archiveSizeBytes, indexSizeBytes } from "./index-size.js";

export function toResultView(
  r: LifecycleResult | LifecycleFailure | null,
): LifecycleResultView | LifecycleFailureView | null {
  if (r === null) return null;
  if ("error" in r) return { ok: false, verb: r.verb, finishedAt: r.finishedAt, error: r.error };
  return {
    ok: true,
    verb: r.verb,
    from: r.from,
    to: r.to,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    reindexed: r.reindexed,
    fallback: r.fallback,
    archiveBytes: r.archiveBytes,
    warnings: r.warnings,
  };
}

export function toPlanView(plan: LifecyclePlan | null): LifecyclePlanView | null {
  if (plan === null) return null;
  return {
    computedAt: plan.computedAt,
    mode: plan.mode,
    actions: plan.actions.map((a) => ({
      verb: a.verb,
      projectId: a.projectId,
      projectName: a.projectName,
      reason: a.reason,
      idleDays: a.idleDays,
      freesBytes: a.freesBytes,
      automatic: a.automatic,
    })),
    footprintBytes: plan.footprintBytes,
    budgetBytes: plan.budgetBytes,
    projectedBytes: plan.projectedBytes,
    overBudget: plan.overBudget,
  };
}

/**
 * Policy from live config, disk figures from the latest plan when there
 * is one (it measured the workspace), else measured now.
 */
export function lifecycleSummary(config: Config, plan: LifecyclePlan | null): LifecycleSummary {
  const policy = config.lifecycle;
  return {
    mode: policy.mode,
    sleepAfterDays: policy.sleepAfterDays,
    archiveAfterDays: policy.archiveAfterDays,
    diskBudgetMb: policy.diskBudgetMb,
    footprintBytes: plan?.footprintBytes ?? indexSizeBytes(config) + archiveSizeBytes(config),
    budgetBytes: policy.diskBudgetMb > 0 ? policy.diskBudgetMb * BYTES_PER_MB : null,
    overBudget: plan?.overBudget ?? false,
    planComputedAt: plan?.computedAt ?? null,
    missingFolder: policy.missingFolder,
    missingGraceMinutes: policy.missingGraceMinutes,
    missingPurgeAfterDays: policy.missingPurgeAfterDays,
  };
}

/** A planned action still applies when the row is idle and in the state the verb starts from. */
export function suggestionApplies(verb: PlanVerb, rec: ProjectRecord): boolean {
  if (verb === "wake") return rec.lifecycle === "sleeping";
  if (verb === "sleep") return rec.lifecycle === "awake";
  if (verb === "restore") return rec.lifecycle === "archived";
  if (verb === "purge") return true;
  return rec.lifecycle !== "archived";
}

/** Everything a projects row needs from the lifecycle, looked up once per request. */
export interface LifecycleRowContext {
  view(record: ProjectRecord | null | undefined): ProjectLifecycleView | null;
  op(id: string): LifecycleOpView | null;
}

/**
 * One context per `/api/projects` request: the in-flight ops, the plan
 * keyed by project, and archive info for archived rows only (a stat per
 * archived project; the manifest read is cached by the service).
 */
export function lifecycleRowContext(
  lifecycle: ProjectLifecycle | undefined,
  scheduler: LifecycleScheduler | undefined,
): LifecycleRowContext {
  const inflight = new Map<string, LifecycleOpView>(
    (lifecycle?.inflight() ?? []).map((i) => [i.projectId, i.op]),
  );
  const planned = new Map((scheduler?.lastPlan()?.actions ?? []).map((a) => [a.projectId, a]));
  const opOf = (rec: ProjectRecord): LifecycleOpView | null =>
    inflight.get(rec.id) ?? rec.lifecycleOp;
  const archiveOf = (rec: ProjectRecord): ArchiveInfo | null =>
    rec.lifecycle === "archived" ? (lifecycle?.archiveInfo(rec.id as ProjectId) ?? null) : null;
  return {
    view(rec) {
      if (rec === null || rec === undefined) return null;
      const op = opOf(rec);
      const action = planned.get(rec.id);
      const suggestion =
        action !== undefined && op === null && suggestionApplies(action.verb, rec)
          ? { verb: action.verb, reason: action.reason, idleDays: action.idleDays }
          : null;
      const archive = archiveOf(rec);
      return {
        state: rec.lifecycle,
        pinned: rec.pinned,
        lastActivityAt: rec.lastActivityAt,
        changedAt: rec.lifecycleChangedAt,
        op,
        archive:
          archive === null
            ? null
            : {
                bytes: archive.bytes,
                archivedAt: archive.archivedAt,
                files: archive.files,
                chunks: archive.chunks,
                restorable: archive.restorable,
              },
        suggestion,
        lastResult: toResultView(lifecycle?.lastResult(rec.id as ProjectId) ?? null),
      };
    },
    op(id) {
      return inflight.get(id) ?? null;
    },
  };
}

/** Count of plan actions that still apply to their project's current record. */
export function liveSuggestionCount(
  plan: LifecyclePlan | null,
  records: ReadonlyArray<ProjectRecord>,
  inflight: ReadonlySet<string>,
): number {
  if (plan === null) return 0;
  const byId = new Map(records.map((r) => [r.id, r]));
  return plan.actions.filter((a) => {
    const rec = byId.get(a.projectId);
    return (
      rec !== undefined &&
      rec.lifecycleOp === null &&
      !inflight.has(rec.id) &&
      suggestionApplies(a.verb, rec)
    );
  }).length;
}

/** `1.2 MB`: the same binary units `client/lib/format.ts` prints. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exp).toFixed(exp >= 2 ? 1 : 0)} ${units[exp]}`;
}

/**
 * Lazy plan refresh: a preview tick (never executes) when the scheduler
 * has no plan yet or a user action changed a project's state. One at a
 * time; a failure is logged and the next caller retries.
 */
export function makePlanRefresher(
  scheduler: Pick<LifecycleScheduler, "tick" | "lastPlan"> | undefined,
  config: Pick<Config, "lifecycle">,
): { readonly ifMissing: () => void; readonly now: () => void } {
  let running: Promise<unknown> | null = null;
  const start = (): void => {
    if (scheduler === undefined || config.lifecycle.mode === "off" || running !== null) return;
    running = scheduler
      .tick({ execute: false })
      .catch((err: unknown) =>
        console.error(
          `[loctx lifecycle] plan preview failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => {
        running = null;
      });
  };
  return {
    ifMissing: () => {
      if (scheduler?.lastPlan() === null) start();
    },
    now: start,
  };
}
