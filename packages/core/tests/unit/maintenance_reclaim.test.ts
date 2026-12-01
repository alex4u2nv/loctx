/**
 * Reclaim after freeing data (#616): the debounced maintenance pass an
 * archive or purge asks for. Fake timers; the pass itself is a stub.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReclaimScheduler } from "../../src/maintenance-reclaim.js";

const START = new Date("2026-12-01T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

function harness(opts: { busy?: () => string | null; allow?: () => Promise<boolean> } = {}) {
  const runs: number[] = [];
  const logs: string[] = [];
  const scheduler = createReclaimScheduler({
    run: async () => {
      runs.push(Date.now());
      return { beforeBytes: 200e6, afterBytes: 80e6 };
    },
    busy: opts.busy ?? (() => null),
    ...(opts.allow !== undefined ? { allow: opts.allow } : {}),
    debounceMs: 60_000,
    retryMs: 30_000,
    log: (line) => logs.push(line),
    clock: () => new Date(),
  });
  return { scheduler, runs, logs };
}

describe("createReclaimScheduler (#616)", () => {
  it("a burst of archives yields one pass, about a minute after the last one", async () => {
    const h = harness();
    h.scheduler.request("archive");
    await vi.advanceTimersByTimeAsync(40_000);
    h.scheduler.request("archive");
    await vi.advanceTimersByTimeAsync(40_000);
    h.scheduler.request("purge");
    expect(h.scheduler.dueAt()).toBe(new Date(START.getTime() + 140_000).toISOString());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(h.runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.runs).toEqual([START.getTime() + 140_000]);
    expect(h.scheduler.dueAt()).toBeNull();
    expect(h.logs).toEqual([
      "[loctx compact] reclaim after archive, purge starting",
      "[loctx compact] reclaim after archive, purge complete (200MB → 80MB, freed 120MB, elapsed 0s)",
    ]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.runs).toHaveLength(1);
  });

  it("a running reconcile defers the pass; it runs once the reconcile is done", async () => {
    let busy: string | null = "reconcile";
    const h = harness({ busy: () => busy });
    h.scheduler.request("archive");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.runs).toEqual([]);
    expect(h.logs).toEqual([
      "[loctx compact] reclaim deferred (reconcile in flight); retrying in 30s",
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.runs).toEqual([]);
    busy = null;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.runs).toHaveLength(1);
  });

  it("a request while a pass runs waits for it; never two passes at once", async () => {
    let release: () => void = () => undefined;
    let concurrent = 0;
    let maxConcurrent = 0;
    const scheduler = createReclaimScheduler({
      run: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise<void>((r) => {
          release = r;
        });
        concurrent -= 1;
        return { beforeBytes: 1, afterBytes: 1 };
      },
      busy: () => null,
      debounceMs: 1_000,
      retryMs: 1_000,
      log: () => undefined,
    });
    scheduler.request("archive");
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.request("purge");
    await vi.advanceTimersByTimeAsync(5_000); // fires, sees the pass running, retries
    expect(maxConcurrent).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(2_000);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(maxConcurrent).toBe(1);
  });

  it("the battery gate holds the pass; stop() cancels a pending one", async () => {
    let allowed = false;
    const h = harness({ allow: async () => allowed });
    h.scheduler.request("archive");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.runs).toEqual([]);
    allowed = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.runs).toHaveLength(1);

    h.scheduler.request("purge");
    h.scheduler.stop();
    expect(h.scheduler.dueAt()).toBeNull();
    h.scheduler.request("purge");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.runs).toHaveLength(1);
  });
});
