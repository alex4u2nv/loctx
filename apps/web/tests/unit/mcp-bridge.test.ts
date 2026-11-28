/**
 * Stdio bridge against a real daemon web app (#589).
 *
 * Builds a real Runtime (fake embedding provider, temp data dir), serves
 * `createWebApp` on an ephemeral loopback port, records a daemon lockfile,
 * and runs the stdio server's `ToolBackend` against it. Every tool's
 * bridged result must equal local dispatch on the same runtime, the
 * request log must be written once per call (by the daemon), and the
 * bridge must never open the standalone GET stream.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import {
  acquireDaemonLock,
  buildRuntime,
  type Config,
  type DaemonLock,
  type Runtime,
} from "@loctx/core";
import { dispatchToolCall, ToolBackend } from "@loctx/mcp";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeTestConfig } from "../../../../packages/core/tests/helpers/config.js";
import { createWebApp } from "../../server/index.js";

const FAULTS = { total: 0, unique: 0, lastAt: null, recent: [] };

let root: string;
let workspace: string;
let config: Config;
let runtime: Runtime;
let lock: DaemonLock;
let server: ReturnType<typeof serve>;
let mcpGets = 0;

function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "loctx-web-bridge-"));
  workspace = join(root, "ws");
  const dataDir = join(root, "data");
  const project = join(workspace, "alpha");
  mkdirSync(join(project, ".git"), { recursive: true });
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(project, "src", "auth.ts"),
    "export async function authenticateUser(token: string) {\n" +
      "  // TODO: rotate keys\n" +
      "  if (!token) throw new Error('missing bearer token');\n" +
      "  return { userId: token };\n}\n",
  );
  writeFileSync(
    join(project, "src", "login.ts"),
    "import { authenticateUser } from './auth';\n" +
      "export const login = (t: string) => authenticateUser(t);\n",
  );

  const base = makeTestConfig(workspace, dataDir);
  config = Object.freeze({
    ...base,
    paths: Object.freeze({ ...base.paths, configDir: join(root, "cfg") }),
    mcp: Object.freeze({ logMaxRows: 1_000, adminEnabled: true }),
  }) as Config;
  runtime = await buildRuntime(config);

  // Listen first, then mount: the Host guard needs the bound port.
  let handle: (req: Request) => Response | Promise<Response> = () => new Response(null);
  server = serve({ fetch: (req) => handle(req), port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const app = createWebApp({
    config: { ...config, daemon: { ...config.daemon, port, hostname: "127.0.0.1" } } as Config,
    runtime,
  });
  handle = (req) => {
    if (req.method === "GET" && new URL(req.url).pathname === "/mcp") mcpGets += 1;
    return app.fetch(req);
  };
  lock = acquireDaemonLock(dataDir, {
    pid: process.pid,
    port,
    hostname: "127.0.0.1",
    startedAt: new Date().toISOString(),
    version: "test",
  });

  // Index once so every tool has real data to return.
  const refreshed = await dispatchToolCall(runtime, "refresh_workspace", {}, {});
  expect(refreshed.isError).toBeUndefined();
}, 60_000);

afterAll(async () => {
  lock?.release();
  server?.closeAllConnections?.();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await runtime?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("stdio bridge against the daemon web app (#589)", () => {
  it("serves every tool from the daemon with output identical to local mode", async () => {
    const buildLocal = vi.fn(async () => runtime);
    const backend = new ToolBackend({
      config,
      buildLocal,
      faults: () => FAULTS,
      bridgeEnabled: true,
      clientInfo: { name: "loctx-mcp-bridge", version: "test" },
      cwd: () => workspace,
      log: () => {},
    });
    try {
      const listed = await backend.listTools();
      expect(listed.tools.map((t) => t.name)).toContain("admin_workspace");

      const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["search_workspace", { query: "authenticate user token" }],
        // Relative path: resolved against the stdio cwd before forwarding.
        ["search_workspace", { query: "login", path: "alpha" }],
        ["workspace_status", {}],
        ["find_usages", { symbol: "authenticateUser" }],
        ["find_literal", { pattern: "TODO" }],
        ["find_duplicates", {}],
        ["quality_report", { path: join(workspace, "alpha") }],
        ["refresh_workspace", { path: join(workspace, "alpha") }],
        ["admin_workspace", { action: "backfill_analyzers" }],
      ];
      for (const [name, args] of calls) {
        // Let the previous local dispatch's deferred log write land first.
        await new Promise((r) => setImmediate(r));
        const logged = runtime.state.countMcpRequests();
        const bridged = await backend.callTool(name, args);
        // The daemon records the bridged call exactly once (R9).
        await vi.waitFor(() => expect(runtime.state.countMcpRequests()).toBe(logged + 1));

        const localArgs =
          typeof args["path"] === "string"
            ? { ...args, path: resolve(workspace, args["path"]) }
            : args;
        const local = await dispatchToolCall(runtime, name, localArgs, {
          processFaults: () => FAULTS,
        });
        expect(bridged.isError, `${name}: ${text(bridged)}`).toBeUndefined();
        expect(normalize(name, bridged), name).toEqual(normalize(name, local));
      }
      expect(buildLocal).not.toHaveBeenCalled();
      expect(mcpGets).toBe(0);
    } finally {
      await backend.close();
    }
  }, 60_000);
});

/**
 * Only `refresh_workspace` carries wall-clock timing; every other tool is
 * compared byte for byte.
 */
function normalize(name: string, result: CallToolResult): unknown {
  if (name !== "refresh_workspace") return result;
  return JSON.parse(text(result), (key, value) =>
    key === "elapsedSeconds" || key === "elapsedMs" ? 0 : value,
  );
}
