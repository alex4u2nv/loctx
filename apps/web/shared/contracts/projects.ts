/**
 * projects contracts (split from the 687-line contracts.ts, #542).
 */

import type { CodeHealthSummary } from "./health.js";

import type { ProjectValue } from "./status.js";

export type WatcherState = "active" | "paused" | "failed";

/** Mirrors core's `LifecycleState` (#592); kept local so the client never imports core. */
export type LifecycleState = "awake" | "sleeping" | "archived";

/** An in-flight lifecycle op (#596); `waking` lives in daemon memory only. */
export type LifecycleOpView = "waking" | "archiving" | "restoring";

export type LifecycleVerbView = "sleep" | "wake" | "archive" | "restore";

export type LifecycleModeView = "off" | "suggest" | "auto";

/** Mirrors core's `PlanReason` (#595; `folder-missing` #616). */
export type PlanReasonView =
  | "idle"
  | "idle-inactive"
  | "budget"
  | "changed-on-disk"
  | "folder-missing"
  | "folder-returned"
  | "missing-retention";

/** Mirrors core's `PlanVerb` (#595; restore and purge #616). */
export type PlanVerbView = "wake" | "sleep" | "archive" | "restore" | "purge";

/** What the lifecycle system has recorded for a project (#592; #596 extends it). */
export interface ProjectLifecycleView {
  readonly state: LifecycleState;
  readonly pinned: boolean;
  /** Last recorded use; null until a project created after v14 is first used. */
  readonly lastActivityAt: string | null;
  /** When `state` last changed; the migration time for pre-v14 rows. */
  readonly changedAt: string | null;
  /** The daemon's in-memory op, else the persisted one; null when idle. */
  readonly op: LifecycleOpView | null;
  /** Manifest summary of the archive; set for archived projects only. */
  readonly archive: {
    readonly bytes: number;
    readonly archivedAt: string;
    readonly files: number;
    readonly chunks: number;
    /** False when restore would re-index from disk (embedding model changed, format). */
    readonly restorable: boolean;
  } | null;
  /** The scheduler's planned action for this project, while it still applies. */
  readonly suggestion: {
    readonly verb: PlanVerbView;
    readonly reason: PlanReasonView;
    readonly idleDays: number;
  } | null;
  /** Outcome of the last transition since the daemon started; null before one. */
  readonly lastResult: LifecycleResultView | LifecycleFailureView | null;
}

export interface LifecycleResultView {
  readonly ok: true;
  readonly verb: LifecycleVerbView;
  readonly from: LifecycleState;
  readonly to: LifecycleState;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** Files the follow-up reconcile re-embedded; null when none ran. */
  readonly reindexed: number | null;
  /** Why a restore re-indexed from disk instead of using the archive. */
  readonly fallback: string | null;
  /** Archive size after an archive; null otherwise. */
  readonly archiveBytes: number | null;
  readonly warnings: ReadonlyArray<string>;
}

export interface LifecycleFailureView {
  readonly ok: false;
  readonly verb: LifecycleVerbView;
  readonly finishedAt: string;
  readonly error: string;
}

/** Workspace lifecycle policy plus the latest plan's disk figures (#596). */
export interface LifecycleSummary {
  readonly mode: LifecycleModeView;
  readonly sleepAfterDays: number;
  readonly archiveAfterDays: number;
  readonly diskBudgetMb: number;
  readonly footprintBytes: number;
  /** null when `disk_budget_mb` is 0. */
  readonly budgetBytes: number | null;
  /** True when the plan stays over budget after every archive it could plan. */
  readonly overBudget: boolean;
  readonly planComputedAt: string | null;
  /** #616: the missing-folder policy. */
  readonly missingFolder: MissingFolderView;
  readonly missingGraceMinutes: number;
  readonly missingPurgeAfterDays: number;
}

/** Structural copy of core's `LifecyclePlan` (#595). */
export interface LifecyclePlanView {
  readonly computedAt: string;
  readonly mode: LifecycleModeView;
  readonly actions: ReadonlyArray<{
    readonly verb: PlanVerbView;
    readonly projectId: string;
    readonly projectName: string;
    readonly reason: PlanReasonView;
    readonly idleDays: number;
    readonly freesBytes: number;
    /** #616: a missing-folder action the daemon runs on its own (suggest and auto). */
    readonly automatic: boolean;
  }>;
  readonly footprintBytes: number;
  readonly budgetBytes: number | null;
  readonly projectedBytes: number;
  readonly overBudget: boolean;
}

/** `GET /api/lifecycle`. */
export interface LifecyclePayload {
  readonly policy: LifecycleSummary;
  readonly plan: LifecyclePlanView | null;
  readonly inflight: ReadonlyArray<{
    readonly projectId: string;
    readonly op: LifecycleOpView;
    readonly startedAt: string;
  }>;
}

/** #616: missing-folder policy, mirrors core's `MissingFolderPolicy`. */
export type MissingFolderView = "archive" | "purge" | "suggest" | "ignore";

/** `POST /api/projects/bulk` body (#616): archive or purge several projects in one request. */
export interface LifecycleBulkRequest {
  readonly verb: "archive" | "purge";
  /** Project roots; ignored when `missing` is true. */
  readonly paths?: ReadonlyArray<string>;
  /** Every recorded project whose folder is missing (archive: those with live data). */
  readonly missing?: boolean;
}

/** One project of a bulk request: accepted (queued) or why not. */
export interface LifecycleBulkItem {
  readonly root: string;
  readonly id: string | null;
  readonly name: string | null;
  readonly accepted: boolean;
  /** A lifecycle error code, `pinned` for a skipped pinned project, or `forbidden` outside the roots. */
  readonly error: string | null;
  readonly detail: string | null;
  /** Live index bytes (archive) or index plus archive bytes (purge) the project holds. */
  readonly bytes: number;
}

/** `202` body of `POST /api/projects/bulk`. */
export interface LifecycleBulkResponse {
  readonly verb: "archive" | "purge";
  readonly acceptedAt: string;
  readonly results: ReadonlyArray<LifecycleBulkItem>;
}

/** A project whose folder is missing, as the cleanup panel lists it (#616). */
export interface CleanupMissingRow {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly state: LifecycleState;
  readonly op: LifecycleOpView | null;
  readonly pinned: boolean;
  /** Live index share, or the archive's size once archived. */
  readonly bytes: number;
  readonly missingSince: string | null;
  /** What the policy will do and when; `at` null = suggested, not automatic. */
  readonly outlook: {
    readonly verb: "archive" | "purge";
    readonly reason: PlanReasonView;
    readonly at: string | null;
  } | null;
  /** The last failed lifecycle op on it since the daemon started, else null. */
  readonly lastError: string | null;
}

/** A pending lifecycle suggestion other than a missing folder (#616 cleanup panel). */
export interface CleanupSuggestion {
  readonly verb: PlanVerbView;
  readonly reason: PlanReasonView;
  readonly idleDays: number;
  readonly freesBytes: number;
  readonly project: { readonly id: string; readonly name: string; readonly root: string };
}

/** `GET /api/lifecycle/cleanup` (#616): what the dashboard and /projects cleanup panel render. */
export interface CleanupPayload {
  readonly policy: {
    readonly mode: LifecycleModeView;
    readonly missingFolder: MissingFolderView;
    readonly missingGraceMinutes: number;
    readonly missingPurgeAfterDays: number;
  };
  readonly missing: ReadonlyArray<CleanupMissingRow>;
  readonly suggestions: ReadonlyArray<CleanupSuggestion>;
  readonly indexBytes: number;
  readonly archiveBytes: number;
  /** Index bytes held by missing projects that are not archived yet. */
  readonly reclaimableBytes: number;
  readonly footprintBytes: number;
  readonly budgetBytes: number | null;
  readonly overBudget: boolean;
  readonly maintenance: {
    readonly running: boolean;
    readonly lastRunAt: string | null;
    readonly lastFreedBytes: number | null;
    readonly reclaimDueAt: string | null;
  };
}

/** `202` body of `POST /api/projects/{wake,archive,restore}`. */
export interface LifecycleAccepted {
  readonly accepted: true;
  readonly project: { readonly id: string; readonly name: string; readonly root: string };
  readonly verb: "wake" | "archive" | "restore";
  /** Daemon clock when the op was accepted; a waiter compares `lastResult.finishedAt` to it. */
  readonly acceptedAt: string;
}

/**
 * Derived per-project health combining watcher state with index state.
 *
 *   - `failed`        watcher errored — needs investigation
 *   - `paused`        watcher manually paused
 *   - `never-indexed` files=0 && lastIndexed=null — needs initial rebuild
 *                     (the watcher only catches *changes*, not initial state)
 *   - `empty`         files=0 but lastIndexed!=null — filter excluded everything
 *   - `errors`        files>0 but some failed indexing
 *   - `indexing`      a rebuild is actively running for this project
 *   - `reconciling`   the daemon's reconciler is mid-pass on this project
 *   - `active`        watching + has data
 *   - `ready`         indexed, no watcher (daemon started with --no-watch)
 *   - `orphaned`      project no longer under workspace_roots
 *
 *   `indexing` + `reconciling` are transient — they appear only while
 *   work is happening and revert to active/ready when the daemon
 *   finishes. They take precedence over `active`/`ready` so the badge
 *   on /projects accurately mirrors the in-flight state shown in the
 *   timestamp column.
 */
export type ProjectHealth =
  | "failed"
  | "paused"
  | "never-indexed"
  | "empty"
  | "errors"
  | "indexing"
  | "reconciling"
  | "active"
  | "ready"
  | "orphaned"
  | "sleeping"
  | "archived"
  | "waking"
  | "archiving"
  | "restoring";

export interface ProjectsRow {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly marker: string | null;
  readonly markerKind: string | null;
  readonly files: number;
  readonly chunks: number;
  readonly errors: number;
  /**
   * This project's share of the on-disk index, in bytes. Vectors live in
   * shared per-model tables, so this is the measured total attributed by
   * chunk count — an estimate that sums to `ProjectsPayload.indexSizeBytes`.
   */
  readonly indexBytes: number;
  /** Latest persisted code-health snapshot (#health); null until scored. */
  readonly codeHealth: CodeHealthSummary | null;
  readonly lastIndexed: string | null;
  readonly lastReconciled: string | null;
  /**
   * Watcher runtime state. `null` when no watcher is registered
   * (orphaned projects, or daemon started with --no-watch).
   */
  readonly watcher: WatcherState | null;
  /** Most recent failure reason if `watcher === "failed"`. */
  readonly watcherFailure: string | null;
  /** Combined health signal — what the user should care about at a glance. */
  readonly health: ProjectHealth;
  /** One-line hint matching `health` (e.g. "click rebuild to populate"). */
  readonly healthHint: string;
  /**
   * In-flight or recently-finished rebuild for this project. Null when
   * no rebuild has been requested recently. Lives in the daemon's
   * in-memory RebuildTracker; lost on daemon restart.
   */
  readonly rebuilding: RebuildProgress | null;
  /**
   * Persisted "rebuild requested" timestamp surviving daemon restarts.
   * Set when the user clicks rebuild, cleared once the post-rebuild
   * reconcile completes. The UI uses this to render "resuming
   * rebuild…" on a row whose rebuild was interrupted by a daemon
   * stop, even though the in-memory tracker is empty.
   */
  readonly rebuildPendingAt: string | null;
  /**
   * Inner project markers absorbed by this project (#286). Each entry is
   * a subdirectory under `root` that carries its own project marker
   * (`.git`, `package.json`, etc.) but is indexed as part of the parent.
   * Empty array when none.
   */
  readonly absorbedMarkers: ReadonlyArray<AbsorbedMarkerRow>;
  /**
   * In-flight reconcile signal for this specific project. When non-null,
   * the daemon is currently reconciling this project — the UI should
   * render "reconciling…" instead of the stale `lastReconciled` stamp.
   * Carries file progress when the indexer has reported it; null fields
   * mean the walk hasn't started reporting yet (pre-stat phase).
   */
  readonly reconciling: {
    readonly indexed: number | null;
    readonly total: number | null;
  } | null;
  /**
   * Estimated value loctx has served for this project (#value-metrics):
   * tokens saved, queries served, file reads avoided. `null` until a
   * retrieval query has touched the project.
   */
  readonly value: ProjectValue | null;
  /** Lifecycle record (#592); null only when no state row exists. */
  readonly lifecycle: ProjectLifecycleView | null;
}

export interface AbsorbedMarkerRow {
  readonly relPath: string;
  readonly marker: string;
  readonly markerKind: string;
}

export interface RebuildProgress {
  readonly status: "running" | "done" | "failed";
  readonly indexed: number;
  /** Null until the file walk completes (the indexer fires onProgress with total once known). */
  readonly totalFiles: number | null;
  readonly startedAt: number; // epoch ms
  readonly completedAt: number | null;
  readonly error: string | null;
}

export interface OrphanRow extends ProjectsRow {
  readonly reason: string;
  /** False when the recorded root is gone: the "folder missing" marker (#616). */
  readonly rootExists: boolean;
  /** `projects.active` of the record (#616): an orphan may have been deactivated first. */
  readonly optedIn: boolean;
}

/**
 * Discovered under `workspace_roots` but the user hasn't activated it
 * (or has explicitly deactivated it). UI surfaces these with an
 * Activate button; indexer / watcher / reconciler skip them.
 */
export interface InactiveRow {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly marker: string | null;
  readonly markerKind: string | null;
  /** True when a state row already exists with active=0; false for never-recorded projects. */
  readonly known: boolean;
  /**
   * Index bytes a deactivated project still occupies (same attribution
   * as `ProjectsRow.indexBytes`). Null for never-activated projects,
   * which have nothing on disk.
   */
  readonly indexBytes: number | null;
  /** Lifecycle record (#592); null for never-recorded (`known: false`) projects. */
  readonly lifecycle: ProjectLifecycleView | null;
}

export interface ProjectsPayload {
  readonly active: ReadonlyArray<ProjectsRow>;
  readonly inactive: ReadonlyArray<InactiveRow>;
  readonly orphaned: ReadonlyArray<OrphanRow>;
  /**
   * Longest common directory prefix shared by every active row's `root`,
   * with no trailing slash. Empty when there's nothing meaningful in
   * common. The client hides this prefix in row paths and shows it once
   * as a header so wide workspaces stay scannable.
   */
  readonly commonRoot: string;
  /** OS home directory; client renders `~` in its place when present. */
  readonly homeDir: string;
  /** Measured on-disk index size (vector store + state DB), in bytes. */
  readonly indexSizeBytes: number;
  /** Bytes held by project archives (#596); not part of `indexSizeBytes`. */
  readonly archiveSizeBytes: number;
  /** Lifecycle policy and the latest plan's disk figures (#596). */
  readonly lifecycle: LifecycleSummary;
}

/**
 * Per-project deep-dive payload behind `GET /api/projects/:id`. The UI
 * uses this for the `/projects/:id` inspect view: header card + stats
 * tables + a scoped search/find-usages panel that reuses the existing
 * /api/search and /api/find-usages endpoints with `path` pre-set.
 */
export interface ProjectDetailPayload {
  readonly project: ProjectsRow;
  readonly stats: ProjectStats;
}

export interface ProjectStats {
  /** File + chunk counts grouped by file extension (".ts", ".py", "<none>"). */
  readonly byExtension: ReadonlyArray<{
    readonly ext: string;
    readonly files: number;
    readonly chunks: number;
  }>;
  /** Files with the most chunks (largest contributors). Capped server-side. */
  readonly topFiles: ReadonlyArray<{
    readonly relPath: string;
    readonly chunks: number;
    readonly indexedAt: string | null;
  }>;
  /** Most-recently-indexed files. Capped server-side. */
  readonly recentFiles: ReadonlyArray<{
    readonly relPath: string;
    readonly indexedAt: string | null;
  }>;
  /** Every file whose `error` column is non-null. Helps drill into indexing failures. */
  readonly failingFiles: ReadonlyArray<{
    readonly relPath: string;
    readonly error: string;
  }>;
}

export interface WatchersPayload {
  readonly enabled: boolean;
  readonly entries: ReadonlyArray<{
    readonly projectId: string;
    readonly projectName: string;
    readonly projectRoot: string;
    readonly state: WatcherState;
    readonly startedAt: string;
    readonly failureReason: string | null;
  }>;
}
