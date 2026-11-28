/**
 * Per-project activity tracking (#592).
 *
 * Records "someone used this project" in `projects.last_activity_at` so
 * the lifecycle system (#593 onward) can tell an idle project from a
 * busy one. `last_indexed_at` cannot answer that: every periodic
 * reconcile rewrites it.
 *
 * Each process (daemon, local stdio MCP, local CLI) owns one tracker and
 * its own throttle. They all write the same column and `touch_project`
 * only moves it forward, so concurrent writers never rewind each other.
 */

import { safeLog } from "../log.js";
import type { ProjectId } from "../models.js";
import type { ResolvedScope } from "../retrieval/searcher.js";
import type { StateStore } from "../storage/state.js";
import type { ActivitySource } from "./types.js";

/** One SQLite write per project per minute per process. */
export const ACTIVITY_THROTTLE_MS = 60_000;

/** A failing write logs at most this often (debug level). */
const FAILURE_LOG_INTERVAL_MS = 60_000;

export type ActivityListener = (projectId: ProjectId, source: ActivitySource) => void;

export interface ProjectActivity {
  /**
   * Note use of a project. Writes `last_activity_at` at most once per
   * `throttleMs` per project; every call still reaches the listeners.
   * Never throws.
   */
  touch(projectId: ProjectId, source: ActivitySource): void;
  /** Called on every touch, throttled or not. Returns an unsubscribe. */
  onTouch(listener: ActivityListener): () => void;
}

export interface ProjectActivityOptions {
  readonly throttleMs?: number;
  /** Milliseconds since the epoch; injected for tests. */
  readonly clock?: () => number;
}

export function createProjectActivity(
  state: Pick<StateStore, "touchProject">,
  options: ProjectActivityOptions = {},
): ProjectActivity {
  const throttleMs = options.throttleMs ?? ACTIVITY_THROTTLE_MS;
  const clock = options.clock ?? Date.now;
  // One entry per project ever touched: bounded by the project count.
  const lastWritten = new Map<ProjectId, number>();
  const listeners = new Set<ActivityListener>();
  let lastFailureLog = Number.NEGATIVE_INFINITY;

  const write = (projectId: ProjectId, now: number): void => {
    const last = lastWritten.get(projectId);
    if (last !== undefined && now - last < throttleMs) return;
    // Stamp first: a failing write (SQLITE_BUSY from another process)
    // waits out the window like a successful one instead of retrying on
    // every call.
    lastWritten.set(projectId, now);
    try {
      state.touchProject(projectId, new Date(now));
    } catch (err) {
      if (now - lastFailureLog >= FAILURE_LOG_INTERVAL_MS) {
        lastFailureLog = now;
        const message = err instanceof Error ? err.message : String(err);
        safeLog("debug", `[activity] touch ${projectId} failed: ${message}`);
      }
    }
  };

  return Object.freeze({
    touch(projectId: ProjectId, source: ActivitySource): void {
      write(projectId, clock());
      for (const listener of [...listeners]) {
        try {
          listener(projectId, source);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          safeLog("debug", `[activity] onTouch listener failed: ${message}`);
        }
      }
    },
    onTouch(listener: ActivityListener): () => void {
      // Wrapped so subscribing the same function twice yields two
      // independent subscriptions.
      const entry: ActivityListener = (id, source) => listener(id, source);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
  });
}

/**
 * Touch the project a resolved scope names; a no-op for mode `"all"`
 * (no `path`, or a `path` outside every indexed project) and when no
 * tracker is wired.
 */
export function noteScopedUse(
  activity: Pick<ProjectActivity, "touch"> | undefined,
  scope: Pick<ResolvedScope, "mode" | "project">,
  source: ActivitySource,
): void {
  if (activity === undefined || scope.mode === "all" || scope.project === null) return;
  activity.touch(scope.project.id, source);
}
