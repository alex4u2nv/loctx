/**
 * Shared vocabulary of the project lifecycle (#581). `projects.active`
 * stays the user's opt-in; `LifecycleState` is what the lifecycle
 * system has done with an opted-in project.
 */

import type { Project, ProjectId } from "../models.js";

export type LifecycleState = "awake" | "sleeping" | "archived";

/** Ops persisted in `projects.lifecycle_op` (crash-resumable, #594). */
export type PersistedLifecycleOp = "archiving" | "restoring";

/** What counted as use of a project (#592). */
export type ActivitySource = "search" | "tool" | "watch" | "user";

const LIFECYCLE_STATES: ReadonlySet<string> = new Set<LifecycleState>([
  "awake",
  "sleeping",
  "archived",
]);
const PERSISTED_OPS: ReadonlySet<string> = new Set<PersistedLifecycleOp>([
  "archiving",
  "restoring",
]);

export function isLifecycleState(value: unknown): value is LifecycleState {
  return typeof value === "string" && LIFECYCLE_STATES.has(value);
}

export function isPersistedLifecycleOp(value: unknown): value is PersistedLifecycleOp {
  return typeof value === "string" && PERSISTED_OPS.has(value);
}

// ---- #593: transitions -------------------------------------------------

/** An in-flight lifecycle op of any kind; `waking` lives in memory only. */
export type LifecycleOp = "waking" | PersistedLifecycleOp;

/** Why a transition ran. */
export type TransitionReason = "user" | "use" | "schedule" | "budget" | "changed-on-disk";

export type LifecycleVerb = "sleep" | "wake" | "archive" | "restore";

export type LifecycleErrorCode =
  | "not_found"
  | "not_activated"
  | "wrong_state"
  | "busy"
  | "pinned"
  | "insufficient_disk"
  | "unavailable";

export class LifecycleError extends Error {
  constructor(
    readonly code: LifecycleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LifecycleError";
  }
}

/** Declared by #594 (restore fell back to a full re-index); never set before it. */
export type RestoreFallback = never;

export interface LifecycleResult {
  readonly projectId: ProjectId;
  readonly verb: LifecycleVerb;
  readonly from: LifecycleState;
  readonly to: LifecycleState;
  readonly reason: TransitionReason;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** Files the follow-up reconcile re-embedded; null when none ran. */
  readonly reindexed: number | null;
  /** #594: set when restore fell back to a full re-index. */
  readonly fallback: RestoreFallback | null;
  /** #594: archive size after archive; null otherwise. */
  readonly archiveBytes: number | null;
  readonly warnings: ReadonlyArray<string>;
}

export interface LifecycleFailure {
  readonly projectId: ProjectId;
  readonly verb: LifecycleVerb;
  readonly reason: TransitionReason;
  readonly finishedAt: string;
  readonly error: string;
}

export interface LifecycleInflight {
  readonly projectId: ProjectId;
  readonly op: LifecycleOp;
  readonly reason: TransitionReason;
  readonly startedAt: string;
}

/** Daemon-only watcher control, injected into ProjectLifecycle. */
export interface WatcherPort {
  attach(project: Project): Promise<void>;
  detach(projectId: ProjectId): Promise<void>;
}

/** The port for a daemon started with `--no-watch`: both calls resolve at once. */
export const NO_WATCHERS: WatcherPort = Object.freeze({
  attach: async (): Promise<void> => undefined,
  detach: async (): Promise<void> => undefined,
});
