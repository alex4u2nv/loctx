/**
 * API mount point. Every endpoint is JSON-in / JSON-out except SSE on
 * /api/events and the long-running ops endpoints (/api/index,
 * /api/models/download) which stream NDJSON-style OpEvent lines.
 */

import type {
  Config,
  LifecycleScheduler,
  ProjectLifecycle,
  Runtime,
  WatcherRegistry,
} from "@loctx/core";
import type { Hono } from "hono";
import { createRebuildTracker } from "../lib/rebuild-tracker.js";
import { mountAgentSetup } from "./agent-setup.js";
import { mountConfig } from "./config.js";
import { mountDefinitions } from "./definitions.js";
import { mountDoctor } from "./doctor.js";
import { mountDuplicates } from "./duplicates.js";
import { mountEvents } from "./events.js";
import { mountFindLiteral } from "./find-literal.js";
import { mountFindUsages } from "./find-usages.js";
import { mountHealth } from "./health.js";
import { mountLogs } from "./logs.js";
import { mountMcpTools } from "./mcp-tools.js";
import { mountModels } from "./models.js";
import { mountOps } from "./ops.js";
import { mountProjectLifecycle } from "./project-lifecycle.js";
import { mountProjects } from "./projects.js";
import { mountQuality } from "./quality.js";
import { mountSearch } from "./search.js";
import { mountStatus } from "./status.js";
import { mountTools } from "./tools.js";
import { mountWatchers } from "./watchers.js";

export function mountApi(
  app: Hono,
  config: Config,
  getRuntime: () => Promise<Runtime>,
  watcherRegistry?: WatcherRegistry,
  onConfigWrite?: () => void | Promise<void>,
  /** The daemon's lifecycle service and scheduler (#593, #595); absent in bare harnesses. */
  lifecycles: {
    readonly lifecycle?: ProjectLifecycle;
    readonly scheduler?: LifecycleScheduler;
  } = {},
): void {
  const { lifecycle, scheduler } = lifecycles;
  // Shared between /api/rebuild (writes) and /api/projects (reads). One
  // tracker per daemon process so all UIs hitting the same daemon see
  // the same rebuild progress.
  const rebuildTracker = createRebuildTracker();
  mountStatus(app, config, getRuntime, lifecycle, scheduler);
  mountProjects(app, config, watcherRegistry, getRuntime, rebuildTracker, lifecycle, scheduler);
  mountProjectLifecycle(app, config, getRuntime, lifecycle, scheduler);
  mountSearch(app, config, getRuntime);
  mountEvents(app);
  mountDoctor(app, config, watcherRegistry);
  mountConfig(app, config, onConfigWrite);
  mountTools(app, config, getRuntime, onConfigWrite);
  mountModels(app, config);
  mountFindUsages(app, config, getRuntime);
  mountFindLiteral(app, config, getRuntime);
  mountOps(app, config, getRuntime, rebuildTracker, lifecycle);
  mountWatchers(app, watcherRegistry);
  mountMcpTools(app, config);
  mountLogs(app, config, getRuntime);
  mountAgentSetup(app, config, getRuntime);
  mountDefinitions(app, config, getRuntime);
  mountQuality(app, getRuntime);
  mountHealth(app, getRuntime);
  mountDuplicates(app, getRuntime);
}
