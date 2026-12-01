/**
 * Stdio wake forwarder (#596 R13): a local-fallback stdio runtime asks a
 * running daemon to wake or restore a sleeping or archived project on
 * scoped use, at most once per project per `dedupeMs`, and never fails
 * the tool call when no daemon answers.
 */

import { type DaemonClient, NoDaemonError, type ProjectId, type Runtime } from "@loctx/core";
import { describe, expect, it } from "vitest";
import { createDaemonWakeForwarder, withWakeForwarder } from "../src/wake-forwarder.js";

type Rec = { lifecycle: string; active: boolean; lifecycleOp: string | null; root: string };

function runtimeWith(records: Record<string, Rec>): Pick<Runtime, "state" | "config"> {
  return {
    state: { getProjectRecord: (id: string) => records[id] ?? null },
    config: { paths: { dataDir: "/nonexistent" } },
  } as unknown as Pick<Runtime, "state" | "config">;
}

function recordingClient(): { client: () => DaemonClient; posts: Array<[string, unknown]> } {
  const posts: Array<[string, unknown]> = [];
  const client = (): DaemonClient => ({
    base: "http://127.0.0.1:1",
    get: async () => undefined as never,
    post: async (path: string, body?: unknown) => {
      posts.push([path, body]);
      return undefined as never;
    },
  });
  return { client, posts };
}

const id = (s: string) => s as ProjectId;

describe("createDaemonWakeForwarder", () => {
  const records: Record<string, Rec> = {
    nap: { lifecycle: "sleeping", active: true, lifecycleOp: null, root: "/ws/nap" },
    box: { lifecycle: "archived", active: true, lifecycleOp: null, root: "/ws/box" },
    up: { lifecycle: "awake", active: true, lifecycleOp: null, root: "/ws/up" },
    off: { lifecycle: "sleeping", active: false, lifecycleOp: null, root: "/ws/off" },
    mid: { lifecycle: "archived", active: true, lifecycleOp: "restoring", root: "/ws/mid" },
  };

  it("posts once for a sleeping project, again only after dedupeMs", () => {
    let now = 1_000;
    const { client, posts } = recordingClient();
    const forward = createDaemonWakeForwarder(runtimeWith(records), {
      client,
      clock: () => now,
      dedupeMs: 60_000,
    });
    forward(id("nap"), "search");
    forward(id("nap"), "tool");
    now += 59_999;
    forward(id("nap"), "search");
    expect(posts).toEqual([["/api/projects/wake", { path: "/ws/nap" }]]);
    now += 1;
    forward(id("nap"), "tool");
    expect(posts).toHaveLength(2);
  });

  it("posts for an archived project (the daemon restores it)", () => {
    const { client, posts } = recordingClient();
    createDaemonWakeForwarder(runtimeWith(records), { client })(id("box"), "tool");
    expect(posts).toEqual([["/api/projects/wake", { path: "/ws/box" }]]);
  });

  it("ignores awake, inactive, in-op and unknown projects and watch touches", () => {
    const { client, posts } = recordingClient();
    const forward = createDaemonWakeForwarder(runtimeWith(records), { client });
    forward(id("up"), "search");
    forward(id("off"), "search");
    forward(id("mid"), "search");
    forward(id("ghost"), "search");
    forward(id("nap"), "watch");
    expect(posts).toEqual([]);
  });

  it("never throws: no daemon, a failing post, or a failing state read", async () => {
    const noDaemon = createDaemonWakeForwarder(runtimeWith(records), {
      client: () => {
        throw new NoDaemonError();
      },
    });
    expect(() => noDaemon(id("nap"), "search")).not.toThrow();

    const failing = createDaemonWakeForwarder(runtimeWith(records), {
      client: () => ({
        base: "x",
        get: async () => undefined as never,
        post: async () => {
          throw new NoDaemonError();
        },
      }),
    });
    expect(() => failing(id("nap"), "search")).not.toThrow();
    // The rejected post is swallowed, not left unhandled.
    await new Promise((resolve) => setImmediate(resolve));

    const broken = createDaemonWakeForwarder(
      {
        state: {
          getProjectRecord: () => {
            throw new Error("SQLITE_BUSY");
          },
        },
        config: { paths: { dataDir: "/x" } },
      } as unknown as Pick<Runtime, "state" | "config">,
      {},
    );
    expect(() => broken(id("nap"), "search")).not.toThrow();
  });

  it("with the default client and no daemon lockfile, a call returns at once", () => {
    const forward = createDaemonWakeForwarder(runtimeWith(records));
    const started = Date.now();
    forward(id("nap"), "search");
    expect(Date.now() - started).toBeLessThan(50);
  });
});

describe("withWakeForwarder", () => {
  it("installs the forwarder on each local runtime it builds", async () => {
    const listeners: unknown[] = [];
    const runtime = {
      activity: {
        onTouch: (l: unknown) => {
          listeners.push(l);
          return () => undefined;
        },
      },
    } as unknown as Runtime;
    const marker = (): void => undefined;
    const build = withWakeForwarder(
      async () => runtime,
      () => marker,
    );
    expect(listeners).toEqual([]); // nothing until the backend goes local
    expect(await build()).toBe(runtime);
    expect(listeners).toEqual([marker]);
  });
});
