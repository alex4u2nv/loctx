/**
 * Lifecycle pieces of the /projects page (#596): row overflow items,
 * the suggestions and over-budget banners, the policy line and the
 * archived "indexed" cell.
 *
 * Route-local, not in `components/`: /projects is the only caller (the
 * detail page renders a status line only, out of scope for actions), so
 * the house rule keeps it here. A sibling file only to keep
 * `projects.tsx` readable.
 */

import type {
  InactiveRow,
  LifecycleSummary,
  OrphanRow,
  PlanReasonView,
  ProjectLifecycleView,
  ProjectsRow,
} from "@shared/contracts";
import { Link } from "react-router-dom";
import { Banner } from "../components/banner";
import { confirm } from "../components/confirm";
import { Icon } from "../components/icon";
import { IconButton } from "../components/icon-button";
import type { OverflowItem } from "../components/overflow-menu";
import { formatBytes } from "../lib/format";

/** What a lifecycle handler needs from a row: the path the API takes, plus copy. */
export interface LifecycleTarget {
  readonly root: string;
  readonly name: string;
  /** Live index bytes attributed to the project; drives the archive estimate. */
  readonly indexBytes: number | null;
}

export interface LifecycleHandlers {
  readonly sleep: (t: LifecycleTarget) => Promise<void>;
  readonly wake: (t: LifecycleTarget) => Promise<void>;
  readonly archive: (t: LifecycleTarget) => Promise<void>;
  readonly restore: (t: LifecycleTarget) => Promise<void>;
  readonly pin: (t: LifecycleTarget, pinned: boolean) => Promise<void>;
}

/** Share of live bytes an archive takes (core `ARCHIVE_SIZE_RATIO`, #594 estimate). */
const ARCHIVE_SIZE_RATIO = 0.4;

/**
 * The archive confirmation (R8). Archive is reversible, so the button is
 * not danger-styled; the copy says what happens and how it comes back.
 */
export function confirmArchive(t: LifecycleTarget): Promise<boolean> {
  const estimate =
    t.indexBytes !== null && t.indexBytes > 0
      ? `about ${formatBytes(t.indexBytes * ARCHIVE_SIZE_RATIO)}`
      : "a fraction of its index size";
  return confirm({
    title: `Archive ${t.name}?`,
    message:
      `Compresses the index to one file (${estimate}) and frees the rest. ` +
      "A scoped query or restore brings it back without re-embedding unchanged files.",
    confirmLabel: "Archive",
  });
}

type AnyLifecycleRow = ProjectsRow | OrphanRow | InactiveRow;

function hasData(row: AnyLifecycleRow): boolean {
  return "files" in row ? row.files > 0 : (row.indexBytes ?? 0) > 0;
}

function optedIn(row: AnyLifecycleRow): boolean {
  if ("optedIn" in row) return row.optedIn; // orphan (#616)
  return !("known" in row);
}

/** #616: an orphan whose recorded folder is gone. */
export function folderMissing(row: AnyLifecycleRow): boolean {
  return "rootExists" in row && !row.rootExists;
}

function targetOf(row: AnyLifecycleRow): LifecycleTarget {
  return { root: row.root, name: row.name, indexBytes: row.indexBytes };
}

/**
 * Overflow items for the lifecycle transitions the row's state allows
 * (R8): awake + opted in → sleep; sleeping → wake; awake or sleeping
 * with data → archive; archived → restore; any recorded row → pin or
 * unpin. Everything disabled while an op is in flight. A missing folder
 * (#616) never offers sleep: it frees nothing.
 */
export function lifecycleMenuItems(
  row: AnyLifecycleRow,
  h: LifecycleHandlers,
  busy: boolean,
): OverflowItem[] {
  const lc = row.lifecycle;
  if (lc === null) return [];
  const disabled = busy || lc.op !== null;
  const t = targetOf(row);
  const items: OverflowItem[] = [];
  if (lc.state === "awake" && optedIn(row) && !folderMissing(row)) {
    items.push({ label: "sleep", icon: "sleep", disabled, onSelect: () => void h.sleep(t) });
  }
  if (lc.state === "sleeping" && optedIn(row)) {
    items.push({ label: "wake", icon: "play", disabled, onSelect: () => void h.wake(t) });
  }
  if (lc.state !== "archived" && hasData(row)) {
    items.push({ label: "archive", icon: "archive", disabled, onSelect: () => void h.archive(t) });
  }
  if (lc.state === "archived") {
    items.push({ label: "restore", icon: "restore", disabled, onSelect: () => void h.restore(t) });
  }
  items.push(
    lc.pinned
      ? { label: "unpin", icon: "pin", disabled, onSelect: () => void h.pin(t, false) }
      : { label: "pin", icon: "pin", disabled, onSelect: () => void h.pin(t, true) },
  );
  return items;
}

/** Pin glyph after a pinned project's name. */
export function PinMark({ lifecycle }: { lifecycle: ProjectLifecycleView | null }) {
  if (lifecycle?.pinned !== true) return null;
  return (
    <span className="dim" data-testid="pin-mark">
      {" "}
      <Icon name="pin" title="pinned: exempt from automatic sleep and archive" />
    </span>
  );
}

/** Indexed cell for an archived row: `archived · 1.2 MB · 42 files`. */
export function ArchivedShare({ lifecycle }: { lifecycle: ProjectLifecycleView | null }) {
  if (lifecycle?.state !== "archived") return null;
  const a = lifecycle.archive;
  return (
    <div
      className="num dim"
      style={{ fontSize: "0.85em" }}
      title={
        a !== null && !a.restorable
          ? "The archive was written under another embedding model; restore re-indexes from disk."
          : "Restore loads the archive back without re-embedding unchanged files."
      }
    >
      archived
      {a !== null ? (
        <>
          {" "}
          · {formatBytes(a.bytes)} · {a.files.toLocaleString()} files
        </>
      ) : null}
    </div>
  );
}

/** `lifecycle suggest · sleep 7 d · archive 30 d · budget off`, linking to the Config section (R10). */
export function LifecyclePolicyLine({ summary }: { summary: LifecycleSummary | undefined }) {
  // An older daemon omits the field.
  if (summary === undefined) return null;
  const days = (n: number): string => (n > 0 ? `${n} d` : "never");
  return (
    <p className="summary dim">
      <Link to="/config#cfg-lifecycle" title="Lifecycle settings live on the Config page">
        lifecycle {summary.mode}
      </Link>
      <span className="sep">·</span>
      sleep {days(summary.sleepAfterDays)}
      <span className="sep">·</span>
      archive {days(summary.archiveAfterDays)}
      <span className="sep">·</span>
      budget {summary.diskBudgetMb > 0 ? `${summary.diskBudgetMb} MB` : "off"}
    </p>
  );
}

/** Tooltip of a suggestion button for the reasons that are not plain idleness. */
const SUGGESTION_TITLE: Partial<Record<PlanReasonView, (idleDays: number) => string>> = {
  "changed-on-disk": () => "changed on disk since it fell asleep",
  "folder-missing": (d) => `folder missing; idle ${d} d. Archive keeps the index in one file.`,
};

const VERB_HANDLER = {
  sleep: "sleep",
  wake: "wake",
  archive: "archive",
} as const;

/**
 * R9: in `suggest` mode, one apply button per current suggestion; and
 * the over-budget warning whenever the plan cannot get under budget.
 * Single caller; stays local.
 */
export function LifecycleSuggestions({
  summary,
  rows,
  handlers,
}: {
  summary: LifecycleSummary | undefined;
  rows: ReadonlyArray<AnyLifecycleRow>;
  handlers: LifecycleHandlers;
}) {
  if (summary === undefined) return null;
  const suggested =
    summary.mode === "suggest"
      ? rows.flatMap((row) => {
          const s = row.lifecycle?.suggestion ?? null;
          return s === null ? [] : [{ row, s }];
        })
      : [];
  const budget =
    summary.budgetBytes !== null
      ? `${formatBytes(summary.footprintBytes)} of ${formatBytes(summary.budgetBytes)}`
      : formatBytes(summary.footprintBytes);
  return (
    <>
      {suggested.length > 0 ? (
        <Banner tone="info">
          Suggested by the lifecycle policy:{" "}
          {suggested.map(({ row, s }) => (
            <span key={row.id} style={{ marginRight: "var(--space-2)" }}>
              <IconButton
                className="btn-small"
                icon={s.verb === "wake" ? "play" : s.verb}
                label={`${s.verb} ${row.name}`}
                title={
                  SUGGESTION_TITLE[s.reason]?.(s.idleDays) ?? `idle ${s.idleDays} d (${s.reason})`
                }
                onClick={() => void handlers[VERB_HANDLER[s.verb]](targetOf(row))}
              />
            </span>
          ))}
          <Link to="/config#cfg-lifecycle">settings</Link>
        </Banner>
      ) : null}
      {summary.overBudget ? (
        <Banner tone="warn">
          Index is over its disk budget ({budget}) and nothing else can be archived automatically.
        </Banner>
      ) : null}
    </>
  );
}
