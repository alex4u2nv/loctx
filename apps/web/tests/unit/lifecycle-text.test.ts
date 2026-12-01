/**
 * The web client's notice copy must match core's, which the CLI prints
 * (#596 R11): `client/lib/lifecycle-text.ts` is a copy because the SPA
 * never imports core at runtime.
 */

import { lifecycleNoticeText as coreText, type LifecycleNotice } from "@loctx/core";
import { describe, expect, it } from "vitest";
import { lifecycleNoticeText as clientText } from "../../client/lib/lifecycle-text.js";

describe("lifecycle notice copy", () => {
  it("is identical in the client and in core for every state, op and scope", () => {
    const cases: LifecycleNotice[] = [];
    for (const state of ["awake", "sleeping", "archived"] as const) {
      for (const op of [null, "archiving", "restoring"] as const) {
        for (const scoped of [true, false]) {
          for (const since of [null, "2026-11-20T08:00:00.000Z"]) {
            cases.push({
              projectId: "p" as LifecycleNotice["projectId"],
              projectName: "demo",
              state,
              op,
              since,
              scoped,
            });
          }
        }
      }
    }
    for (const n of cases) expect(clientText(n)).toBe(coreText(n));
  });
});
