/**
 * Persistent local MCP daemon.
 *
 * Keeps one connected SDK {@link Client} per MCP server (keyed by server id +
 * fingerprint) so stdio servers stay alive across calls, and exposes them
 * behind a tiny newline-delimited JSON protocol on a Unix socket (POSIX) or a
 * Windows named pipe:
 *
 *   Request:  { id, token, op: "ping" | "listTools" | "callTool" | "shutdown",
 *               server?, tool?, args? }
 *   Response: { id, ok: true, result } | { id, ok: false, error }
 *
 * Authentication is a random token written to `daemon.token` (mode 0600) at
 * startup; every request must present it. Error strings never contain server
 * env values or header values (only ids, tool names, and SDK messages).
 *
 * Lifecycle: exits after `idleTtlMs` without requests (default 5 min),
 * closes all clients on SIGTERM/SIGINT, and refuses a second start while a
 * live daemon answers on the socket. `startDaemon` is suitable for in-process
 * use (tests); `runDaemonMain` is the entry point for the spawned daemon
 * process (`node dist/daemon/server.js`).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createOAuthHeaderResolver } from "../auth/oauth.js";
import {
  connectHttpWithFallback,
  makeSse,
  makeStreamable,
} from "../client/httpTransport.js";
import { isCompiledBinary } from "../core/compiled.js";
import { cacheDir, defaultFsContext } from "../core/paths.js";
import type {
  CallResult,
  FsContext,
  GetPromptResult,
  PromptDef,
  ReadResourceResult,
  ResourceDef,
  ResourceTemplateDef,
  ServerDef,
  ToolDef,
} from "../core/types.js";

const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CLIENT_NAME = "mcp2cli";
const DEFAULT_CLIENT_VERSION = "0.1.0";
/** Timeout for the single-instance liveness probe at startup. */
const PROBE_TIMEOUT_MS = 2000;

/** Operations supported by the daemon protocol. */
export type DaemonOp =
  | "ping"
  | "listTools"
  | "callTool"
  | "listResources"
  | "listResourceTemplates"
  | "readResource"
  | "listPrompts"
  | "getPrompt"
  | "shutdown";

/** One newline-delimited JSON request sent to the daemon. */
export interface DaemonRequest {
  id: string | number;
  token: string;
  op: DaemonOp;
  server?: ServerDef;
  tool?: string;
  args?: Record<string, unknown>;
  /** Resource URI for `readResource`. */
  uri?: string;
  /** Prompt name for `getPrompt`. */
  name?: string;
  /** Prompt arguments for `getPrompt`. */
  promptArgs?: Record<string, unknown>;
  /**
   * Per-request timeout in ms, overriding the daemon default for this call.
   * 0 (or Infinity) disables the timeout for this call.
   */
  timeoutMs?: number;
}

/** One newline-delimited JSON response from the daemon. */
export type DaemonResponse =
  | { id: string | number | null; ok: true; result: unknown }
  | { id: string | number | null; ok: false; error: string };

/** Options for {@link startDaemon}. */
export interface StartDaemonOptions {
  ctx: FsContext;
  /** Override the socket path (default: derived from the cache dir). */
  socketPath?: string;
  /** Override the token file path (default: derived from the cache dir). */
  tokenPath?: string;
  /** Idle time without requests before the daemon exits. Default 5 min. */
  idleTtlMs?: number;
  /** Per-request timeout in ms. Default 30s; 0 (or Infinity) disables it. */
  requestTimeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
  /**
   * Optional per-server auth headers for http transports (e.g. OAuth Bearer
   * tokens), resolved fresh on every (re)connect and merged LAST over static
   * transport headers. Values may be secrets: never logged.
   */
  auth?: (server: ServerDef) => Promise<Record<string, string>>;
}

/** Handle to a running daemon (in-process or test-owned). */
export interface DaemonHandle {
  readonly socketPath: string;
  readonly tokenPath: string;
  /** The auth token (also persisted at `tokenPath` for spawned clients). */
  readonly token: string;
  /** Gracefully close the listener and all MCP clients. Idempotent. */
  close(): Promise<void>;
  /** Resolves once the daemon has fully closed (idle TTL, signal, shutdown). */
  waitClosed(): Promise<void>;
  /** Number of currently connected MCP clients (observability for tests). */
  clientCount(): number;
}

/** Unix socket path (POSIX) or named-pipe path (Windows) for the daemon. */
export function daemonSocketPath(ctx: FsContext): string {
  if (ctx.platform === "win32") {
    const hash = createHash("sha1")
      .update(cacheDir(ctx))
      .digest("hex")
      .slice(0, 16);
    return `\\\\.\\pipe\\mcp2cli-daemon-${hash}`;
  }
  return path.join(cacheDir(ctx), "daemon.sock");
}

/** Path of the file holding the daemon auth token. */
export function daemonTokenPath(ctx: FsContext): string {
  return path.join(cacheDir(ctx), "daemon.token");
}

/**
 * Send a single request to a running daemon and resolve with its response.
 * Opens a fresh connection per call. Rejects on connect errors, timeouts, or
 * malformed responses. A daemon rejection (`ok: false`) resolves normally —
 * inspect `ok` to distinguish it from transport failures.
 */
export function sendDaemonRequest(
  socketPath: string,
  request: DaemonRequest,
  timeoutMs: number,
): Promise<DaemonResponse> {
  return new Promise<DaemonResponse>((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buffer = "";
    let settled = false;
    // A non-positive/non-finite timeout (0 / Infinity disabled sentinel)
    // sets no timer: the request waits indefinitely for the daemon.
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            settle(() =>
              reject(
                new Error(
                  `mcp2cli: daemon: request timed out after ${timeoutMs}ms`,
                ),
              ),
            );
            sock.destroy();
          }, timeoutMs)
        : undefined;
    if (timer && typeof timer.unref === "function") timer.unref();
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      fn();
    };
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(JSON.stringify(request) + "\n");
    });
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf("\n");
      if (idx < 0) return;
      const line = buffer.slice(0, idx);
      settle(() => {
        sock.end();
        try {
          resolve(JSON.parse(line) as DaemonResponse);
        } catch {
          reject(new Error("mcp2cli: daemon: invalid response"));
        }
      });
    });
    sock.on("error", (err) => {
      settle(
        () =>
          reject(
            new Error(`mcp2cli: daemon: connect failed: ${messageOf(err)}`),
          ),
      );
    });
    sock.on("close", () => {
      settle(() => reject(new Error("mcp2cli: daemon: connection closed")));
    });
  });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Rolling stderr capture for stdio transports. `createTransport` switches
 * stdio stderr from "ignore" to "pipe" and appends every chunk here, keeping
 * only the last 4096 chars per transport. `connectFresh` attaches the tail
 * to connect errors so a crashing server's diagnostics are not lost. Keyed
 * by transport object so entries vanish with the transport itself.
 */
const STDERR_TAIL_CHARS = 4096;
const STDERR_TAIL_REPORT_CHARS = 2048;
const stderrTails = new WeakMap<object, string>();

function appendStderrTail(transport: object, chunk: string): void {
  const prev = stderrTails.get(transport) ?? "";
  const next = prev + chunk;
  stderrTails.set(
    transport,
    next.length > STDERR_TAIL_CHARS
      ? next.slice(next.length - STDERR_TAIL_CHARS)
      : next,
  );
}

function stderrTailOf(transport: object): string {
  return (stderrTails.get(transport) ?? "").trim();
}

/**
 * Decide whether an operation failure should evict the cached client.
 * JSON-RPC application errors (McpError codes: -32600..-32603 for invalid
 * request / method-not-found / invalid-params, -32000..-32099 server errors)
 * mean the server is alive but rejected this call — keep the session.
 * HTTP-level failures from the SDK transports (StreamableHTTPError carries
 * the positive HTTP status as `.code`: 401/403/502/503 ...) mean the session
 * itself is rejected/unreachable at the HTTP layer — evict so the next
 * request reconnects (and re-resolves auth headers) instead of reusing a
 * poisoned client. Transport-level failures (no numeric code, aborted,
 * timeouts, socket/spawn errors) mean the connection is suspect — drop it
 * so the next request reconnects (self-healing).
 */
function shouldDropClient(err: unknown): boolean {
  if (err !== null && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "number" && Number.isInteger(code)) {
      // JSON-RPC application errors (-32768..-32000 incl. -32600..-32603):
      // the server answered, the session is alive — keep it.
      if (code >= -32768 && code <= -32000) return false;
      // HTTP status codes (>= 400) from the SDK HTTP transports: drop.
      if (code >= 400) return true;
      // Other integer codes (e.g. StreamableHTTPError(-1)) fall through to
      // the AbortError / message heuristics below.
    }
    if ((err as { name?: unknown }).name === "AbortError") return true;
  }
  if (
    /connection|transport|closed|aborted|timed out|timeout|ECONN|socket|spawn|ENOENT/i.test(
      messageOf(err),
    )
  ) {
    return true;
  }
  // No code and no transport signature: assume the connection is suspect so
  // the next request reconnects (self-healing).
  return true;
}

/**
 * Parse `MCP2CLI_TIMEOUT_MS` when non-negative, else `undefined`. 0 is the
 * disabled sentinel (no timeout) and passes through unchanged, matching
 * DirectSpawnBackend's env parsing.
 */
function timeoutFromEnv(): number | undefined {
  const raw = Number.parseInt(process.env.MCP2CLI_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

/** Length-checked comparison to avoid throwing on mismatched sizes. */
function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length || ab.length === 0) return false;
  try {
    return timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

/**
 * Merge the parent process env with the server's configured env (server
 * wins). The result is passed to the spawned process only — env values are
 * never logged or included in error messages.
 */
function mergedEnv(serverEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(serverEnv)) {
    env[key] = value;
  }
  return env;
}

/**
 * Timeout passed to SDK request options. The disabled sentinel (0 /
 * Infinity) must not reach the SDK: `timeout: 0` would abort every request
 * immediately and Infinity overflows Node's timer (set to 1ms). Omitting it
 * lets the SDK apply its own default instead — mirroring
 * DirectSpawnBackend's `sdkTimeout` treatment. Any positive finite `ms`
 * passes through unchanged.
 */
function toSdkTimeout(ms: number): number | undefined {
  return ms > 0 && Number.isFinite(ms) ? ms : undefined;
}

/**
 * AbortSignal that fires after `ms`; call `cancel` to disarm it. A
 * non-positive or non-finite `ms` (0 / Infinity disabled sentinel) never
 * fires and sets no timer.
 */
function abortAfter(ms: number): {
  signal: AbortSignal;
  cancel: () => void;
} {
  const controller = new AbortController();
  if (!Number.isFinite(ms) || ms <= 0) {
    return { signal: controller.signal, cancel: () => {} };
  }
  const timer = setTimeout(() => controller.abort(), ms);
  // Don't keep the process alive just for the timeout handle.
  if (typeof timer.unref === "function") timer.unref();
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

interface ManagedClient {
  client: Client;
  serverId: string;
}

class DaemonImpl {
  private readonly server = net.createServer();
  private readonly sockets = new Set<net.Socket>();
  private readonly clients = new Map<string, ManagedClient>();
  private readonly connecting = new Map<string, Promise<ManagedClient>>();
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly authResolver:
    | ((server: ServerDef) => Promise<Record<string, string>>)
    | undefined;
  private readonly requestTimeoutMs: number;
  private readonly idleTtlMs: number;
  private readonly lockPath: string | undefined;
  private readonly lockValue: string | undefined;
  private readonly startedAt = Date.now();
  private idleDeadline = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private closeResolve!: () => void;
  private readonly closedPromise: Promise<void>;
  private readonly onSignal = (): void => {
    void this.close();
  };

  constructor(
    private readonly socketPath: string,
    private readonly tokenPath: string,
    private readonly token: string,
    private readonly platform: NodeJS.Platform,
    opts: {
      idleTtlMs: number;
      requestTimeoutMs: number;
      clientName: string;
      clientVersion: string;
      auth?: (server: ServerDef) => Promise<Record<string, string>>;
      lockPath?: string;
      lockValue?: string;
    },
  ) {
    this.authResolver = opts.auth;
    this.idleTtlMs = opts.idleTtlMs;
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.clientName = opts.clientName;
    this.clientVersion = opts.clientVersion;
    this.lockPath = opts.lockPath;
    this.lockValue = opts.lockValue;
    this.closedPromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });
    this.server.on("connection", (sock) => this.onConnection(sock));
    this.server.on("error", () => {
      // Binding errors are reported via listen(); runtime listener errors
      // must never throw.
    });
    process.once("SIGTERM", this.onSignal);
    process.once("SIGINT", this.onSignal);
  }

  handle(): DaemonHandle {
    return {
      socketPath: this.socketPath,
      tokenPath: this.tokenPath,
      token: this.token,
      close: () => this.close(),
      waitClosed: () => this.closedPromise,
      clientCount: () => this.clients.size,
    };
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
          reject(
            new Error(
              `mcp2cli: daemon already running (socket ${this.socketPath})`,
            ),
          );
        } else {
          reject(err);
        }
      };
      this.server.once("error", onError);
      this.server.listen(this.socketPath, () => {
        this.server.removeListener("error", onError);
        resolve();
      });
    });
    this.resetIdle();
  }

  async close(): Promise<void> {
    if (this.closed) return this.closedPromise;
    this.closed = true;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    process.removeListener("SIGTERM", this.onSignal);
    process.removeListener("SIGINT", this.onSignal);
    await new Promise<void>((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    for (const sock of this.sockets) sock.destroy();
    this.sockets.clear();
    const entries = [...this.clients.values()];
    this.clients.clear();
    this.connecting.clear();
    await Promise.allSettled(
      entries.map((entry) => entry.client.close().catch(() => {})),
    );
    // Best effort: remove our socket/token files so a later start does not
    // mistake them for a live daemon — but ONLY if they are still ours.
    // A restarted daemon may already have rebound the socket and written a
    // fresh token while we were tearing down clients; unlinking then would
    // orphan the live daemon (its socket/token vanish under it, so the
    // next caller spawns a second daemon while this one still lingers).
    try {
      const current = (await fs.readFile(this.tokenPath, "utf8")).trim();
      if (current === this.token) {
        if (this.platform !== "win32") {
          await fs.rm(this.socketPath, { force: true }).catch(() => {});
        }
        await fs.rm(this.tokenPath, { force: true }).catch(() => {});
      }
    } catch {
      // Token file unreadable/missing: nothing safe to clean up.
    }
    // Release the start lock, but only if we still hold it — a replacement
    // daemon's lock must never be removed by a dying predecessor.
    try {
      if (this.lockPath !== undefined && this.lockValue !== undefined) {
        const current = await fs.readFile(this.lockPath, "utf8").catch(() => null);
        if (current === this.lockValue) {
          await fs.rm(this.lockPath, { force: true }).catch(() => {});
        }
      }
    } catch {
      // Lock release is best effort.
    }
    this.closeResolve();
  }

  private resetIdle(): void {
    if (this.closed || this.idleTtlMs <= 0) return;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleDeadline = Date.now() + this.idleTtlMs;
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTtlMs);
    // The timer alone must not keep the process alive.
    if (typeof this.idleTimer.unref === "function") this.idleTimer.unref();
  }

  private onConnection(sock: net.Socket): void {
    this.sockets.add(sock);
    sock.setEncoding("utf8");
    let buffer = "";
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim().length === 0) continue;
        void this.onLine(sock, line);
      }
    });
    sock.on("close", () => {
      this.sockets.delete(sock);
    });
    sock.on("error", () => {
      // Per-connection errors are answered (or already answered) on the
      // request path; never let them throw.
    });
  }

  private async onLine(sock: net.Socket, line: string): Promise<void> {
    this.resetIdle();
    let req: DaemonRequest | null = null;
    try {
      req = JSON.parse(line) as DaemonRequest;
    } catch {
      this.respond(sock, null, false, undefined, "mcp2cli: daemon: invalid request");
      return;
    }
    const id = req?.id ?? null;
    if (!req || typeof req !== "object" || typeof req.op !== "string") {
      this.respond(sock, id, false, undefined, "mcp2cli: daemon: invalid request");
      return;
    }
    if (typeof req.token !== "string" || !tokensEqual(req.token, this.token)) {
      this.respond(sock, id, false, undefined, "mcp2cli: daemon: unauthorized");
      return;
    }
    try {
      const result = await this.withRequestTimeout(
        () => this.dispatch(req as DaemonRequest),
        this.effectiveTimeout((req as DaemonRequest).timeoutMs),
      );
      this.respond(sock, id, true, result, undefined);
      if ((req as DaemonRequest).op === "shutdown") {
        // Flush the response before tearing down.
        setImmediate(() => {
          void this.close();
        });
      }
    } catch (err) {
      this.respond(sock, id, false, undefined, messageOf(err));
    }
  }

  private respond(
    sock: net.Socket,
    id: string | number | null,
    ok: boolean,
    result: unknown,
    error: string | undefined,
  ): void {
    const payload: DaemonResponse =
      ok
        ? { id, ok: true, result }
        : { id, ok: false, error: error ?? "mcp2cli: daemon: request failed" };
    try {
      sock.write(JSON.stringify(payload) + "\n");
    } catch {
      // The peer went away; nothing left to do.
    }
  }

  private async dispatch(req: DaemonRequest): Promise<unknown> {
    switch (req.op) {
      case "ping":
        return {
          status: "pong",
          pid: process.pid,
          startedAt: new Date(this.startedAt).toISOString(),
          idleTtlMs: this.idleTtlMs,
          idleRemainingMs:
            this.idleDeadline > 0 ? Math.max(0, this.idleDeadline - Date.now()) : null,
          clients: this.clients.size,
          servers: [...this.clients.values()].map((entry) => entry.serverId),
        };
      case "shutdown":
        return "shutdown";
      case "listTools": {
        if (!req.server) throw new Error("mcp2cli: daemon: listTools requires server");
        return this.listTools(req.server, req.timeoutMs);
      }
      case "callTool": {
        if (!req.server) throw new Error("mcp2cli: daemon: callTool requires server");
        if (!req.tool) throw new Error("mcp2cli: daemon: callTool requires tool");
        return this.callTool(req.server, req.tool, req.args ?? {}, req.timeoutMs);
      }
      case "listResources": {
        if (!req.server) throw new Error("mcp2cli: daemon: listResources requires server");
        return this.listResources(req.server, req.timeoutMs);
      }
      case "listResourceTemplates": {
        if (!req.server) {
          throw new Error("mcp2cli: daemon: listResourceTemplates requires server");
        }
        return this.listResourceTemplates(req.server, req.timeoutMs);
      }
      case "readResource": {
        if (!req.server) throw new Error("mcp2cli: daemon: readResource requires server");
        if (!req.uri) throw new Error("mcp2cli: daemon: readResource requires uri");
        return this.readResource(req.server, req.uri, req.timeoutMs);
      }
      case "listPrompts": {
        if (!req.server) throw new Error("mcp2cli: daemon: listPrompts requires server");
        return this.listPrompts(req.server, req.timeoutMs);
      }
      case "getPrompt": {
        if (!req.server) throw new Error("mcp2cli: daemon: getPrompt requires server");
        if (!req.name) throw new Error("mcp2cli: daemon: getPrompt requires name");
        return this.getPrompt(req.server, req.name, req.promptArgs, req.timeoutMs);
      }
      default:
        throw new Error(`mcp2cli: daemon: unknown op: ${String(req.op)}`);
    }
  }

  private async withRequestTimeout<T>(
    task: () => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const ms = timeoutMs ?? this.requestTimeoutMs;
    // Disabled sentinel (0 / Infinity): no outer race, the task runs to
    // completion (inner SDK deadlines are disabled the same way).
    if (!Number.isFinite(ms) || ms <= 0) return task();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        task(),
        new Promise<T>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`mcp2cli: daemon: request timed out after ${ms}ms`)),
            ms,
          );
          if (typeof (timer as NodeJS.Timeout).unref === "function") {
            (timer as NodeJS.Timeout).unref();
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private clientKey(server: ServerDef): string {
    return `${server.id}\u0000${server.fingerprint}`;
  }

  /**
   * Return the persistent client for `server`, connecting on first use.
   * Entries with the same id but a different fingerprint are closed and
   * replaced (the server definition changed — reconnect).
   */
  private async getClient(server: ServerDef): Promise<Client> {
    const key = this.clientKey(server);
    const existing = this.clients.get(key);
    if (existing) return existing.client;
    const inflight = this.connecting.get(key);
    if (inflight) return (await inflight).client;
    const promise = this.connectFresh(server);
    this.connecting.set(key, promise);
    try {
      const managed = await promise;
      for (const [otherKey, other] of this.clients) {
        if (other.serverId === server.id && otherKey !== key) {
          this.clients.delete(otherKey);
          await other.client.close().catch(() => {});
        }
      }
      this.clients.set(key, managed);
      return managed.client;
    } finally {
      this.connecting.delete(key);
    }
  }

  /** Drop a cached client so the next request reconnects (self-healing). */
  private async dropClient(server: ServerDef): Promise<void> {
    const key = this.clientKey(server);
    const entry = this.clients.get(key);
    if (entry) {
      this.clients.delete(key);
      await entry.client.close().catch(() => {});
    }
  }

  private async connectFresh(server: ServerDef): Promise<ManagedClient> {
    if (server.transport.kind === "http") {
      return this.connectFreshHttp(server);
    }
    const client = new Client(
      { name: this.clientName, version: this.clientVersion },
      { capabilities: {} },
    );
    const { signal, cancel } = abortAfter(this.requestTimeoutMs);
    try {
      const transport = this.createTransport(server);
      try {
        await client.connect(transport, {
          signal,
          timeout: toSdkTimeout(this.requestTimeoutMs),
        });
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("mcp2cli: ")) throw err;
        // Never include env values — only the SDK error message, plus the
        // tail of the server's stderr (e.g. a crash traceback) when present.
        // Success paths never print stderr anywhere.
        const tail = stderrTailOf(transport);
        const suffix =
          tail.length > 0
            ? `\n--- server stderr (tail) ---\n${tail.slice(-STDERR_TAIL_REPORT_CHARS)}`
            : "";
        throw new Error(
          `mcp2cli: server "${server.id}": connect failed: ${messageOf(err)}${suffix}`,
        );
      }
      return { client, serverId: server.id };
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    } finally {
      cancel();
    }
  }

  /**
   * HTTP variant of {@link connectFresh}: resolves auth headers once, then
   * tries Streamable HTTP and retries once with legacy SSE (fresh client per
   * attempt). The persistent client is cached by `getClient` like stdio.
   */
  private async connectFreshHttp(server: ServerDef): Promise<ManagedClient> {
    let extraHeaders: Record<string, string> = {};
    if (this.authResolver && server.transport.kind === "http") {
      try {
        extraHeaders = await this.authResolver(server);
      } catch (err) {
        throw new Error(
          `mcp2cli: server "${server.id}": oauth: ${messageOf(err)}`,
        );
      }
    }
    const transport = server.transport;
    if (transport.kind !== "http") {
      throw new Error(`mcp2cli: server "${server.id}": not an http server`);
    }
    let url: URL;
    try {
      url = new URL(transport.url);
    } catch {
      // Never include header values (may be secrets) in the error.
      throw new Error(`mcp2cli: server "${server.id}": invalid http url`);
    }
    // Header values may contain secrets: pass through, never log.
    const headers = { ...transport.headers, ...extraHeaders };
    const { signal, cancel } = abortAfter(this.requestTimeoutMs);
    try {
      const client = await connectHttpWithFallback({
        attempts: [
          () => this.createTransport(server, extraHeaders),
          () => makeSse(url, headers),
        ],
        makeClient: () =>
          new Client(
            { name: this.clientName, version: this.clientVersion },
            { capabilities: {} },
          ),
        connect: (client, transport) =>
          client.connect(transport, {
            signal,
            timeout: toSdkTimeout(this.requestTimeoutMs),
          }),
        timeoutMs: this.requestTimeoutMs,
        serverId: server.id,
      });
      return { client, serverId: server.id };
    } finally {
      cancel();
    }
  }

  private createTransport(
    server: ServerDef,
    extraHeaders: Record<string, string> = {},
  ): StdioClientTransport | StreamableHTTPClientTransport {
    const transport = server.transport;
    if (transport.kind === "stdio") {
      // Spawn the command as-is; never use a shell. Cross-platform process
      // semantics are delegated to the SDK (cross-spawn, `shell: false`).
      // stderr is piped (never printed) and captured in a rolling per-
      // transport tail so connect failures can report server diagnostics.
      const stdioTransport = new StdioClientTransport({
        command: transport.command,
        args: transport.args,
        env: mergedEnv(transport.env),
        cwd: transport.cwd,
        stderr: "pipe",
      });
      stderrTails.set(stdioTransport, "");
      const errStream = stdioTransport.stderr;
      if (errStream) {
        errStream.on("data", (chunk: Buffer | string) => {
          appendStderrTail(
            stdioTransport,
            typeof chunk === "string" ? chunk : chunk.toString("utf8"),
          );
        });
      }
      return stdioTransport;
    }
    if (transport.kind === "http") {
      let url: URL;
      try {
        url = new URL(transport.url);
      } catch {
        // Never include header values (may be secrets) in the error.
        throw new Error(`mcp2cli: server "${server.id}": invalid http url`);
      }
      // Header values may contain secrets: pass through, never log.
      // Auth-resolved headers (e.g. OAuth Bearer) merge LAST.
      return makeStreamable(url, { ...transport.headers, ...extraHeaders });
    }
    const _exhaustive: never = transport;
    throw new Error(
      `mcp2cli: server "${server.id}": unsupported transport: ${JSON.stringify(_exhaustive)}`,
    );
  }

  /**
   * Per-request timeout for SDK operations: an explicit `timeoutMs` on the
   * request overrides the daemon default — a positive value as-is, 0 (or
   * Infinity) as the disabled sentinel (no timeout). Absent/invalid values
   * fall back to the daemon default. Connects always use the default
   * (session setup is not per-request work); a daemon default of 0 disables
   * connect timeouts too (same sentinel handling via {@link abortAfter} /
   * {@link toSdkTimeout}).
   */
  private effectiveTimeout(timeoutMs?: number): number {
    if (typeof timeoutMs === "number" && (timeoutMs === 0 || timeoutMs > 0)) {
      return timeoutMs;
    }
    return this.requestTimeoutMs;
  }

  private async listTools(server: ServerDef, timeoutMs?: number): Promise<ToolDef[]> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      const tools: ToolDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listTools"]>>;
        try {
          page = await client.listTools(cursor ? { cursor } : undefined, {
            signal,
            timeout: toSdkTimeout(ms),
          });
        } catch (err) {
          if (shouldDropClient(err)) await this.dropClient(server);
          throw new Error(
            `mcp2cli: server "${server.id}": listTools failed: ${messageOf(err)}`,
          );
        }
        for (const tool of page.tools) {
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
            outputSchema: tool.outputSchema as Record<string, unknown> | undefined,
            annotations: tool.annotations as ToolDef["annotations"],
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    } finally {
      cancel();
    }
  }

  private async callTool(
    server: ServerDef,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<CallResult> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      let raw: Awaited<ReturnType<Client["callTool"]>>;
      try {
        raw = await client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { signal, timeout: toSdkTimeout(ms) },
        );
      } catch (err) {
        if (shouldDropClient(err)) await this.dropClient(server);
        throw new Error(
          `mcp2cli: server "${server.id}": callTool "${toolName}" failed: ${messageOf(err)}`,
        );
      }
      const content = Array.isArray(raw.content) ? [...raw.content] : [];
      const result: CallResult = {
        content,
        isError: raw.isError === true,
      };
      if (isRecord(raw.structuredContent)) {
        result.structuredContent = raw.structuredContent;
      }
      return result;
    } finally {
      cancel();
    }
  }

  private async listResources(server: ServerDef, timeoutMs?: number): Promise<ResourceDef[]> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      const resources: ResourceDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listResources"]>>;
        try {
          page = await client.listResources(cursor ? { cursor } : undefined, {
            signal,
            timeout: toSdkTimeout(ms),
          });
        } catch (err) {
          if (shouldDropClient(err)) await this.dropClient(server);
          throw new Error(
            `mcp2cli: server "${server.id}": listResources failed: ${messageOf(err)}`,
          );
        }
        for (const resource of page.resources) {
          resources.push({
            uri: resource.uri,
            name: resource.name,
            ...(resource.description !== undefined
              ? { description: resource.description }
              : {}),
            ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return resources;
    } finally {
      cancel();
    }
  }

  private async listResourceTemplates(server: ServerDef, timeoutMs?: number): Promise<ResourceTemplateDef[]> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      const templates: ResourceTemplateDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listResourceTemplates"]>>;
        try {
          page = await client.listResourceTemplates(cursor ? { cursor } : undefined, {
            signal,
            timeout: toSdkTimeout(ms),
          });
        } catch (err) {
          if (shouldDropClient(err)) await this.dropClient(server);
          throw new Error(
            `mcp2cli: server "${server.id}": listResourceTemplates failed: ${messageOf(err)}`,
          );
        }
        for (const template of page.resourceTemplates) {
          templates.push({
            uriTemplate: template.uriTemplate,
            name: template.name,
            ...(template.description !== undefined
              ? { description: template.description }
              : {}),
            ...(template.mimeType !== undefined ? { mimeType: template.mimeType } : {}),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return templates;
    } finally {
      cancel();
    }
  }

  private async readResource(server: ServerDef, uri: string, timeoutMs?: number): Promise<ReadResourceResult> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      let raw: Awaited<ReturnType<Client["readResource"]>>;
      try {
        raw = await client.readResource({ uri }, {
          signal,
          timeout: toSdkTimeout(ms),
        });
      } catch (err) {
        if (shouldDropClient(err)) await this.dropClient(server);
        throw new Error(
          `mcp2cli: server "${server.id}": readResource "${uri}" failed: ${messageOf(err)}`,
        );
      }
      return { contents: Array.isArray(raw.contents) ? [...raw.contents] : [] };
    } finally {
      cancel();
    }
  }

  private async listPrompts(server: ServerDef, timeoutMs?: number): Promise<PromptDef[]> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      const prompts: PromptDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listPrompts"]>>;
        try {
          page = await client.listPrompts(cursor ? { cursor } : undefined, {
            signal,
            timeout: toSdkTimeout(ms),
          });
        } catch (err) {
          if (shouldDropClient(err)) await this.dropClient(server);
          throw new Error(
            `mcp2cli: server "${server.id}": listPrompts failed: ${messageOf(err)}`,
          );
        }
        for (const prompt of page.prompts) {
          prompts.push({
            name: prompt.name,
            ...(prompt.description !== undefined ? { description: prompt.description } : {}),
            ...(prompt.arguments !== undefined
              ? {
                  arguments: prompt.arguments.map((arg) => ({
                    name: arg.name,
                    ...(arg.description !== undefined ? { description: arg.description } : {}),
                    ...(arg.required !== undefined ? { required: arg.required } : {}),
                  })),
                }
              : {}),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return prompts;
    } finally {
      cancel();
    }
  }

  private async getPrompt(
    server: ServerDef,
    name: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<GetPromptResult> {
    const client = await this.getClient(server);
    const ms = this.effectiveTimeout(timeoutMs);
    const { signal, cancel } = abortAfter(ms);
    try {
      let raw: Awaited<ReturnType<Client["getPrompt"]>>;
      try {
        raw = await client.getPrompt({ name, arguments: toStringArgs(args) }, {
          signal,
          timeout: toSdkTimeout(ms),
        });
      } catch (err) {
        if (shouldDropClient(err)) await this.dropClient(server);
        throw new Error(
          `mcp2cli: server "${server.id}": getPrompt "${name}" failed: ${messageOf(err)}`,
        );
      }
      const result: GetPromptResult = {
        messages: Array.isArray(raw.messages) ? [...raw.messages] : [],
      };
      if (raw.description !== undefined) result.description = raw.description;
      return result;
    } finally {
      cancel();
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** MCP prompt arguments are string-valued; coerce passthrough args. */
function toStringArgs(
  args: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (args === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    out[key] = typeof value === "string" ? value : String(value);
  }
  return out;
}

/**
 * Start the daemon: refuse if a live daemon already answers on the socket,
 * and listen for requests. Returns a handle whose `close()` tears everything
 * down (also triggered by idle TTL, SIGTERM / SIGINT, or the `shutdown` op).
 *
 * Concurrency: a `daemon.lock` file (sibling of the token file) serializes
 * parallel starters. The token is generated up front so the lock value
 * already binds pid+token; the winner listens FIRST and only then publishes
 * the token file — a parallel loser can therefore neither clobber nor
 * delete the winner's token. On listen failure only our own lock is
 * released; the token file is never touched.
 */
export async function startDaemon(opts: StartDaemonOptions): Promise<DaemonHandle> {
  const ctx = opts.ctx;
  const socketPath = opts.socketPath ?? daemonSocketPath(ctx);
  const tokenPath = opts.tokenPath ?? daemonTokenPath(ctx);
  const idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const clientName = opts.clientName ?? DEFAULT_CLIENT_NAME;
  const clientVersion = opts.clientVersion ?? DEFAULT_CLIENT_VERSION;

  await fs.mkdir(path.dirname(tokenPath), { recursive: true });

  // Single-instance: if the token file names a live daemon, refuse to start.
  const oldToken = await fs
    .readFile(tokenPath, "utf8")
    .then((text) => text.trim(), () => null);
  if (oldToken) {
    const alive = await probeDaemon(socketPath, oldToken);
    if (alive) {
      throw new Error(`mcp2cli: daemon already running (socket ${socketPath})`);
    }
  }

  const token = randomBytes(32).toString("hex");
  const lockPath = daemonLockPath(tokenPath);
  const lockValue = `${process.pid}:${token}`;
  await acquireStartLock(lockPath, lockValue, socketPath);

  if (ctx.platform !== "win32") {
    // Stale socket from a dead daemon: unlink so we can bind. Runs AFTER
    // lock acquisition so a parallel starter cannot remove our socket while
    // we are the rightful holder.
    await fs.rm(socketPath, { force: true }).catch(() => {});
  }

  const daemon = new DaemonImpl(socketPath, tokenPath, token, ctx.platform, {
    idleTtlMs,
    requestTimeoutMs,
    clientName,
    clientVersion,
    auth: opts.auth,
    lockPath,
    lockValue,
  });
  try {
    await daemon.listen();
  } catch (err) {
    // Release only our own lock; NEVER touch the token file here — it may
    // already belong to the winning daemon.
    await releaseStartLock(lockPath, lockValue);
    throw err;
  }
  // A rival that stole our lock between acquire and listen owns the startup
  // now — stand down rather than serving as a second daemon.
  const holder = await fs.readFile(lockPath, "utf8").catch(() => null);
  if (holder !== lockValue) {
    await daemon.close();
    throw new Error(`mcp2cli: daemon already running (socket ${socketPath})`);
  }

  await fs.writeFile(tokenPath, token + "\n", { mode: 0o600 });
  // Enforce owner-only even when the file already existed.
  await fs.chmod(tokenPath, 0o600).catch(() => {});
  return daemon.handle();
}

/** Lock file guarding daemon startup (sibling of the token file). */
function daemonLockPath(tokenPath: string): string {
  return path.join(path.dirname(tokenPath), "daemon.lock");
}

/** A lock younger than this may belong to a winner that is still binding. */
const LOCK_FRESH_MS = 5000;
/** Grace wait between liveness re-probes of a fresh-looking lock holder. */
const LOCK_GRACE_WAIT_MS = 250;
/** How long to keep re-probing a fresh lock before declaring it stale. */
const LOCK_GRACE_TOTAL_MS = 2000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function alreadyRunning(socketPath: string): Error {
  return new Error(`mcp2cli: daemon already running (socket ${socketPath})`);
}

/** Ping the daemon at `socketPath` with `token`; true when it answers pong. */
async function probeDaemon(socketPath: string, token: string): Promise<boolean> {
  return sendDaemonRequest(
    socketPath,
    { id: "probe", token, op: "ping" },
    PROBE_TIMEOUT_MS,
  )
    .then(
      (res) =>
        res.ok === true &&
        (res.result === "pong" ||
          (typeof res.result === "object" &&
            res.result !== null &&
            (res.result as { status?: unknown }).status === "pong")),
    )
    .catch(() => false);
}

/** Extract the token half of a `pid:token` lock value (after first colon). */
function lockTokenOf(lockValue: string): string | null {
  const idx = lockValue.indexOf(":");
  if (idx < 0) return null;
  const token = lockValue.slice(idx + 1).trim();
  return token.length > 0 ? token : null;
}

/** Remove the lock only when it still holds our value. */
async function releaseStartLock(lockPath: string, lockValue: string): Promise<void> {
  try {
    const current = await fs.readFile(lockPath, "utf8").catch(() => null);
    if (current === lockValue) {
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }
  } catch {
    // Lock release is best effort.
  }
}

/**
 * Claim the startup lock. First try is atomic (`wx`); on EEXIST the existing
 * holder's token is pinged — alive means another daemon owns the startup and
 * we refuse. A dead holder's lock is removed and acquisition retried once,
 * except a fresh-looking lock is re-probed over a grace period first so we
 * never steal the lock from a winner that is still binding its socket.
 */
async function acquireStartLock(
  lockPath: string,
  lockValue: string,
  socketPath: string,
): Promise<void> {
  try {
    await fs.writeFile(lockPath, lockValue, { flag: "wx", mode: 0o600 });
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  }
  const holder = await fs.readFile(lockPath, "utf8").catch(() => null);
  if (holder === null) {
    // Vanished under us: retry once.
    try {
      await fs.writeFile(lockPath, lockValue, { flag: "wx", mode: 0o600 });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw alreadyRunning(socketPath);
      }
      throw err;
    }
  }
  const holderToken = lockTokenOf(holder);
  if (holderToken !== null && (await probeDaemon(socketPath, holderToken))) {
    throw alreadyRunning(socketPath);
  }
  if (holderToken === null) {
    // Unparseable lock content: someone holds the lock; refuse to steal it.
    throw alreadyRunning(socketPath);
  }
  // Dead holder — but a fresh lock may belong to a winner still binding:
  // re-probe over a grace period before declaring it stale.
  let fresh = false;
  try {
    const stat = await fs.stat(lockPath);
    fresh = Date.now() - stat.mtimeMs < LOCK_FRESH_MS;
  } catch {
    fresh = false;
  }
  if (fresh) {
    const deadline = Date.now() + LOCK_GRACE_TOTAL_MS;
    let current: string | null = holder;
    while (Date.now() < deadline) {
      await sleep(LOCK_GRACE_WAIT_MS);
      current = await fs.readFile(lockPath, "utf8").catch(() => null);
      if (current === null) break; // Released under us: claim below.
      if (current !== holder) {
        // A new holder claimed it: probe the new holder.
        const nextToken = lockTokenOf(current);
        if (nextToken !== null && (await probeDaemon(socketPath, nextToken))) {
          throw alreadyRunning(socketPath);
        }
        break;
      }
      const retryToken = lockTokenOf(current);
      if (retryToken !== null && (await probeDaemon(socketPath, retryToken))) {
        throw alreadyRunning(socketPath);
      }
    }
  }
  await fs.rm(lockPath, { force: true }).catch(() => {});
  try {
    await fs.writeFile(lockPath, lockValue, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw alreadyRunning(socketPath);
    }
    throw err;
  }
}

/**
 * Entry point for the spawned daemon process (`node dist/daemon/server.js`).
 * Derives paths from the process environment, serves until idle TTL, a
 * signal, or the `shutdown` op, then exits.
 */
export async function runDaemonMain(): Promise<void> {
  const ctx = defaultFsContext();
  const ttlRaw = Number.parseInt(process.env.MCP2CLI_DAEMON_TTL_MS ?? "", 10);
  const timeoutMs = timeoutFromEnv();
  const handle = await startDaemon({
    ctx,
    auth: createOAuthHeaderResolver(ctx),
    ...(Number.isFinite(ttlRaw) && ttlRaw > 0 ? { idleTtlMs: ttlRaw } : {}),
    ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
  });
  await handle.waitClosed();
}

const invokedAsMain = ((): boolean => {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry === "") return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
})();

// In a Bun-compiled binary every module shares one $bunfs URL/argv[1], so
// invokedAsMain would be true for the CLI entry too; the compiled entry
// dispatch (including __daemon self-invocation) lives in cli/main.ts.
if (invokedAsMain && !isCompiledBinary()) {
  runDaemonMain().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
