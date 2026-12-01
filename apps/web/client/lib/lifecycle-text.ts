/**
 * The sentence for one search `lifecycle` notice (#596). A copy of
 * core's `lifecycleNoticeText` (the client never imports core at
 * runtime); `tests/unit/lifecycle-text.test.ts` holds the two equal so
 * the CLI and the web UI say the same thing.
 */

import type { SearchPayload } from "@shared/contracts";

type LifecycleNotice = SearchPayload["lifecycle"][number];

function sinceLabel(since: string | null): string {
  return since === null || since.length < 10 ? "when it fell asleep" : since.slice(0, 10);
}

export function lifecycleNoticeText(
  n: Pick<LifecycleNotice, "projectName" | "state" | "op" | "since" | "scoped">,
): string {
  const name = n.projectName;
  if (n.op === "archiving") return `${name} is being archived; its files are not searched.`;
  if (n.op === "restoring") return `${name} is being restored; repeat the search in a moment.`;
  if (n.state === "archived") {
    return n.scoped
      ? `${name} is archived; restoring it now. Repeat the search in a moment.`
      : `${name} is archived; its files are not searched. A search scoped to it restores it.`;
  }
  return n.scoped
    ? `${name} is asleep; waking it now. Results come from the index as of ${sinceLabel(n.since)}.`
    : `${name} is asleep; its results come from the index as of ${sinceLabel(n.since)}.`;
}
