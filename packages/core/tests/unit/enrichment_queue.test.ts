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
import {
  BATCH_PER_EXTRA_FILE_MS,
  BATCH_TIMEOUT_CAP,
  type BatchOutcome,
  type BatchSpec,
  batchTimeoutMs,
  EnrichmentQueue,
  type EnrichmentResult,
  type EnrichmentTask,
} from "../../src/analyzers/queue.js";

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

  /**
   * Run the deferred drain (a setImmediate since #591) and pending
   * microtasks without advancing fake time.
   */
  async function flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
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

describe("EnrichmentQueue batching (#591)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  type RunMany = BatchSpec["runMany"];

  /** A spec whose runMany records each call's targets and answers ok for all. */
  function recordingSpec(
    key: string,
    maxSize: number,
    impl?: RunMany,
  ): { spec: BatchSpec; calls: string[][] } {
    const calls: string[][] = [];
    const runMany: RunMany = async (targets, opts) => {
      calls.push([...targets]);
      if (impl !== undefined) return impl(targets, opts);
      return new Map(targets.map((t): [string, BatchOutcome] => [t, { ok: true, payload: t }]));
    };
    return { spec: { key, maxSize, runMany }, calls };
  }

  function batched(
    id: string,
    spec: BatchSpec,
    run: (signal?: AbortSignal) => Promise<unknown> = async () => `single:${id}`,
    overrides: Partial<Omit<EnrichmentTask, "id" | "run" | "batch">> = {},
  ): EnrichmentTask {
    return task(id, run, { ...overrides, batch: { spec, target: `/abs/${id}.ts` } });
  }

  it("groups a synchronous burst of same-key tasks into maxSize invocations", async () => {
    const results: EnrichmentResult[] = [];
    const { spec, calls } = recordingSpec("lizard:p1:cfg", 3);
    const q = new EnrichmentQueue({ concurrency: 2, onResult: (r) => results.push(r) });
    const singles = vi.fn(async () => "single");
    for (const id of ["a", "b", "c", "d", "e"]) q.enqueue(batched(id, spec, singles));
    await q.drainAll();
    expect(calls).toEqual([
      ["/abs/a.ts", "/abs/b.ts", "/abs/c.ts"],
      ["/abs/d.ts", "/abs/e.ts"],
    ]);
    expect(singles).not.toHaveBeenCalled();
    expect(results.map((r) => `${r.task.id}:${r.status}:${String(r.payload)}`)).toEqual([
      "a:complete:/abs/a.ts",
      "b:complete:/abs/b.ts",
      "c:complete:/abs/c.ts",
      "d:complete:/abs/d.ts",
      "e:complete:/abs/e.ts",
    ]);
    expect(q.status().completed).toBe(5);
  });

  it("never groups different keys; unbatched tasks run singly", async () => {
    const one = recordingSpec("semgrep:p1:cfgA", 10);
    const two = recordingSpec("semgrep:p2:cfgA", 10);
    const three = recordingSpec("semgrep:p1:cfgB", 10);
    const plain: string[] = [];
    const q = new EnrichmentQueue({ concurrency: 4 });
    q.enqueue(batched("a1", one.spec));
    q.enqueue(batched("b1", two.spec));
    q.enqueue(
      task("u1", async () => {
        plain.push("u1");
      }),
    );
    q.enqueue(batched("c1", three.spec));
    q.enqueue(batched("a2", one.spec));
    q.enqueue(batched("b2", two.spec));
    q.enqueue(batched("c2", three.spec));
    q.enqueue(
      task("u2", async () => {
        plain.push("u2");
      }),
    );
    await q.drainAll();
    expect(one.calls).toEqual([["/abs/a1.ts", "/abs/a2.ts"]]);
    expect(two.calls).toEqual([["/abs/b1.ts", "/abs/b2.ts"]]);
    expect(three.calls).toEqual([["/abs/c1.ts", "/abs/c2.ts"]]);
    expect(plain.sort()).toEqual(["u1", "u2"]);
  });

  it("a lone batched task runs through its single-file run (R4)", async () => {
    const { spec, calls } = recordingSpec("k", 50);
    const results: EnrichmentResult[] = [];
    const q = new EnrichmentQueue({ onResult: (r) => results.push(r) });
    q.enqueue(batched("solo", spec));
    await q.drainAll();
    expect(calls).toEqual([]);
    expect(results.map((r) => r.payload)).toEqual(["single:solo"]);
  });

  it("maxSize 1 disables grouping (batch_size: 1, R10)", async () => {
    const { spec, calls } = recordingSpec("k", 1);
    const q = new EnrichmentQueue({ concurrency: 1 });
    for (const id of ["a", "b", "c"]) q.enqueue(batched(id, spec));
    await q.drainAll();
    expect(calls).toEqual([]);
    expect(q.status().completed).toBe(3);
  });

  it("a rejected batch re-runs each task once, sequentially, and keeps their statuses (R5)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { spec } = recordingSpec("k", 10, async () => {
      throw new Error("exit 2");
    });
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const single = (id: string, fail: boolean) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(id);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (fail) throw new Error(`single ${id} failed`);
      return `single:${id}`;
    };
    const results: EnrichmentResult[] = [];
    const q = new EnrichmentQueue({ concurrency: 4, onResult: (r) => results.push(r) });
    q.enqueue(batched("a", spec, single("a", false)));
    q.enqueue(batched("b", spec, single("b", true)));
    q.enqueue(batched("c", spec, single("c", false)));
    await q.drainAll();
    expect(order).toEqual(["a", "b", "c"]);
    expect(peak).toBe(1);
    expect(results.map((r) => `${r.task.id}:${r.status}`)).toEqual([
      "a:complete",
      "b:failed",
      "c:complete",
    ]);
    expect(results[1]?.error).toBe("single b failed");
    expect(q.status().failures).toBe(1);
    expect(errors.mock.calls.some(([m]) => String(m).includes("retrying per file"))).toBe(true);
  });

  it("aborts a batch that exceeds its size-scaled timeout, then falls back per file (R5, R6)", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let seen: { aborted: boolean; timeoutMs: number } | null = null;
    const { spec } = recordingSpec(
      "k",
      10,
      (_targets, { signal, timeoutMs }) =>
        new Promise((_, reject) => {
          seen = { aborted: false, timeoutMs };
          signal.addEventListener("abort", () => {
            if (seen !== null) seen.aborted = true;
            reject(new Error("killed"));
          });
        }),
    );
    const results: EnrichmentResult[] = [];
    const q = new EnrichmentQueue({ perTaskTimeoutMs: 100, onResult: (r) => results.push(r) });
    for (const id of ["a", "b", "c"]) q.enqueue(batched(id, spec));
    // 100 + 2 × 2000 = 4100, capped at 10 × 100.
    expect(batchTimeoutMs(100, 3)).toBe(1_000);
    await vi.advanceTimersByTimeAsync(999);
    expect(seen).toEqual({ aborted: false, timeoutMs: 1_000 });
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual({ aborted: true, timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(10);
    expect(results.map((r) => `${r.task.id}:${r.status}:${String(r.payload)}`)).toEqual([
      "a:complete:single:a",
      "b:complete:single:b",
      "c:complete:single:c",
    ]);
  });

  it("scales the batch timeout by 2 s per extra file, capped at 10 × per-task", () => {
    expect(BATCH_PER_EXTRA_FILE_MS).toBe(2_000);
    expect(BATCH_TIMEOUT_CAP).toBe(10);
    expect(batchTimeoutMs(60_000, 1)).toBe(60_000);
    expect(batchTimeoutMs(60_000, 50)).toBe(158_000);
    expect(batchTimeoutMs(60_000, 500)).toBe(600_000);
  });

  it("a target missing from the batch outcomes fails that task only", async () => {
    const { spec } = recordingSpec("k", 10, async (targets) => {
      return new Map(
        targets
          .filter((t) => t !== "/abs/b.ts")
          .map((t): [string, BatchOutcome] => [t, { ok: true, payload: t }]),
      );
    });
    const results: EnrichmentResult[] = [];
    const q = new EnrichmentQueue({ onResult: (r) => results.push(r) });
    for (const id of ["a", "b", "c"]) q.enqueue(batched(id, spec));
    await q.drainAll();
    expect(results.map((r) => `${r.task.id}:${r.status}`)).toEqual([
      "a:complete",
      "b:failed",
      "c:complete",
    ]);
    expect(results[1]?.error).toBe("batch runner returned no result for /abs/b.ts");
    expect(results[1]?.payload).toBeUndefined();
  });

  it("an ok:false outcome becomes that task's failure", async () => {
    const { spec } = recordingSpec("k", 10, async (targets) => {
      return new Map(
        targets.map((t): [string, BatchOutcome] => [
          t,
          t === "/abs/a.ts"
            ? { ok: false, error: `file no longer exists: ${t}` }
            : { ok: true, payload: 1 },
        ]),
      );
    });
    const results: EnrichmentResult[] = [];
    const q = new EnrichmentQueue({ onResult: (r) => results.push(r) });
    q.enqueue(batched("a", spec));
    q.enqueue(batched("b", spec));
    await q.drainAll();
    expect(results.map((r) => `${r.task.id}:${r.status}:${r.error ?? ""}`)).toEqual([
      "a:failed:file no longer exists: /abs/a.ts",
      "b:complete:",
    ]);
  });

  it("dedupes and invalidates per task id across a batch (R7)", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { spec, calls } = recordingSpec("k", 10, async (targets) => {
      await gate;
      return new Map(targets.map((t): [string, BatchOutcome] => [t, { ok: true, payload: t }]));
    });
    const q = new EnrichmentQueue();
    expect(q.enqueue(batched("a", spec))).toBe(true);
    expect(q.enqueue(batched("b", spec))).toBe(true);
    // Waiting: the same id is a no-op.
    expect(q.enqueue(batched("a", spec))).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    // In flight inside the batch: still a no-op (inflight).
    expect(q.status().running).toBe(2);
    expect(q.enqueue(batched("a", spec, undefined, { contentSha: "sha-new" }))).toBe(false);
    release();
    await q.drainAll();
    // Settled: the same (id, sha, version) is deduped…
    expect(q.enqueue(batched("a", spec))).toBe(false);
    expect(q.enqueue(batched("b", spec))).toBe(false);
    // …until invalidated, and only that id re-runs.
    q.invalidate("b");
    expect(q.enqueue(batched("a", spec))).toBe(false);
    expect(q.enqueue(batched("b", spec))).toBe(true);
    await q.drainAll();
    expect(q.status().completed).toBe(3);
  });

  it("a batch holds one concurrency slot (R6)", async () => {
    const events: string[] = [];
    const slow =
      (label: string): RunMany =>
      async (targets) => {
        events.push(`start ${label}`);
        await new Promise((r) => setTimeout(r, 20));
        events.push(`end ${label}`);
        return new Map(targets.map((t): [string, BatchOutcome] => [t, { ok: true, payload: t }]));
      };
    const first = recordingSpec("k1", 10, slow("k1"));
    const second = recordingSpec("k2", 10, slow("k2"));
    const q = new EnrichmentQueue({ concurrency: 1 });
    for (const id of ["a", "b", "c"]) q.enqueue(batched(id, first.spec));
    for (const id of ["x", "y"]) q.enqueue(batched(id, second.spec));
    await new Promise((r) => setTimeout(r, 5));
    // Three tasks in flight, one slot used: the second batch has not started.
    expect(q.status().running).toBe(3);
    expect(events).toEqual(["start k1"]);
    await q.drainAll();
    expect(events).toEqual(["start k1", "end k1", "start k2", "end k2"]);
  });

  it("never pulls paused background tasks into a foreground head's group (#590)", async () => {
    vi.useFakeTimers();
    const { spec, calls } = recordingSpec("k", 10);
    const q = new EnrichmentQueue({ concurrency: 1, pauseBackground: () => true });
    q.enqueue(batched("bg1", spec, undefined, { background: true }));
    q.enqueue(batched("fg1", spec));
    q.enqueue(batched("bg2", spec, undefined, { background: true }));
    q.enqueue(batched("fg2", spec));
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual([["/abs/fg1.ts", "/abs/fg2.ts"]]);
    expect(q.status().deferred).toBe(2);
  });

  it("pulls background tasks into a group while background work is allowed", async () => {
    const { spec, calls } = recordingSpec("k", 10);
    const q = new EnrichmentQueue({ pauseBackground: () => false });
    q.enqueue(batched("bg1", spec, undefined, { background: true }));
    q.enqueue(batched("fg1", spec));
    await q.drainAll();
    expect(calls).toEqual([["/abs/bg1.ts", "/abs/fg1.ts"]]);
  });
});
