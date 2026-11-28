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
