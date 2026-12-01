/**
 * Shared watcher attach / detach (#593).
 *
 * Three callers start and register a project watcher the same way: the
 * daemon's boot loop (`startWatchers`), the web `/api/projects/activate`
 * route, and `ProjectLifecycle.wake` through {@link registryWatcherPort}.
 * One helper keeps the registry entry shape, the log lines, the
 * activity touch and the failure bookkeeping identical across them.
 */

import type { ProjectIndexer } from "../indexing/indexer.js";
import type { WatcherPort } from "../lifecycle/types.js";
import type { Project, ProjectId } from "../models.js";
import type { WatcherRegistry } from "./registry.js";
import { WatcherService } from "./service.js";

export interface AttachOptions {
  readonly debounceMs: number;
  /** Called on every accepted file event (the #592 touch, source `"watch"`). */
  readonly onActivity?: (projectId: ProjectId) => void;
  readonly log?: (line: string) => void;
}

const stderrLog = (line: string): void => {
  console.error(line);
};

/**
 * Concurrent attaches for one project share one start, so two callers
 * racing (a wake and an activate) never register two watchers.
 */
const pendingAttach = new WeakMap<WatcherRegistry, Map<ProjectId, Promise<WatcherService>>>();

/**
 * Start a watcher for `project` and register it. Idempotent for a live
 * (active or paused) entry; replaces a failed one. When `start()` throws,
 * registers a `failed` entry (so the UI and doctor have something to
 * show) and rethrows.
 */
export function attachProjectWatcher(
  project: Project,
  indexer: ProjectIndexer,
  registry: WatcherRegistry,
  opts: AttachOptions,
): Promise<WatcherService> {
  const existing = registry.get(project.id);
  if (existing !== null && existing.state !== "failed") return Promise.resolve(existing.watcher);
  const byProject = pendingAttach.get(registry) ?? new Map<ProjectId, Promise<WatcherService>>();
  pendingAttach.set(registry, byProject);
  const pending = byProject.get(project.id);
  if (pending !== undefined) return pending;
  const started = startAndRegister(project, indexer, registry, opts).finally(() => {
    byProject.delete(project.id);
  });
  byProject.set(project.id, started);
  return started;
}

async function startAndRegister(
  project: Project,
  indexer: ProjectIndexer,
  registry: WatcherRegistry,
  opts: AttachOptions,
): Promise<WatcherService> {
  const log = opts.log ?? stderrLog;
  const failed = registry.get(project.id);
  if (failed !== null) {
    await failed.watcher.stop().catch(() => undefined);
    registry.unregister(project.id);
  }
  const w = new WatcherService(project, indexer, {
    debounceMs: opts.debounceMs,
    onEvent: (event, relPath) => {
      log(`[loctx watch] ${event}\t${project.name}/${relPath}`);
      // An accepted file event is use of the project (#592).
      opts.onActivity?.(project.id);
    },
    onError: (event, relPath, err) => {
      log(`[watcher] ${event} ${relPath}: ${err.message}`);
      registry.markFailed(project.id, err.message);
    },
  });
  const base = {
    projectId: project.id,
    projectName: project.name,
    projectRoot: project.root,
    watcher: w,
  };
  try {
    await w.start();
  } catch (err) {
    // Release whatever subscription did open before the failure.
    await w.stop().catch(() => undefined);
    registry.register({
      ...base,
      startedAt: new Date().toISOString(),
      state: "failed",
      failureReason: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  registry.register({ ...base, startedAt: new Date().toISOString() });
  return w;
}

/** Stop and unregister a project's watcher; a no-op when none is registered. */
export async function detachProjectWatcher(
  projectId: ProjectId,
  registry: WatcherRegistry,
): Promise<void> {
  const entry = registry.get(projectId);
  if (entry === null) return;
  await entry.watcher.stop();
  registry.unregister(projectId);
}

/** The daemon's {@link WatcherPort}: attach and detach against its registry. */
export function registryWatcherPort(
  registry: WatcherRegistry,
  indexer: ProjectIndexer,
  opts: {
    /** Read on every attach so a hot-reloaded debounce applies. */
    readonly debounceMs: () => number;
    readonly onActivity?: (projectId: ProjectId) => void;
    readonly log?: (line: string) => void;
  },
): WatcherPort {
  return Object.freeze({
    attach: async (project: Project): Promise<void> => {
      await attachProjectWatcher(project, indexer, registry, {
        debounceMs: opts.debounceMs(),
        ...(opts.onActivity !== undefined ? { onActivity: opts.onActivity } : {}),
        ...(opts.log !== undefined ? { log: opts.log } : {}),
      });
    },
    detach: (projectId: ProjectId): Promise<void> => detachProjectWatcher(projectId, registry),
  });
}
