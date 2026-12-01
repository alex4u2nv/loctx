/**
 * Fake daemon for the bridge tests (#589): a `node:http` server that mirrors
 * `apps/web/server/mcp.ts` (a fresh Server + stateless Streamable HTTP
 * transport per request, wired through `registerTools`) without depending
 * on `@loctx/web`, which itself depends on `@loctx/mcp`. Writes a real
 * daemon lockfile into a temp data dir so `readActiveDaemon` finds it.
 */

import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { acquireDaemonLock, type DaemonLock, type Runtime } from "@loctx/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools } from "../src/registry.js";

export interface ToolCallSeen {
  readonly name: string;
  readonly arguments: unknown;
  /** 1-based count of `tools/call` POSTs this harness has received. */
  readonly ordinal: number;
}

export interface HarnessOptions {
  readonly runtime: Runtime;
  readonly dataDir: string;
  /** Hook per `tools/call` POST, before the request is handled. */
  readonly onToolCall?: (seen: ToolCallSeen, req: IncomingMessage, res: ServerResponse) => void;
  /** Skip writing the lockfile (the test writes its own). */
  readonly noLock?: boolean;
}

export interface Harness {
  readonly port: number;
  readonly url: string;
  /** GET requests received (R11: must stay 0). */
  readonly gets: () => number;
  /** `tools/call` POSTs received, in order. */
  readonly toolCalls: () => ReadonlyArray<ToolCallSeen>;
  /** Write (or overwrite) the daemon lockfile for this harness's port. */
  writeLock(): void;
  /** Stop listening and drop open sockets. Releases the lock unless `keepLock`. */
  stop(opts?: { keepLock?: boolean }): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startHarness(opts: HarnessOptions): Promise<Harness> {
  let gets = 0;
  const calls: ToolCallSeen[] = [];
  let lock: DaemonLock | null = null;

  const http = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET") gets += 1;
      const raw = req.method === "POST" ? await readBody(req) : "";
      const body: unknown = raw === "" ? undefined : JSON.parse(raw);
      const message = body as { method?: string; params?: { name?: string; arguments?: unknown } };
      if (message?.method === "tools/call") {
        const seen: ToolCallSeen = {
          name: message.params?.name ?? "",
          arguments: message.params?.arguments,
          ordinal: calls.length + 1,
        };
        calls.push(seen);
        opts.onToolCall?.(seen, req, res);
      }
      const server = new Server(
        { name: "loctx", version: "test" },
        { capabilities: { tools: {} } },
      );
      registerTools(server, opts.runtime);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport as Parameters<typeof server.connect>[0]);
      await transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;

  const writeLock = (): void => {
    lock?.release();
    // Replace whatever lock is there: every harness records this test
    // process's pid, so a predecessor's lock would read as "held".
    rmSync(join(opts.dataDir, "loctx.pid"), { force: true });
    lock = acquireDaemonLock(opts.dataDir, {
      pid: process.pid,
      port,
      hostname: "127.0.0.1",
      startedAt: new Date().toISOString(),
      version: "test",
    });
  };
  if (opts.noLock !== true) writeLock();

  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    gets: () => gets,
    toolCalls: () => calls,
    writeLock,
    async stop(stopOpts = {}) {
      // keepLock leaves the file for the test to manage; this harness
      // forgets it either way so a later stop() cannot remove a
      // successor's lock (same pid).
      if (stopOpts.keepLock !== true) lock?.release();
      lock = null;
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
