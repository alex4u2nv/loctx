/**
 * Index cleanup panel (#616): projects whose folder is missing, grouped
 * into one line with "Archive all" and "Delete all", the other pending
 * lifecycle suggestions with one apply button each, and the over-budget
 * warning. One component, two callers: the dashboard (as a card, with
 * archive and reclaim figures) and /projects (above the tables). It
 * fetches its own `/api/lifecycle/cleanup`, so neither page threads the
 * data through.
 */

import type {
  CleanupMissingRow,
  CleanupPayload,
  CleanupSuggestion,
  LifecycleBulkItem,
  PlanReasonView,
} from "@shared/contracts";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { formatBytes, relativeTime } from "../lib/format";
import { useFetch } from "../lib/use-fetch";
import { Banner } from "./banner";
import { confirm } from "./confirm";
import { IconButton } from "./icon-button";
import { useLiveRefreshEvent } from "./live-refresh";

type Variant = "dashboard" | "projects";

interface BulkRun {
  readonly verb: "archive" | "purge";
  readonly ids: ReadonlyArray<string>;
  readonly names: ReadonlyMap<string, string>;
  /** Refused by the request itself (pinned, busy, not found). */
  readonly refused: ReadonlyArray<LifecycleBulkItem>;
}

/** `in 43 min`, `in 5 h`, `on 2026-12-31`, `now`. */
function when(at: string, now: number): string {
  const ms = Date.parse(at) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  if (ms < 60 * 60_000) return `in ${Math.max(1, Math.ceil(ms / 60_000))} min`;
  if (ms < 48 * 60 * 60_000) return `in ${Math.round(ms / (60 * 60_000))} h`;
  return `on ${at.slice(0, 10)}`;
}

/** Earliest `at` among outlooks with this verb, or null. */
function soonest(rows: ReadonlyArray<CleanupMissingRow>, verb: "archive" | "purge"): string | null {
  const ats = rows
    .flatMap((r) => (r.outlook?.verb === verb && r.outlook.at !== null ? [r.outlook.at] : []))
    .sort();
  return ats[0] ?? null;
}

/** The policy state in words: "archives automatically in 43 min", "2 archived, deleted on …". */
export function missingPolicyWords(data: CleanupPayload, now: number): string {
  const { policy, missing } = data;
  if (policy.mode === "off") return "lifecycle is off; nothing happens on its own";
  const live = missing.filter((r) => r.state !== "archived" && !r.pinned);
  const archived = missing.filter((r) => r.state === "archived" && !r.pinned);
  const pinned = missing.filter((r) => r.pinned).length;
  const parts: string[] = [];
  if (policy.missingFolder === "ignore") parts.push("left alone (missing_folder: ignore)");
  else if (policy.missingFolder === "suggest") {
    if (live.length > 0) parts.push("suggested for archive");
  } else if (policy.missingFolder === "purge") {
    const at = soonest(missing, "purge");
    if (at !== null) parts.push(`deleted automatically ${when(at, now)}`);
  } else {
    const at = soonest(live, "archive");
    if (at !== null) parts.push(`archives automatically ${when(at, now)}`);
    if (archived.length > 0) {
      const purgeAt = soonest(archived, "purge");
      parts.push(
        purgeAt !== null
          ? `${archived.length} archived, deleted ${when(purgeAt, now)}`
          : `${archived.length} archived, kept`,
      );
    }
  }
  if (pinned > 0) parts.push(`${pinned} pinned, left alone`);
  return parts.join(" · ");
}

const SUGGESTION_TITLE: Partial<Record<PlanReasonView, (idleDays: number) => string>> = {
  "changed-on-disk": () => "changed on disk since it fell asleep",
};

/** Apply one non-missing suggestion through the per-project routes. */
async function applySuggestion(s: CleanupSuggestion): Promise<void> {
  const root = s.project.root;
  if (s.verb === "sleep") await api.sleepProject(root);
  else if (s.verb === "wake") await api.wakeProject(root);
  else if (s.verb === "restore") await api.restoreProject(root);
  else if (s.verb === "archive") {
    const ok = await confirm({
      title: `Archive ${s.project.name}?`,
      message:
        `Compresses the index to one file and frees about ${formatBytes(s.freesBytes)}. ` +
        "A scoped query or restore brings it back without re-embedding unchanged files.",
      confirmLabel: "Archive",
    });
    if (ok) await api.archiveProject(root);
  }
}

export function IndexCleanup({
  variant,
  onChanged,
}: {
  readonly variant: Variant;
  /** Called after an action, so the host page can reload its own data. */
  readonly onChanged?: () => void;
}) {
  const req = useFetch(() => api.lifecycleCleanup(), []);
  const reload = req.reload;
  useLiveRefreshEvent(reload);
  const [bulk, setBulk] = useState<BulkRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = req.data;

  const changed = useCallback(() => {
    reload();
    onChanged?.();
  }, [reload, onChanged]);

  // Follow a bulk run or any op in flight: reload every 2 s while the tab is visible.
  const busy = bulk !== null || (data?.missing.some((r) => r.op !== null) ?? false);
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => {
      if (!document.hidden) changed();
    }, 2000);
    return () => clearInterval(id);
  }, [busy, changed]);

  if (data === null) return null;
  const now = Date.now();
  const missing = data.missing;
  const unpinned = missing.filter((r) => !r.pinned);
  const live = unpinned.filter((r) => r.state !== "archived" && r.bytes > 0);
  const archived = missing.filter((r) => r.state === "archived");
  const liveBytes = live.reduce((s, r) => s + r.bytes, 0);
  const archivedBytes = archived.reduce((s, r) => s + r.bytes, 0);
  const suggestions = data.suggestions;

  // Bulk progress: archive is done once the row is archived and idle;
  // purge once the project is gone; a failure shows as lastError.
  const byId = new Map(missing.map((r) => [r.id, r]));
  const progress =
    bulk === null
      ? null
      : bulk.ids.reduce(
          (acc, id) => {
            const row = byId.get(id);
            const failed =
              row?.lastError != null &&
              row.op === null &&
              (bulk.verb === "purge" || row.state !== "archived");
            const done =
              bulk.verb === "purge"
                ? row === undefined
                : row !== undefined && row.state === "archived" && row.op === null;
            return {
              done: acc.done + (done ? 1 : 0),
              failed: failed
                ? [...acc.failed, `${bulk.names.get(id) ?? id}: ${row?.lastError}`]
                : acc.failed,
            };
          },
          { done: 0, failed: [] as string[] },
        );
  const finished =
    bulk !== null && progress !== null && progress.done + progress.failed.length >= bulk.ids.length;

  const runBulk = async (verb: "archive" | "purge"): Promise<void> => {
    const targets = verb === "archive" ? live : unpinned;
    if (targets.length === 0) return;
    const names = targets.map((r) => r.name).join(", ");
    const bytes = targets.reduce((s, r) => s + r.bytes, 0);
    const ok = await confirm(
      verb === "archive"
        ? {
            title: `Archive ${targets.length} projects?`,
            message:
              `Folders missing: ${names} (${formatBytes(bytes)} of index). Each project's index is ` +
              "compressed to one file and the rest freed. Restore brings each back without re-embedding.",
            confirmLabel: "Archive all",
          }
        : {
            title: `Delete ${targets.length} projects?`,
            message:
              `Folders missing: ${names} (${formatBytes(bytes)} of index and archives). Deletes each ` +
              "project's index, archive and record. This cannot be undone.",
            confirmLabel: "Delete all",
            danger: true,
          },
    );
    if (!ok) return;
    setError(null);
    try {
      const res = await api.bulkLifecycle({ verb, paths: targets.map((r) => r.root) });
      const accepted = res.results.filter((r) => r.accepted && r.id !== null);
      setBulk({
        verb,
        ids: accepted.map((r) => r.id as string),
        names: new Map(accepted.map((r) => [r.id as string, r.name ?? r.root])),
        refused: res.results.filter((r) => !r.accepted),
      });
    } catch (err) {
      setError(`${verb} all failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    changed();
  };

  const runSuggestion = async (s: CleanupSuggestion): Promise<void> => {
    setError(null);
    try {
      await applySuggestion(s);
    } catch (err) {
      setError(
        `${s.verb} ${s.project.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    changed();
  };

  const nothing = missing.length === 0 && suggestions.length === 0 && !data.overBudget;
  if (nothing && bulk === null && variant === "projects") return null;

  const body = (
    <>
      {missing.length > 0 ? (
        <div data-testid="cleanup-missing" className="flex flex-wrap items-center gap-2">
          <span>
            <strong>
              {missing.length === 1
                ? "1 project's folder is missing"
                : `${missing.length} projects' folders are missing`}
            </strong>{" "}
            ({formatBytes(liveBytes)} of index
            {archived.length > 0 ? `, ${formatBytes(archivedBytes)} archived` : ""})
          </span>
          {missingPolicyWords(data, now) !== "" ? (
            <span className="dim">· {missingPolicyWords(data, now)}</span>
          ) : null}
          <span className="row-actions">
            {live.length > 0 ? (
              <IconButton
                className="btn-small"
                icon="archive"
                label="Archive all"
                disabled={bulk !== null && !finished}
                onClick={() => void runBulk("archive")}
              />
            ) : null}
            {unpinned.length > 0 ? (
              <IconButton
                className="btn-small"
                icon="purge"
                label="Delete all"
                disabled={bulk !== null && !finished}
                onClick={() => void runBulk("purge")}
              />
            ) : null}
          </span>
        </div>
      ) : null}
      {bulk !== null && progress !== null ? (
        <div data-testid="cleanup-progress" className="summary">
          {finished
            ? `${bulk.verb === "archive" ? "Archived" : "Deleted"} ${progress.done} of ${bulk.ids.length}.`
            : `${bulk.verb === "archive" ? "Archiving" : "Deleting"}… ${progress.done} of ${bulk.ids.length} done.`}
          {bulk.refused.map((r) => (
            <div key={r.root} className={r.error === "pinned" ? "dim" : "err"}>
              {r.name ?? r.root}: {r.error === "pinned" ? "pinned, skipped" : (r.detail ?? r.error)}
            </div>
          ))}
          {progress.failed.map((f) => (
            <div key={f} className="err">
              {f}
            </div>
          ))}
          {finished ? (
            <button type="button" className="btn btn-small" onClick={() => setBulk(null)}>
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}
      {suggestions.length > 0 ? (
        <div data-testid="cleanup-suggestions">
          Suggested by the lifecycle policy:{" "}
          {suggestions.map((s) => (
            <span key={`${s.verb}:${s.project.id}`} style={{ marginRight: "var(--space-2)" }}>
              <IconButton
                className="btn-small"
                icon={s.verb === "wake" ? "play" : s.verb === "purge" ? "purge" : s.verb}
                label={`${s.verb} ${s.project.name}`}
                title={
                  SUGGESTION_TITLE[s.reason]?.(s.idleDays) ?? `idle ${s.idleDays} d (${s.reason})`
                }
                onClick={() => void runSuggestion(s)}
              />
            </span>
          ))}
        </div>
      ) : null}
      {data.overBudget ? (
        <div className="warn">
          Index is over its disk budget (
          {data.budgetBytes !== null
            ? `${formatBytes(data.footprintBytes)} of ${formatBytes(data.budgetBytes)}`
            : formatBytes(data.footprintBytes)}
          ) and nothing else can be archived automatically.
        </div>
      ) : null}
      {error !== null ? <div className="err">{error}</div> : null}
    </>
  );

  if (variant === "projects") return <Banner tone="info">{body}</Banner>;

  const m = data.maintenance;
  return (
    <article id="dash-cleanup" className="card" data-testid="dashboard-cleanup">
      <p className="card-section-title">Index cleanup</p>
      {nothing && bulk === null ? <p className="summary dim">Nothing to clean up.</p> : body}
      <p className="summary dim">
        archives {formatBytes(data.archiveBytes)}
        <span className="sep">·</span>
        reclaimable {formatBytes(data.reclaimableBytes)}
        <span className="sep">·</span>
        {m.running
          ? "reclaiming now"
          : m.lastRunAt !== null
            ? `last reclaim ${relativeTime(m.lastRunAt)}, freed ${formatBytes(m.lastFreedBytes ?? 0)}`
            : "no reclaim yet"}
        {m.reclaimDueAt !== null ? (
          <>
            <span className="sep">·</span>
            next reclaim {when(m.reclaimDueAt, now)}
          </>
        ) : null}
        <span className="sep">·</span>
        <Link to="/projects">projects</Link>
        <span className="sep">·</span>
        <Link to="/config#cfg-lifecycle">lifecycle settings</Link>
      </p>
    </article>
  );
}
