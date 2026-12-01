/**
 * Forward wake-on-use from a local stdio runtime to the daemon (#596 R13).
 *
 * The stdio server normally bridges every call to the daemon (#589), so
 * the touch happens inside the daemon and its `ProjectLifecycle.noteUse`
 * wakes the project there. Only when this process serves from its own
 * runtime (no daemon at startup, `LOCTX_MCP_BRIDGE=0`, or a daemon that
 * stopped answering) does a scoped call touch *this* process's tracker,
 * which has no lifecycle service. This listener asks a running daemon,
 * if any, to wake or restore the project instead.
 *
 * It never fails or slows the tool call: one SQLite read, then a
 * fire-and-forget POST whose every error (no daemon, HTTP error,
 * timeout) is swallowed to a debug line. At most one POST per project
 * per `dedupeMs`.
 */

import {
  type ActivitySource,
  type DaemonClient,
  daemonClient,
  type ProjectId,
  type Runtime,
  safeLog,
} from "@loctx/core";

export const WAKE_FORWARD_DEDUPE_MS = 60_000;

export function createDaemonWakeForwarder(
  runtime: Pick<Runtime, "state" | "config">,
  opts: {
    readonly dedupeMs?: number;
    readonly client?: () => DaemonClient;
    readonly clock?: () => number;
  } = {},
): (projectId: ProjectId, source: ActivitySource) => void {
  const dedupeMs = opts.dedupeMs ?? WAKE_FORWARD_DEDUPE_MS;
  const client = opts.client ?? (() => daemonClient(runtime.config.paths.dataDir));
  const clock = opts.clock ?? Date.now;
  const lastSent = new Map<ProjectId, number>();
  const debug = (message: string): void => safeLog("debug", `[loctx-mcp] wake forward: ${message}`);

  return (projectId, source) => {
    if (source === "watch") return;
    try {
      const rec = runtime.state.getProjectRecord(projectId);
      if (rec === null || !rec.active || rec.lifecycleOp !== null) return;
      if (rec.lifecycle !== "sleeping" && rec.lifecycle !== "archived") return;
      const now = clock();
      const last = lastSent.get(projectId);
      if (last !== undefined && now - last < dedupeMs) return;
      lastSent.set(projectId, now);
      // daemonClient() throws NoDaemonError synchronously without a lock.
      void client()
        .post("/api/projects/wake", { path: rec.root })
        .catch((err: unknown) => debug(err instanceof Error ? err.message : String(err)));
    } catch (err) {
      debug(err instanceof Error ? err.message : String(err));
    }
  };
}

/**
 * Wrap the stdio server's local-runtime builder so every local runtime
 * forwards wakes. Only `ToolBackend`'s local path calls the builder; a
 * bridged call never builds a runtime, so it never forwards (the
 * daemon's own tracker wakes the project there).
 */
export function withWakeForwarder(
  build: () => Promise<Runtime>,
  forwarder: (runtime: Runtime) => (projectId: ProjectId, source: ActivitySource) => void = (rt) =>
    createDaemonWakeForwarder(rt),
): () => Promise<Runtime> {
  return async () => {
    const runtime = await build();
    runtime.activity.onTouch(forwarder(runtime));
    return runtime;
  };
}
