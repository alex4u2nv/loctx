/**
 * The lifecycle scheduler's executor (#595): measure the workspace
 * (`buildPlanInput`), plan with the pure `planLifecycle`, store the
 * plan, and in `auto` mode run it through {@link ProjectLifecycle}.
 *
 * One instance per daemon, built in `apps/cli/src/start.ts` after the
 * `ProjectLifecycle` and driven by an hourly loop there. `tick` is the
 * only entry point; `lastPlan` / `lastReport` are what the CLI, API and
 * UI read (#596).
 *
 * Execution order is wakes, then sleeps, then archives, at most
 * {@link MAX_ARCHIVES_PER_TICK} archives per tick. Every action re-reads
 * its project record first and is skipped when its rule no longer holds
 * (R12). Execution defers while the reconciler runs (R13) and, for
 * sleeps and archives only, while the battery gate defers background
 * work (#590); wakes answer user activity and are never held.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceDiscovery } from "../discovery.js";
import { inventoryProjects, isDirectory } from "../discovery-inventory.js";
import type { Reconciler } from "../indexing/reconciler.js";
import type { ProjectId } from "../models.js";
import type { StoragePaths } from "../paths.js";
import type { BackgroundGate } from "../power.js";
import { archiveSizeBytes, attributeIndexBytes, indexSizeBytes } from "../storage/disk.js";
import type { StateStore } from "../storage/state.js";
import type { ProjectRecord } from "../storage/state-types.js";
import {
  budgetTierOf,
  idleMsOf,
  type LifecyclePlan,
  type LifecyclePlanInput,
  type LifecyclePolicy,
  missingMsOf,
  type PlanCandidate,
  type PlannedAction,
  type PlanReason,
  planLifecycle,
  ruleFor,
  thresholdsOf,
} from "./plan.js";
import type { ProjectLifecycle } from "./service.js";
import type { TransitionReason } from "./types.js";

export const MAX_ARCHIVES_PER_TICK = 2;

export interface SchedulerDeps {
  readonly lifecycle: Pick<
    ProjectLifecycle,
    "sleep" | "wake" | "archive" | "restore" | "purge" | "inflight"
  >;
  readonly state: StateStore;
  readonly discovery: WorkspaceDiscovery;
  readonly reconciler: Pick<Reconciler, "status">;
  /** Reads live config on every call, so hot reload applies on the next tick (R14). */
  readonly policy: () => LifecyclePolicy;
  readonly paths: StoragePaths;
  /** Battery deferral for sleeps and archives (#590); omitted = never defer. */
  readonly backgroundGate?: Pick<BackgroundGate, "allow">;
  readonly clock?: () => Date;
  /** Default: `statSync(path).mtimeMs`, null on error. */
  readonly mtimeMs?: (path: string) => number | null;
  /** Default: index (vectors + state DB + sidecars) plus archives. */
  readonly footprintBytes?: (paths: StoragePaths) => number;
  /** Default: vectors + state DB + sidecars; the total split by chunk count. */
  readonly indexBytes?: (paths: StoragePaths) => number;
  /** #616: the executor's re-check of a missing root. Default: {@link isDirectory}. */
  readonly rootExists?: (path: string) => boolean;
  readonly log?: (line: string) => void;
}

/** Why execution did not run: reconcile in flight (R13), battery (#590), or another tick executing. */
export type TickDeferral = "reconcile" | "battery" | "executing";

export interface ExecutedAction {
  readonly action: PlannedAction;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface TickReport {
  readonly plan: LifecyclePlan;
  /** True when execution was wanted but held back; the loop retries sooner. */
  readonly deferred: boolean;
  readonly deferral: TickDeferral | null;
  readonly executed: ReadonlyArray<ExecutedAction>;
  /** Actions dropped by the precondition re-check (R12). */
  readonly skipped: ReadonlyArray<PlannedAction>;
  readonly finishedAt: string;
}

type Measure = Required<Pick<SchedulerDeps, "mtimeMs" | "footprintBytes" | "indexBytes">>;

function defaultMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** R9: newest of `<root>/.git/index` and the root dir mtime, after the last transition. */
function changedOnDisk(rec: ProjectRecord, mtimeMs: (path: string) => number | null): boolean {
  if (rec.lifecycle !== "sleeping") return false;
  const since = Date.parse(rec.lifecycleChangedAt ?? "");
  if (Number.isNaN(since)) return false;
  const newest = Math.max(mtimeMs(join(rec.root, ".git", "index")) ?? 0, mtimeMs(rec.root) ?? 0);
  return newest > since;
}

/**
 * #616: stamp `missing_since` on every recorded project whose root is
 * not a directory (first sighting only) and clear it where the root is
 * back. Runs at the start of every tick, the boot tick included, in every
 * mode, so the grace counts across daemon restarts.
 */
export function refreshMissingSince(
  state: Pick<StateStore, "listProjects" | "setProjectMissing">,
  rootExists: (path: string) => boolean,
  now: Date,
): void {
  for (const rec of state.listProjects()) {
    const present = rootExists(rec.root);
    if (present && rec.missingSince !== null) state.setProjectMissing(rec.id, null);
    if (!present && rec.missingSince === null) state.setProjectMissing(rec.id, now);
  }
}

/** `3h 12m`, `2d 4h`, `5m`: how long a folder has been missing, for log lines. */
export function formatMissingFor(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / (24 * 60))}d ${Math.floor((minutes % (24 * 60)) / 60)}h`;
}

/**
 * Snapshot the workspace for {@link planLifecycle}. Candidates are every
 * opted-in discovered project, every known, discovered, not-opted-in
 * one, and every orphaned (recorded, no longer discovered) one (#616),
 * flagged `missing` when its root is not an existing directory.
 * Never-recorded projects are left out (R5).
 */
export function buildPlanInput(
  deps: Pick<SchedulerDeps, "state" | "discovery" | "reconciler" | "policy" | "paths"> & {
    /** Only `inflight` is read; `loctx lifecycle` without a daemon passes none (#596). */
    readonly lifecycle: Pick<ProjectLifecycle, "inflight">;
  } & Partial<Measure>,
  now: Date,
): LifecyclePlanInput {
  const { state } = deps;
  const mtimeMs = deps.mtimeMs ?? defaultMtimeMs;
  const inventory = inventoryProjects(deps.discovery, state);
  const records = new Map(state.listProjects().map((r) => [r.id, r]));
  const fileStats = state.fileStatsByProject();
  const inflight = new Set<ProjectId>(deps.lifecycle.inflight().map((op) => op.projectId));
  const status = deps.reconciler.status();
  const reconciling = status.running ? status.currentProjectId : null;
  const indexTotal = (deps.indexBytes ?? indexSizeBytes)(deps.paths);
  const shares = attributeIndexBytes(indexTotal, state.chunkCountsByProject());

  const missing = new Set<ProjectId>(
    inventory.orphaned.filter((o) => !o.rootExists).map((o) => o.project.id),
  );
  // An orphan plans as not opted in whatever `projects.active` says: the
  // user took it out of the watched set, so it is never slept or woken
  // (a wake would attach a watcher and reconcile it), only archived.
  const orphaned = new Set<ProjectId>(inventory.orphaned.map((o) => o.project.id));
  const ids: ProjectId[] = [
    ...inventory.active.map((a) => a.project.id),
    ...inventory.inactive.filter((i) => i.known).map((i) => i.project.id),
    ...inventory.orphaned.map((o) => o.project.id),
  ];
  const candidates = ids.flatMap((id): PlanCandidate[] => {
    const rec = records.get(id);
    if (rec === undefined) return [];
    const archived = rec.lifecycle === "archived";
    return [
      Object.freeze({
        id,
        name: rec.name,
        optedIn: rec.active && !orphaned.has(id),
        lifecycle: rec.lifecycle,
        pinned: rec.pinned,
        busy:
          rec.lifecycleOp !== null ||
          rec.rebuildPendingAt !== null ||
          inflight.has(id) ||
          reconciling === id,
        lastActivityAt: rec.lastActivityAt,
        lifecycleChangedAt: rec.lifecycleChangedAt,
        hasData: (fileStats.get(id)?.files ?? 0) > 0,
        // An archived project holds its archive file: what a purge frees.
        indexBytes: archived ? (rec.archiveBytes ?? 0) : (shares.get(id) ?? 0),
        changedOnDisk: !missing.has(id) && changedOnDisk(rec, mtimeMs),
        missing: missing.has(id),
        missingSince: rec.missingSince,
        archiveReason: archived ? rec.archiveReason : null,
      }),
    ];
  });
  const footprint =
    deps.footprintBytes !== undefined
      ? deps.footprintBytes(deps.paths)
      : indexTotal + archiveSizeBytes(deps.paths);
  return Object.freeze({
    now,
    policy: Object.freeze({ ...deps.policy() }),
    candidates: Object.freeze(candidates),
    footprintBytes: footprint,
  });
}

const TRANSITION_REASON: Readonly<Record<PlanReason, TransitionReason>> = Object.freeze({
  idle: "schedule",
  "idle-inactive": "schedule",
  budget: "budget",
  "changed-on-disk": "changed-on-disk",
  "folder-missing": "folder-missing",
  "folder-returned": "folder-returned",
  "missing-retention": "folder-missing",
});

const VERB_RANK: Readonly<Record<PlannedAction["verb"], number>> = Object.freeze({
  wake: 0,
  restore: 1,
  sleep: 2,
  archive: 3,
  purge: 4,
});

/** #616: an action of the missing-folder policy rather than of the idle rules. */
function isMissingPolicy(a: PlannedAction): boolean {
  return (
    a.reason === "folder-missing" ||
    a.reason === "missing-retention" ||
    a.reason === "folder-returned"
  );
}

function planKey(plan: LifecyclePlan): string {
  return plan.actions.map((a) => `${a.verb}:${a.projectId}`).join(",");
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return i === 0 ? `${v} B` : `${v.toFixed(1)} ${units[i]}`;
}

/** `[loctx lifecycle] auto: sleep a, b; archive c (footprint 1.2 GB, budget 1.0 GB)` */
export function describePlan(plan: LifecyclePlan): string {
  const groups = (["wake", "restore", "sleep", "archive", "purge"] as const)
    .map((verb) => {
      const names = plan.actions.filter((a) => a.verb === verb).map((a) => a.projectName);
      return names.length > 0 ? `${verb} ${names.join(", ")}` : null;
    })
    .filter((g): g is string => g !== null);
  const sizes = [
    `footprint ${formatBytes(plan.footprintBytes)}`,
    plan.budgetBytes !== null ? `budget ${formatBytes(plan.budgetBytes)}` : null,
    plan.overBudget ? "over budget" : null,
  ].filter((s): s is string => s !== null);
  const body = groups.length > 0 ? groups.join("; ") : "no actions";
  return `[loctx lifecycle] ${plan.mode}: ${body} (${sizes.join(", ")})`;
}

export class LifecycleScheduler {
  private plan: LifecyclePlan | null = null;
  private report: TickReport | null = null;
  private lastKey = "";
  private executing = false;
  private readonly clock: () => Date;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: SchedulerDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.log = deps.log ?? ((line) => console.error(line));
  }

  /** The plan from the most recent tick, or null before the first. */
  lastPlan(): LifecyclePlan | null {
    return this.plan;
  }

  /**
   * The report of the most recent tick that wanted to execute (auto, or
   * `execute: true`): executed, skipped and deferred actions. Plan-only
   * ticks do not replace it. Null until such a tick ran.
   */
  lastReport(): TickReport | null {
    return this.report;
  }

  /**
   * Stamp missing folders (#616), plan, store, and (when `execute`) run
   * the plan. By default a tick executes in `auto` mode, and in `suggest`
   * mode when the plan holds automatic (missing-folder) actions; it then
   * runs only those. Never throws for a failed action; each failure is
   * reported in `executed`. A throw from measuring the workspace
   * propagates.
   */
  async tick(opts: { readonly execute?: boolean } = {}): Promise<TickReport> {
    const now = this.clock();
    refreshMissingSince(this.deps.state, this.deps.rootExists ?? isDirectory, now);
    const plan = planLifecycle(buildPlanInput(this.deps, now));
    this.plan = plan;
    const key = planKey(plan);
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.log(describePlan(plan));
    }

    const forced = opts.execute !== undefined;
    const execute = opts.execute ?? (plan.mode === "auto" || plan.actions.some((a) => a.automatic));
    if (!execute) return this.finish(plan, null, [], [], false);
    if (plan.actions.length === 0) return this.finish(plan, null, [], []);
    if (this.executing) return this.finish(plan, "executing", [], []);
    if (this.deps.reconciler.status().running) return this.finish(plan, "reconcile", [], []);

    this.executing = true;
    try {
      return await this.execute(plan, forced);
    } finally {
      this.executing = false;
    }
  }

  private async execute(plan: LifecyclePlan, forced: boolean): Promise<TickReport> {
    const ordered = [...plan.actions].sort((a, b) => VERB_RANK[a.verb] - VERB_RANK[b.verb]);
    const background = ordered.filter((a) => a.verb !== "wake");
    // One gate check per tick, only when there is background work to hold.
    const held =
      background.length > 0 &&
      this.deps.backgroundGate !== undefined &&
      !(await this.deps.backgroundGate.allow("lifecycle sleep/archive"));

    const executed: ExecutedAction[] = [];
    const skipped: PlannedAction[] = [];
    let archives = 0;
    // The re-check plans orphans as not opted in, like buildPlanInput (#616).
    const orphaned = new Set<ProjectId>(
      inventoryProjects(this.deps.discovery, this.deps.state).orphaned.map((o) => o.project.id),
    );
    for (const action of ordered) {
      if (held && action.verb !== "wake") break;
      const mode = this.deps.policy().mode;
      // A hot reload to off stops a tick mid-way (R14); away from auto,
      // only the automatic missing-folder actions keep running (#616).
      if (!forced && mode === "off") break;
      // The missing-folder policy's listed actions (missing_folder: suggest)
      // are never executed, not even in auto (#616).
      if (!forced && !action.automatic && (mode !== "auto" || isMissingPolicy(action))) continue;
      // The per-tick cap is for idle and budget archives; a missing
      // folder's archive is not held back by it (#616).
      const capped = action.verb === "archive" && action.reason !== "folder-missing";
      if (capped && archives >= MAX_ARCHIVES_PER_TICK) continue;
      if (!this.stillApplies(action, orphaned)) {
        skipped.push(action);
        continue;
      }
      if (capped) archives += 1;
      executed.push(await this.run(action));
    }
    return this.finish(plan, held ? "battery" : null, executed, skipped);
  }

  private async run(action: PlannedAction): Promise<ExecutedAction> {
    const note =
      action.missingMinutes !== null
        ? `folder missing ${formatMissingFor(action.missingMinutes)}`
        : undefined;
    const opts = {
      reason: TRANSITION_REASON[action.reason],
      ...(note !== undefined ? { note } : {}),
    };
    const { lifecycle } = this.deps;
    const id = action.projectId;
    try {
      if (action.verb === "wake") await lifecycle.wake(id, opts);
      else if (action.verb === "sleep") await lifecycle.sleep(id, opts);
      else if (action.verb === "restore") await lifecycle.restore(id, opts);
      else if (action.verb === "purge") await lifecycle.purge(id, opts);
      else await lifecycle.archive(id, opts);
      // The success line (name, states, duration, bytes, how long the
      // folder was missing) is ProjectLifecycle's, one per transition.
      return Object.freeze({ action, ok: true, error: null });
    } catch (err) {
      const error = errorMessage(err);
      this.log(`[loctx lifecycle] ${action.verb} ${action.projectName}: failed: ${error}`);
      return Object.freeze({ action, ok: false, error });
    }
  }

  /**
   * R12: re-read the record and re-apply the rule that planned the
   * action, under the live policy and clock. A budget archive re-checks
   * its tier eligibility (unpinned, data, idle at least a day).
   */
  private stillApplies(action: PlannedAction, orphaned: ReadonlySet<ProjectId>): boolean {
    const { state, reconciler, lifecycle } = this.deps;
    const rec = state.getProjectRecord(action.projectId);
    if (rec === null) return false;
    const status = reconciler.status();
    const busy =
      rec.lifecycleOp !== null ||
      rec.rebuildPendingAt !== null ||
      lifecycle.inflight().some((op) => op.projectId === rec.id) ||
      (status.running && status.currentProjectId === rec.id);
    const candidate: PlanCandidate = {
      id: rec.id,
      name: rec.name,
      optedIn: rec.active && !orphaned.has(rec.id),
      lifecycle: rec.lifecycle,
      pinned: rec.pinned,
      busy,
      lastActivityAt: rec.lastActivityAt,
      lifecycleChangedAt: rec.lifecycleChangedAt,
      // Always measured: rule order depends on it (an archive shadows a sleep).
      hasData: state.fileStatsForProject(rec.id).files > 0,
      indexBytes: 0,
      // The mtime observation stands; a wake re-checks the state it acts on.
      changedOnDisk: action.verb === "wake" && rec.lifecycle === "sleeping",
      missing: !(this.deps.rootExists ?? isDirectory)(rec.root),
      missingSince: rec.missingSince,
      archiveReason: rec.lifecycle === "archived" ? rec.archiveReason : null,
    };
    const now = this.clock();
    const idleMs = idleMsOf(candidate, now);
    const t = thresholdsOf(this.deps.policy());
    if (action.reason === "budget") return budgetTierOf(candidate, t, idleMs) !== null;
    const rule = ruleFor(candidate, t, idleMs, missingMsOf(candidate, now));
    return rule !== null && rule.verb === action.verb && rule.reason === action.reason;
  }

  private finish(
    plan: LifecyclePlan,
    deferral: TickDeferral | null,
    executed: ReadonlyArray<ExecutedAction>,
    skipped: ReadonlyArray<PlannedAction>,
    wantedExecution = true,
  ): TickReport {
    const report: TickReport = Object.freeze({
      plan,
      deferred: deferral !== null,
      deferral,
      executed: Object.freeze([...executed]),
      skipped: Object.freeze([...skipped]),
      finishedAt: this.clock().toISOString(),
    });
    // A plan-only tick (suggest, or a preview) leaves the last execution report alone.
    if (wantedExecution) this.report = report;
    return report;
  }
}
