/**
 * Reclaim after freeing data (#616): one maintenance pass (vector
 * compaction plus `StateStore.maintain()`) shortly after an archive or a
 * purge, instead of waiting for the next periodic pass.
 *
 * Debounced: every request restarts the delay, so a burst of archives
 * (a bulk "Archive all") yields one pass about `debounceMs` after the
 * last one. A pass never overlaps a running pass or a reconcile; while
 * either runs it retries after `retryMs`. The battery gate (#590) holds
 * it like the periodic pass. Timers are unref'd; `stop()` cancels.
 */

export interface ReclaimDeps {
  /** The pass itself: `Runtime.compactVectors`. */
  readonly run: () => Promise<{ readonly beforeBytes: number; readonly afterBytes: number }>;
  /** Why a pass may not start now (`"reconcile"`, `"maintenance"`), or null. */
  readonly busy: () => string | null;
  /** Battery gate; resolves false to hold background work. Omitted = always allowed. */
  readonly allow?: () => Promise<boolean>;
  readonly debounceMs?: number;
  readonly retryMs?: number;
  readonly log?: (line: string) => void;
  readonly clock?: () => Date;
}

export interface ReclaimScheduler {
  /** Ask for a pass `debounceMs` from now; `reason` is logged ("archive", "purge"). */
  request(reason: string): void;
  /** Cancel any pending pass; later requests are ignored. */
  stop(): void;
  /** ISO time the pending pass is due, or null when none is pending. */
  dueAt(): string | null;
}

export const RECLAIM_DEBOUNCE_MS = 60_000;
export const RECLAIM_RETRY_MS = 60_000;

const mb = (n: number): string => (n / 1e6).toFixed(0);

export function createReclaimScheduler(deps: ReclaimDeps): ReclaimScheduler {
  const debounceMs = deps.debounceMs ?? RECLAIM_DEBOUNCE_MS;
  const retryMs = deps.retryMs ?? RECLAIM_RETRY_MS;
  const log = deps.log ?? ((line: string) => console.error(line));
  const clock = deps.clock ?? (() => new Date());
  const reasons = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let due: Date | null = null;
  let stopped = false;
  let running = false;

  const arm = (delayMs: number): void => {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    due = new Date(clock().getTime() + delayMs);
    timer = setTimeout(() => void fire(), delayMs);
    timer.unref?.();
  };

  const fire = async (): Promise<void> => {
    timer = null;
    if (stopped) return;
    const busy = running ? "maintenance" : deps.busy();
    if (busy !== null) {
      log(
        `[loctx compact] reclaim deferred (${busy} in flight); retrying in ${Math.round(retryMs / 1000)}s`,
      );
      arm(retryMs);
      return;
    }
    if (deps.allow !== undefined && !(await deps.allow())) {
      arm(retryMs);
      return;
    }
    if (stopped) return;
    due = null;
    const why = [...reasons].join(", ");
    reasons.clear();
    running = true;
    const startedAt = clock().getTime();
    log(`[loctx compact] reclaim after ${why} starting`);
    try {
      const { beforeBytes, afterBytes } = await deps.run();
      const elapsed = Math.round((clock().getTime() - startedAt) / 100) / 10;
      log(
        `[loctx compact] reclaim after ${why} complete (${mb(beforeBytes)}MB → ${mb(afterBytes)}MB, ` +
          `freed ${mb(Math.max(0, beforeBytes - afterBytes))}MB, elapsed ${elapsed}s)`,
      );
    } catch (err) {
      log(
        `[loctx compact] reclaim after ${why} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      running = false;
    }
  };

  return Object.freeze({
    request(reason: string): void {
      if (stopped) return;
      reasons.add(reason);
      arm(debounceMs);
    },
    stop(): void {
      stopped = true;
      due = null;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    dueAt(): string | null {
      return due?.toISOString() ?? null;
    },
  });
}
