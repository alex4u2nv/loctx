/**
 * `waitForLifecycle` (#596 R3): polls the project row until the op is
 * done and returns the result that finished after acceptance; falls
 * back to the inventory list for a deactivated project; a daemon that
 * stops answering mid-wait raises DaemonGoneError.
 */

import { type DaemonClient, DaemonHttpError } from "@loctx/core";
import { describe, expect, it } from "vitest";
import {
  DaemonGoneError,
  type LifecycleRowView,
  waitForLifecycle,
} from "../../src/lib/daemon-io.js";

const SINCE = "2026-11-28T10:00:00.000Z";

const RESULT = Object.freeze({
  ok: true as const,
  verb: "archive" as const,
  from: "awake" as const,
  to: "archived" as const,
  startedAt: "2026-11-28T10:00:00.100Z",
  finishedAt: "2026-11-28T10:00:03.000Z",
  reindexed: null,
  fallback: null,
  archiveBytes: 2048,
  warnings: [],
});

function row(over: Partial<LifecycleRowView>): LifecycleRowView {
  return {
    state: "awake",
    pinned: false,
    lastActivityAt: null,
    changedAt: null,
    op: null,
    archive: null,
    suggestion: null,
    lastResult: null,
    ...over,
  };
}

/** A client whose `GET /api/projects/:id` answers from a script, one entry per poll. */
function scripted(steps: ReadonlyArray<LifecycleRowView | Error>): {
  client: DaemonClient;
  gets: string[];
} {
  const gets: string[] = [];
  let i = 0;
  const client: DaemonClient = {
    base: "http://127.0.0.1:1",
    get: async <T>(path: string): Promise<T> => {
      gets.push(path);
      const step = steps[Math.min(i, steps.length - 1)];
      i += 1;
      if (step instanceof Error) throw step;
      return { project: { id: "p-1", lifecycle: step } } as T;
    },
    post: async () => undefined as never,
  };
  return { client, gets };
}

describe("waitForLifecycle", () => {
  it("polls while the op runs and returns the result that finished after acceptance", async () => {
    const ticks: Array<string | null> = [];
    const { client, gets } = scripted([
      row({ op: "archiving" }),
      row({ op: "archiving" }),
      row({ state: "archived", lastResult: RESULT }),
    ]);
    const result = await waitForLifecycle(client, "p-1", {
      since: SINCE,
      pollMs: 1,
      onTick: (r) => ticks.push(r.op),
    });
    expect(result).toEqual(RESULT);
    expect(gets).toEqual(Array(3).fill("/api/projects/p-1"));
    expect(ticks).toEqual(["archiving", "archiving", null]);
  });

  it("ignores a result from before the request and returns null when none is newer", async () => {
    const stale = { ...RESULT, finishedAt: "2026-11-28T09:59:59.000Z" };
    const { client } = scripted([row({ lastResult: stale })]);
    expect(await waitForLifecycle(client, "p-1", { since: SINCE, pollMs: 1 })).toBeNull();
  });

  it("falls back to the inventory list when the detail route 404s (deactivated project)", async () => {
    const gets: string[] = [];
    const client: DaemonClient = {
      base: "x",
      get: async <T>(path: string): Promise<T> => {
        gets.push(path);
        if (path.startsWith("/api/projects/")) throw new DaemonHttpError(404, "{}");
        return {
          active: [],
          inactive: [{ id: "p-1", lifecycle: row({ state: "archived", lastResult: RESULT }) }],
          orphaned: [],
        } as T;
      },
      post: async () => undefined as never,
    };
    expect(await waitForLifecycle(client, "p-1", { since: SINCE, pollMs: 1 })).toEqual(RESULT);
    expect(gets).toEqual(["/api/projects/p-1", "/api/projects"]);
  });

  it("raises DaemonGoneError when the daemon stops answering mid-wait", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    const { client } = scripted([row({ op: "restoring" }), refused]);
    await expect(
      waitForLifecycle(client, "p-1", { since: SINCE, pollMs: 1 }),
    ).rejects.toBeInstanceOf(DaemonGoneError);
  });

  it("passes other HTTP errors through", async () => {
    const { client } = scripted([new DaemonHttpError(500, "boom")]);
    await expect(
      waitForLifecycle(client, "p-1", { since: SINCE, pollMs: 1 }),
    ).rejects.toBeInstanceOf(DaemonHttpError);
  });
});
