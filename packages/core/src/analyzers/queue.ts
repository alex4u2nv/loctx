/**
 * Background enrichment queue (#61).
 *
 * Heavy analyzers (Lizard, Semgrep, ast-grep, clone detection) must not
 * block file indexing or watcher responsiveness. This queue runs them
 * out-of-band, deduplicates by content hash + analyzer version, and
 * caps concurrency so a single laptop doesn't get pinned.
 *
 * The queue is in-memory. Enqueued tasks survive process restart only
 * if the analyzer's persisted result still matches the file's current
 * content hash; otherwise the next reconciliation re-enqueues.
 *
 * Status surfaces (`loctx doctor`, MCP `workspace_status`):
 *   - depth: tasks currently pending or running
 *   - lastRunAt: ISO timestamp of the most recent completion
 *   - failures: count of tasks that ended in `failed` state since boot
 *   - deferred: background tasks held while on battery (#590)
 *
 * Batching (#591): tasks that carry a `batch` spec and share its key
 * (same analyzer, project and effective config) are grouped into one
 * `runMany` invocation of up to `maxSize` targets. A batch holds one
 * concurrency slot; a failed batch re-runs each task through its own
 * `run`, one after another in the same slot.
 */

import { POWER_RECHECK_MS } from "../power.js";

export type EnrichmentStatus = "pending" | "running" | "complete" | "failed" | "skipped";

/** One target's result from a batch invocation. */
export type BatchOutcome =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly error: string };

/** How tasks of one analyzer share a single invocation (#591). */
export interface BatchSpec {
  /** `${analyzer}:${projectId}:${configFingerprint}`; only equal keys share a run. */
  readonly key: string;
  /** Upper bound on tasks per invocation (analyzers.batch_size at enqueue time). */
  readonly maxSize: number;
  /**
   * One invocation over many targets. Should return an outcome for every
   * target; a missing one fails that task only. Rejecting (non-zero exit,
   * unparseable output, timeout, abort) sends every task in the batch to
   * its single-file `run`.
   */
  readonly runMany: (
    targets: ReadonlyArray<string>,
    opts: { readonly signal: AbortSignal; readonly timeoutMs: number },
  ) => Promise<ReadonlyMap<string, BatchOutcome>>;
}

/** Each extra file in a batch adds this much to the batch timeout (#591). */
export const BATCH_PER_EXTRA_FILE_MS = 2_000;
/** A batch timeout never exceeds this multiple of the per-task timeout. */
export const BATCH_TIMEOUT_CAP = 10;

/** Timeout for a batch of `size` tasks: per-task + 2 s per extra file, capped. */
export function batchTimeoutMs(perTaskTimeoutMs: number, size: number): number {
  return Math.min(
    perTaskTimeoutMs + Math.max(0, size - 1) * BATCH_PER_EXTRA_FILE_MS,
    perTaskTimeoutMs * BATCH_TIMEOUT_CAP,
  );
}

export interface EnrichmentTask {
  /** Stable identity: analyzer + content-hash + chunk/file scope. */
  readonly id: string;
  /** Analyzer name (e.g. "lizard", "semgrep", "jscpd"). */
  readonly analyzer: string;
  /** Bumped when the analyzer's output schema or rule set changes. */
  readonly analyzerVersion: number;
  /** Content hash the result is keyed against. Dedupe + invalidation. */
  readonly contentSha: string;
  /**
   * The runner produces a JSON-serialisable payload. Accepts an
   * AbortSignal so the queue can kill subprocess work on timeout:
   * adapters that shell out to external binaries pass this signal to
   * `child_process.execFile`, which sends SIGTERM to the child when
   * it aborts (closes #197). Adapters running pure-JS work can ignore
   * the signal — they'll just settle on their own timeline.
   */
  run(signal?: AbortSignal): Promise<unknown>;
  /**
   * Background work (the startup backfill, #590): held in the queue while
   * `pauseBackground()` is true. Foreground tasks overtake it.
   */
  readonly background?: boolean;
  /**
   * Batch membership (#591). `target` is the file's absolute path; the
   * queue groups waiting tasks with equal `spec.key`. Absent = always
   * runs alone through `run`.
   */
  readonly batch?: { readonly spec: BatchSpec; readonly target: string };
}

export interface EnrichmentResult {
  readonly task: EnrichmentTask;
  readonly status: EnrichmentStatus;
  readonly payload?: unknown;
  readonly error?: string;
  readonly enqueuedAt: string;
  readonly completedAt: string;
  /** Wall time of the invocation that produced this result; for a batch, the whole batch's. */
  readonly elapsedMs: number;
}

export interface EnrichmentQueueOptions {
  /** Max concurrent runners. Conservative default suits laptops. */
  readonly concurrency?: number;
  /** Per-task timeout in milliseconds. */
  readonly perTaskTimeoutMs?: number;
  /**
   * Called once per completed task. Persisting / surfacing happens here.
   * Errors thrown from the sink are logged and swallowed.
   */
  readonly onResult?: (result: EnrichmentResult) => void;
  /**
   * True while background tasks must not start (on battery with
   * `resources.on_battery: defer`, #590). Re-checked on every drain and
   * every POWER_RECHECK_MS while only paused tasks wait.
   */
  readonly pauseBackground?: () => boolean;
}

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 60_000;

interface QueueSnapshot {
  readonly depth: number;
  /** Task ids in flight. A batch counts each of its tasks, so this can exceed `concurrency`. */
  readonly running: number;
  readonly lastRunAt: string | null;
  readonly failures: number;
  readonly completed: number;
  /** Waiting background tasks held because background work is paused. */
  readonly deferred: number;
}

/**
 * Slim dedup record for a settled task (#445). Deduplication only needs
 * the content hash + analyzer version — storing the full
 * EnrichmentResult here pinned every analyzer payload (and the task's
 * `run` closure) in memory for the daemon's lifetime, growing with
 * files × analyzers. Persistence happens in `onResult`; the queue keeps
 * no payload references after the sink returns.
 */
interface SeenRecord {
  readonly contentSha: string;
  readonly analyzerVersion: number;
}

/**
 * Bounded FIFO queue with deduplication by task id. Once a task id
 * completes (or fails), submitting the same id with the same
 * (analyzer, version, contentSha) becomes a no-op until the result is
 * cleared by the caller.
 */
export class EnrichmentQueue {
  private readonly concurrency: number;
  private readonly perTaskTimeoutMs: number;
  private readonly onResult: (result: EnrichmentResult) => void;
  private readonly pauseBackground: () => boolean;
  private resumeTimer: NodeJS.Timeout | null = null;
  private waiting: EnrichmentTask[] = [];
  private readonly enqueuedAt = new Map<string, string>();
  private readonly seen = new Map<string, SeenRecord>();
  private readonly inflight = new Set<string>();
  private failuresSinceBoot = 0;
  private completionsSinceBoot = 0;
  private lastRunAt: string | null = null;
  private draining = false;
  private drainScheduled = false;
  /** Concurrency slots in use; a batch takes one however many tasks it holds. */
  private activeSlots = 0;

  constructor(options: EnrichmentQueueOptions = {}) {
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
    this.perTaskTimeoutMs = Math.max(100, options.perTaskTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.onResult = options.onResult ?? (() => undefined);
    this.pauseBackground = options.pauseBackground ?? (() => false);
  }

  /**
   * Submit a task. Returns true when the task was enqueued, false when
   * it was deduplicated against an existing pending or completed task
   * with the same id and content hash + analyzer version.
   */
  enqueue(task: EnrichmentTask): boolean {
    const seenRecord = this.seen.get(task.id);
    if (
      seenRecord !== undefined &&
      seenRecord.contentSha === task.contentSha &&
      seenRecord.analyzerVersion === task.analyzerVersion
    ) {
      return false;
    }
    if (this.enqueuedAt.has(task.id)) return false;
    if (this.inflight.has(task.id)) return false;
    this.waiting.push(task);
    this.enqueuedAt.set(task.id, new Date().toISOString());
    this.scheduleDrain();
    return true;
  }

  /**
   * One drain on the next macrotask (#591), so a synchronous burst (the
   * backfill loop, one file's analyzers from afterFileIndexed) is fully
   * queued before the first batch forms.
   */
  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.drain();
    });
  }

  /** Mark a task id as stale so the next enqueue re-runs it. */
  invalidate(id: string): void {
    this.seen.delete(id);
  }

  status(): QueueSnapshot {
    return {
      depth: this.waiting.length + this.inflight.size,
      running: this.inflight.size,
      lastRunAt: this.lastRunAt,
      failures: this.failuresSinceBoot,
      completed: this.completionsSinceBoot,
      deferred: this.countDeferred(),
    };
  }

  private countDeferred(): number {
    const background = this.waiting.filter((t) => t.background === true).length;
    return background > 0 && this.pauseBackground() ? background : 0;
  }

  /**
   * Runnable predicate for one drain pass: the first waiting task it
   * accepts starts next, so FIFO holds within each class and foreground
   * tasks overtake paused background ones. `pauseBackground` is consulted
   * only when a background task is considered, and at most once per pass,
   * so its deferral log never fires for an all-foreground queue.
   */
  private runnablePredicate(): (t: EnrichmentTask) => boolean {
    let paused: boolean | null = null;
    return (t) => {
      if (t.background !== true) return true;
      paused ??= this.pauseBackground();
      return !paused;
    };
  }

  /**
   * Remove and return the head plus, when it is batchable, every later
   * runnable waiting task with the same batch key, in FIFO order, up to
   * the spec's maxSize. Held background tasks never join a group.
   */
  private takeGroup(index: number, runnable: (t: EnrichmentTask) => boolean): EnrichmentTask[] {
    const head = this.waiting[index];
    if (head === undefined) return [];
    const spec = head.batch?.spec;
    if (spec === undefined || spec.maxSize <= 1) {
      this.waiting.splice(index, 1);
      return [head];
    }
    const group: EnrichmentTask[] = [head];
    const targets = new Set<string>([head.batch?.target ?? ""]);
    const taken = new Set<EnrichmentTask>([head]);
    for (let i = index + 1; i < this.waiting.length && group.length < spec.maxSize; i++) {
      const t = this.waiting[i];
      if (t === undefined || t.batch === undefined || t.batch.spec.key !== spec.key) continue;
      if (targets.has(t.batch.target) || !runnable(t)) continue;
      group.push(t);
      targets.add(t.batch.target);
      taken.add(t);
    }
    // One pass instead of a splice per member: the backfill can leave
    // thousands of tasks waiting.
    if (group.length === 1) this.waiting.splice(index, 1);
    else this.waiting = this.waiting.filter((t) => !taken.has(t));
    return group;
  }

  /** Re-check paused background tasks later; one unref'd timer at a time. */
  private armResumeTimer(): void {
    if (this.resumeTimer !== null) return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      this.drain();
    }, POWER_RECHECK_MS);
    this.resumeTimer.unref?.();
  }

  /** For tests: wait until every queued task has finished. */
  async drainAll(): Promise<void> {
    while (this.waiting.length > 0 || this.inflight.size > 0) {
      await new Promise<void>((res) => setTimeout(res, 5));
    }
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      const runnable = this.runnablePredicate();
      while (this.waiting.length > 0 && this.activeSlots < this.concurrency) {
        const index = this.waiting.findIndex(runnable);
        if (index < 0) {
          // Only paused background tasks remain.
          this.armResumeTimer();
          break;
        }
        const group = this.takeGroup(index, runnable);
        const [head] = group;
        if (head === undefined) break;
        this.start(head, group);
      }
    } finally {
      this.draining = false;
    }
  }

  /** Occupy one slot for `group` (a single task or a batch) and run it. */
  private start(head: EnrichmentTask, group: ReadonlyArray<EnrichmentTask>): void {
    this.activeSlots += 1;
    const enqueued = new Map<string, string>();
    const held = new Set<string>();
    for (const t of group) {
      this.inflight.add(t.id);
      held.add(t.id);
      enqueued.set(t.id, this.enqueuedAt.get(t.id) ?? new Date().toISOString());
      this.enqueuedAt.delete(t.id);
    }
    // Release a task's inflight hold once, as soon as it has settled, so
    // a fresh enqueue of an already-finished fallback task is accepted.
    const release = (t: EnrichmentTask): void => {
      if (held.delete(t.id)) this.inflight.delete(t.id);
    };
    const run =
      group.length === 1
        ? this.runTask(head, enqueued.get(head.id) ?? "")
        : this.runBatch(group, enqueued, release);
    void run.finally(() => {
      this.activeSlots -= 1;
      for (const t of group) release(t);
      // Another pass right away: a cheap no-op when nothing waits, and
      // it picks up tasks that arrived during this run. No deferral
      // needed here; anything a burst enqueued is already waiting.
      this.drain();
    });
  }

  /**
   * One invocation over the whole group (#591). On any failure of the
   * invocation itself, each task re-runs through its own `run`,
   * sequentially, inside this same slot.
   */
  private async runBatch(
    group: ReadonlyArray<EnrichmentTask>,
    enqueued: ReadonlyMap<string, string>,
    release: (t: EnrichmentTask) => void,
  ): Promise<void> {
    const spec = group[0]?.batch?.spec;
    if (spec === undefined) return;
    const targets = group.map((t) => t.batch?.target ?? "");
    const timeoutMs = batchTimeoutMs(this.perTaskTimeoutMs, group.length);
    const controller = new AbortController();
    const started = Date.now();
    let outcomes: ReadonlyMap<string, BatchOutcome>;
    try {
      outcomes = await this.withTimeout(
        spec.runMany(targets, { signal: controller.signal, timeoutMs }),
        timeoutMs,
        controller,
      );
    } catch (err) {
      console.error(
        `[enrichment] batch ${spec.key} (${group.length} files) failed: ` +
          `${(err as Error).message ?? String(err)}; retrying per file`,
      );
      for (const t of group) {
        await this.runTask(t, enqueued.get(t.id) ?? "");
        release(t);
      }
      return;
    }
    for (const t of group) {
      const target = t.batch?.target ?? "";
      this.finish(
        t,
        enqueued.get(t.id) ?? "",
        started,
        outcomes.get(target) ?? {
          ok: false,
          error: `batch runner returned no result for ${target}`,
        },
      );
    }
  }

  private async runTask(task: EnrichmentTask, enqueuedAt: string): Promise<void> {
    const started = Date.now();
    // Per-task AbortController so the timeout helper can signal the
    // runner (and any child process it spawned) to exit. Without this,
    // a hung semgrep / ast-grep subprocess would keep burning CPU and
    // holding fds long after the queue gave up on the task (#197).
    const controller = new AbortController();
    let outcome: BatchOutcome;
    try {
      const payload = await this.withTimeout(
        task.run(controller.signal),
        this.perTaskTimeoutMs,
        controller,
      );
      outcome = { ok: true, payload };
    } catch (err) {
      outcome = { ok: false, error: (err as Error).message ?? String(err) };
    }
    this.finish(task, enqueuedAt, started, outcome);
  }

  /** Completion path shared by single runs and batch members. */
  private finish(
    task: EnrichmentTask,
    enqueuedAt: string,
    started: number,
    outcome: BatchOutcome,
  ): void {
    const status: EnrichmentStatus = outcome.ok ? "complete" : "failed";
    if (!outcome.ok) this.failuresSinceBoot += 1;
    const completedAt = new Date().toISOString();
    const result: EnrichmentResult = Object.freeze({
      task,
      status,
      ...(outcome.ok && outcome.payload !== undefined ? { payload: outcome.payload } : {}),
      ...(outcome.ok ? {} : { error: outcome.error }),
      enqueuedAt,
      completedAt,
      elapsedMs: Date.now() - started,
    });
    // Dedup record only — never the result. The full payload flows to
    // `onResult` (which persists it) and is then droppable by GC (#445).
    this.seen.set(task.id, {
      contentSha: task.contentSha,
      analyzerVersion: task.analyzerVersion,
    });
    this.lastRunAt = completedAt;
    if (status === "complete") this.completionsSinceBoot += 1;
    try {
      this.onResult(result);
    } catch (err) {
      // Sink failed (typically a state.upsertFileEnrichment error —
      // disk full, locked DB). Log with enough detail (task id +
      // analyzer + content hash) for the operator to correlate the
      // loss; do NOT retry inline because that would compound the
      // failure. The next watcher event or reconciler pass will
      // re-enqueue the task, giving us at-least-eventually delivery.
      // See #199.
      console.error(
        `[enrichment] result sink threw for task=${task.id} analyzer=${task.analyzer} ` +
          `contentSha=${task.contentSha.slice(0, 12)}: ${(err as Error).message}`,
      );
    }
  }

  private withTimeout<T>(promise: Promise<T>, ms: number, controller: AbortController): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Trip the abort first so any child process the runner spawned
        // gets SIGTERM via execFile's `signal` option — otherwise it
        // keeps running long after we've rejected the promise.
        controller.abort();
        reject(new Error(`task timed out after ${ms}ms`));
      }, ms);
      promise.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }
}
