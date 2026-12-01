/**
 * Shared vocabulary of the project lifecycle (#581). `projects.active`
 * stays the user's opt-in; `LifecycleState` is what the lifecycle
 * system has done with an opted-in project.
 */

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
