/**
 * Daemon bridge (#589): forwards `tools/list` and `tools/call` from the
 * stdio server to a running daemon's `/mcp` endpoint, so an agent session
 * next to a daemon loads no embedding model and opens no store of its own.
 *
 * One lazily connected SDK {@link Client} per bridge. The daemon's `/mcp`
 * is stateless (a fresh Server per POST), so there is no session to keep
 * alive: each request is an independent POST answered as an SSE stream.
 *
 * Two SDK behaviours are closed off here:
 *   - After `notifications/initialized` the client transport opens a
 *     standalone GET SSE stream. The stateless daemon would hold a Server
 *     open for it per stdio session, so the fetch wrapper answers every GET
 *     with 405, which the transport treats as "no standalone stream".
 *   - When a POST's SSE stream drops before its response, the transport
 *     reports `onerror` and leaves the request pending until timeout. The
 *     bridge aborts every in-flight request with a
 *     {@link BridgeTransportError} instead, so the caller can retry.
 */

import type { DaemonInfo } from "@loctx/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type CallToolResult,
  CallToolResultSchema,
  type ListToolsResult,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";

/** `refresh_workspace` can run for minutes; local mode has no timeout at all. */
export const BRIDGE_CALL_TIMEOUT_MS = 30 * 60_000;
/** `tools/list` (and the `initialize` handshake) must stay fast. */
export const BRIDGE_LIST_TIMEOUT_MS = 10_000;

export interface BridgeTarget {
  readonly pid: number;
  /** `http://<host>:<port>/mcp` */
  readonly url: URL;
  readonly version: string;
}

/** Hostnames a daemon may bind that a client cannot dial as recorded. */
const WILDCARD_HOSTS: Readonly<Record<string, string>> = {
  "0.0.0.0": "127.0.0.1",
  "::": "[::1]",
};

/** URL host form: bare IPv6 literals need brackets. */
function urlHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}

/** The daemon's `/mcp` URL from its lockfile, or null when it serves no HTTP (`--no-web`). */
export function bridgeTargetFrom(info: DaemonInfo): BridgeTarget | null {
  if (info.port === undefined) return null;
  const recorded = info.hostname ?? "127.0.0.1";
  const host = WILDCARD_HOSTS[recorded] ?? urlHost(recorded);
  return Object.freeze({
    pid: info.pid,
    url: new URL(`http://${host}:${info.port}/mcp`),
    version: info.version,
  });
}

/** Identity of a daemon instance: a restart changes the pid, a rebind the host. */
export function bridgeKey(target: BridgeTarget): string {
  return `${target.pid}@${target.url.host}`;
}

/** The daemon went away under a call (refused, reset, stream dropped). Safe to retry. */
export class BridgeTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BridgeTransportError";
  }
}

const TRANSPORT_ERRNO = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

function errnoOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** `fetch` rejects with `TypeError("fetch failed", { cause })`; the cause carries the errno. */
function isFetchTransportFailure(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const cause = (err as { cause?: unknown }).cause;
  const code = errnoOf(cause);
  if (code !== undefined && TRANSPORT_ERRNO.has(code)) return true;
  // Multi-address dials (happy eyeballs) fail with an AggregateError.
  const nested = (cause as { errors?: unknown } | undefined)?.errors;
  return (
    Array.isArray(nested) &&
    nested.some((e) => {
      const c = errnoOf(e);
      return c !== undefined && TRANSPORT_ERRNO.has(c);
    })
  );
}

/**
 * True when `err` means "the daemon is not there right now" rather than
 * "the call itself failed": a {@link BridgeTransportError}, a refused or
 * reset connection, or a 404 / 5xx from the endpoint (a daemon mid-shutdown
 * or another process on the port). A request timeout is a real slow call
 * and is not a transport error.
 */
export function isBridgeTransportError(err: unknown): boolean {
  if (err instanceof BridgeTransportError) return true;
  if (isFetchTransportFailure(err)) return true;
  if (err instanceof StreamableHTTPError) {
    const code = err.code ?? 0;
    return code === 404 || (code >= 500 && code <= 599);
  }
  return false;
}

/** The SDK's report for a POST SSE stream that dropped before its response. */
function isStreamDisconnect(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("SSE stream disconnected");
}

/** No standalone GET stream (R11): 405 is the transport's "server offers none". */
export function withoutGetStream(base: FetchLike): FetchLike {
  return (url, init) => {
    if ((init?.method ?? "GET").toUpperCase() === "GET") {
      return Promise.resolve(new Response(null, { status: 405 }));
    }
    return base(url, init);
  };
}

export class DaemonBridge {
  readonly key: string;
  readonly target: BridgeTarget;
  readonly #clientInfo: { name: string; version: string };
  readonly #fetch: FetchLike;
  #client: Promise<Client> | null = null;
  #broken = false;
  #closed = false;
  #retiring = false;
  readonly #inFlight = new Set<AbortController>();

  constructor(
    target: BridgeTarget,
    clientInfo: { name: string; version: string },
    fetchImpl?: FetchLike,
  ) {
    this.target = target;
    this.key = bridgeKey(target);
    this.#clientInfo = clientInfo;
    this.#fetch = withoutGetStream(fetchImpl ?? ((url, init) => globalThis.fetch(url, init)));
  }

  /** True once the transport reported a disconnect; the bridge must be replaced. */
  get broken(): boolean {
    return this.#broken;
  }

  listTools(): Promise<ListToolsResult> {
    return this.#run((client, signal) =>
      client.request({ method: "tools/list" }, ListToolsResultSchema, {
        signal,
        timeout: BRIDGE_LIST_TIMEOUT_MS,
      }),
    );
  }

  /**
   * Forward one call. Goes through `client.request`, not `client.callTool`,
   * so the SDK neither validates structured output nor reshapes the result:
   * the daemon's `content` comes back as sent.
   */
  callTool(name: string, args: unknown): Promise<CallToolResult> {
    const params =
      args === undefined ? { name } : { name, arguments: args as Record<string, unknown> };
    return this.#run((client, signal) =>
      client.request({ method: "tools/call", params }, CallToolResultSchema, {
        signal,
        timeout: BRIDGE_CALL_TIMEOUT_MS,
      }),
    );
  }

  /** Close once the in-flight calls finish (a newer daemon took over). */
  retire(): void {
    this.#retiring = true;
    if (this.#inFlight.size === 0) void this.close();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const client = this.#client;
    this.#client = null;
    if (client === null) return;
    try {
      await (await client).close();
    } catch {
      // A bridge that never connected has nothing to close.
    }
  }

  async #run<T>(op: (client: Client, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#closed || this.#broken) {
      throw new BridgeTransportError("bridge to the daemon is closed");
    }
    const controller = new AbortController();
    this.#inFlight.add(controller);
    try {
      const client = await this.#connect(controller.signal);
      return await op(client, controller.signal);
    } catch (err) {
      // An abort from #onTransportError surfaces from the SDK as an
      // McpError(RequestTimeout) wrapping String(reason); hand back the
      // reason itself so the caller can tell a disconnect from a slow call.
      if (controller.signal.aborted && controller.signal.reason instanceof BridgeTransportError) {
        throw controller.signal.reason;
      }
      throw err;
    } finally {
      this.#inFlight.delete(controller);
      if (this.#retiring && this.#inFlight.size === 0) void this.close();
    }
  }

  #connect(signal: AbortSignal): Promise<Client> {
    if (this.#client !== null) return this.#client;
    const transport = new StreamableHTTPClientTransport(this.target.url, { fetch: this.#fetch });
    // Set before connect(): Protocol chains a pre-set handler.
    transport.onerror = (err) => this.#onTransportError(err);
    const client = new Client(this.#clientInfo, { capabilities: {} });
    const connecting = client
      // The SDK's own class trips exactOptionalPropertyTypes on `sessionId`.
      .connect(transport as Transport, { signal, timeout: BRIDGE_LIST_TIMEOUT_MS })
      .then(() => client);
    // A failed handshake leaves nothing reusable: the next call must build
    // a new bridge, so mark this one broken.
    connecting.catch(() => {
      this.#broken = true;
    });
    this.#client = connecting;
    return connecting;
  }

  /**
   * Only transport-class failures abort in-flight requests. Any other
   * transport error (a 403, a malformed message) belongs to the one request
   * that raised it, which already rejects with it.
   */
  #onTransportError(err: Error): void {
    if (!isBridgeTransportError(err) && !isStreamDisconnect(err)) return;
    this.#broken = true;
    const reason = new BridgeTransportError(`daemon connection lost: ${err.message}`, {
      cause: err,
    });
    for (const controller of this.#inFlight) controller.abort(reason);
  }
}
