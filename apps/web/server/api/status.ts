import {
  type Config,
  type LifecycleScheduler,
  type ProjectLifecycle,
  type Runtime,
  readActiveDaemon,
  summarizeUsage,
  WorkspaceDiscovery,
} from "@loctx/core";
import type { Hono } from "hono";
import type { StatusPayload, ValueMetrics } from "../../shared/contracts.js";
import { indexSizeBytes } from "../lib/index-size.js";
import { lifecycleSummary, liveSuggestionCount } from "../lib/lifecycle-views.js";

const ZERO_VALUE: ValueMetrics = {
  queries: 0,
  tokensSaved: 0,
  baselineTokens: 0,
  reductionPct: 0,
  filesReadAvoided: 0,
  zeroHitQueries: 0,
  zeroHitPct: 0,
  avgLatencyMs: 0,
};

export function mountStatus(
  app: Hono,
  config: Config,
  getRuntime: () => Promise<Runtime>,
  lifecycle?: ProjectLifecycle,
  scheduler?: LifecycleScheduler,
): void {
  // One discovery instance for the server's lifetime instead of one per
  // request (#455) — /api/status is polled every 3-8s by the admin UI.
  const discovery = new WorkspaceDiscovery(config.workspaceRoots);

  app.get("/api/status", async (c) => {
    const projects = discovery.discoverProjects();
    const daemon = readActiveDaemon(config.paths.dataDir);
    // Best-effort runtime lookup — if the runtime hasn't built yet
    // (very early in boot, model still downloading), expose what we can
    // from config and mark the embedding as not-ready. Status itself
    // must keep working so the admin UI can render.
    let embeddingReady = false;
    let embeddingLoaded = false;
    let reconciliation = {
      running: false,
      startedAt: null as string | null,
      currentProjectName: null as string | null,
      completed: 0,
      total: 0,
      currentProjectIndexed: null as number | null,
      currentProjectTotal: null as number | null,
    };
    let analyzers = {
      depth: 0,
      running: 0,
      completed: 0,
      failures: 0,
      deferred: 0,
      lastRunAt: null as string | null,
    };
    let maintenance = {
      running: false,
      startedAt: null as string | null,
      lastRunAt: null as string | null,
      lastFreedBytes: null as number | null,
      reclaimDueAt: null as string | null,
    };
    let value: ValueMetrics = ZERO_VALUE;
    let lifecycleStatus: StatusPayload["lifecycle"] = null;
    try {
      const rt = await getRuntime();
      embeddingReady = true;
      // Providers without isLoaded hold nothing to unload (fake).
      embeddingLoaded = rt.embeddings.isLoaded?.() ?? true;
      reconciliation = rt.reconciler.status();
      analyzers = rt.enrichments.status();
      maintenance = rt.maintenanceStatus();
      value = summarizeUsage(rt.state.readUsageStats()).workspace;
      if (lifecycle !== undefined) {
        const plan = scheduler?.lastPlan() ?? null;
        const inflight = new Set(lifecycle.inflight().map((i) => i.projectId as string));
        lifecycleStatus = {
          ...lifecycleSummary(config, plan),
          suggestions: liveSuggestionCount(plan, rt.state.listProjects(), inflight),
        };
      }
    } catch {
      // Leave defaults; daemon is still booting or build failed.
    }
    const payload: StatusPayload = {
      daemon:
        daemon !== null
          ? {
              running: true,
              pid: daemon.pid,
              hostname: daemon.hostname ?? null,
              port: daemon.port ?? null,
              startedAt: daemon.startedAt,
              version: daemon.version,
            }
          : { running: false, pidLockPath: `${config.paths.dataDir}/loctx.pid` },
      runtime: {
        configGlobal: config.source,
        dataDir: config.paths.dataDir,
        vectorDir: config.paths.vectorDir,
        stateDb: config.paths.stateDb,
        indexSizeBytes: indexSizeBytes(config),
        embeddingProvider: config.embedding.provider,
        embeddingModel: config.embedding.model,
        embeddingReady,
        embeddingLoaded,
        retrievalMode: config.retrieval.mode,
        watcherDebounceMs: config.watcher.debounceMs,
        reconciliationIntervalSeconds: config.reconciliation.intervalSeconds,
        reconciliationRunOnStart: config.reconciliation.runOnStart,
        compactIntervalHours: config.maintenance.compactIntervalHours,
      },
      reconciliation,
      analyzers,
      maintenance,
      projects: projects.map((p) => ({ id: p.id, name: p.name, root: p.root })),
      value,
      lifecycle: lifecycleStatus,
    };
    return c.json(payload);
  });
}
