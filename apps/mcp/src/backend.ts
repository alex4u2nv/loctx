/**
 * Backend selection for the stdio server (#589).
 *
 * Every call picks between the daemon bridge and a local runtime:
 *   - a live daemon with an HTTP port in the lockfile → bridge to its `/mcp`;
 *   - otherwise (or with `LOCTX_MCP_BRIDGE=0`)        → a local runtime,
 *     built lazily on the first `tools/call`.
 *
 * Selection costs one lockfile read plus `kill(pid, 0)`, so it runs on every
 * call: a daemon that appears mid-session takes over on the next call, and
 * the local runtime is closed once its in-flight calls finish.
 */

import { connect } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { type Config, type DaemonInfo, type Runtime, readActiveDaemon } from "@loctx/core";
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type BridgeTarget,
  bridgeKey,
  bridgeTargetFrom,
  DaemonBridge,
  isBridgeTransportError,
} from "./bridge.js";
import type { ProcessFaultSnapshot } from "./process-faults.js";
import { dispatchToolCall, listToolsResult, withProcessFaults } from "./registry.js";

/** How long a transport failure waits for a restarting daemon before going local. */
export const RESTART_GRACE_MS = 10_000;
/** Lockfile + TCP poll interval while waiting out the grace. */
export const RESTART_POLL_MS = 250;
/** A daemon that failed its grace is skipped this long, so a wedged one costs 10 s once. */
export const UNREACHABLE_SKIP_MS = 60_000;
/** Per-attempt TCP connect budget inside the grace loop. */
const TCP_PROBE_TIMEOUT_MS = 1_000;

export interface ToolBackendOptions {
  readonly config: Config;
  /** `() => buildRuntime(config)`. Only called when no daemon is reachable. */
  readonly buildLocal: () => Promise<Runtime>;
  readonly faults: () => ProcessFaultSnapshot;
  /** `process.env.LOCTX_MCP_BRIDGE !== "0"` */
  readonly bridgeEnabled: boolean;
  readonly clientInfo: { name: string; version: string };
  /** Test seam; defaults to `readActiveDaemon`. */
  readonly readDaemon?: (dataDir: string) => DaemonInfo | null;
  /** Defaults to `process.cwd`. */
  readonly cwd?: () => string;
  /** Test seam; defaults to {@link RESTART_GRACE_MS}. */
  readonly restartGraceMs?: number;
  /** Test seam; defaults to {@link RESTART_POLL_MS}. */
  readonly restartPollMs?: number;
  /** stderr sink; defaults to `console.error`. */
  readonly log?: (line: string) => void;
}

/** A local runtime plus the bookkeeping needed to retire it safely (R8). */
interface LocalSlot {
  readonly runtime: Promise<Runtime>;
  inFlight: number;
  retiring: boolean;
  closed: boolean;
}

type Selection =
  | { readonly kind: "bridge"; readonly bridge: DaemonBridge }
  | { readonly kind: "local" };

const LOCAL: Selection = Object.freeze({ kind: "local" });

/**
 * Resolve a relative `path` argument against this process's cwd (R5) so it
 * means the same thing in the daemon as it would locally. Absolute and `~`
 * paths pass unchanged.
 */
export function absolutizePath(args: unknown, cwd: string): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  const path = (args as { path?: unknown }).path;
  if (typeof path !== "string" || path === "" || isAbsolute(path) || path.startsWith("~")) {
    return args;
  }
  return { ...args, path: resolve(cwd, path) };
}

export function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** True when something accepts a TCP connection on the target's host:port. */
function tcpReachable(target: BridgeTarget): Promise<boolean> {
  const host = target.url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(target.url.port);
  return new Promise((done) => {
    const socket = connect({ host, port });
    const finish = (ok: boolean): void => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(TCP_PROBE_TIMEOUT_MS, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export class ToolBackend {
  readonly #opts: ToolBackendOptions;
  readonly #readDaemon: (dataDir: string) => DaemonInfo | null;
  readonly #cwd: () => string;
  readonly #log: (line: string) => void;
  readonly #graceMs: number;
  readonly #pollMs: number;
  #bridge: DaemonBridge | null = null;
  #local: LocalSlot | null = null;
  #unreachable: { readonly key: string; readonly until: number } | null = null;

  constructor(opts: ToolBackendOptions) {
    this.#opts = opts;
    this.#readDaemon = opts.readDaemon ?? readActiveDaemon;
    this.#cwd = opts.cwd ?? (() => process.cwd());
    this.#log = opts.log ?? ((line) => console.error(line));
    this.#graceMs = opts.restartGraceMs ?? RESTART_GRACE_MS;
    this.#pollMs = opts.restartPollMs ?? RESTART_POLL_MS;
  }

  /** R3: never builds a runtime. No grace and no retry: it opens every session. */
  async listTools(): Promise<ListToolsResult> {
    const selection = this.#select();
    if (selection.kind === "bridge") {
      try {
        return await selection.bridge.listTools();
      } catch (err) {
        this.#log(`[loctx-mcp] daemon unreachable (${messageOf(err)}); listing local tools`);
        this.#dropBridge(selection.bridge);
      }
    }
    return listToolsResult(this.#opts.config.mcp?.adminEnabled === true);
  }

  async callTool(name: string, args: unknown): Promise<CallToolResult> {
    try {
      return await this.#callTool(name, args);
    } catch (err) {
      // The agent always gets a tool result, never a JSON-RPC error (R6).
      return errorResult(messageOf(err));
    }
  }

  async close(): Promise<void> {
    const bridge = this.#bridge;
    this.#bridge = null;
    const local = this.#local;
    this.#local = null;
    await bridge?.close();
    if (local !== null) await closeRuntime(local);
  }

  async #callTool(name: string, args: unknown): Promise<CallToolResult> {
    const forwarded = absolutizePath(args, this.#cwd());
    // A bridge that was serving this session and whose lockfile has since
    // vanished is a daemon mid-restart: wait for it like a refused call.
    const hadBridge = this.#bridge !== null && !this.#bridge.broken;
    const selection = this.#select();
    if (selection.kind === "local") {
      if (hadBridge) return this.#recover(name, args, forwarded, "daemon lockfile released", null);
      return this.#runLocal(name, args);
    }
    try {
      return await this.#forward(selection.bridge, name, forwarded);
    } catch (err) {
      if (!isBridgeTransportError(err)) return errorResult(messageOf(err));
      this.#dropBridge(selection.bridge);
      return this.#recover(name, args, forwarded, messageOf(err), selection.bridge.key);
    }
  }

  /** R6: one retry through a fresh bridge after a bounded wait, then local. */
  async #recover(
    name: string,
    args: unknown,
    forwarded: unknown,
    reason: string,
    failedKey: string | null,
  ): Promise<CallToolResult> {
    this.#log(`[loctx-mcp] daemon unreachable (${reason}); retrying`);
    let skipKey = failedKey;
    const target = await this.#waitForDaemon();
    if (target !== null) {
      skipKey = bridgeKey(target);
      const bridge = this.#adopt(target);
      try {
        return await this.#forward(bridge, name, forwarded);
      } catch (err) {
        if (!isBridgeTransportError(err)) return errorResult(messageOf(err));
        this.#dropBridge(bridge);
        reason = messageOf(err);
      }
    }
    if (skipKey !== null) {
      this.#unreachable = { key: skipKey, until: Date.now() + UNREACHABLE_SKIP_MS };
    }
    this.#log(`[loctx-mcp] daemon unreachable (${reason}); serving from local runtime`);
    return this.#runLocal(name, args);
  }

  async #forward(bridge: DaemonBridge, name: string, args: unknown): Promise<CallToolResult> {
    const result = await bridge.callTool(name, args);
    this.#retireLocal();
    return withProcessFaults(name, result, this.#opts.faults());
  }

  #select(): Selection {
    if (!this.#opts.bridgeEnabled) return LOCAL;
    const info = this.#readDaemon(this.#opts.config.paths.dataDir);
    const target = info === null ? null : bridgeTargetFrom(info);
    if (target === null) {
      if (this.#bridge !== null) this.#dropBridge(this.#bridge);
      return LOCAL;
    }
    const unreachable = this.#unreachable;
    if (unreachable !== null && unreachable.key === bridgeKey(target)) {
      if (Date.now() < unreachable.until) return LOCAL;
      this.#unreachable = null;
    }
    return { kind: "bridge", bridge: this.#adopt(target) };
  }

  /** Bridge to `target`, replacing a stale or broken bridge. */
  #adopt(target: BridgeTarget): DaemonBridge {
    const key = bridgeKey(target);
    let bridge = this.#bridge;
    if (bridge === null || bridge.key !== key || bridge.broken) {
      bridge?.retire();
      bridge = new DaemonBridge(target, this.#opts.clientInfo);
      this.#bridge = bridge;
      this.#log(
        `[loctx-mcp] bridging to daemon pid=${target.pid} v${target.version} at ${target.url.href}`,
      );
    }
    return bridge;
  }

  /**
   * R8: the daemon answered, so the local runtime is surplus. Retired only
   * after a bridged call succeeds, so a lockfile naming a dead daemon never
   * costs a rebuild of a perfectly good local runtime.
   */
  #retireLocal(): void {
    const slot = this.#local;
    if (slot === null) return;
    this.#local = null;
    slot.retiring = true;
    if (slot.inFlight === 0) void closeRuntime(slot);
  }

  #dropBridge(bridge: DaemonBridge): void {
    if (this.#bridge === bridge) this.#bridge = null;
    bridge.retire();
  }

  /** Poll until a daemon holds the lock and accepts TCP on its port, or the grace expires. */
  async #waitForDaemon(): Promise<BridgeTarget | null> {
    const deadline = Date.now() + this.#graceMs;
    for (;;) {
      const info = this.#readDaemon(this.#opts.config.paths.dataDir);
      const target = info === null ? null : bridgeTargetFrom(info);
      if (target !== null && (await tcpReachable(target))) return target;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await sleep(Math.min(this.#pollMs, left));
    }
  }

  async #runLocal(name: string, args: unknown): Promise<CallToolResult> {
    const slot = this.#localSlot();
    slot.inFlight += 1;
    try {
      const runtime = await slot.runtime;
      return await dispatchToolCall(runtime, name, args, { processFaults: this.#opts.faults });
    } finally {
      slot.inFlight -= 1;
      if (slot.retiring && slot.inFlight === 0) void closeRuntime(slot);
    }
  }

  #localSlot(): LocalSlot {
    if (this.#local !== null) return this.#local;
    this.#log("[loctx-mcp] no reachable daemon; using a local runtime");
    const runtime = this.#opts.buildLocal();
    const slot: LocalSlot = { runtime, inFlight: 0, retiring: false, closed: false };
    // A failed build must not stick: the next call retries it.
    runtime.catch(() => {
      if (this.#local === slot) this.#local = null;
    });
    this.#local = slot;
    return slot;
  }
}

async function closeRuntime(slot: LocalSlot): Promise<void> {
  if (slot.closed) return;
  slot.closed = true;
  try {
    await (await slot.runtime).close();
  } catch {
    // A runtime that failed to build has nothing to close.
  }
}
