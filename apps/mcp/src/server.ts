#!/usr/bin/env node
/**
 * MCP stdio binary.
 *
 * Coding agents (Claude Code, Codex, Cursor) spawn this as a child process
 * and talk JSON-RPC over stdio. The shared tool registry lives in
 * `./registry.ts`; this file just builds the runtime, attaches the
 * registry to a Server, and pumps stdio.
 *
 * Logging goes to stderr — stdout is reserved for the JSON-RPC stream.
 */

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { buildRuntime, loadConfig, readPackageVersion } from "@loctx/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ToolBackend } from "./backend.js";
import { ProcessFaultTracker } from "./process-faults.js";
import { withWakeForwarder } from "./wake-forwarder.js";

export type {
  RefreshInput,
  RefreshOutput,
  SearchInput,
  StatusInput,
  StatusOutput,
} from "./registry.js";
export {
  ADMIN_TOOL_DEFINITION,
  registerTools,
  TOOL_DEFINITIONS,
  ToolError,
  tools,
} from "./registry.js";

// Real package version (#451) — one source of truth in package.json.
const SERVER_INFO = {
  name: "loctx",
  version: readPackageVersion(new URL("../package.json", import.meta.url)),
};

/**
 * True when this module is the process entry point (launched directly),
 * false when it's imported (e.g. the web server pulls in `registerTools`).
 *
 * `import.meta.url` is the module's *realpath*, but `argv1` is whatever path
 * invoked the process — and package managers install this binary as a
 * symlink (Homebrew: /opt/homebrew/bin/loctx-mcp -> …/@loctx/mcp/dist/
 * server.js). Comparing against the raw symlink path mismatches, so `main()`
 * never runs and the MCP client sees the server "fail" with no output.
 * Resolve `argv1` through realpath (and `pathToFileURL`, which also handles
 * spaces / URL-encoding) so the two URLs agree regardless of symlinks.
 */
export function isProcessEntry(importMetaUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined) return false;
  return importMetaUrl === pathToFileURL(realpathSync(argv1)).href;
}

async function main(): Promise<void> {
  // A long-lived stdio server must outlive transient failures. The MCP
  // process may build its own runtime (watcher, reconciler, analyzer queue)
  // when no daemon is reachable,
  // so a stray rejection from a background task — or cross-process DB /
  // LanceDB contention while the daemon writes — would otherwise crash the
  // process and surface to the agent as "session expired" with no
  // recovery. Log and keep serving; each tool call still reports its own
  // errors via the dispatch try/catch in registry.ts. (Restarting the
  // daemon is the canonical trigger: #mcp-session-resilience.)
  // Track swallowed faults so they're observable instead of invisible
  // (#452): dedupe/rate-limit the stderr spam, and surface a running
  // count via workspace_status.processFaults so a client can tell a
  // healthy quiet server from one limping through a fault loop.
  const faults = new ProcessFaultTracker();
  process.on("unhandledRejection", (reason) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    if (faults.record("unhandledRejection", detail)) {
      console.error(`[loctx-mcp] unhandledRejection (ignored): ${detail}`);
    }
  });
  process.on("uncaughtException", (err) => {
    const detail = err.stack ?? err.message;
    if (faults.record("uncaughtException", detail)) {
      console.error(`[loctx-mcp] uncaughtException (ignored): ${detail}`);
    }
  });

  const config = loadConfig();
  const backend = new ToolBackend({
    config,
    // Local fallback only (#596 R13): a bridged call runs in the daemon,
    // whose own activity tracker wakes the project, so the forwarder is
    // installed on the local runtime and never fires for bridged calls.
    buildLocal: withWakeForwarder(() => buildRuntime(config)),
    faults: () => faults.snapshot(),
    bridgeEnabled: process.env["LOCTX_MCP_BRIDGE"] !== "0",
    clientInfo: { name: "loctx-mcp-bridge", version: SERVER_INFO.version },
  });
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => backend.listTools());
  server.setRequestHandler(CallToolRequestSchema, (req) =>
    backend.callTool(req.params.name, req.params.arguments),
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Log to stderr — stdout is the JSON-RPC channel.
  console.error(`[loctx-mcp] connected (workspace_roots: ${config.workspaceRoots.join(", ")})`);

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    console.error(`[loctx-mcp] received ${signal}, shutting down...`);
    try {
      await server.close();
    } catch (err) {
      console.error(`[loctx-mcp] server.close error: ${(err as Error).message}`);
    }
    await backend.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

if (isProcessEntry(import.meta.url, process.argv[1])) {
  await main();
}
