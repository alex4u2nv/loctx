/**
 * Lifecycle notices on a search response (#596 R11): one soft info
 * banner per sleeping, archived or in-op project the search touched.
 *
 * Shared by `/search` and the scoped search on `/projects/:id`. Two
 * callers, extracted anyway: both must say exactly what the CLI says
 * (`lib/lifecycle-text.ts`), and the copy must not drift per view.
 */

import type { SearchPayload } from "@shared/contracts";
import { lifecycleNoticeText } from "../lib/lifecycle-text";
import { Banner } from "./banner";

export function LifecycleNotices({
  notices,
}: {
  readonly notices: SearchPayload["lifecycle"] | undefined;
}) {
  // An older daemon omits the field.
  if (notices === undefined || notices.length === 0) return null;
  return (
    <>
      {notices.map((n) => (
        <Banner key={n.projectId} tone="info" soft>
          {lifecycleNoticeText(n)}
        </Banner>
      ))}
    </>
  );
}
