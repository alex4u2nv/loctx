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
 */

import { POWER_RECHECK_MS } from "../power.js";

export type EnrichmentStatus = "pending" | "running" | "complete" | "failed" | "skipped";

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
}

export interface EnrichmentResult {
  readonly task: EnrichmentTask;
  readonly status: EnrichmentStatus;
  readonly payload?: unknown;
  readonly error?: string;
  readonly enqueuedAt: string;
  readonly completedAt: string;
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
  private readonly waiting: EnrichmentTask[] = [];
  private readonly enqueuedAt = new Map<string, string>();
  private readonly seen = new Map<string, SeenRecord>();
  private readonly inflight = new Set<string>();
  private failuresSinceBoot = 0;
  private completionsSinceBoot = 0;
  private lastRunAt: string | null = null;
  private draining = false;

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
    void this.drain();
    return true;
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
   * Index of the first waiting task that may start now, or -1. FIFO
   * within each class; foreground tasks overtake paused background ones.
   * `pauseBackground` is consulted only when a background task is next
   * in line, so its deferral log never fires for an all-foreground queue.
   */
  private nextRunnable(): number {
    let paused: boolean | null = null;
    for (let i = 0; i < this.waiting.length; i++) {
      if (this.waiting[i]?.background !== true) return i;
      paused ??= this.pauseBackground();
      if (!paused) return i;
    }
    return -1;
  }

  /** Re-check paused background tasks later; one unref'd timer at a time. */
  private armResumeTimer(): void {
    if (this.resumeTimer !== null) return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      void this.drain();
    }, POWER_RECHECK_MS);
    this.resumeTimer.unref?.();
  }

  /** For tests: wait until every queued task has finished. */
  async drainAll(): Promise<void> {
    while (this.waiting.length > 0 || this.inflight.size > 0) {
      await new Promise<void>((res) => setTimeout(res, 5));
    }
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.waiting.length > 0 && this.inflight.size < this.concurrency) {
        const index = this.nextRunnable();
        if (index < 0) {
          // Only paused background tasks remain.
          this.armResumeTimer();
          break;
        }
        const [task] = this.waiting.splice(index, 1);
        if (task === undefined) break;
        this.inflight.add(task.id);
        const enqueued = this.enqueuedAt.get(task.id) ?? new Date().toISOString();
        this.enqueuedAt.delete(task.id);
        void this.runTask(task, enqueued).finally(() => {
          this.inflight.delete(task.id);
          // Schedule another drain pass; if there's nothing left it's a
          // cheap no-op, and if a task arrived during this run it picks
          // it up.
          void this.drain();
        });
      }
    } finally {
      this.draining = false;
    }
  }

  private async runTask(task: EnrichmentTask, enqueuedAt: string): Promise<void> {
    const started = Date.now();
    let payload: unknown;
    let error: string | undefined;
    let status: EnrichmentStatus = "complete";
    // Per-task AbortController so the timeout helper can signal the
    // runner (and any child process it spawned) to exit. Without this,
    // a hung semgrep / ast-grep subprocess would keep burning CPU and
    // holding fds long after the queue gave up on the task (#197).
    const controller = new AbortController();
    try {
      payload = await this.withTimeout(
        task.run(controller.signal),
        this.perTaskTimeoutMs,
        controller,
      );
    } catch (err) {
      status = "failed";
      error = (err as Error).message ?? String(err);
      this.failuresSinceBoot += 1;
    }
    const completedAt = new Date().toISOString();
    const result: EnrichmentResult = Object.freeze({
      task,
      status,
      ...(payload !== undefined ? { payload } : {}),
      ...(error !== undefined ? { error } : {}),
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
