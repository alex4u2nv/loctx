/**
 * Project lifecycle transitions (#593): sleep, wake and wake-on-use.
 *
 * One instance per daemon, built in `apps/cli/src/start.ts` and handed
 * to the web app. Everything only the daemon has (the watcher registry)
 * arrives through {@link WatcherPort}; this module never imports the
 * container, the CLI or the web app (module-boundaries test). Short-
 * lived processes (local CLI, stdio MCP) never build one.
 *
 * In-flight bookkeeping: one entry per project in `ops`, keyed by the
 * internal op. A second call of the same op shares the first one's
 * promise; any other call for that project rejects with `busy`. The
 * last result or failure per project is kept in memory only.
 */

import type { Reconciler } from "../indexing/reconciler.js";
import type { EmbeddingIdentity, Project, ProjectId } from "../models.js";
import type { StoragePaths } from "../paths.js";
import type { StateStore } from "../storage/state.js";
import type { ProjectRecord } from "../storage/state-types.js";
import type { VectorStore } from "../storage/vectors.js";
import {
  type ActivitySource,
  LifecycleError,
  type LifecycleFailure,
  type LifecycleInflight,
  type LifecycleOp,
  type LifecycleResult,
  type LifecycleState,
  type LifecycleVerb,
  type TransitionReason,
  type WatcherPort,
} from "./types.js";

export interface LifecycleDeps {
  readonly state: StateStore;
  readonly vectors: VectorStore;
  readonly reconciler: Pick<Reconciler, "reconcileAll" | "status">;
  readonly identity: EmbeddingIdentity;
  readonly paths: StoragePaths;
  readonly watchers: WatcherPort;
  readonly backfillAnalyzers: (
    targets?: ReadonlyArray<string>,
    opts?: { readonly projectIds?: ReadonlyArray<ProjectId> },
  ) => Promise<{ enqueued: number }>;
  readonly clock?: () => Date;
  readonly log?: (line: string) => void;
}
// `vectors`, `identity` and `paths` are unused until #594; declaring them
// now keeps the constructor signature stable across the story.

/** `"sleep"` is short and never listed by `inflight()`, but still guards against a concurrent wake. */
type OpKey = LifecycleOp | "sleep";

interface Inflight {
  readonly op: OpKey;
  readonly reason: TransitionReason;
  readonly startedAt: string;
  readonly promise: Promise<LifecycleResult>;
}

const VERB_OF: Readonly<Record<OpKey, LifecycleVerb>> = Object.freeze({
  sleep: "sleep",
  waking: "wake",
  archiving: "archive",
  restoring: "restore",
});

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toProject(rec: ProjectRecord): Project {
  return Object.freeze({ id: rec.id, name: rec.name, root: rec.root });
}

export class ProjectLifecycle {
  private readonly ops = new Map<ProjectId, Inflight>();
  private readonly results = new Map<ProjectId, LifecycleResult | LifecycleFailure>();
  private readonly clock: () => Date;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: LifecycleDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.log = deps.log ?? ((line) => console.error(line));
  }

  /**
   * Detach the watcher, then mark the project sleeping (R1). A throwing
   * detach leaves the row `awake` and rejects. Pinned projects only
   * sleep on a user request (R2). A reconcile already running over the
   * project is allowed to finish.
   */
  sleep(id: ProjectId, opts: { readonly reason: TransitionReason }): Promise<LifecycleResult> {
    const { reason } = opts;
    return this.guarded(id, "sleep", () => {
      const rec = this.require(id, ["awake"]);
      if (rec.pinned && reason !== "user") {
        throw new LifecycleError(
          "pinned",
          `${rec.name} is pinned; only a user can put it to sleep`,
        );
      }
      return this.run(id, "sleep", reason, async (startedAt) => {
        await this.deps.watchers.detach(id); // S1: throws → state unchanged
        this.deps.state.setProjectLifecycle(id, "sleeping", this.clock()); // S2
        return this.result(id, "sleep", "awake", "sleeping", reason, startedAt, null, []);
      });
    });
  }

  /**
   * Wake a sleeping project (R3): mark it awake, attach a watcher, run
   * one stat-trusting reconcile, then backfill missing analyzers for it
   * alone. The state flips first so a crash at any later step leaves a
   * row the next boot treats as awake (boot attaches, startup reconcile
   * catches up). A watcher failure is a warning, not a rollback (R5).
   * An awake project resolves without doing anything (R6).
   */
  wake(id: ProjectId, opts: { readonly reason: TransitionReason }): Promise<LifecycleResult> {
    const { reason } = opts;
    return this.guarded(id, "waking", () => {
      const rec = this.require(id, ["awake", "sleeping", "archived"]);
      // #594 routes archived to restore; until then it is the wrong state.
      if (rec.lifecycle === "archived") {
        throw new LifecycleError(
          "wrong_state",
          `${rec.name} is archived; restore is not available`,
        );
      }
      if (rec.lifecycle === "awake") {
        const at = this.clock().toISOString();
        return Promise.resolve(this.result(id, "wake", "awake", "awake", reason, at, null, []));
      }
      const project = toProject(rec);
      return this.run(id, "waking", reason, async (startedAt) => {
        this.deps.state.setProjectLifecycle(id, "awake", this.clock()); // W1
        const warnings: string[] = [];
        try {
          await this.deps.watchers.attach(project); // W2
        } catch (err) {
          warnings.push(`watcher: ${errorMessage(err)}`);
        }
        // W3: through reconcileAll (serialized, flips status().running)
        // rather than reconcileProject, so /api/index cannot race it (#207).
        const [summary] = await this.deps.reconciler.reconcileAll([project], { trustStat: true });
        await this.deps.backfillAnalyzers(undefined, { projectIds: [id] }); // W4
        const reindexed = summary?.reindexed ?? null;
        return this.result(id, "wake", "sleeping", "awake", reason, startedAt, reindexed, warnings);
      });
    });
  }

  /** Pin or unpin a project. Throws `not_found` for an unknown id. */
  setPinned(id: ProjectId, pinned: boolean): void {
    if (!this.deps.state.setProjectPinned(id, pinned)) {
      throw new LifecycleError("not_found", `no project ${id}`);
    }
  }

  /**
   * Use of a project (R7): a sleeping, opted-in project starts waking in
   * the background. Watcher events never wake (a sleeping project has
   * none, and a stray late event must not undo a sleep). Never throws;
   * the caller is served from the existing index and does not wait.
   */
  noteUse(id: ProjectId, source: ActivitySource): void {
    if (source === "watch") return;
    try {
      const rec = this.deps.state.getProjectRecord(id);
      if (rec === null || !rec.active || rec.lifecycleOp !== null || this.ops.has(id)) return;
      // #594: archived → restore.
      if (rec.lifecycle !== "sleeping") return;
      this.wake(id, { reason: "use" }).catch((err: unknown) => {
        this.log(`[loctx lifecycle] wake-on-use for ${rec.name} failed: ${errorMessage(err)}`);
      });
    } catch (err) {
      this.log(`[loctx lifecycle] noteUse for ${id} failed: ${errorMessage(err)}`);
    }
  }

  inflight(): ReadonlyArray<LifecycleInflight> {
    const out: LifecycleInflight[] = [];
    for (const [projectId, entry] of this.ops) {
      if (entry.op === "sleep") continue;
      out.push(
        Object.freeze({
          projectId,
          op: entry.op,
          reason: entry.reason,
          startedAt: entry.startedAt,
        }),
      );
    }
    return Object.freeze(out);
  }

  lastResult(id: ProjectId): LifecycleResult | LifecycleFailure | null {
    return this.results.get(id) ?? null;
  }

  /** Boot-time crash recovery. No-op here; #594 fills it. */
  async recover(): Promise<void> {
    // Nothing persisted to recover before #594's archiving / restoring ops.
  }

  // ---- internals -------------------------------------------------------

  /**
   * De-duplication in front of every verb: the same op in flight shares
   * its promise (R4); a different one rejects `busy`. `start` runs only
   * when nothing is in flight; a synchronous throw from it (a failed
   * precondition) becomes a rejected promise.
   */
  private guarded(
    id: ProjectId,
    op: OpKey,
    start: () => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> {
    const cur = this.ops.get(id);
    if (cur !== undefined) {
      if (cur.op === op) return cur.promise;
      return Promise.reject(new LifecycleError("busy", `${cur.op} already in flight for ${id}`));
    }
    try {
      return start();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /**
   * Register the op, then run `body` on the next microtask so the map
   * entry exists before any of its work starts. Settling records the
   * last result (or failure) and clears the entry.
   */
  private run(
    id: ProjectId,
    op: OpKey,
    reason: TransitionReason,
    body: (startedAt: string) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> {
    const startedAt = this.clock().toISOString();
    const promise = Promise.resolve()
      .then(() => body(startedAt))
      .then(
        (result) => {
          this.results.set(id, result);
          return result;
        },
        (err: unknown) => {
          this.results.set(
            id,
            Object.freeze({
              projectId: id,
              verb: VERB_OF[op],
              reason,
              finishedAt: this.clock().toISOString(),
              error: errorMessage(err),
            }),
          );
          throw err;
        },
      )
      .finally(() => {
        if (this.ops.get(id)?.promise === promise) this.ops.delete(id);
      });
    this.ops.set(id, { op, reason, startedAt, promise });
    return promise;
  }

  /** Read the row and check the shared preconditions (table in #593). */
  private require(id: ProjectId, states: ReadonlyArray<LifecycleState>): ProjectRecord {
    const rec = this.deps.state.getProjectRecord(id);
    if (rec === null) throw new LifecycleError("not_found", `no project ${id}`);
    if (!rec.active) throw new LifecycleError("not_activated", `${rec.name} is not activated`);
    if (rec.lifecycleOp !== null) {
      throw new LifecycleError("busy", `${rec.lifecycleOp} in progress for ${rec.name}`);
    }
    if (!states.includes(rec.lifecycle)) {
      throw new LifecycleError("wrong_state", `${rec.name} is ${rec.lifecycle}`);
    }
    return rec;
  }

  private result(
    projectId: ProjectId,
    verb: LifecycleVerb,
    from: LifecycleState,
    to: LifecycleState,
    reason: TransitionReason,
    startedAt: string,
    reindexed: number | null,
    warnings: ReadonlyArray<string>,
  ): LifecycleResult {
    return Object.freeze({
      projectId,
      verb,
      from,
      to,
      reason,
      startedAt,
      finishedAt: this.clock().toISOString(),
      reindexed,
      fallback: null,
      archiveBytes: null,
      warnings: Object.freeze([...warnings]),
    });
  }
}
