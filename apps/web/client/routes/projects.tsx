import type {
  CodeHealthSummary,
  InactiveRow,
  OrphanRow,
  ProjectHealth,
  ProjectsRow,
  ProjectValue,
  StatusPayload,
} from "@shared/contracts";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { AsyncBoundary } from "../components/async-boundary";
import { Banner } from "../components/banner";
import { confirm } from "../components/confirm";
import { ConnectEditorModal } from "../components/connect-editor-modal";
import { type Column, DataTable } from "../components/data-table";
import { Icon, type IconName } from "../components/icon";
import { IconButton } from "../components/icon-button";
import { useLiveRefreshEvent } from "../components/live-refresh";
import { type OverflowItem, OverflowMenu } from "../components/overflow-menu";
import { type NavSection, SectionNav } from "../components/section-nav";
import { api } from "../lib/api";
import {
  applyHomeAbbrev,
  compressPath,
  formatBytes,
  formatCompact,
  formatPercent,
  relativeTime,
} from "../lib/format";
import { useFetch } from "../lib/use-fetch";
import { useOpRunner } from "../lib/use-op-runner";
import {
  ArchivedShare,
  confirmArchive,
  type LifecycleHandlers,
  LifecyclePolicyLine,
  LifecycleSuggestions,
  type LifecycleTarget,
  lifecycleMenuItems,
  PinMark,
} from "./projects-lifecycle";

type AnyRow = ProjectsRow | OrphanRow;

export function ProjectsPage() {
  const fetched = useFetch(() => api.projects(), []);
  // Workspace-global analyzer queue (backfill / reprocessing). Lives on
  // /api/status, not /api/projects, since the EnrichmentQueue is daemon-
  // wide, not per-project. We surface its depth as a banner so a slow
  // lizard/semgrep/ast-grep backfill isn't invisible (#install-logs).
  const statusReq = useFetch(() => api.status(), []);
  const analyzers = statusReq.data?.analyzers ?? null;
  const analyzersActive = (analyzers?.depth ?? 0) > 0;
  const ops = useOpRunner(() => fetched.reload());
  const onRefresh = useCallback(() => {
    fetched.reload();
    statusReq.reload();
  }, [fetched.reload, statusReq.reload]);
  useLiveRefreshEvent(onRefresh);
  // Poll status while the analyzer queue is draining so the count ticks
  // down live; a slow baseline poll otherwise so the banner appears when
  // a backfill starts without a live-refresh event. Skipped when the tab
  // is hidden so background tabs don't hammer the daemon (#457) — same
  // guard as the logs page.
  useEffect(() => {
    const id = setInterval(
      () => {
        if (!document.hidden) statusReq.reload();
      },
      analyzersActive ? 3000 : 8000,
    );
    return () => clearInterval(id);
  }, [analyzersActive, statusReq.reload]);
  // Per-row in-flight tracker for purge. The server response takes a
  // second or two on large projects; without local UI state the row
  // looks identical between "ready" and "deleting" which made the
  // fire-and-forget refactor feel broken. Keyed by the project root
  // (the same value passed to api.resetProject) since handlers don't
  // get the row id.
  const [purgingRoots, setPurgingRoots] = useState<ReadonlySet<string>>(() => new Set<string>());
  // Project whose "connect your editor" dialog is open. Opened from the
  // row action and auto-opened right after a project is activated (#agent-setup).
  const [connectTarget, setConnectTarget] = useState<{ root: string; name: string } | null>(null);

  // Every handler is fire-and-forget against the daemon. Earlier these
  // went through `ops.run` which set a page-wide `busy` flag and greyed
  // out every action on every row until the request finished. That made
  // sense when the actions were synchronous-by-mistake (old /api/rebuild)
  // but is hostile for genuinely fast ops (pause/resume/purge/activate/
  // deactivate) and for the now-async /api/rebuild. Each action below
  // hits the API, calls fetched.reload() on success, and surfaces any
  // error into the same banner ops.run used to write — without claiming
  // the global busy slot. Per-row state (e.g. `rebuilding`) handles
  // single-row disable when appropriate.
  //
  // Memoized (#457): every status-poll tick re-renders this page, and a
  // fresh handlers object would defeat the React.memo on the tables
  // below. reload/surfaceError are useCallback-stable.
  const reload = fetched.reload;
  const surfaceError = ops.surfaceError;
  const handlers = useMemo(() => {
    const fireAndForget = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
      try {
        await fn();
        reload();
      } catch (err) {
        surfaceError(label, err);
      }
    };
    return {
      pause: (id: string, name: string): Promise<void> =>
        fireAndForget(`pause ${name}`, () => api.watchPause(id)),
      resume: (id: string, name: string): Promise<void> =>
        fireAndForget(`resume ${name}`, () => api.watchResume(id)),
      rebuild: async (root: string, name: string): Promise<void> => {
        const ok = await confirm({
          title: `Rebuild ${name}?`,
          message:
            "Clears the project's index and re-indexes from scratch. " +
            "Re-runs all enabled analyzers (lizard, duplicates, semgrep, ast-grep). " +
            "Source files are untouched. Runs in the background — embeddings can take a few minutes.",
          confirmLabel: "Rebuild",
          danger: true,
        });
        if (!ok) return;
        await fireAndForget(`rebuild ${name}`, () => api.rebuild(root));
      },
      purge: async (root: string, name: string): Promise<void> => {
        const ok = await confirm({
          title: `Purge ${name}?`,
          message: "Removes index data for this project. Source files are untouched.",
          confirmLabel: "Purge",
          danger: true,
        });
        if (!ok) return;
        // Mark this row as purging so RowActionButtons can render
        // "purging…" and disable just this row's button. Clear in the
        // finally so a failed request returns the button to its normal
        // state (along with the error banner from surfaceError).
        setPurgingRoots((s) => {
          const next = new Set(s);
          next.add(root);
          return next;
        });
        try {
          await api.resetProject(root);
          reload();
        } catch (err) {
          surfaceError(`purge ${name}`, err);
        } finally {
          setPurgingRoots((s) => {
            if (!s.has(root)) return s;
            const next = new Set(s);
            next.delete(root);
            return next;
          });
        }
      },
      activate: async (root: string, name: string): Promise<void> => {
        try {
          await api.activateProject(root);
          reload();
          // Enabling a project is the moment to offer agent wiring.
          setConnectTarget({ root, name });
        } catch (err) {
          surfaceError(`activate ${name}`, err);
        }
      },
      deactivate: (root: string, name: string): Promise<void> =>
        fireAndForget(`deactivate ${name}`, () => api.deactivateProject(root)),
      connect: (root: string, name: string): void => setConnectTarget({ root, name }),
    };
  }, [reload, surfaceError]);
  // Lifecycle transitions (#596). wake / archive / restore reply 202; the
  // reload then shows the op badge and the poll below follows it.
  const lifecycleHandlers = useMemo((): LifecycleHandlers => {
    const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
      try {
        await fn();
        reload();
      } catch (err) {
        surfaceError(label, err);
      }
    };
    return {
      sleep: (t: LifecycleTarget) => run(`sleep ${t.name}`, () => api.sleepProject(t.root)),
      wake: (t: LifecycleTarget) => run(`wake ${t.name}`, () => api.wakeProject(t.root)),
      archive: async (t: LifecycleTarget) => {
        if (!(await confirmArchive(t))) return;
        await run(`archive ${t.name}`, () => api.archiveProject(t.root));
      },
      restore: (t: LifecycleTarget) => run(`restore ${t.name}`, () => api.restoreProject(t.root)),
      pin: (t: LifecycleTarget, pinned: boolean) =>
        run(`${pinned ? "pin" : "unpin"} ${t.name}`, () => api.pinProject(t.root, pinned)),
    };
  }, [reload, surfaceError]);
  // Follow in-flight lifecycle ops: reload every 2 s while any row has
  // one, skipped while the tab is hidden (same guard as the status poll).
  const lifecycleBusy = useMemo(
    () =>
      [
        ...(fetched.data?.active ?? []),
        ...(fetched.data?.inactive ?? []),
        ...(fetched.data?.orphaned ?? []),
      ].some((r) => r.lifecycle !== null && r.lifecycle.op !== null),
    [fetched.data],
  );
  useEffect(() => {
    if (!lifecycleBusy) return;
    const id = setInterval(() => {
      if (!document.hidden) reload();
    }, 2000);
    return () => clearInterval(id);
  }, [lifecycleBusy, reload]);
  const activeActions = useMemo(
    () => ({
      pause: handlers.pause,
      resume: handlers.resume,
      rebuild: handlers.rebuild,
      deactivate: handlers.deactivate,
      connect: handlers.connect,
      lifecycle: lifecycleHandlers,
    }),
    [handlers, lifecycleHandlers],
  );
  // Orphans keep purge and get the lifecycle items (#616): archiving a
  // project whose folder is gone frees most of its index.
  const orphanActions = useMemo(
    () => ({ purge: handlers.purge, lifecycle: lifecycleHandlers }),
    [handlers, lifecycleHandlers],
  );
  // Recomputed only when the projects payload changes, not on every
  // status-poll tick (#457).
  const totals = useMemo(
    () =>
      (fetched.data?.active ?? []).reduce(
        (acc, row) => ({
          files: acc.files + row.files,
          chunks: acc.chunks + row.chunks,
          errors: acc.errors + row.errors,
        }),
        { files: 0, chunks: 0, errors: 0 },
      ),
    [fetched.data],
  );

  return (
    <AsyncBoundary state={fetched}>
      {(data) => {
        const rootHeader =
          data.commonRoot !== "" ? applyHomeAbbrev(data.commonRoot, data.homeDir) : null;

        const navSections: NavSection[] = [{ id: "section-active", label: "Active" }];
        if (data.inactive.length > 0)
          navSections.push({ id: "section-inactive", label: "Inactive" });
        if (data.orphaned.length > 0)
          navSections.push({ id: "section-orphaned", label: "Orphaned" });

        return (
          <section>
            <span className="eyebrow">Index</span>
            <h1 className="display">Projects</h1>
            <p className="summary">
              {data.active.length} active<span className="sep">·</span>
              {totals.files} files<span className="sep">·</span>
              {totals.chunks} chunks<span className="sep">·</span>
              {formatBytes(data.indexSizeBytes)} on disk
              {totals.errors > 0 ? (
                <>
                  <span className="sep">·</span>
                  <span className="err">{totals.errors} errors</span>
                </>
              ) : null}
              {data.inactive.length > 0 ? (
                <>
                  <span className="sep">·</span>
                  {data.inactive.length} inactive
                </>
              ) : null}
              {data.orphaned.length > 0 ? (
                <>
                  <span className="sep">·</span>
                  {data.orphaned.length} orphaned
                </>
              ) : null}
            </p>
            {rootHeader ? (
              <p className="summary">
                under <code>{rootHeader}</code>
              </p>
            ) : null}
            <LifecyclePolicyLine summary={data.lifecycle} />
            {ops.message ? (
              <Banner tone="warn" soft>
                {ops.message}
              </Banner>
            ) : null}

            {analyzers !== null ? <AnalyzerActivity queue={analyzers} /> : null}
            <LifecycleSuggestions
              summary={data.lifecycle}
              rows={[...data.active, ...data.inactive, ...data.orphaned]}
              handlers={lifecycleHandlers}
            />

            <div className="card-stack">
              <div className="card">
                <p className="card-section-title" id="section-active">
                  Active
                </p>
                <ProjectsTable
                  rows={data.active}
                  homeDir={data.homeDir}
                  commonRoot={data.commonRoot}
                  indexSizeBytes={data.indexSizeBytes}
                  emptyMessage={
                    data.inactive.length > 0
                      ? "No projects activated yet — see Inactive below."
                      : "No projects discovered under current workspace_roots."
                  }
                  actions={activeActions}
                  busy={ops.busy}
                  purgingRoots={purgingRoots}
                />
              </div>

              {data.inactive.length > 0 ? (
                <div className="card">
                  <p className="card-section-title" id="section-inactive">
                    Inactive
                  </p>
                  <p className="summary">
                    Discovered under <code>workspace_roots</code> but not active. Activating runs an
                    initial index pass and registers the watcher. Deactivated projects keep their
                    index on disk until purged.
                  </p>
                  <InactiveTable
                    rows={data.inactive}
                    homeDir={data.homeDir}
                    commonRoot={data.commonRoot}
                    indexSizeBytes={data.indexSizeBytes}
                    onActivate={handlers.activate}
                    onPurge={handlers.purge}
                    lifecycle={lifecycleHandlers}
                    busy={ops.busy}
                    purgingRoots={purgingRoots}
                  />
                </div>
              ) : null}

              {data.orphaned.length > 0 ? (
                <div className="card">
                  <p className="card-section-title" id="section-orphaned">
                    Orphaned
                  </p>
                  <p className="summary">
                    Indexed previously but no longer maintained, still searchable.{" "}
                    <code>archive</code> keeps the index in one compact file (restore brings it
                    back, even while the folder is missing); <code>purge</code> removes it. A
                    returning folder or <code>workspace_roots</code> entry makes them active again.
                  </p>
                  <ProjectsTable
                    rows={data.orphaned}
                    homeDir={data.homeDir}
                    commonRoot={data.commonRoot}
                    indexSizeBytes={data.indexSizeBytes}
                    emptyMessage=""
                    showReason
                    actions={orphanActions}
                    busy={ops.busy}
                    purgingRoots={purgingRoots}
                  />
                </div>
              ) : null}
            </div>
            <SectionNav sections={navSections} />
            {connectTarget !== null ? (
              <ConnectEditorModal
                projectRoot={connectTarget.root}
                projectName={connectTarget.name}
                onClose={() => setConnectTarget(null)}
              />
            ) : null}
          </section>
        );
      }}
    </AsyncBoundary>
  );
}

/**
 * Workspace-wide analyzer-queue banner. `depth` > 0 means lizard /
 * semgrep / ast-grep are (re)analyzing files — a backfill after enabling
 * a tool, or reprocessing after a content change. Idle state shows a
 * subtle one-line summary only when there's history worth reporting.
 */
function AnalyzerActivity({ queue }: { queue: StatusPayload["analyzers"] }) {
  if (queue.depth > 0) {
    return (
      <Banner tone="warn" soft>
        <Icon name="rebuild" animate /> Analyzing {queue.depth.toLocaleString()}{" "}
        {queue.depth === 1 ? "file" : "files"}
        {queue.running > 0 ? ` (${queue.running} running)` : ""} — lizard / semgrep / ast-grep
        enrichment in progress. Search stays available; results enrich as this completes.
        {queue.failures > 0 ? (
          <span className="err"> · {queue.failures.toLocaleString()} failed</span>
        ) : null}
      </Banner>
    );
  }
  if (queue.completed === 0 && queue.failures === 0) return null;
  return (
    <p className="summary dim">
      analyzers idle<span className="sep">·</span>
      {queue.completed.toLocaleString()} enriched
      {queue.failures > 0 ? (
        <>
          <span className="sep">·</span>
          <span className="err">{queue.failures.toLocaleString()} failed</span>
        </>
      ) : null}
      {queue.lastRunAt !== null ? (
        <>
          <span className="sep">·</span>
          last {relativeTime(queue.lastRunAt)}
        </>
      ) : null}
    </p>
  );
}

interface RowActions {
  readonly pause?: (id: string, name: string) => Promise<void>;
  readonly resume?: (id: string, name: string) => Promise<void>;
  readonly rebuild?: (root: string, name: string) => Promise<void>;
  readonly purge?: (root: string, name: string) => Promise<void>;
  readonly deactivate?: (root: string, name: string) => Promise<void>;
  readonly connect?: (root: string, name: string) => void;
  /** Lifecycle transitions (#596); active and orphaned rows (#616). */
  readonly lifecycle?: LifecycleHandlers;
}

// memo (#457): the page re-renders on every status-poll tick (3-8s) for
// the analyzer banner; the table's props (rows from /api/projects, the
// memoized actions, purgingRoots) are referentially stable across those
// ticks, so the whole table subtree skips re-rendering.
const ProjectsTable = memo(function ProjectsTable({
  rows,
  homeDir,
  commonRoot,
  indexSizeBytes,
  emptyMessage,
  showReason,
  actions,
  busy,
  purgingRoots,
}: {
  rows: ReadonlyArray<AnyRow>;
  homeDir: string;
  commonRoot: string;
  /** Measured total; each row's `indexBytes` is rendered as a share of it. */
  indexSizeBytes: number;
  emptyMessage: string;
  showReason?: boolean;
  actions?: RowActions;
  busy?: string | null;
  purgingRoots?: ReadonlySet<string>;
}) {
  // Column definitions instead of hand-rolled <thead>/<tbody> (audit
  // WEB-1) — the conditional reason/actions columns are conditional
  // array pushes, so header and cell counts can't drift apart the way
  // the string-header version let them (orphan rows used to render one
  // fewer cell than headers).
  const columns: Column<AnyRow>[] = [
    {
      key: "project",
      header: "project",
      cell: (row) => {
        const orphan = "rootExists" in row ? row : null;
        return (
          <>
            <div title={`${row.id} · ${row.root}`}>
              <strong>{row.name}</strong>
              <PinMark lifecycle={row.lifecycle} />
              <span className="dim">{row.marker !== null ? ` [${row.marker}]` : ""}</span>
              {row.absorbedMarkers.length > 0 ? (
                <AbsorbedMarkersPill markers={row.absorbedMarkers} />
              ) : null}
            </div>
            <div
              className={orphan?.rootExists === false ? "err" : "dim"}
              style={{ fontSize: "0.85em" }}
            >
              {compressPath(row.root, homeDir, commonRoot)}
            </div>
          </>
        );
      },
    },
    {
      key: "status",
      header: "status",
      cell: (row) => <HealthBadge health={row.health} hint={row.healthHint} />,
    },
    {
      key: "code-health",
      header: "code health",
      cell: (row) => <CodeHealthBadge summary={row.codeHealth} />,
    },
    {
      key: "indexed",
      header: "indexed",
      cell: (row) => (
        <>
          <div className="num">{row.files} files</div>
          <div className="num dim" style={{ fontSize: "0.85em" }}>
            {row.chunks} chunks
            {row.errors > 0 ? <span className="err"> · {row.errors} errors</span> : null}
          </div>
          {row.lifecycle?.state === "archived" ? (
            <ArchivedShare lifecycle={row.lifecycle} />
          ) : (
            <IndexShare bytes={row.indexBytes} totalBytes={indexSizeBytes} />
          )}
        </>
      ),
    },
    { key: "value", header: "value", cell: (row) => <ValueCell value={row.value} /> },
    {
      key: "activity",
      header: "activity",
      dim: true,
      cell: (row) => (
        <div style={{ fontSize: "0.9em" }}>
          <IndexStatusCell row={row} />
        </div>
      ),
    },
  ];
  if (showReason) {
    columns.push({
      key: "reason",
      header: "reason",
      cell: (row) => {
        const orphan = "rootExists" in row ? row : null;
        if (orphan === null) return null;
        return orphan.rootExists ? (
          <span className="warn">{orphan.reason}</span>
        ) : (
          <span className="err" data-testid="folder-missing" title={orphan.root}>
            folder missing
          </span>
        );
      },
    });
  }
  if (actions !== undefined) {
    columns.push({
      key: "actions",
      header: "actions",
      cell: (row) => (
        <RowActionButtons
          row={row}
          actions={actions}
          busy={busy ?? null}
          isPurging={purgingRoots?.has(row.root) ?? false}
        />
      ),
    });
  }

  return (
    <DataTable
      columns={columns}
      rows={rows}
      rowKey={(row) => row.id}
      {...(emptyMessage !== "" ? { emptyMessage } : {})}
    />
  );
});

/**
 * Per-row "indexing/indexed · reconciling/reconciled" cell. Splits the
 * stale-timestamp display into honest in-flight vs completed states so
 * the user can tell at a glance whether work is happening right now.
 *
 *   In-flight rebuild:   "indexing… N files"     (no stamp shown)
 *   No rebuild:          "indexed Xs ago"        (past-tense stamp)
 *   Mid-reconcile here:  "reconciling… N/M files"
 *   Not mid-reconcile:   "reconciled Xs ago" or "reconciled —"
 */
/**
 * Estimated value loctx has served for this project (#value-metrics):
 * tokens saved vs. grep + read-whole-file, plus queries served. `—` when
 * no retrieval query has touched the project yet.
 */
function ValueCell({ value }: { value: ProjectValue | null }) {
  if (value === null || value.queriesServed === 0) {
    return <span className="dim">—</span>;
  }
  return (
    <div title={`${value.filesReadAvoided.toLocaleString()} file reads avoided (estimate)`}>
      <div className="num">≈{formatCompact(value.tokensSaved)} tok</div>
      <div className="num dim" style={{ fontSize: "0.85em" }}>
        {value.queriesServed.toLocaleString()} {value.queriesServed === 1 ? "query" : "queries"}
      </div>
    </div>
  );
}

function IndexStatusCell({ row }: { row: AnyRow }) {
  // The /api/rebuild path uses RebuildProgress; if a rebuild is running,
  // the indexer is actively writing rows for this project.
  const isIndexing = row.rebuilding !== null && row.rebuilding.status === "running";
  const indexedLabel = isIndexing ? (
    <span className="warn">
      indexing… {row.rebuilding?.indexed ?? 0}
      {row.rebuilding?.totalFiles !== null && row.rebuilding?.totalFiles !== undefined
        ? `/${row.rebuilding.totalFiles}`
        : ""}{" "}
      files
    </span>
  ) : (
    <>indexed {relativeTime(row.lastIndexed)}</>
  );

  const isReconciling = row.reconciling !== null;
  const reconcileLabel = isReconciling ? (
    <span className="warn">
      reconciling…{" "}
      {row.reconciling?.indexed !== null && row.reconciling?.total !== null
        ? `${row.reconciling.indexed.toLocaleString()} / ${row.reconciling.total.toLocaleString()} files`
        : "walking"}
    </span>
  ) : (
    <>reconciled {relativeTime(row.lastReconciled)}</>
  );

  return (
    <>
      <div title={isIndexing ? "in-flight rebuild" : (row.lastIndexed ?? "")}>{indexedLabel}</div>
      <div title={isReconciling ? "in-flight reconcile" : (row.lastReconciled ?? "")}>
        {reconcileLabel}
      </div>
      {row.lifecycle?.lastActivityAt != null ? (
        <div title={row.lifecycle.lastActivityAt}>
          used {relativeTime(row.lifecycle.lastActivityAt)}
        </div>
      ) : null}
    </>
  );
}

function AbsorbedMarkersPill({
  markers,
}: {
  markers: ReadonlyArray<ProjectsRow["absorbedMarkers"][number]>;
}) {
  const count = markers.length;
  const label = `${count} inner ${count === 1 ? "marker" : "markers"}`;
  const summary = markers.map((m) => `${m.relPath} (${m.marker})`).join("\n");
  return (
    <details className="absorbed-pill">
      <summary title={summary}>{label}</summary>
      <ul>
        {markers.map((m) => (
          <li key={m.relPath}>
            <code>{m.relPath}</code>
            <span className="dim"> · {m.marker}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function HealthBadge({
  health,
  hint,
}: {
  health: ProjectHealth | null | undefined;
  hint: string | null | undefined;
}) {
  // Defensive: a daemon on an older build can return rows without
  // `health`. Fall back to a neutral badge rather than crashing the
  // page when the meta lookup misses.
  const meta = (health !== null && health !== undefined && HEALTH_META[health]) || HEALTH_FALLBACK;
  return (
    <span className={`dot ${meta.cls}`} title={hint ?? undefined}>
      <Icon name={meta.icon} animate={meta.animate === true} />
      <span>{meta.label}</span>
    </span>
  );
}

interface HealthMeta {
  readonly icon: IconName;
  readonly cls: string;
  readonly label: string;
  /** Pulse the icon — used for transient in-flight states. */
  readonly animate?: boolean;
}

const HEALTH_META: Record<ProjectHealth, HealthMeta> = {
  active: { icon: "play", cls: "dot-ok", label: "active" },
  ready: { icon: "ok", cls: "dot-ok", label: "ready" },
  paused: { icon: "pause", cls: "dot-warn", label: "paused" },
  "never-indexed": { icon: "warn", cls: "dot-warn", label: "never indexed" },
  empty: { icon: "warn", cls: "dot-warn", label: "no matched files" },
  errors: { icon: "warn", cls: "dot-warn", label: "errors" },
  indexing: { icon: "rebuild", cls: "dot-busy", label: "indexing", animate: true },
  reconciling: { icon: "refresh", cls: "dot-busy", label: "reconciling", animate: true },
  failed: { icon: "err", cls: "dot-bad", label: "failed" },
  orphaned: { icon: "err", cls: "dot-bad", label: "orphaned" },
  sleeping: { icon: "sleep", cls: "dot-idle", label: "sleeping" },
  archived: { icon: "archive", cls: "dot-idle", label: "archived" },
  waking: { icon: "play", cls: "dot-busy", label: "waking", animate: true },
  archiving: { icon: "archive", cls: "dot-busy", label: "archiving", animate: true },
  restoring: { icon: "restore", cls: "dot-busy", label: "restoring", animate: true },
};

const HEALTH_FALLBACK: HealthMeta = { icon: "warn", cls: "dot-warn", label: "unknown" };

function RowActionButtons({
  row,
  actions,
  busy,
  isPurging,
}: {
  row: AnyRow;
  actions: RowActions;
  busy: string | null;
  isPurging: boolean;
}) {
  const isBusy = busy !== null;
  // Live, in-flight states stay visible inline — they're feedback, not
  // actions. Only idle actions collapse into the overflow menu so the row
  // reads cleanly at a glance.
  const job = row.rebuilding;
  const rebuildShown =
    (job !== null && (job.status === "running" || job.status === "failed")) ||
    (job === null && row.rebuildPendingAt !== null);

  const items: OverflowItem[] = [];
  if (actions.pause && row.watcher === "active")
    items.push({
      label: "pause",
      icon: "pause",
      disabled: isBusy,
      onSelect: () => void actions.pause?.(row.id, row.name),
    });
  if (actions.resume && (row.watcher === "paused" || row.watcher === "failed"))
    items.push({
      label: "resume",
      icon: "play",
      disabled: isBusy,
      onSelect: () => void actions.resume?.(row.id, row.name),
    });
  if (actions.rebuild && !rebuildShown)
    items.push({
      label: "rebuild",
      icon: "rebuild",
      disabled: isBusy,
      onSelect: () => void actions.rebuild?.(row.root, row.name),
    });
  if (actions.lifecycle) items.push(...lifecycleMenuItems(row, actions.lifecycle, isBusy));
  if (actions.connect)
    items.push({
      label: "connect editor",
      icon: "index",
      onSelect: () => actions.connect?.(row.root, row.name),
    });
  if (actions.deactivate)
    items.push({
      label: "deactivate",
      icon: "pause",
      disabled: isBusy,
      onSelect: async () => {
        const ok = await confirm({
          title: `Deactivate ${row.name}?`,
          message:
            "Watcher stops and indexing pauses. Indexed data stays — purge it from the Inactive table to remove it.",
          confirmLabel: "Deactivate",
        });
        if (!ok) return;
        void actions.deactivate?.(row.root, row.name);
      },
    });
  if (actions.purge && !isPurging)
    items.push({
      label: "purge",
      icon: "purge",
      danger: true,
      disabled: isBusy,
      onSelect: () => void actions.purge?.(row.root, row.name),
    });

  return (
    <span className="row-actions">
      <IconButton
        icon="search"
        label="inspect"
        href={`/projects/${encodeURIComponent(row.id)}`}
        title="Inspect: view stats and scoped search/find-usages for this project"
      />
      {rebuildShown ? (
        <RebuildButton
          row={row}
          onClick={() => void actions.rebuild?.(row.root, row.name)}
          disabled={isBusy}
        />
      ) : null}
      {isPurging ? <PurgeProgress /> : null}
      <OverflowMenu items={items} disabled={isBusy} />
    </span>
  );
}

/**
 * Inline "purging…" feedback shared by the active/orphan and inactive
 * row actions. Rendered in place of the purge menu item while the
 * reset request is in flight.
 */
function PurgeProgress() {
  return (
    <span
      className="row-progress"
      title="Purge in progress — clearing this project's vectors + state from disk. The row updates once it completes."
    >
      purging…
    </span>
  );
}

// memo (#457): same reasoning as ProjectsTable — skip on status ticks.
const InactiveTable = memo(function InactiveTable({
  rows,
  homeDir,
  commonRoot,
  indexSizeBytes,
  onActivate,
  onPurge,
  lifecycle,
  busy,
  purgingRoots,
}: {
  rows: ReadonlyArray<InactiveRow>;
  homeDir: string;
  commonRoot: string;
  indexSizeBytes: number;
  onActivate: (root: string, name: string) => Promise<void>;
  onPurge: (root: string, name: string) => Promise<void>;
  lifecycle: LifecycleHandlers;
  busy: string | null;
  purgingRoots: ReadonlySet<string>;
}) {
  const isBusy = busy !== null;
  return (
    <DataTable
      rows={rows}
      rowKey={(row) => row.id}
      columns={[
        {
          key: "project",
          header: "project",
          cell: (row) => (
            <>
              <div title={`${row.id} · ${row.root}`}>
                <strong>{row.name}</strong>
                <PinMark lifecycle={row.lifecycle} />
              </div>
              <div className="dim" style={{ fontSize: "0.85em" }}>
                {compressPath(row.root, homeDir, commonRoot)}
              </div>
            </>
          ),
        },
        {
          key: "marker",
          header: "marker",
          dim: true,
          cell: (row) =>
            row.marker !== null
              ? `${row.marker}${row.markerKind !== null ? ` (${row.markerKind})` : ""}`
              : "—",
        },
        {
          key: "state",
          header: "state",
          dim: true,
          cell: (row) =>
            row.lifecycle?.state === "archived" ? (
              <>
                deactivated
                <ArchivedShare lifecycle={row.lifecycle} />
              </>
            ) : row.known ? (
              <>
                deactivated · data retained
                {row.indexBytes !== null ? (
                  <IndexShare bytes={row.indexBytes} totalBytes={indexSizeBytes} />
                ) : null}
              </>
            ) : (
              "never activated"
            ),
        },
        {
          key: "actions",
          header: "actions",
          cell: (row) => (
            <InactiveRowActions
              row={row}
              onActivate={onActivate}
              onPurge={onPurge}
              lifecycle={lifecycle}
              disabled={isBusy}
              isPurging={purgingRoots.has(row.root)}
            />
          ),
        },
      ]}
    />
  );
});

/**
 * Activate is the primary action for every inactive row. Purge is
 * offered only for deactivated rows (`known`): those still hold chunks +
 * vectors from before deactivation, which the deactivate dialog promises
 * can be removed here. A never-activated project has nothing on disk to
 * purge, so its menu is omitted entirely rather than shown empty.
 */
function InactiveRowActions({
  row,
  onActivate,
  onPurge,
  lifecycle,
  disabled,
  isPurging,
}: {
  row: InactiveRow;
  onActivate: (root: string, name: string) => Promise<void>;
  onPurge: (root: string, name: string) => Promise<void>;
  lifecycle: LifecycleHandlers;
  disabled: boolean;
  isPurging: boolean;
}) {
  const items: OverflowItem[] = [
    ...lifecycleMenuItems(row, lifecycle, disabled || isPurging),
    ...(row.known && !isPurging
      ? [
          {
            label: "purge",
            icon: "purge",
            danger: true,
            disabled,
            onSelect: () => void onPurge(row.root, row.name),
          } satisfies OverflowItem,
        ]
      : []),
  ];
  return (
    <span className="row-actions">
      <IconButton
        icon="play"
        label="activate"
        onClick={() => void onActivate(row.root, row.name)}
        disabled={disabled || isPurging}
      />
      {isPurging ? <PurgeProgress /> : null}
      {items.length > 0 ? <OverflowMenu items={items} disabled={disabled} /> : null}
    </span>
  );
}

const GRADE_CLASS: Readonly<Record<string, string>> = Object.freeze({
  A: "dot-ok",
  B: "dot-ok",
  C: "dot-warn",
  D: "dot-bad",
  F: "dot-bad",
});

/**
 * "B 84" with a trend against the previous snapshot. Dash until the
 * daemon has scored the project (it does so once an index pass and its
 * analyzers settle; the inspect view can force it).
 */
function CodeHealthBadge({ summary }: { summary: CodeHealthSummary | null | undefined }) {
  if (summary === null || summary === undefined) {
    return (
      <span className="dim" title="Not scored yet — scored once indexing and analyzers settle">
        —
      </span>
    );
  }
  const delta = summary.previousScore === null ? null : summary.score - summary.previousScore;
  const trend = delta === null || delta === 0 ? "" : delta > 0 ? ` ↑${delta}` : ` ↓${-delta}`;
  const title = `Code health ${summary.score}/100 · scored ${relativeTime(summary.computedAt)}${
    summary.previousScore === null ? "" : ` · was ${summary.previousScore}`
  }`;
  return (
    <span className={`dot ${GRADE_CLASS[summary.grade] ?? "dot-warn"}`} title={title}>
      <span>
        {summary.grade} {summary.score}
        {trend !== "" ? <span className="dim">{trend}</span> : null}
      </span>
    </span>
  );
}

/**
 * "1.2 GB · 34%" — a project's attributed slice of the on-disk index and
 * its share of the measured total. Hidden when the project holds no
 * bytes, so never-indexed rows don't advertise "0 B".
 */
function IndexShare({ bytes, totalBytes }: { bytes: number; totalBytes: number }) {
  if (bytes <= 0) return null;
  const share = totalBytes > 0 ? bytes / totalBytes : 0;
  return (
    <div
      className="num dim"
      style={{ fontSize: "0.85em" }}
      title="Estimated: the measured on-disk index (vectors + state DB) split across projects by chunk count."
    >
      {formatBytes(bytes)} · {formatPercent(share)} of index
    </div>
  );
}

/**
 * Rebuild action button that reflects the per-row tracker state from
 * `/api/projects`. When a rebuild is in flight, the button shows
 * progress text and self-disables so the user doesn't double-fire.
 * Other rows' buttons stay enabled — the page is never globally greyed
 * for a rebuild (#XYZ).
 */
function RebuildButton({
  row,
  onClick,
  disabled,
}: {
  row: AnyRow;
  onClick: () => void;
  disabled: boolean;
}) {
  const job = row.rebuilding;
  if (job !== null && job.status === "running") {
    const eta = estimateEta(job);
    const counts = job.totalFiles !== null ? `${job.indexed}/${job.totalFiles}` : null;
    const label =
      counts === null
        ? "rebuilding"
        : eta !== null
          ? `rebuilding ${counts} (~${eta} left)`
          : `rebuilding ${counts}`;
    return (
      <IconButton
        icon="rebuild"
        label={label}
        onClick={onClick}
        disabled
        animate
        title="Rebuild in progress — runs in the background; the page will refresh as the indexer makes progress."
      />
    );
  }
  if (job !== null && job.status === "failed") {
    return (
      <IconButton
        icon="warn"
        label="rebuild failed"
        onClick={onClick}
        disabled={disabled}
        title={job.error ?? "Rebuild failed. Click to retry."}
      />
    );
  }
  // No in-memory tracker entry, but the project carries a persisted
  // rebuild_pending_at — its rebuild was interrupted by a daemon stop
  // and the startup reconciler is finishing the work right now. Same
  // "rebuilding" label + animated hammer as the running case; the
  // animation is the signal that work is happening, no need for a
  // distinct "resuming" word.
  if (job === null && row.rebuildPendingAt !== null) {
    return (
      <IconButton
        icon="rebuild"
        label="rebuilding"
        onClick={onClick}
        disabled
        animate
        title={`Rebuild requested at ${row.rebuildPendingAt}; the daemon restart left this project queued for the next reconcile pass.`}
      />
    );
  }
  // status === "done" briefly lingers; render the normal button.
  return <IconButton icon="rebuild" label="rebuild" onClick={onClick} disabled={disabled} />;
}

/**
 * Linear extrapolation: ms-per-file from observed progress × files left.
 * Returns null until we have enough data to be meaningful — first few
 * files often have skewed timings (chunker warmup, embedder JIT) and a
 * 10s "ETA: 2h" jolt is worse than no ETA.
 */
function estimateEta(job: {
  readonly indexed: number;
  readonly totalFiles: number | null;
  readonly startedAt: number;
}): string | null {
  if (job.totalFiles === null || job.totalFiles === 0) return null;
  if (job.indexed < 3) return null; // warmup window
  if (job.indexed >= job.totalFiles) return null;
  const elapsedMs = Date.now() - job.startedAt;
  if (elapsedMs < 5_000) return null;
  const msPerFile = elapsedMs / job.indexed;
  const remaining = job.totalFiles - job.indexed;
  return formatDuration(Math.round(msPerFile * remaining));
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return "<1m";
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}
