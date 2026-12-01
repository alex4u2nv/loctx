/**
 * Integrated daemon orchestrator.
 *
 * Launches in one process:
 *   1. Build the runtime (StateStore, VectorStore, embeddings, indexer).
 *   2. Start a watcher per discovered project (unless --no-watch).
 *   3. Mount the Vite-built SPA + Hono API + /mcp on `daemon.port`
 *      (unless --no-web).
 *
 * Graceful shutdown: SIGINT / SIGTERM closes the HTTP server, then the
 * StateStore.
 */

import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireDaemonLock,
  attachProjectWatcher,
  buildRuntime,
  type Config,
  checkNofile,
  type DaemonLock,
  DaemonLockHeldError,
  detachProjectWatcher,
  findLegacyProjectConfig,
  inspectDaemonLockfile,
  inventoryProjects,
  LifecycleScheduler,
  loadConfig,
  looksLikeFdExhaustion,
  NO_WATCHERS,
  nofileBumpHint,
  POWER_RECHECK_MS,
  type Project,
  ProjectLifecycle,
  type Runtime,
  readPackageVersion,
  registryWatcherPort,
  stopActiveDaemon,
  summarizeLegacyProjectConfig,
  WatcherRegistry,
  type WatcherService,
} from "@loctx/core";
import { errorMessage } from "./lib/context.js";

// Real package version (#451) — one source of truth in package.json.
const DAEMON_VERSION = readPackageVersion(new URL("../package.json", import.meta.url));

/**
 * The set of analyzers that are currently *active* — i.e. would actually
 * run: the background queue is on, the analyzer is enabled, and (for the
 * rule-pack scanners) rule dirs are configured. Used to detect which
 * analyzers newly activated across a config hot-reload so we can backfill
 * just those over already-indexed files.
 */
function activeAnalyzers(config: Config): ReadonlySet<string> {
  const out = new Set<string>();
  const a = config.analyzers;
  if (!a.backgroundEnabled) return out;
  if (a.lizard.enabled) out.add("lizard");
  if (a.duplicates.enabled) out.add("duplicates");
  if (a.semgrep.enabled && a.semgrep.ruleDirs.length > 0) out.add("semgrep");
  if (a.astGrep.enabled && a.astGrep.ruleDirs.length > 0) out.add("ast-grep");
  return out;
}

export interface StartOptions {
  readonly enableWatch: boolean;
  readonly enableWeb: boolean;
  readonly replace: boolean; // if true, terminate any existing daemon first
  readonly webDir?: string;
}

// From `apps/cli/dist/start.js` to `apps/web`:
//   apps/cli/dist  +  ../../web  =  apps/web
const ROOT_RELATIVE_WEB_DIR = "../../web";

export async function start(bootConfig: Config, options: StartOptions): Promise<void> {
  // Live, mutable config. The admin UI hot-reloads it in place on save
  // (#config-hotreload): everything below reads through this object —
  // buildRuntime's analyzer enqueue hooks, the web /api/config payload,
  // reconciliation scheduling — so swapping its sections takes effect
  // without a restart. `bootConfig` is frozen; this shallow copy is
  // mutable so `reloadConfig` can Object.assign fresh sections onto it.
  // Settings that can't re-apply live (daemon port/hostname, embedding
  // model) still require a restart.
  const config: Config = { ...bootConfig };

  // Single-instance lock keyed on the data dir. Two daemons sharing the same
  // SQLite + LanceDB would race on writes; the lock keeps one alive at a time
  // regardless of how the second was launched (workspace, npm link, -g).
  const lock = await acquireOrReplaceLock(config, options);
  // Emit the legacy-project-config warning only after the lock is
  // ours. Two racing daemons would otherwise both print the warning
  // before the loser even discovers the conflict (#195).
  warnOnLegacyProjectConfig();

  let runtime: Runtime;
  try {
    runtime = await buildRuntime(config);
  } catch (err) {
    lock.release();
    throw err;
  }

  // Hot-reload hook for the admin UI's config save: re-read the YAML into
  // the live config, then — if an analyzer just became active — backfill
  // it over already-indexed files so enabling a feature after the index is
  // built catches up efficiently (only the new analyzer, only missing
  // files, no re-embedding). Defined after `runtime` so it can drive it.
  const reloadConfig = (): void => {
    const before = activeAnalyzers(config);
    const fresh = loadConfig(config.source !== null ? { configPath: config.source } : undefined);
    Object.assign(config, fresh);
    const newly = [...activeAnalyzers(config)].filter((n) => !before.has(n));
    if (newly.length > 0) {
      console.error(`[loctx config] analyzer(s) activated: ${newly.join(", ")} — backfilling`);
      void runtime
        .backfillAnalyzers(newly)
        .catch((err: unknown) =>
          console.error(`[loctx analyzers] backfill failed: ${errorMessage(err)}`),
        );
    }
  };

  const discoveredProjects = runtime.discovery.discoverProjects();
  // Project activation gate: indexer / watcher / reconciler only operate
  // on user-activated projects. Discovered-but-inactive projects appear
  // in the admin UI with an Activate affordance.
  const inventory = inventoryProjects(runtime.discovery, runtime.state);
  const activeProjects: Project[] = inventory.active.map((a) => a.project);
  // Sleeping projects (#593) stay opted in but get no watcher at boot.
  const awakeAtBoot: Project[] = inventory.active
    .filter((a) => a.lifecycle === "awake")
    .map((a) => a.project);

  healLastIndexedAt(runtime, inventory.active);

  if (discoveredProjects.length === 0) {
    console.error(
      "[loctx start] no projects found under configured workspace_roots; " +
        "the watcher and admin UI will run but stay empty until projects are added.",
    );
  } else if (activeProjects.length === 0) {
    console.error(
      `[loctx start] ${discoveredProjects.length} project(s) discovered, none activated. Visit the /projects page or run \`loctx activate <path>\` to opt one in.`,
    );
  } else if (activeProjects.length < discoveredProjects.length) {
    const inactive = discoveredProjects.length - activeProjects.length;
    console.error(
      `[loctx start] ${activeProjects.length} active, ${inactive} inactive — see /projects to activate more.`,
    );
  }

  if (options.enableWatch) warnIfNofileLow(awakeAtBoot.length);

  // Only build a registry when the watcher is actually running. The web
  // server uses `registry === undefined` to short-circuit pause/resume
  // with a clear 409 instead of a misleading 404.
  const watcherRegistry = options.enableWatch ? new WatcherRegistry() : undefined;

  // The daemon's one lifecycle service (#593). The watcher registry
  // reaches core only through this port; --no-watch gets the no-op one.
  const lifecycle = new ProjectLifecycle({
    state: runtime.state,
    vectors: runtime.vectors,
    reconciler: runtime.reconciler,
    identity: runtime.embeddings.identity,
    paths: config.paths,
    watchers:
      watcherRegistry !== undefined
        ? registryWatcherPort(watcherRegistry, runtime.indexer, {
            debounceMs: () => config.watcher.debounceMs,
            onActivity: (id) => runtime.activity.touch(id, "watch"),
          })
        : NO_WATCHERS,
    backfillAnalyzers: runtime.backfillAnalyzers,
    // #616: discovery's cached walk; an orphan gets no catch-up.
    isDiscovered: (id) => runtime.discovery.discoverProjects().some((p) => p.id === id),
    // #616: reclaim the freed space about a minute after the last one.
    onDataFreed: (what) => runtime.reclaim.request(what),
  });
  // Crash recovery runs before any watcher starts.
  await lifecycle.recover();
  // Wake-on-use: a scoped search or tool call on a sleeping project
  // starts a wake in the background.
  runtime.activity.onTouch((id, source) => lifecycle.noteUse(id, source));
  // The lifecycle scheduler (#595) reads `config.lifecycle` through the
  // thunk on every tick, so a hot-reloaded mode or threshold applies on
  // the next tick (R14).
  const lifecycleScheduler = new LifecycleScheduler({
    lifecycle,
    state: runtime.state,
    discovery: runtime.discovery,
    reconciler: runtime.reconciler,
    policy: () => config.lifecycle,
    paths: config.paths,
    backgroundGate: runtime.backgroundGate,
  });

  if (watcherRegistry !== undefined) {
    await startWatchers(runtime, awakeAtBoot, config, watcherRegistry);
  }

  // Bring HTTP up BEFORE scheduling boot reconciliation. Reconciliation
  // failures during the very first pass (#198) should not knock the
  // daemon over before the admin UI / `/api/doctor` can even surface
  // them. The reconciler still runs in the background once scheduled —
  // it doesn't block startup — but it now waits for HTTP to be live.
  const httpStop = options.enableWeb
    ? await startWeb(
        config,
        options,
        runtime,
        watcherRegistry,
        { lifecycle, lifecycleScheduler },
        reloadConfig,
      )
    : async () => {
        /* no-op */
      };
  // The project list is read when each pass starts (#593 R9): projects
  // activated, deactivated, slept or woken after boot are followed
  // without a restart.
  const reconciliationStop = startReconciliation(runtime, () => awakeOptedIn(runtime), config);
  const maintenanceStop = startMaintenance(runtime, config);
  const lifecycleStop = startLifecycle(lifecycleScheduler, config);

  // Catch-up backfill for analyzers that were enabled while the index was
  // already built (e.g. config edited then daemon restarted, or upgraded
  // into the new enabled-by-default analyzers over an existing index).
  // Non-blocking; the missing-enrichment query is cheap once caught up, so
  // this is a no-op on a fully-analyzed index. Newly-indexed files are
  // covered by the indexer hook, not here. Tagged background: the queue
  // holds these tasks while on battery with on_battery=defer (#590).
  void runtime
    .backfillAnalyzers(undefined, { background: true })
    .catch((err: unknown) =>
      console.error(`[loctx analyzers] startup backfill failed: ${errorMessage(err)}`),
    );

  const banner = [
    `[loctx start] runtime ready (${activeProjects.length} active of ${discoveredProjects.length} discovered, ${runtime.config.embedding.model})`,
    options.enableWeb
      ? `[loctx start] admin UI:    http://${config.daemon.hostname}:${config.daemon.port}/`
      : null,
    options.enableWeb
      ? `[loctx start] MCP endpoint: http://${config.daemon.hostname}:${config.daemon.port}/mcp`
      : null,
    watcherRegistry !== undefined
      ? `[loctx start] watcher running on ${watcherRegistry.list().filter((w) => w.state === "active").length} project(s)`
      : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
  console.error(banner);

  // Pragmatic shutdown (#203): drain in dependency order — first stop
  // *generating* work (reconciler timer + watcher subscriptions), then
  // *serving* it (HTTP), then close the storage handle. SIGKILL at the
  // end because onnxruntime-node's C++ destructors crash on the way out
  // (GH#33). The OS reclaims the port + watcher fds + ONNX session as
  // soon as we exit; the goal of the drain is to avoid leaving SQLite
  // mid-transaction or HTTP requests with a closed state handle.
  //
  // Each stage has a hard timeout so a stuck watcher (#157) or hung
  // HTTP request can't pin shutdown. The signal handler itself is
  // async-aware: SIGKILL only fires after the drain attempts settle.
  const shutdown = async (signal: string): Promise<void> => {
    console.error(`\n[loctx start] shutting down (${signal})`);

    // 1. Stop scheduling new reconciliation work. Pure sync — just a
    //    flag flip + clearTimeout.
    try {
      reconciliationStop();
    } catch (err) {
      console.error(`[loctx start] reconciliation stop threw: ${errorMessage(err)}`);
    }
    try {
      maintenanceStop();
      runtime.reclaim.stop(); // #616: a pending reclaim pass never starts now
    } catch (err) {
      console.error(`[loctx start] maintenance stop threw: ${errorMessage(err)}`);
    }
    try {
      lifecycleStop();
    } catch (err) {
      console.error(`[loctx start] lifecycle stop threw: ${errorMessage(err)}`);
    }

    // 2. Tear watcher subscriptions down so no new index events fire
    //    while HTTP is being drained. Every registered entry, including
    //    watchers attached after boot by activate or wake (#593 R13).
    //    Each stop() has its own internal 5s timeout (see
    //    WatcherService.stop), but we cap the *batch* too so a buggy
    //    iteration can't hold us forever.
    if (watcherRegistry !== undefined) {
      await raceShutdownStep("watcher stop", stopAllWatchers(watcherRegistry), 10_000);
    }

    // 3. Drain HTTP. The Hono node-server's close() waits for in-flight
    //    requests; bound it so a slow client can't hold the daemon.
    await raceShutdownStep("http stop", httpStop(), 5_000);

    // 4. Close storage last so any final write from the drains above
    //    is flushed cleanly. Sync, can't hang.
    try {
      runtime.state.close();
    } catch {
      // best effort
    }
    try {
      lock.release();
    } catch {
      // best effort
    }
    process.kill(process.pid, "SIGKILL");
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  // Block until the signal handler exits the process. (The dead
  // `void …` pins that used to follow were unreachable and unneeded —
  // every local is already referenced by the shutdown closure above;
  // removed per the 2026-08-06 audit "also noted" list.)
  await new Promise<void>(() => undefined);
}

// ---- periodic scheduling -----------------------------------------------

interface Rescheduler {
  /** Arm the next tick. No-op once stopped. */
  readonly schedule: (delayMs: number, task: () => void) => void;
  /** Flip the stopped flag and clear any pending tick. */
  readonly stop: () => void;
  readonly isStopped: () => boolean;
}

/**
 * Timer state shared by the daemon's periodic loops (reconciliation,
 * auto-compaction) — extracted per the 2026-08-06 audit ("also noted")
 * before a third periodic task lands. A setTimeout *chain* rather than
 * setInterval so a hot-reloaded interval applies on the very next
 * reschedule; each timer is unref'd so it never keeps the process
 * alive on its own.
 */
function makeRescheduler(): Rescheduler {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  return Object.freeze({
    schedule: (delayMs: number, task: () => void): void => {
      if (stopped) return;
      timer = setTimeout(task, delayMs);
      timer.unref();
    },
    stop: (): void => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    },
    isStopped: (): boolean => stopped,
  });
}

// ---- reconciliation ----------------------------------------------------

/**
 * Opted-in, awake, discovered projects (#593 R9): what a reconcile pass
 * walks. Same membership and order as `inventoryProjects(...).active`
 * filtered to awake, without its absorbed-marker walk. Discovery is
 * TTL-cached (#443), so a pass pays at most one filesystem walk.
 */
export function awakeOptedIn(runtime: Pick<Runtime, "discovery" | "state">): Project[] {
  const awake = new Set(
    runtime.state
      .listProjects()
      .filter((r) => r.active && r.lifecycle === "awake")
      .map((r) => r.id),
  );
  return runtime.discovery.discoverProjects().filter((p) => awake.has(p.id));
}

/**
 * The daemon's reconcile loop: a startup pass (when `run_on_start`), then
 * a periodic pass every `interval_seconds`. Exported for the loop's unit
 * tests; the daemon is its only caller.
 *
 * `projects` is called when each pass starts (#593 R9), so the loop
 * follows activation and lifecycle changes without a restart, and it
 * runs even when nothing is active at boot (R10). An empty list skips
 * the pass and reschedules.
 */
export function startReconciliation(
  runtime: Pick<Runtime, "reconciler" | "state" | "backgroundGate">,
  projects: () => ReadonlyArray<Project>,
  config: Pick<Config, "reconciliation">,
): () => void {
  const { runOnStart, intervalSeconds } = config.reconciliation;
  if (!runOnStart && intervalSeconds <= 0) return () => undefined;

  // Priority reorder, per pass: any project with a persisted
  // rebuild_pending_at marker (left behind by /api/rebuild or `loctx
  // rebuild` that didn't run to completion) goes to the front of the
  // queue. The reconciler's content-sha guard makes resumption cheap —
  // files already indexed are skipped, only the unfinished tail gets
  // embedded. Each project's marker clears when its reconcile succeeds
  // (Reconciler.reconcileProject), so later passes stop re-prioritising
  // it.
  // Set<ProjectId> by inference — no brand-stripping `as string`
  // (2026-08-06 audit "also noted"); Project.id is the same brand.
  const orderForPass = (list: ReadonlyArray<Project>): Project[] => {
    const pending = new Set(runtime.state.listProjectsWithRebuildPending().map((p) => p.id));
    if (pending.size === 0) return list.slice();
    const first = list.filter((p) => pending.has(p.id));
    if (first.length > 0) {
      console.error(
        `[loctx reconcile] resuming rebuild for: ${first.map((p) => p.name).join(", ")}`,
      );
    }
    return [...first, ...list.filter((p) => !pending.has(p.id))];
  };

  // Exponential backoff on repeated failures so we don't hammer LanceDB
  // (or whatever else is broken) every interval. Caps at 1h; resets to
  // the configured interval on the first success.
  // Read the interval live so a hot-reloaded `reconciliation.interval_seconds`
  // applies on the next reschedule (no restart). The on/off transition at
  // boot is still fixed by the early guard above.
  const baseMs = (): number => config.reconciliation.intervalSeconds * 1000;
  const MAX_BACKOFF_MS = 60 * 60 * 1000;
  let consecutiveFailures = 0;
  // Stat fast path (#585): periodic passes trust size + mtime and skip
  // unchanged files without reading them. A hashing ("verify") pass still
  // runs at startup and whenever the last one is older than
  // `reconciliation.verify_interval_hours` (read live for hot-reload;
  // 0 = hash on every pass).
  let lastVerifiedAt: number | null = null;
  const shouldTrustStat = (label: string): boolean => {
    const verifyMs = config.reconciliation.verifyIntervalHours * 60 * 60 * 1000;
    if (label !== "periodic" || verifyMs <= 0 || lastVerifiedAt === null) return false;
    return Date.now() - lastVerifiedAt < verifyMs;
  };
  const sched = makeRescheduler();

  const nextDelayMs = (): number => {
    if (consecutiveFailures === 0) return baseMs();
    return Math.min(baseMs() * 2 ** consecutiveFailures, MAX_BACKOFF_MS);
  };

  const scheduleNext = (): void => {
    if (sched.isStopped() || baseMs() <= 0) return;
    const delay = nextDelayMs();
    if (consecutiveFailures > 0) {
      const minutes = Math.round(delay / 60_000);
      console.error(
        `[loctx reconcile] backing off after ${consecutiveFailures} failure(s); next attempt in ~${minutes}m`,
      );
    }
    sched.schedule(delay, periodicTick);
  };

  // Battery gate (#590): a deferral re-checks every POWER_RECHECK_MS (or
  // sooner on a short interval) and touches neither the failure backoff
  // nor the verify clock. The startup pass is never gated.
  const periodicTick = (): void => {
    void runtime.backgroundGate.allow("periodic reconcile").then((ok) => {
      if (sched.isStopped() || baseMs() <= 0) return;
      if (ok) run("periodic");
      else sched.schedule(Math.min(POWER_RECHECK_MS, Math.max(baseMs(), 1_000)), periodicTick);
    });
  };

  const run = (label: "startup" | "periodic"): void => {
    // The list is computed when the pass starts (#593 R9). Nothing to
    // walk (no project active or awake yet): skip, touch neither the
    // backoff nor the verify clock, and look again next interval.
    const list = orderForPass(projects());
    if (list.length === 0) {
      scheduleNext();
      return;
    }
    // Short correlation ID per reconcile pass so an operator can match
    // an "entered" log to its "completed/failed" log when multiple
    // passes overlap with watcher events in the surrounding output
    // (#155). 6 random hex chars is plenty for human eyeballs.
    const traceId = Math.random().toString(16).slice(2, 8);
    const startedAt = Date.now();
    const trustStat = shouldTrustStat(label);
    console.error(
      `[loctx reconcile ${traceId}] ${label} starting (${list.length} project(s), ` +
        `${trustStat ? "stat fast path" : "content hash"})`,
    );
    runtime.reconciler
      .reconcileAll(list, { trustStat })
      .then((summaries) => {
        if (!trustStat) lastVerifiedAt = startedAt;
        // `rebuild_pending_at` clearing moved into `reconcileProject`
        // itself so each project's flag clears the moment that project
        // finishes — surviving a mid-batch daemon kill. Used to live
        // here. See Reconciler.reconcileProject.
        const tally = summaries.reduce(
          (acc, s) => ({
            pruned: acc.pruned + s.pruned,
            reindexed: acc.reindexed + s.reindexed,
          }),
          { pruned: 0, reindexed: 0 },
        );
        const elapsed = Math.round((Date.now() - startedAt) / 100) / 10;
        console.error(
          `[loctx reconcile ${traceId}] ${label} complete (${summaries.length} project(s), ` +
            `pruned=${tally.pruned}, reindexed=${tally.reindexed}, elapsed=${elapsed}s)`,
        );
        consecutiveFailures = 0;
      })
      .catch((err: unknown) => {
        consecutiveFailures += 1;
        console.error(`[loctx reconcile ${traceId}] ${label} failed: ${errorMessage(err)}`);
      })
      .finally(() => {
        // Schedule via setTimeout chain rather than setInterval so the
        // backoff updates take effect on the next tick rather than the
        // tick after.
        scheduleNext();
      });
  };

  if (runOnStart) {
    setImmediate(() => {
      if (!sched.isStopped()) run("startup");
    });
  } else if (intervalSeconds > 0) {
    scheduleNext();
  }

  return sched.stop;
}

// ---- maintenance (auto-compaction) -------------------------------------

/**
 * Periodically compact the vector store so a long-lived daemon doesn't
 * accumulate gigabytes of dead Lance version history (#index-size). The
 * store is append-only — every upsert/delete leaves an old fragment +
 * manifest behind that's never reclaimed otherwise.
 *
 * Mirrors the reconcile loop: a setTimeout chain (not setInterval) so a
 * hot-reloaded interval applies on the next reschedule, and the timer is
 * unref'd so it never keeps the process alive on its own.
 *
 *   - Disabled when `maintenance.compact_interval_hours` is 0.
 *   - First pass runs a few minutes after boot (capped to the interval) so
 *     an *upgraded* instance reclaims its existing bloat shortly after the
 *     restart, without a hot reindex fighting it.
 *   - Skipped (and retried shortly) while a reconcile is in flight — both
 *     contend for the LanceDB writer lock, and compaction during an active
 *     index pass would just be undone by the next write.
 */
function startMaintenance(runtime: Runtime, config: Config): () => void {
  const intervalMs = (): number => config.maintenance.compactIntervalHours * 60 * 60 * 1000;
  if (intervalMs() <= 0) return () => undefined;

  // Lead with a short delay after boot so upgrades auto-reclaim, but never
  // wait longer than the configured interval (relevant only for very short
  // test intervals).
  const INITIAL_DELAY_MS = Math.min(5 * 60 * 1000, intervalMs());
  // When a reconcile is in flight at compaction time, back off this long
  // and re-check rather than skipping a whole interval.
  const BUSY_RETRY_MS = 5 * 60 * 1000;

  const sched = makeRescheduler();
  const schedule = (delay: number): void => sched.schedule(delay, () => void run());

  const run = async (): Promise<void> => {
    if (sched.isStopped()) return;
    // A reclaim pass after an archive or purge (#616) may be running.
    if (runtime.reconciler.status().running || runtime.maintenanceStatus().running) {
      console.error(
        `[loctx compact] reconcile or compaction in flight; deferring compaction ~${Math.round(BUSY_RETRY_MS / 60_000)}m`,
      );
      schedule(BUSY_RETRY_MS);
      return;
    }
    // Battery gate (#590). Admin / API compaction calls compactVectors()
    // directly and is never deferred.
    if (!(await runtime.backgroundGate.allow("auto-compaction"))) {
      schedule(POWER_RECHECK_MS);
      return;
    }
    const startedAt = Date.now();
    console.error("[loctx compact] starting (merge fragments + prune version history)");
    try {
      const { beforeBytes, afterBytes } = await runtime.compactVectors();
      const mb = (n: number): string => (n / 1e6).toFixed(0);
      const elapsed = Math.round((Date.now() - startedAt) / 100) / 10;
      console.error(
        `[loctx compact] complete (${mb(beforeBytes)}MB → ${mb(afterBytes)}MB, ` +
          `freed ${mb(Math.max(0, beforeBytes - afterBytes))}MB, elapsed ${elapsed}s)`,
      );
    } catch (err) {
      console.error(`[loctx compact] failed: ${errorMessage(err)}`);
    } finally {
      // Reschedule on the live interval so a hot-reloaded value takes
      // effect; bail if it was turned off (0) while we ran.
      if (!sched.isStopped() && intervalMs() > 0) schedule(intervalMs());
    }
  };

  console.error(
    `[loctx compact] auto-compaction every ${config.maintenance.compactIntervalHours}h ` +
      `(first pass in ~${Math.round(INITIAL_DELAY_MS / 60_000)}m)`,
  );
  schedule(INITIAL_DELAY_MS);

  return sched.stop;
}

// ---- lifecycle scheduler (#595) -----------------------------------------

const LIFECYCLE_TICK_MS = 60 * 60 * 1000;
const LIFECYCLE_FIRST_TICK_MS = 2 * 60 * 1000;
const LIFECYCLE_BUSY_RETRY_MS = 5 * 60 * 1000;

/**
 * `LOCTX_LIFECYCLE_TICK_MS` (positive integer) replaces both the first-
 * tick delay and the interval; integration and e2e tests use it. Read
 * once when the loop starts. Anything else is ignored.
 */
export function lifecycleTickOverride(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env["LOCTX_LIFECYCLE_TICK_MS"];
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return null;
  return Number(raw);
}

/**
 * The daemon's lifecycle loop: first tick two minutes after boot, then
 * hourly. Always armed, even in `off`, so switching `off → auto` by hot
 * reload applies on the next tick (R14); an `off` tick costs one config
 * read. A tick deferred by a running reconcile retries in 5 minutes
 * (R13), one deferred by the battery gate re-checks with the other
 * periodic loops (#590). Exported for the loop's tests.
 */
export function startLifecycle(
  scheduler: Pick<LifecycleScheduler, "tick">,
  config: Pick<Config, "lifecycle">,
): () => void {
  const override = lifecycleTickOverride();
  const tickMs = override ?? LIFECYCLE_TICK_MS;
  const firstTickMs = override ?? LIFECYCLE_FIRST_TICK_MS;
  const sched = makeRescheduler();
  const run = async (): Promise<void> => {
    if (sched.isStopped()) return;
    let next = tickMs;
    try {
      if (config.lifecycle.mode !== "off") {
        const report = await scheduler.tick();
        if (report.deferral === "reconcile") next = LIFECYCLE_BUSY_RETRY_MS;
        else if (report.deferral === "battery") next = POWER_RECHECK_MS;
      }
    } catch (err) {
      console.error(`[loctx lifecycle] tick failed: ${errorMessage(err)}`);
    } finally {
      sched.schedule(Math.min(next, tickMs), () => void run());
    }
  };
  sched.schedule(firstTickMs, () => void run());
  return sched.stop;
}

// ---- preflight ---------------------------------------------------------

/**
 * The project-level `.loctx.yaml` layer was removed; values now live in
 * the global YAML editable from the admin UI. If we find a stray
 * `.loctx.yaml` walking up from cwd, surface it so the user knows their
 * old settings are being ignored.
 */
function warnOnLegacyProjectConfig(): void {
  const legacy = findLegacyProjectConfig(process.cwd());
  if (legacy === null) return;
  const leaves = summarizeLegacyProjectConfig(legacy);
  console.error(`[loctx start] WARNING: ${legacy} is no longer loaded.`);
  if (leaves.length > 0) {
    console.error(`[loctx start]          ignored settings: ${leaves.join(", ")}`);
    console.error(
      `[loctx start]          set these in the global config via the admin UI's /config page, or delete ${legacy} if you no longer need them.`,
    );
  } else {
    console.error(
      `[loctx start]          the file is empty or trivial; safe to delete (\`rm ${legacy}\`).`,
    );
  }
}

/** The multi-line ulimit bump hint with the `[loctx start]` log prefix on every line. */
function prefixedNofileHint(): string {
  return nofileBumpHint()
    .split("\n")
    .map((l) => `[loctx start] ${l}`)
    .join("\n");
}

function warnIfNofileLow(projectCount: number): void {
  const status = checkNofile();
  if (status === null || status.ok) return;
  console.error(
    `[loctx start] WARNING: open-files limit is ${status.current} (recommended >= ${status.recommended}).`,
  );
  console.error(
    `[loctx start] the file watcher holds open-file handles per watched project; with ${projectCount} project(s) the current limit is likely to be exhausted.`,
  );
  console.error(prefixedNofileHint());
}

// ---- watchers ----------------------------------------------------------

/** Exported for the #592 watcher-activity test; the daemon is its only caller. */
export async function startWatchers(
  runtime: Pick<Runtime, "indexer" | "activity">,
  projects: ReadonlyArray<Project>,
  config: Config,
  registry: WatcherRegistry,
): Promise<WatcherService[]> {
  // Per-project try/catch so one failure (typically EMFILE on a workspace
  // larger than the kernel's inode budget) doesn't take down the whole
  // daemon. Failed projects show up in the registry with `state: failed`
  // (attachProjectWatcher registers them) and surface in /watchers +
  // doctor; the remaining projects keep their live updates. See #200.
  const settled = await Promise.all(
    projects.map(async (project) => {
      try {
        return await attachProjectWatcher(project, runtime.indexer, registry, {
          debounceMs: config.watcher.debounceMs,
          onActivity: (id) => runtime.activity.touch(id, "watch"),
        });
      } catch (err) {
        const message = errorMessage(err);
        console.error(`[loctx start] watcher failed for ${project.name}: ${message}`);
        if (looksLikeFdExhaustion(message)) {
          console.error(prefixedNofileHint());
        }
        return null;
      }
    }),
  );
  return settled.filter((w): w is WatcherService => w !== null);
}

/** Stop and unregister every registered watcher, boot-time or not (#593 R13). */
export async function stopAllWatchers(registry: WatcherRegistry): Promise<void> {
  await Promise.all(
    registry.list().map((e) => detachProjectWatcher(e.projectId, registry).catch(() => undefined)),
  );
}

// ---- web ---------------------------------------------------------------

async function startWeb(
  config: Config,
  options: StartOptions,
  runtime: Runtime,
  watcherRegistry: WatcherRegistry | undefined,
  lifecycles: {
    readonly lifecycle: ProjectLifecycle;
    readonly lifecycleScheduler: LifecycleScheduler;
  },
  onConfigWrite: () => void,
): Promise<() => Promise<void>> {
  const webDir = options.webDir ?? resolveWebDir();
  const staticDir = resolve(webDir, "dist", "client");
  const { port, hostname } = config.daemon;

  // Lazy: pulls in hono + the SPA bundle path. Not needed when --no-web.
  // Runtime-only import — keeping the types local avoids a compile-time
  // dep on @loctx/web (workspace builds in alphabetical order: cli before
  // web, so its `dist/` may not exist when tsc resolves cli).
  const serverModule = "@loctx/web/server";
  type WebServerModule = {
    createWebApp(opts: {
      readonly config: Config;
      readonly runtime?: Runtime;
      readonly watcherRegistry?: WatcherRegistry;
      readonly lifecycle?: ProjectLifecycle;
      readonly lifecycleScheduler?: LifecycleScheduler;
      readonly staticDir?: string;
      readonly onConfigWrite?: () => void | Promise<void>;
    }): { fetch: (req: Request) => Promise<Response> };
  };
  type HonoNodeServerModule = {
    serve(opts: { fetch: (req: Request) => Promise<Response>; port?: number; hostname?: string }): {
      close(cb: (err?: Error) => void): void;
    };
  };
  const { createWebApp } = (await import(serverModule)) as WebServerModule;
  const { serve } = (await import("@hono/node-server")) as HonoNodeServerModule;

  const app = createWebApp({
    config,
    runtime,
    staticDir,
    onConfigWrite,
    lifecycle: lifecycles.lifecycle,
    lifecycleScheduler: lifecycles.lifecycleScheduler,
    ...(watcherRegistry !== undefined ? { watcherRegistry } : {}),
  });
  const handle = app.fetch;

  // Dual-stack loopback bind. `hostname: localhost` resolves to a single
  // address (on macOS, usually `::1`), which means browsers configured
  // to prefer IPv4 silently fail with no fallback. Listen on both
  // `127.0.0.1` and `::1` whenever the user's intent is loopback —
  // matches what they expect from "localhost" without exposing the
  // daemon on other interfaces. Custom hostnames bind unchanged.
  const servers = startListeners({ serve, handle, port, hostname });

  return async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolveClose, reject) => {
            server.close((err) => (err ? reject(err) : resolveClose()));
          }),
      ),
    );
  };
}

function startListeners(args: {
  readonly serve: (opts: {
    fetch: (req: Request) => Promise<Response>;
    port?: number;
    hostname?: string;
  }) => { close(cb: (err?: Error) => void): void };
  readonly handle: (req: Request) => Promise<Response>;
  readonly port: number;
  readonly hostname: string;
}): Array<{ close(cb: (err?: Error) => void): void }> {
  const { serve, handle, port, hostname } = args;
  const targets = hostname === "localhost" ? ["127.0.0.1", "::1"] : [hostname];
  return targets.map((h) => serve({ fetch: handle, port, hostname: h }));
}

// ---- helpers -----------------------------------------------------------

function resolveWebDir(): string {
  // Resolve @loctx/web's package root from wherever it's installed, via its
  // exported `./server` entry. Works both in the workspace (pnpm symlinks
  // @loctx/web → apps/web) and in a published/bundled install (it lives in
  // node_modules/@loctx/web) — the old hardcoded `../../web` only held for
  // the former. Falls back to the relative path if resolution fails.
  try {
    const require = createRequire(import.meta.url);
    const serverEntry = require.resolve("@loctx/web/server");
    const marker = `${sep}dist${sep}`;
    const distIdx = serverEntry.lastIndexOf(marker);
    if (distIdx !== -1) return serverEntry.slice(0, distIdx);
  } catch {
    // fall through to the workspace-relative path
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, ROOT_RELATIVE_WEB_DIR);
}

/**
 * Bound a single shutdown step so a stuck subsystem (hung watcher
 * unsubscribe, slow HTTP request) can't pin the daemon's drain.
 * Logs the outcome but never rejects — the caller has nowhere
 * meaningful to surface a shutdown failure.
 */
async function raceShutdownStep(
  label: string,
  work: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
  });
  try {
    const winner = await Promise.race([work.then(() => "ok" as const), timeout]);
    if (winner === "timeout") {
      console.error(`[loctx start] ${label} hung past ${timeoutMs}ms; abandoning`);
    }
  } catch (err) {
    console.error(`[loctx start] ${label} threw: ${errorMessage(err)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Backfill projects.last_indexed_at from the newest file row when the project stamp is null (#275).
function healLastIndexedAt(
  runtime: Runtime,
  activeProjects: ReadonlyArray<{
    readonly project: Project;
    readonly lastIndexedAt: string | null;
  }>,
): void {
  let healed = 0;
  for (const entry of activeProjects) {
    if (entry.lastIndexedAt !== null) continue;
    const files = runtime.state.listFiles(entry.project.id);
    if (files.length === 0) continue;
    let newest: string | null = null;
    for (const f of files) {
      if (f.indexedAt !== null && (newest === null || f.indexedAt > newest)) {
        newest = f.indexedAt;
      }
    }
    if (newest !== null) {
      runtime.state.markProjectIndexed(entry.project.id, new Date(newest));
      healed += 1;
    }
  }
  if (healed > 0) {
    console.error(`[loctx start] restored missing index timestamps for ${healed} project(s).`);
  }
}

async function acquireOrReplaceLock(config: Config, options: StartOptions): Promise<DaemonLock> {
  const info = {
    pid: process.pid,
    port: config.daemon.port,
    hostname: config.daemon.hostname,
    startedAt: new Date().toISOString(),
    version: DAEMON_VERSION,
  };

  // Diagnose what we're walking into before acquiring. `acquireDaemonLock`
  // reclaims stale lockfiles silently, which is the right behavior but
  // hides a useful signal: when a previous daemon crashed or was
  // SIGKILL'd, users hit "I restarted and nothing happened" mysteries.
  // Surfacing the reclaim as a visible log line on stderr makes that
  // class of incident self-diagnosing.
  const status = inspectDaemonLockfile(config.paths.dataDir);
  if (status.kind === "stale") {
    console.error(
      `[loctx start] reclaiming stale lockfile (PID ${status.info.pid} from ${status.info.startedAt} is no longer running)`,
    );
  } else if (status.kind === "corrupt") {
    console.error(
      "[loctx start] previous lockfile was corrupt; replacing it. (Possible cause: filesystem crash mid-write.)",
    );
  }

  try {
    return acquireDaemonLock(config.paths.dataDir, info);
  } catch (err) {
    if (!(err instanceof DaemonLockHeldError) || !options.replace) throw err;

    console.error(
      `[loctx start] terminating existing daemon (PID ${err.holder.pid}) before starting...`,
    );
    await stopActiveDaemon(config.paths.dataDir);
    return acquireDaemonLock(config.paths.dataDir, info);
  }
}
