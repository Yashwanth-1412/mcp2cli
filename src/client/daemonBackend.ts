/**
 * Daemon-backed {@link ExecutionBackend}.
 *
 * Routes `listTools` / `callTool` through the persistent local daemon
 * (`src/daemon/server.ts`) so stdio servers stay connected across calls.
 * On first use it pings the daemon socket and, when unreachable, spawns the
 * daemon process (`node <daemonEntry>`) and polls for readiness.
 *
 * `dispose()` is a no-op — the daemon is shared and outlives any one backend.
 * Use `closeDaemon()` to ask the daemon to shut down (tests / teardown).
 *
 * Fallback: ONLY when `fallbackToDirectSpawn` is true (default false), a
 * daemon spawn/connect failure delegates the operation to
 * {@link DirectSpawnBackend}. Daemon-reported operation errors (bad server,
 * unknown tool, bad token) never fall back — they are rethrown as-is.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { createOAuthHeaderResolver } from "../auth/oauth.js";
import { DAEMON_SELF_ARG, isCompiledBinary } from "../core/compiled.js";
import { cacheDir } from "../core/paths.js";
import type {
  CallResult,
  ExecutionBackend,
  FsContext,
  GetPromptResult,
  PromptDef,
  ReadResourceResult,
  ResourceDef,
  ResourceTemplateDef,
  ServerDef,
  ToolDef,
} from "../core/types.js";
import {
  daemonSocketPath,
  daemonTokenPath,
  sendDaemonRequest,
  type DaemonOp,
  type DaemonResponse,
} from "../daemon/server.js";
import { DirectSpawnBackend } from "./directSpawn.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How long to poll for the spawned daemon before giving up. */
const DEFAULT_SPAWN_TIMEOUT_MS = 5000;
const PING_TIMEOUT_MS = 2000;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Default timeout: `MCP2CLI_TIMEOUT_MS` when positive, else 30s. */
function defaultRequestTimeoutMs(overrideMs?: number): number {
  if (typeof overrideMs === "number") return overrideMs;
  const raw = Number.parseInt(process.env.MCP2CLI_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_REQUEST_TIMEOUT_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Thrown for daemon transport problems: unreachable socket, spawn failure,
 * startup timeout, shutdown failure. Operation errors reported BY the daemon
 * (server down, unknown tool, unauthorized) are plain Errors and — by design —
 * never trigger the direct-spawn fallback.
 */
export class DaemonUnavailableError extends Error {
  override name = "DaemonUnavailableError";
}

/** Constructor options for {@link DaemonBackend}. */
export interface DaemonBackendOptions {
  /** Filesystem context used to derive the socket/token paths. */
  ctx: FsContext;
  /** Override the daemon socket path (default: derived from `ctx`). */
  daemonSocketPath?: string;
  /** Override the daemon token file path (default: derived from `ctx`). */
  tokenPath?: string;
  /**
   * Explicit auth token instead of reading the token file. Useful in tests
   * (e.g. to assert that a wrong token is rejected).
   */
  token?: string;
  /**
   * Daemon entry file spawned with `process.execPath`. Defaults to
   * `../daemon/server.js` relative to this module (correct for the built
   * `dist/` layout). In a Bun-compiled binary the default is `''`, the
   * self-spawn sentinel: the binary is re-invoked with `DAEMON_SELF_ARG`.
   */
  daemonEntry?: string;
  /** Per-request timeout in ms. Default 30s. */
  requestTimeoutMs?: number;
  /** How long to poll for a spawned daemon. Default 5s. */
  spawnTimeoutMs?: number;
  /** Spawn the daemon when unreachable. Default true. */
  autoStart?: boolean;
  /**
   * Delegate to {@link DirectSpawnBackend} on daemon spawn/connect failure.
   * Default false.
   */
  fallbackToDirectSpawn?: boolean;
}

/** Default daemon entry for the built layout (`dist/client/` sibling). */
function defaultDaemonEntry(): string {
  // Compiled binary: `''` is the self-spawn sentinel (the binary re-invokes
  // itself with DAEMON_SELF_ARG); there is no sibling entry file.
  if (isCompiledBinary()) return "";
  try {
    return fileURLToPath(new URL("../daemon/server.js", import.meta.url));
  } catch {
    return "";
  }
}

export class DaemonBackend implements ExecutionBackend {
  private readonly ctx: FsContext;
  private readonly socketPath: string;
  private readonly tokenPath: string;
  private readonly tokenOverride: string | undefined;
  private readonly daemonEntry: string;
  private readonly requestTimeoutMs: number;
  private readonly spawnTimeoutMs: number;
  private readonly autoStart: boolean;
  private readonly fallbackToDirectSpawn: boolean;
  private directBackend: DirectSpawnBackend | undefined;
  private nextId = 1;

  constructor(opts: DaemonBackendOptions) {
    this.ctx = opts.ctx;
    this.socketPath = opts.daemonSocketPath ?? daemonSocketPath(opts.ctx);
    this.tokenPath = opts.tokenPath ?? daemonTokenPath(opts.ctx);
    this.tokenOverride = opts.token;
    this.daemonEntry = opts.daemonEntry ?? defaultDaemonEntry();
    this.requestTimeoutMs = defaultRequestTimeoutMs(opts.requestTimeoutMs);
    this.spawnTimeoutMs = opts.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
    this.autoStart = opts.autoStart ?? true;
    this.fallbackToDirectSpawn = opts.fallbackToDirectSpawn ?? false;
  }

  async listTools(server: ServerDef): Promise<ToolDef[]> {
    try {
      return await this.send<ToolDef[]>("listTools", server);
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.direct().listTools(server);
      }
      throw err;
    }
  }

  async callTool(
    server: ServerDef,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallResult> {
    try {
      return await this.send<CallResult>("callTool", server, {
        tool: toolName,
        args,
      });
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.direct().callTool(server, toolName, args);
      }
      throw err;
    }
  }

  async listResources(server: ServerDef): Promise<ResourceDef[]> {
    try {
      return await this.send<ResourceDef[]>("listResources", server);
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.directListResources(server);
      }
      throw err;
    }
  }

  async listResourceTemplates(server: ServerDef): Promise<ResourceTemplateDef[]> {
    try {
      return await this.send<ResourceTemplateDef[]>("listResourceTemplates", server);
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.directListResourceTemplates(server);
      }
      throw err;
    }
  }

  async readResource(server: ServerDef, uri: string): Promise<ReadResourceResult> {
    try {
      return await this.send<ReadResourceResult>("readResource", server, { uri });
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.directReadResource(server, uri);
      }
      throw err;
    }
  }

  async listPrompts(server: ServerDef): Promise<PromptDef[]> {
    try {
      return await this.send<PromptDef[]>("listPrompts", server);
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.directListPrompts(server);
      }
      throw err;
    }
  }

  async getPrompt(
    server: ServerDef,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<GetPromptResult> {
    try {
      return await this.send<GetPromptResult>("getPrompt", server, {
        name,
        promptArgs: args,
      });
    } catch (err) {
      if (this.fallbackToDirectSpawn && err instanceof DaemonUnavailableError) {
        return this.directGetPrompt(server, name, args);
      }
      throw err;
    }
  }

  async dispose(): Promise<void> {
    // The daemon is shared across backends; nothing per-instance to tear down.
  }

  /** Ensure the daemon is running (spawn if needed). Used by `mcp2cli daemon restart`. */
  async start(): Promise<void> {
    await this.ensureDaemon();
  }

  /**
   * Ask the daemon to shut down (sends the `shutdown` op). Used by tests and
   * explicit teardown; normal callers should leave the shared daemon running.
   */
  async closeDaemon(): Promise<void> {
    const token = await this.readToken();
    if (!token) {
      throw new DaemonUnavailableError(
        `mcp2cli: daemon: no token at ${this.tokenPath}`,
      );
    }
    let response: DaemonResponse;
    try {
      response = await sendDaemonRequest(
        this.socketPath,
        { id: `shutdown-${this.nextId++}`, token, op: "shutdown", timeoutMs: this.requestTimeoutMs },
        this.requestTimeoutMs,
      );
    } catch (err) {
      throw new DaemonUnavailableError(
        `mcp2cli: daemon: shutdown failed: ${messageOf(err)}`,
      );
    }
    if (!response.ok) throw new Error(response.error);
  }

  private direct(): DirectSpawnBackend {
    if (!this.directBackend) {
      this.directBackend = new DirectSpawnBackend({
        timeoutMs: this.requestTimeoutMs,
        auth: createOAuthHeaderResolver(this.ctx),
      });
    }
    return this.directBackend;
  }

  private directListResources(server: ServerDef): Promise<ResourceDef[]> {
    const direct = this.direct();
    if (!direct.listResources) {
      throw new DaemonUnavailableError("mcp2cli: daemon: listResources not supported");
    }
    return direct.listResources(server);
  }

  private directListResourceTemplates(server: ServerDef): Promise<ResourceTemplateDef[]> {
    const direct = this.direct();
    if (!direct.listResourceTemplates) {
      throw new DaemonUnavailableError("mcp2cli: daemon: listResourceTemplates not supported");
    }
    return direct.listResourceTemplates(server);
  }

  private directReadResource(server: ServerDef, uri: string): Promise<ReadResourceResult> {
    const direct = this.direct();
    if (!direct.readResource) {
      throw new DaemonUnavailableError("mcp2cli: daemon: readResource not supported");
    }
    return direct.readResource(server, uri);
  }

  private directListPrompts(server: ServerDef): Promise<PromptDef[]> {
    const direct = this.direct();
    if (!direct.listPrompts) {
      throw new DaemonUnavailableError("mcp2cli: daemon: listPrompts not supported");
    }
    return direct.listPrompts(server);
  }

  private directGetPrompt(
    server: ServerDef,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<GetPromptResult> {
    const direct = this.direct();
    if (!direct.getPrompt) {
      throw new DaemonUnavailableError("mcp2cli: daemon: getPrompt not supported");
    }
    return direct.getPrompt(server, name, args);
  }

  private async send<T>(
    op: DaemonOp,
    server: ServerDef,
    extra?: {
      tool?: string;
      args?: Record<string, unknown>;
      uri?: string;
      name?: string;
      promptArgs?: Record<string, unknown>;
    },
  ): Promise<T> {
    const { token } = await this.ensureDaemon();
    let response: DaemonResponse;
    try {
      response = await sendDaemonRequest(
        this.socketPath,
        {
          id: `${process.pid}-${this.nextId++}`,
          token,
          op,
          server,
          ...extra,
          timeoutMs: this.requestTimeoutMs,
        },
        this.requestTimeoutMs,
      );
    } catch (err) {
      throw new DaemonUnavailableError(
        `mcp2cli: daemon: request "${op}" failed: ${messageOf(err)}`,
      );
    }
    // The daemon mirrors DirectSpawnBackend's server-context wording, so
    // rethrow verbatim to preserve it.
    if (!response.ok) throw new Error(response.error);
    return response.result as T;
  }

  private async ensureDaemon(): Promise<{ token: string }> {
    const ping = await this.tryPing(await this.readToken());
    if (ping === "pong") {
      return { token: (await this.readToken()) as string };
    }
    if (ping === "rejected") {
      // The daemon answered but refused our token: an auth problem, not an
      // availability problem — never spawn or fall back, just report it.
      throw new Error("mcp2cli: daemon: unauthorized");
    }
    if (!this.autoStart) {
      throw new DaemonUnavailableError(
        `mcp2cli: daemon: cannot connect at ${this.socketPath} (auto-start disabled)`,
      );
    }
    this.spawnDaemonProcess();
    const deadline = Date.now() + this.spawnTimeoutMs;
    while (Date.now() < deadline) {
      const state = await this.tryPing(await this.readToken());
      if (state === "pong") {
        return { token: (await this.readToken()) as string };
      }
      if (state === "rejected") {
        throw new Error("mcp2cli: daemon: unauthorized");
      }
      await sleep(100);
    }
    throw new DaemonUnavailableError(
      `mcp2cli: daemon: failed to start daemon (timed out after ${this.spawnTimeoutMs}ms)`,
    );
  }

  private async readToken(): Promise<string | null> {
    if (this.tokenOverride !== undefined) return this.tokenOverride;
    try {
      const text = (await fs.readFile(this.tokenPath, "utf8")).trim();
      return text.length > 0 ? text : null;
    } catch {
      return null;
    }
  }

  private async tryPing(
    token: string | null,
  ): Promise<"pong" | "rejected" | "unreachable"> {
    if (!token) return "unreachable";
    try {
      const response = await sendDaemonRequest(
        this.socketPath,
        { id: `ping-${this.nextId++}`, token, op: "ping", timeoutMs: this.requestTimeoutMs },
        PING_TIMEOUT_MS,
      );
      if (
        response.ok &&
        (response.result === "pong" ||
          (typeof response.result === "object" &&
            response.result !== null &&
            (response.result as { status?: unknown }).status === "pong"))
      ) {
        return "pong";
      }
      return "rejected";
    } catch {
      return "unreachable";
    }
  }

  private spawnDaemonProcess(): void {
    if (!this.daemonEntry && !isCompiledBinary()) {
      throw new DaemonUnavailableError(
        "mcp2cli: daemon: no daemon entry configured",
      );
    }
    // Detached + ignored stdio so the daemon outlives this process. It
    // derives its socket/token paths from the environment, so pin the cache
    // dir explicitly — `ctx` may differ from the process environment (tests).
    try {
      const args = this.daemonEntry === "" ? [DAEMON_SELF_ARG] : [this.daemonEntry];
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: "ignore",
        // Propagate injected ctx env (e.g. MCP2CLI_OAUTH) so the daemon
        // resolves auth exactly as the CLI was configured.
        env: {
          ...process.env,
          ...Object.fromEntries(
            Object.entries(this.ctx.env).filter(([, v]) => v !== undefined),
          ),
          MCP2CLI_CACHE_DIR: cacheDir(this.ctx),
        },
      });
      child.unref();
      child.on("error", () => {
        // Poll loop below reports the failure as a timeout.
      });
    } catch (err) {
      throw new DaemonUnavailableError(
        `mcp2cli: daemon: failed to spawn daemon: ${messageOf(err)}`,
      );
    }
  }
}
