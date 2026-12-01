/**
 * Lifecycle notices on search responses (#593 R14).
 *
 * A sleeping project's index is still served, but it may be stale: no
 * watcher has run since it fell asleep. The notice tells the caller
 * which results that applies to. Pure; the searcher feeds it one
 * `listProjects()` snapshot.
 */

import type { ProjectId } from "../models.js";
import type { ResolvedScope } from "../retrieval/searcher.js";
import type { ProjectRecord } from "../storage/state-types.js";
import type { LifecycleState, PersistedLifecycleOp } from "./types.js";

export interface LifecycleNotice {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly state: LifecycleState;
  readonly op: PersistedLifecycleOp | null;
  /** lifecycle_changed_at */
  readonly since: string | null;
  /** True for the project the request's `path` resolved to. */
  readonly scoped: boolean;
}

export const MAX_LIFECYCLE_NOTICES = 20;

function notice(rec: ProjectRecord, scoped: boolean): LifecycleNotice {
  return Object.freeze({
    projectId: rec.id,
    projectName: rec.name,
    state: rec.lifecycle,
    op: rec.lifecycleOp,
    since: rec.lifecycleChangedAt,
    scoped,
  });
}

/** `2026-11-20` from an ISO stamp; a phrase when the stamp is missing. */
function sinceLabel(since: string | null): string {
  return since === null || since.length < 10 ? "when it fell asleep" : since.slice(0, 10);
}

/**
 * Who answers the search. With a daemon, a scoped query wakes or
 * restores the project in the background. Without one (a local CLI
 * runtime) nothing does, so the sentence says how to refresh it instead;
 * `root` names the project's path for the command, null when unknown.
 */
export type NoticeContext =
  | { readonly daemon: true }
  | { readonly daemon: false; readonly root: string | null };

const WITH_DAEMON: NoticeContext = Object.freeze({ daemon: true });

/**
 * The one user-facing sentence for a notice (#596). The CLI prints it;
 * the web client (always served by the daemon) keeps a copy of the
 * daemon wording in `client/lib/lifecycle-text.ts` that a web unit test
 * holds equal to this one.
 */
export function lifecycleNoticeText(
  n: Pick<LifecycleNotice, "projectName" | "state" | "op" | "since" | "scoped">,
  ctx: NoticeContext = WITH_DAEMON,
): string {
  const name = n.projectName;
  if (!ctx.daemon) return localNoticeText(n, ctx.root ?? "<path>");
  if (n.op === "archiving") return `${name} is being archived; its files are not searched.`;
  if (n.op === "restoring") return `${name} is being restored; repeat the search in a moment.`;
  if (n.state === "archived") {
    return n.scoped
      ? `${name} is archived; restoring it now. Repeat the search in a moment.`
      : `${name} is archived; its files are not searched. A search scoped to it restores it.`;
  }
  return n.scoped
    ? `${name} is asleep; waking it now. Results come from the index as of ${sinceLabel(n.since)}.`
    : `${name} is asleep; its results come from the index as of ${sinceLabel(n.since)}.`;
}

/** No daemon: nothing wakes or restores, so say what is true and how to act. */
function localNoticeText(
  n: Pick<LifecycleNotice, "projectName" | "state" | "op" | "since">,
  root: string,
): string {
  const name = n.projectName;
  if (n.op !== null) {
    const what = n.op === "archiving" ? "archive" : "restore";
    return `${name} has an unfinished ${what}; the next \`loctx start\` finishes or rolls it back. Its files are not searched.`;
  }
  if (n.state === "archived") {
    return `${name} is archived; its files are not searched. Restore it with \`loctx start\`, then \`loctx restore ${root}\`.`;
  }
  return `${name} is asleep; results come from the index as of ${sinceLabel(n.since)}. It is refreshed when the daemon runs, or with \`loctx wake ${root}\`.`;
}

/**
 * Opted-in records only. The scoped project gets a notice when it is not
 * awake or has an op in flight; a `mode: "all"` search adds every
 * sleeping project that contributed a result and every archived or
 * in-op project (#594). Scoped first, then by
 * name; at most {@link MAX_LIFECYCLE_NOTICES}.
 */
export function lifecycleNotices(
  records: ReadonlyArray<ProjectRecord>,
  scope: Pick<ResolvedScope, "mode" | "project">,
  resultProjectIds: ReadonlySet<ProjectId>,
): ReadonlyArray<LifecycleNotice> {
  const optedIn = records.filter((r) => r.active);
  const scopedId = scope.mode !== "all" && scope.project !== null ? scope.project.id : null;
  const scoped = optedIn
    .filter((r) => r.id === scopedId && (r.lifecycle !== "awake" || r.lifecycleOp !== null))
    .map((r) => notice(r, true));
  // #594 R15: every archived or in-op project too, result or not; its
  // rows are hidden, so it can never be among the results.
  const others =
    scope.mode === "all"
      ? optedIn
          .filter(
            (r) =>
              r.lifecycle === "archived" ||
              r.lifecycleOp !== null ||
              (r.lifecycle === "sleeping" && resultProjectIds.has(r.id)),
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((r) => notice(r, false))
      : [];
  return Object.freeze([...scoped, ...others].slice(0, MAX_LIFECYCLE_NOTICES));
}
