import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * Shared HTTP transport factories + Streamable→SSE fallback for both
 * backends (DirectSpawnBackend and the daemon).
 *
 * Background: HTTP servers that only speak legacy SSE (`GET /sse` +
 * `POST /messages`) fail when we only try Streamable HTTP (the POST gets a
 * 404/405 from the GET-only route). Both backends therefore try Streamable
 * first and retry once with {@link SSEClientTransport}.
 *
 * Header values may contain secrets: they are passed through and never
 * logged. Error messages carry only server ids, op names, and SDK messages.
 */

/**
 * Streamable HTTP transport for `url` with static headers.
 * Callers merge auth-resolved headers LAST so fresh tokens win.
 */
export function makeStreamable(
  url: URL,
  headers: Record<string, string>,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { ...headers } },
  });
}

/**
 * Legacy SSE transport for `url` with static headers. Headers ride on
 * `requestInit`: the SDK merges them into the initial GET event-stream
 * request (`_commonHeaders`) and reuses them for the recurring POSTs, so one
 * place covers both directions. (The underlying `eventsource`
 * `EventSourceInit` carries no headers of its own.)
 */
export function makeSse(url: URL, headers: Record<string, string>): SSEClientTransport {
  return new SSEClientTransport(url, {
    requestInit: { headers: { ...headers } },
  });
}

/** Options for {@link connectHttpWithFallback}. */
export interface ConnectHttpFallbackOptions {
  /**
   * Ordered transport factories — typically `[streamable, sse]`. Factories
   * run lazily per attempt so a failed first attempt never constructs the
   * second transport early. Factory errors (already server-contextualized)
   * are rethrown as-is without fallback.
   */
  attempts: Array<() => Transport>;
  /** Fresh SDK client per attempt: a failed-connect client is not reusable. */
  makeClient: () => Client;
  /**
   * Connect `client` over `transport`. The caller's per-operation deadline
   * applies here: capture the existing AbortSignal/timeout (e.g. from
   * `withTimeout` / `abortAfter`) in this closure so one deadline covers
   * both attempts.
   */
  connect: (client: Client, transport: Transport) => Promise<void>;
  /**
   * The caller's per-operation budget in ms. Documented for API parity: the
   * deadline itself is enforced by the `connect` closure (see above), which
   * keeps a single timeout across the streamable attempt + the one SSE retry.
   */
  timeoutMs: number;
  /** Registry server id, used in the wrapped error only (never values). */
  serverId: string;
  /**
   * Operation label (e.g. `listTools`, `callTool "x"`). When omitted, the
   * error reads `...: connect failed: ...` (daemon connect path).
   */
  opName?: string;
}

/**
 * Try each `attempts` factory in order with a FRESH client per attempt,
 * returning the first connected client. A failed attempt's client is closed
 * before the next attempt. When every attempt fails, the last error is
 * wrapped as `mcp2cli: server "<id>": <op>: connect failed: <msg>` (or
 * `mcp2cli: server "<id>": connect failed: <msg>` without `opName`).
 * Errors already carrying the `mcp2cli: ` prefix are rethrown untouched so
 * server context is never double-wrapped, and header values never leak.
 */
export async function connectHttpWithFallback(
  opts: ConnectHttpFallbackOptions,
): Promise<Client> {
  let lastError: unknown;
  let ran = false;
  for (const makeTransport of opts.attempts) {
    ran = true;
    const client = opts.makeClient();
    let transport: Transport;
    try {
      transport = makeTransport();
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    try {
      await opts.connect(client, transport);
      return client;
    } catch (err) {
      // A failed-connect client is not reusable: tear it down, try next.
      await client.close().catch(() => {});
      lastError = err;
    }
  }
  if (!ran) {
    throw new Error(`mcp2cli: server "${opts.serverId}": no http transports attempted`);
  }
  if (lastError instanceof Error && lastError.message.startsWith("mcp2cli: ")) {
    throw lastError;
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  const where = opts.opName ? `${opts.opName}: connect failed` : "connect failed";
  throw new Error(`mcp2cli: server "${opts.serverId}": ${where}: ${detail}`);
}
