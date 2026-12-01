/**
 * `lifecycleNoticeText` (#596): the one sentence per lifecycle notice
 * the CLI prints and the web UI renders (its client copy is held equal
 * by apps/web/tests/unit/lifecycle-text.test.ts).
 */

import { describe, expect, it } from "vitest";
import { lifecycleNoticeText } from "../../src/lifecycle/notices.js";

const base = { projectName: "demo", since: "2026-11-20T08:00:00.000Z", op: null, scoped: true };

describe("lifecycleNoticeText", () => {
  it("names the project, what is happening and what to do", () => {
    expect(lifecycleNoticeText({ ...base, state: "sleeping" })).toBe(
      "demo is asleep; waking it now. Results come from the index as of 2026-11-20.",
    );
    expect(lifecycleNoticeText({ ...base, state: "sleeping", scoped: false })).toBe(
      "demo is asleep; its results come from the index as of 2026-11-20.",
    );
    expect(lifecycleNoticeText({ ...base, state: "archived" })).toBe(
      "demo is archived; restoring it now. Repeat the search in a moment.",
    );
    expect(lifecycleNoticeText({ ...base, state: "archived", scoped: false })).toBe(
      "demo is archived; its files are not searched. A search scoped to it restores it.",
    );
    expect(lifecycleNoticeText({ ...base, state: "awake", op: "archiving" })).toBe(
      "demo is being archived; its files are not searched.",
    );
    expect(lifecycleNoticeText({ ...base, state: "archived", op: "restoring" })).toBe(
      "demo is being restored; repeat the search in a moment.",
    );
  });

  it("reads without a timestamp", () => {
    expect(lifecycleNoticeText({ ...base, state: "sleeping", since: null })).toBe(
      "demo is asleep; waking it now. Results come from the index as of when it fell asleep.",
    );
  });
});

describe("lifecycleNoticeText without a daemon", () => {
  const local = { daemon: false as const, root: "/w/demo" };

  it("never promises a wake or restore, and says how to refresh", () => {
    for (const scoped of [true, false]) {
      expect(lifecycleNoticeText({ ...base, scoped, state: "sleeping" }, local)).toBe(
        "demo is asleep; results come from the index as of 2026-11-20. It is refreshed when the daemon runs, or with `loctx wake /w/demo`.",
      );
      expect(lifecycleNoticeText({ ...base, scoped, state: "archived" }, local)).toBe(
        "demo is archived; its files are not searched. Restore it with `loctx start`, then `loctx restore /w/demo`.",
      );
    }
    expect(lifecycleNoticeText({ ...base, state: "awake", op: "archiving" }, local)).toBe(
      "demo has an unfinished archive; the next `loctx start` finishes or rolls it back. Its files are not searched.",
    );
  });

  it("no sentence says 'now' and an unknown root reads <path>", () => {
    for (const state of ["sleeping", "archived"] as const) {
      for (const op of [null, "archiving", "restoring"] as const) {
        const text = lifecycleNoticeText({ ...base, state, op }, { daemon: false, root: null });
        expect(text).not.toMatch(/\bnow\b|in a moment/);
      }
    }
    expect(
      lifecycleNoticeText({ ...base, state: "sleeping" }, { daemon: false, root: null }),
    ).toContain("`loctx wake <path>`");
  });
});
