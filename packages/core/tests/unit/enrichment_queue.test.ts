/**
 * Tests for the background enrichment queue (#61).
 *
 * Asserts:
 *   - dedupe by (id, contentSha, analyzerVersion) — same input never runs twice.
 *   - concurrency caps in-flight runners.
 *   - per-task timeout fires when a runner hangs.
 *   - failures count toward the status snapshot but do not stop the queue.
 *   - onResult sink fires for every completed task, success or failure.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { EnrichmentQueue, type EnrichmentTask } from "../../src/analyzers/queue.js";

function task(
  id: string,
  run: (signal?: AbortSignal) => Promise<unknown>,
  overrides: Partial<Omit<EnrichmentTask, "id" | "run">> = {},
): EnrichmentTask {
  return {
    id,
    analyzer: "test",
    analyzerVersion: 1,
    contentSha: "sha-abc",
    run,
    ...overrides,
  };
}

describe("EnrichmentQueue", () => {
  it("runs an enqueued task and surfaces the result", async () => {
    const results: string[] = [];
    const q = new EnrichmentQueue({
      onResult: (r) => results.push(`${r.task.id}:${r.status}`),
    });
    expect(q.enqueue(task("t1", async () => "ok"))).toBe(true);
    await q.drainAll();
    expect(results).toEqual(["t1:complete"]);
    const snap = q.status();
    expect(snap.depth).toBe(0);
    expect(snap.completed).toBe(1);
    expect(snap.failures).toBe(0);
    expect(snap.lastRunAt).not.toBeNull();
  });

  it("dedupes identical (id, contentSha, analyzerVersion) submissions", async () => {
    let runs = 0;
    const q = new EnrichmentQueue();
    const t = task("dup", async () => {
      runs += 1;
      return null;
    });
    expect(q.enqueue(t)).toBe(true);
    expect(q.enqueue(t)).toBe(false); // same task in flight or seen
    await q.drainAll();
    expect(q.enqueue(t)).toBe(false); // seen with same hash + version
    await q.drainAll();
    expect(runs).toBe(1);
  });

  it("re-runs the task when contentSha changes (file edited)", async () => {
    let runs = 0;
    const q = new EnrichmentQueue();
    q.enqueue(
      task(
        "x",
        async () => {
          runs += 1;
          return null;
        },
        { contentSha: "v1" },
      ),
    );
    await q.drainAll();
    q.enqueue(
      task(
        "x",
        async () => {
          runs += 1;
          return null;
        },
        { contentSha: "v2" },
      ),
    );
    await q.drainAll();
    expect(runs).toBe(2);
  });

  it("respects the concurrency cap", async () => {
    let active = 0;
    let peak = 0;
    const q = new EnrichmentQueue({ concurrency: 2 });
    for (let i = 0; i < 6; i += 1) {
      q.enqueue(
        task(`t${i}`, async () => {
          active += 1;
          if (active > peak) peak = active;
          await new Promise((r) => setTimeout(r, 30));
          active -= 1;
        }),
      );
    }
    await q.drainAll();
    expect(peak).toBeLessThanOrEqual(2);
    expect(q.status().completed).toBe(6);
  });

  it("times out a hanging runner and counts the failure", async () => {
    let failureSeen = false;
    const q = new EnrichmentQueue({
      perTaskTimeoutMs: 50,
      onResult: (r) => {
        if (r.status === "failed") failureSeen = true;
      },
    });
    q.enqueue(task("slow", () => new Promise(() => undefined))); // never resolves
    await q.drainAll();
    expect(failureSeen).toBe(true);
    expect(q.status().failures).toBe(1);
  });

  it("aborts the runner's signal on timeout so subprocess work can stop (#197)", async () => {
    // The runner observes the signal directly. After the queue's timeout
    // fires, the runner's signal must be aborted so an analyzer
    // adapter (lizard/semgrep/ast-grep) can pass it to child_process
    // and reclaim the child via SIGTERM.
    let observedAborted = false;
    const q = new EnrichmentQueue({ perTaskTimeoutMs: 30 });
    q.enqueue(
      task(
        "with-signal",
        (signal) =>
          new Promise<unknown>((_, reject) => {
            if (signal === undefined) {
              reject(new Error("expected signal"));
              return;
            }
            signal.addEventListener("abort", () => {
              observedAborted = true;
              reject(new Error("aborted"));
            });
            // Never resolves on its own; the abort wakes us up.
          }),
      ),
    );
    await q.drainAll();
    expect(observedAborted).toBe(true);
  });

  it("surfaces runner exceptions as failed without stopping the queue", async () => {
    const completed: string[] = [];
    const q = new EnrichmentQueue({
      onResult: (r) => completed.push(`${r.task.id}:${r.status}`),
    });
    q.enqueue(
      task("a", async () => {
        throw new Error("boom");
      }),
    );
    q.enqueue(task("b", async () => "ok"));
    await q.drainAll();
    expect(completed).toContain("a:failed");
    expect(completed).toContain("b:complete");
    const snap = q.status();
    expect(snap.failures).toBe(1);
    expect(snap.completed).toBe(1);
  });

  it("invalidate() forces re-run on next enqueue", async () => {
    let runs = 0;
    const q = new EnrichmentQueue();
    q.enqueue(
      task("x", async () => {
        runs += 1;
        return null;
      }),
    );
    await q.drainAll();
    q.invalidate("x");
    q.enqueue(
      task("x", async () => {
        runs += 1;
        return null;
      }),
    );
    await q.drainAll();
    expect(runs).toBe(2);
  });

  it("retains only a slim dedup record after completion — no payload, no task (#445)", async () => {
    const bigPayload = { findings: "x".repeat(4096) };
    const q = new EnrichmentQueue();
    q.enqueue(task("slim", async () => bigPayload));
    await q.drainAll();

    // Reach into the private dedup map deliberately: the regression this
    // guards against is memory retention, which no public API exposes.
    const seen = (q as unknown as { seen: Map<string, Record<string, unknown>> }).seen;
    const record = seen.get("slim");
    expect(record).toEqual({ contentSha: "sha-abc", analyzerVersion: 1 });
    expect(Object.keys(record ?? {}).sort()).toEqual(["analyzerVersion", "contentSha"]);

    // Dedup semantics preserved by the slim record.
    expect(q.enqueue(task("slim", async () => null))).toBe(false);
    expect(q.enqueue(task("slim", async () => null, { contentSha: "sha-new" }))).toBe(true);
    await q.drainAll();
  });
});

describe("EnrichmentQueue background pause (#590)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Drain pending microtasks without advancing fake time. */
  async function flush(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  it("holds background tasks while paused; foreground tasks still run", async () => {
    vi.useFakeTimers();
    const ran: string[] = [];
    const q = new EnrichmentQueue({ concurrency: 1, pauseBackground: () => true });
    const run = (id: string) => async () => {
      ran.push(id);
    };
    q.enqueue(task("b1", run("b1"), { background: true }));
    q.enqueue(task("f1", run("f1")));
    q.enqueue(task("b2", run("b2"), { background: true }));
    q.enqueue(task("f2", run("f2")));
    await vi.advanceTimersByTimeAsync(10);
    expect(ran).toEqual(["f1", "f2"]);
    const snap = q.status();
    expect(snap.depth).toBe(2);
    expect(snap.deferred).toBe(2);
  });

  it("the resume timer drains background tasks once the pause lifts", async () => {
    vi.useFakeTimers();
    let paused = true;
    const pauseBackground = vi.fn(() => paused);
    const ran: string[] = [];
    const q = new EnrichmentQueue({ concurrency: 2, pauseBackground });
    for (const id of ["b1", "b2", "b3"]) {
      q.enqueue(
        task(
          id,
          async () => {
            ran.push(id);
          },
          { background: true },
        ),
      );
    }
    await flush();
    expect(ran).toEqual([]);
    // Re-checks happen on the 2-minute timer, not in a busy loop.
    const callsWhilePaused = pauseBackground.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pauseBackground.mock.calls.length).toBe(callsWhilePaused);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pauseBackground.mock.calls.length).toBeGreaterThan(callsWhilePaused);
    expect(ran).toEqual([]);
    paused = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ran).toEqual(["b1", "b2", "b3"]);
    expect(q.status().deferred).toBe(0);
    expect(q.status().depth).toBe(0);
  });

  it("keeps FIFO order within the foreground and the background class", async () => {
    let paused = true;
    const ran: string[] = [];
    const q = new EnrichmentQueue({ concurrency: 1, pauseBackground: () => paused });
    const add = (id: string, background: boolean) =>
      q.enqueue(
        task(
          id,
          async () => {
            ran.push(id);
            // Lift the pause once the foreground work is done.
            if (id === "f3") paused = false;
          },
          { background },
        ),
      );
    add("b1", true);
    add("f1", false);
    add("b2", true);
    add("f2", false);
    add("f3", false);
    add("b3", true);
    await q.drainAll();
    expect(ran).toEqual(["f1", "f2", "f3", "b1", "b2", "b3"]);
  });

  it("never consults pauseBackground for an all-foreground queue", async () => {
    const pauseBackground = vi.fn(() => true);
    const q = new EnrichmentQueue({ pauseBackground });
    q.enqueue(task("f1", async () => null));
    await q.drainAll();
    q.status();
    expect(pauseBackground).not.toHaveBeenCalled();
  });
});
