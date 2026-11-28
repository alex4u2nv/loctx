/**
 * ProjectActivity (#592): per-project write throttling on an injected
 * clock, listeners on every touch, and failures that never escape.
 */

import { describe, expect, it } from "vitest";
import {
  ACTIVITY_THROTTLE_MS,
  createProjectActivity,
  noteScopedUse,
} from "../../src/lifecycle/activity.js";
import type { ActivitySource } from "../../src/lifecycle/types.js";
import { type ProjectId, projectId } from "../../src/models.js";

const A = projectId("proj-a");
const B = projectId("proj-b");

function fakeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

function recordingState(): {
  state: { touchProject: (id: ProjectId, at: Date) => boolean };
  writes: Array<{ id: ProjectId; at: number }>;
} {
  const writes: Array<{ id: ProjectId; at: number }> = [];
  return {
    writes,
    state: {
      touchProject: (id, at) => {
        writes.push({ id, at: at.getTime() });
        return true;
      },
    },
  };
}

describe("createProjectActivity", () => {
  it("defaults to a one-minute throttle", () => {
    expect(ACTIVITY_THROTTLE_MS).toBe(60_000);
  });

  it("writes once for touches 59 s apart and again at 61 s", () => {
    const clock = fakeClock();
    const { state, writes } = recordingState();
    const activity = createProjectActivity(state, { clock: clock.now });

    activity.touch(A, "search");
    clock.advance(59_000);
    activity.touch(A, "search");
    expect(writes).toHaveLength(1);

    clock.advance(2_000); // 61 s after the first write
    activity.touch(A, "tool");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ id: A, at: 1_000_000 + 61_000 });
  });

  it("throttles per project: interleaved touches of A and B each write once", () => {
    const clock = fakeClock();
    const { state, writes } = recordingState();
    const activity = createProjectActivity(state, { clock: clock.now });

    activity.touch(A, "search");
    clock.advance(1_000);
    activity.touch(B, "search");
    clock.advance(1_000);
    activity.touch(A, "watch");
    activity.touch(B, "watch");
    expect(writes.map((w) => w.id)).toEqual([A, B]);
  });

  it("honours a custom throttleMs", () => {
    const clock = fakeClock();
    const { state, writes } = recordingState();
    const activity = createProjectActivity(state, { clock: clock.now, throttleMs: 10 });
    activity.touch(A, "search");
    clock.advance(10);
    activity.touch(A, "search");
    expect(writes).toHaveLength(2);
  });

  it("notifies listeners on every touch, throttled ones included, with the source", () => {
    const clock = fakeClock();
    const { state, writes } = recordingState();
    const activity = createProjectActivity(state, { clock: clock.now });
    const seen: Array<[ProjectId, ActivitySource]> = [];
    activity.onTouch((id, source) => seen.push([id, source]));

    activity.touch(A, "search");
    activity.touch(A, "watch");
    activity.touch(A, "user");
    expect(writes).toHaveLength(1);
    expect(seen).toEqual([
      [A, "search"],
      [A, "watch"],
      [A, "user"],
    ]);
  });

  it("unsubscribe stops a listener", () => {
    const { state } = recordingState();
    const activity = createProjectActivity(state, { clock: fakeClock().now });
    let calls = 0;
    const off = activity.onTouch(() => {
      calls += 1;
    });
    activity.touch(A, "tool");
    off();
    activity.touch(A, "tool");
    expect(calls).toBe(1);
  });

  it("a throwing touchProject does not escape touch, and listeners still run", () => {
    const clock = fakeClock();
    let attempts = 0;
    const activity = createProjectActivity(
      {
        touchProject: () => {
          attempts += 1;
          throw new Error("SQLITE_BUSY: database is locked");
        },
      },
      { clock: clock.now },
    );
    const seen: ActivitySource[] = [];
    activity.onTouch((_id, source) => seen.push(source));

    expect(() => activity.touch(A, "search")).not.toThrow();
    expect(seen).toEqual(["search"]);
    // A failed write still consumes the window; the next one after it retries.
    activity.touch(A, "search");
    expect(attempts).toBe(1);
    clock.advance(ACTIVITY_THROTTLE_MS);
    activity.touch(A, "search");
    expect(attempts).toBe(2);
  });

  it("a throwing listener does not stop later listeners", () => {
    const { state } = recordingState();
    const activity = createProjectActivity(state, { clock: fakeClock().now });
    const order: string[] = [];
    activity.onTouch(() => {
      order.push("first");
      throw new Error("listener bug");
    });
    activity.onTouch(() => order.push("second"));
    expect(() => activity.touch(A, "tool")).not.toThrow();
    expect(order).toEqual(["first", "second"]);
  });
});

describe("noteScopedUse", () => {
  const project = { id: A, name: "alpha", root: "/ws/alpha" };

  function recorder(): {
    activity: { touch: (id: ProjectId, s: ActivitySource) => void };
    touched: Array<[ProjectId, ActivitySource]>;
  } {
    const touched: Array<[ProjectId, ActivitySource]> = [];
    return { touched, activity: { touch: (id, s) => touched.push([id, s]) } };
  }

  it("touches for project and subtree scopes", () => {
    const { activity, touched } = recorder();
    noteScopedUse(activity, { mode: "project", project }, "search");
    noteScopedUse(activity, { mode: "subtree", project }, "tool");
    expect(touched).toEqual([
      [A, "search"],
      [A, "tool"],
    ]);
  });

  it("does not touch for mode all, a null project, or a missing tracker", () => {
    const { activity, touched } = recorder();
    noteScopedUse(activity, { mode: "all", project: null }, "search");
    noteScopedUse(activity, { mode: "all", project }, "search");
    noteScopedUse(activity, { mode: "project", project: null }, "search");
    expect(touched).toEqual([]);
    expect(() => noteScopedUse(undefined, { mode: "project", project }, "search")).not.toThrow();
  });
});
