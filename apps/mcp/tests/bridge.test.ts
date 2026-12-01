/**
 * Stdio → daemon bridge (#589). A fake daemon (`bridge-harness.ts`) serves
 * the real registry over Streamable HTTP from a temp data dir; the
 * `ToolBackend` under test finds it through a real lockfile.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock, type Config, type Runtime } from "@loctx/core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestConfig } from "../../../packages/core/tests/helpers/config.js";
import { ToolBackend, type ToolBackendOptions } from "../src/backend.js";
import { bridgeTargetFrom, isBridgeTransportError } from "../src/bridge.js";
import type { ProcessFaultSnapshot } from "../src/process-faults.js";
import { dispatchToolCall, listToolsResult } from "../src/registry.js";
import { type Harness, startHarness } from "./bridge-harness.js";
import { stubRuntime } from "./helpers/stub-runtime.js";

const FAULTS: ProcessFaultSnapshot = {
  total: 2,
  unique: 1,
  lastAt: "2026-11-28T00:00:00.000Z",
  recent: [
    {
      signature: "unhandledRejection:boom",
      kind: "unhandledRejection",
      count: 2,
      lastDetail: "boom",
      lastAt: "2026-11-28T00:00:00.000Z",
    },
  ],
};

const CWD = "/ws/alpha";

/** Every tool, with arguments that make it succeed against the stub. */
const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["search_workspace", { query: "hello", limit: 5 }],
  ["workspace_status", {}],
  ["find_usages", { symbol: "authenticateUser" }],
  ["find_duplicates", {}],
  ["quality_report", {}],
  ["find_literal", { pattern: "TODO" }],
  ["refresh_workspace", {}],
  ["admin_workspace", { action: "compact" }],
];

/** The stub runtime with admin enabled and the state reads every tool touches. */
function daemonRuntime(overrides: Partial<Runtime> = {}): Runtime {
  const base = stubRuntime();
  return stubRuntime({
    config: {
      ...(base.config as Runtime["config"]),
      mcp: { logMaxRows: 0, adminEnabled: true },
      analyzers: makeTestConfig("/ws", "/data").analyzers,
    } as unknown as Runtime["config"],
    state: {
      ...(base.state as object),
      findSymbol: () => ({ defs: [], refs: [] }),
      listProjectHealth: () => [],
      recentProjectHealth: () => new Map(),
      listQualityFindings: () => [],
    } as unknown as Runtime["state"],
    discovery: {
      ...(base.discovery as object),
      invalidate: () => undefined,
    } as unknown as Runtime["discovery"],
    compactVectors: async () => ({ beforeBytes: 100, afterBytes: 40 }),
    backfillAnalyzers: async () => ({ enqueued: 0 }),
    ...overrides,
  } as Partial<Runtime>);
}

function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

let dataDir: string;
let harnesses: Harness[] = [];
let backends: ToolBackend[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "loctx-bridge-"));
});

afterEach(async () => {
  for (const b of backends) await b.close();
  for (const h of harnesses) await h.stop();
  backends = [];
  harnesses = [];
  rmSync(dataDir, { recursive: true, force: true });
});

async function harness(runtime: Runtime, extra: Partial<Parameters<typeof startHarness>[0]> = {}) {
  const h = await startHarness({ runtime, dataDir, ...extra });
  harnesses.push(h);
  return h;
}

function makeBackend(
  local: Runtime = daemonRuntime(),
  extra: Partial<ToolBackendOptions> = {},
): { backend: ToolBackend; buildLocal: ReturnType<typeof vi.fn<() => Promise<Runtime>>> } {
  const buildLocal = vi.fn(async () => local);
  const backend = new ToolBackend({
    config: { paths: { dataDir }, mcp: { adminEnabled: true } } as unknown as Config,
    buildLocal,
    faults: () => FAULTS,
    bridgeEnabled: true,
    clientInfo: { name: "loctx-mcp-bridge", version: "test" },
    cwd: () => CWD,
    restartGraceMs: 300,
    restartPollMs: 25,
    log: () => {},
    ...extra,
  });
  backends.push(backend);
  return { backend, buildLocal };
}

describe("bridge mode against a reachable daemon", () => {
  // Tests 1, 3, 4.
  it("returns the daemon's result for every tool, identical to local dispatch, without building a runtime", async () => {
    const runtime = daemonRuntime();
    const h = await harness(runtime);
    const { backend, buildLocal } = makeBackend();

    const listed = await backend.listTools();
    expect(listed).toEqual(listToolsResult(true));

    for (const [name, args] of CALLS) {
      const bridged = await backend.callTool(name, args);
      const local = await dispatchToolCall(runtime, name, args, { processFaults: () => FAULTS });
      // quality_report needs a real indexed project; against the stub both
      // modes return the same tool error, which is still compared below.
      // The web integration test covers its success path.
      if (name !== "quality_report") {
        expect(bridged.isError, `${name}: ${text(bridged)}`).toBeUndefined();
      }
      expect(bridged, name).toEqual(local);
    }

    expect(buildLocal).not.toHaveBeenCalled();
    expect(h.toolCalls().map((c) => c.name)).toEqual(CALLS.map(([name]) => name));
    expect(h.gets()).toBe(0);
  });

  // #592: a bridged scoped call is recorded once, by the daemon's tracker.
  it("records a bridged scoped call once, in the daemon, never in the stdio process", async () => {
    const daemonTouches: string[] = [];
    const localTouches: string[] = [];
    const tracker = (into: string[]) =>
      ({
        touch: (id: string, source: string) => into.push(`${id}:${source}`),
        onTouch: () => () => undefined,
      }) as unknown as Runtime["activity"];
    const indexed = () => [
      {
        id: "proj-a",
        name: "alpha",
        root: "/ws/alpha",
        lastIndexedAt: "2026-11-28T00:00:00.000Z",
        lastReconciledAt: null,
        active: true,
      },
    ];
    const base = daemonRuntime();
    const runtime = daemonRuntime({
      activity: tracker(daemonTouches),
      state: { ...(base.state as object), listProjects: indexed } as unknown as Runtime["state"],
    });
    await harness(runtime);
    const { backend, buildLocal } = makeBackend(daemonRuntime({ activity: tracker(localTouches) }));

    const result = await backend.callTool("find_literal", { pattern: "TODO", path: "/ws/alpha" });
    expect(result.isError, text(result)).toBeUndefined();
    expect(daemonTouches).toEqual(["proj-a:tool"]);
    expect(localTouches).toEqual([]);
    expect(buildLocal).not.toHaveBeenCalled();
  });

  // Test 2.
  it("adds the stdio processFaults to workspace_status as the last key, byte for byte with local mode", async () => {
    const runtime = daemonRuntime();
    await harness(runtime);
    const { backend } = makeBackend();

    const bridged = text(await backend.callTool("workspace_status", {}));
    const local = text(
      await dispatchToolCall(runtime, "workspace_status", {}, { processFaults: () => FAULTS }),
    );
    expect(bridged).toBe(local);
    const keys = Object.keys(JSON.parse(bridged) as object);
    expect(keys.at(-1)).toBe("processFaults");
    expect((JSON.parse(bridged) as { processFaults: unknown }).processFaults).toEqual(FAULTS);
  });

  // Test 5.
  it("resolves a relative path against the stdio cwd; absolute and ~ paths pass unchanged", async () => {
    const h = await harness(daemonRuntime());
    const { backend } = makeBackend();

    await backend.callTool("search_workspace", { query: "q", path: "src/lib" });
    await backend.callTool("search_workspace", { query: "q", path: "/ws/beta" });
    await backend.callTool("search_workspace", { query: "q", path: "~/ws" });

    expect(h.toolCalls().map((c) => (c.arguments as { path: string }).path)).toEqual([
      "/ws/alpha/src/lib",
      "/ws/beta",
      "~/ws",
    ]);
  });

  // Test 10.
  it("passes a daemon isError result through unchanged and does not retry it", async () => {
    const runtime = daemonRuntime();
    const h = await harness(runtime);
    const { backend, buildLocal } = makeBackend();

    const bridged = await backend.callTool("search_workspace", {});
    expect(bridged.isError).toBe(true);
    expect(bridged).toEqual(await dispatchToolCall(runtime, "search_workspace", {}, {}));
    expect(h.toolCalls()).toHaveLength(1);
    expect(buildLocal).not.toHaveBeenCalled();
  });
});

describe("bridge recovery", () => {
  // Test 6.
  it("follows a daemon restart to its new port with no error and no local runtime", async () => {
    const first = await harness(daemonRuntime());
    const { backend, buildLocal } = makeBackend(daemonRuntime(), { restartGraceMs: 5_000 });
    expect((await backend.callTool("workspace_status", {})).isError).toBeUndefined();

    // Old daemon dies; its lockfile lingers until the new one rewrites it.
    await first.stop({ keepLock: true });
    let second: Harness | null = null;
    const restarted = (async () => {
      await new Promise((r) => setTimeout(r, 400));
      second = await harness(daemonRuntime());
    })();

    const result = await backend.callTool("search_workspace", { query: "hello" });
    await restarted;
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(text(result)).results[0].relPath).toBe("src/x.ts");
    expect(buildLocal).not.toHaveBeenCalled();
    expect((second as Harness | null)?.toolCalls()).toHaveLength(1);
  });

  it("also waits when the restarting daemon has already released its lockfile", async () => {
    const first = await harness(daemonRuntime());
    const { backend, buildLocal } = makeBackend(daemonRuntime(), { restartGraceMs: 5_000 });
    await backend.callTool("workspace_status", {});

    await first.stop();
    const restarted = (async () => {
      await new Promise((r) => setTimeout(r, 300));
      await harness(daemonRuntime());
    })();
    const result = await backend.callTool("workspace_status", {});
    await restarted;
    expect(result.isError).toBeUndefined();
    expect(buildLocal).not.toHaveBeenCalled();
  });

  // Test 7.
  it("waits out the grace for a daemon that is gone, then serves from a local runtime", async () => {
    const h = await harness(daemonRuntime());
    const { backend, buildLocal } = makeBackend();
    await backend.callTool("workspace_status", {});

    await h.stop();
    const startedAt = Date.now();
    const result = await backend.callTool("search_workspace", { query: "hello" });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(text(result)).results[0].relPath).toBe("src/x.ts");
    expect(buildLocal).toHaveBeenCalledTimes(1);

    // The next call goes straight to the local runtime: no second grace.
    const again = Date.now();
    await backend.callTool("workspace_status", {});
    expect(Date.now() - again).toBeLessThan(300);
    expect(buildLocal).toHaveBeenCalledTimes(1);
  });

  it("falls back to local after the grace when the lockfile points at a dead port", async () => {
    const h = await harness(daemonRuntime());
    const { backend, buildLocal } = makeBackend();
    await h.stop({ keepLock: true });

    const result = await backend.callTool("workspace_status", {});
    expect(result.isError).toBeUndefined();
    expect(buildLocal).toHaveBeenCalledTimes(1);

    // The same daemon key is now skipped: no second grace.
    const again = Date.now();
    await backend.callTool("workspace_status", {});
    expect(Date.now() - again).toBeLessThan(300);
  });

  it("keeps the local runtime when a lockfile appears for a daemon that never answers", async () => {
    const { backend, buildLocal } = makeBackend();
    expect((await backend.callTool("workspace_status", {})).isError).toBeUndefined();

    const dead = await harness(daemonRuntime());
    await dead.stop({ keepLock: true });
    expect((await backend.callTool("workspace_status", {})).isError).toBeUndefined();
    expect(buildLocal).toHaveBeenCalledTimes(1);
  });

  // Test 8.
  it("hands back to a daemon that appears, closing the local runtime once its in-flight call ends", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const close = vi.fn();
    const base = daemonRuntime();
    const local = daemonRuntime({
      close,
      searcher: {
        search: async (...args: unknown[]) => {
          await gate;
          return (base.searcher.search as (...a: unknown[]) => unknown)(...args);
        },
      } as unknown as Runtime["searcher"],
    });
    const { backend, buildLocal } = makeBackend(local);

    const slow = backend.callTool("search_workspace", { query: "hello" });
    await vi.waitFor(() => expect(buildLocal).toHaveBeenCalledTimes(1));

    const h = await harness(daemonRuntime());
    const viaDaemon = await backend.callTool("workspace_status", {});
    expect(viaDaemon.isError).toBeUndefined();
    expect(h.toolCalls()).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();

    release();
    const slowResult = await slow;
    expect(slowResult.isError).toBeUndefined();
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  // Test 9.
  it("retries once when the daemon drops the stream mid-call", async () => {
    const base = daemonRuntime();
    let searches = 0;
    const runtime = daemonRuntime({
      searcher: {
        search: async (...args: unknown[]) => {
          searches += 1;
          if (searches === 1) await new Promise((r) => setTimeout(r, 1_000));
          return (base.searcher.search as (...a: unknown[]) => unknown)(...args);
        },
      } as unknown as Runtime["searcher"],
    });
    const h = await harness(runtime, {
      onToolCall: (seen, req) => {
        if (seen.ordinal === 1) setTimeout(() => req.socket.destroy(), 150);
      },
    });
    const lines: string[] = [];
    const { backend, buildLocal } = makeBackend(daemonRuntime(), {
      log: (line) => lines.push(line),
    });

    const result = await backend.callTool("search_workspace", { query: "hello" });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(text(result)).results[0].relPath).toBe("src/x.ts");
    expect(h.toolCalls()).toHaveLength(2);
    expect(buildLocal).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes("; retrying"))).toHaveLength(1);
  });
});

describe("local mode selection", () => {
  // Test 11.
  it("never contacts the daemon when the bridge is disabled", async () => {
    const h = await harness(daemonRuntime());
    const { backend, buildLocal } = makeBackend(daemonRuntime(), { bridgeEnabled: false });

    expect(await backend.listTools()).toEqual(listToolsResult(true));
    expect((await backend.callTool("workspace_status", {})).isError).toBeUndefined();
    expect(buildLocal).toHaveBeenCalledTimes(1);
    expect(h.toolCalls()).toHaveLength(0);
    expect(h.gets()).toBe(0);
  });

  // Test 12.
  it("selects local mode when the daemon lock has no port (--no-web)", async () => {
    const lock = acquireDaemonLock(dataDir, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "test",
    });
    try {
      const { backend, buildLocal } = makeBackend();
      expect((await backend.callTool("workspace_status", {})).isError).toBeUndefined();
      expect(buildLocal).toHaveBeenCalledTimes(1);
    } finally {
      lock.release();
    }
  });

  // Test 13.
  it.each([true, false])(
    "tools/list without a daemon returns the local definitions (admin %s) without building a runtime",
    async (adminEnabled) => {
      const { backend, buildLocal } = makeBackend(daemonRuntime(), {
        config: { paths: { dataDir }, mcp: { adminEnabled } } as unknown as Config,
      });
      expect(await backend.listTools()).toEqual(listToolsResult(adminEnabled));
      expect(buildLocal).not.toHaveBeenCalled();
    },
  );

  it("builds the local runtime on the first tools/call and retries a failed build", async () => {
    const runtime = daemonRuntime();
    const buildLocal = vi
      .fn<() => Promise<Runtime>>()
      .mockRejectedValueOnce(new Error("model load failed"))
      .mockResolvedValue(runtime);
    const { backend } = makeBackend(runtime, { buildLocal });

    const failed = await backend.callTool("workspace_status", {});
    expect(failed).toEqual({
      isError: true,
      content: [{ type: "text", text: "model load failed" }],
    });
    expect((await backend.callTool("workspace_status", {})).isError).toBeUndefined();
    expect(buildLocal).toHaveBeenCalledTimes(2);
  });
});

describe("bridge helpers", () => {
  it("maps wildcard bind hosts to loopback and keeps others as recorded", () => {
    const info = { pid: 1, port: 4321, startedAt: "", version: "1", dataDir: "/d" };
    expect(bridgeTargetFrom(info)?.url.href).toBe("http://127.0.0.1:4321/mcp");
    expect(bridgeTargetFrom({ ...info, hostname: "0.0.0.0" })?.url.href).toBe(
      "http://127.0.0.1:4321/mcp",
    );
    expect(bridgeTargetFrom({ ...info, hostname: "::" })?.url.href).toBe("http://[::1]:4321/mcp");
    expect(bridgeTargetFrom({ ...info, hostname: "localhost" })?.url.href).toBe(
      "http://localhost:4321/mcp",
    );
    const { port: _port, ...noPort } = info;
    expect(bridgeTargetFrom(noPort)).toBeNull();
  });

  it("classifies transport failures, not timeouts or tool errors", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    expect(isBridgeTransportError(refused)).toBe(true);
    expect(isBridgeTransportError(new TypeError("fetch failed"))).toBe(false);
    expect(isBridgeTransportError(new Error("Request timed out"))).toBe(false);
  });
});
