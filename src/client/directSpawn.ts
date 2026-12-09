import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  CallResult,
  ExecutionBackend,
  ServerDef,
  ToolDef,
} from "../core/types.js";

// NOTE: No SSE transport yet. The legacy SSE client transport is deprecated
// in the MCP spec; a server with an `http` transport always uses Streamable
// HTTP here. SSE support (if ever needed) would be a separate transport kind.

/** Constructor options for {@link DirectSpawnBackend}. */
export interface DirectSpawnOptions {
  /**
   * Per-operation timeout in milliseconds, applied to connect + request via
   * an AbortController. Defaults to 30s.
   */
  timeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
  /**
   * Optional per-server auth headers, resolved fresh for every operation
   * (so expiring OAuth tokens are refreshed on demand). The returned headers
   * are merged LAST over the static transport headers, so auth wins on key
   * conflicts. Values may be secrets: they are passed through and never logged.
   *
   * Integration note: this manual-header path is used INSTEAD of the SDK
   * `StreamableHTTPClientTransport` `authProvider` option (which needs a
   * connect → UnauthorizedError → finishAuth → reconnect dance that a
   * one-shot spawn-per-call backend cannot park between calls). The OAuth
   * provider in `src/auth/oauth.ts` implements the SDK `OAuthClientProvider`
   * interface for future (daemon) transport use; DirectSpawn stays on headers.
   */
  auth?: (server: ServerDef) => Promise<Record<string, string>>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CLIENT_NAME = "mcp2cli";
const DEFAULT_CLIENT_VERSION = "0.1.0";

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** AbortSignal that fires after `ms`; call `cancel` to disarm it. */
function withTimeout(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // Don't keep the process alive just for the timeout handle.
  if (typeof timer.unref === "function") timer.unref();
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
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
 * One-shot MCP execution backend: every operation creates a fresh SDK
 * client, connects, performs a single operation, and closes (finally), so a
 * spawned server process is reliably reaped even on failure.
 *
 * `dispose()` is a no-op (safe to call anytime) because no client or process
 * is retained between operations.
 */
export class DirectSpawnBackend implements ExecutionBackend {
  private readonly timeoutMs: number;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly auth?: (server: ServerDef) => Promise<Record<string, string>>;

  constructor(opts: DirectSpawnOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.clientName = opts.clientName ?? DEFAULT_CLIENT_NAME;
    this.clientVersion = opts.clientVersion ?? DEFAULT_CLIENT_VERSION;
    this.auth = opts.auth;
  }

  async listTools(server: ServerDef): Promise<ToolDef[]> {
    return this.withClient(
      server,
      "listTools",
      async (client, signal) => {
        const tools: ToolDef[] = [];
        let cursor: string | undefined;
        do {
          let page: Awaited<ReturnType<Client["listTools"]>>;
          try {
            page = await client.listTools(cursor ? { cursor } : undefined, {
              signal,
              timeout: this.timeoutMs,
            });
          } catch (err) {
            throw new Error(
              `mcp2cli: server "${server.id}": listTools failed: ${messageOf(err)}`,
            );
          }
          for (const tool of page.tools) {
            tools.push({
              name: tool.name,
              description: tool.description,
              inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
              outputSchema: tool.outputSchema as
                | Record<string, unknown>
                | undefined,
              annotations: tool.annotations as ToolDef["annotations"],
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      },
    );
  }

  async callTool(
    server: ServerDef,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallResult> {
    return this.withClient(
      server,
      `callTool "${toolName}"`,
      async (client, signal) => {
        let raw: Awaited<ReturnType<Client["callTool"]>>;
        try {
          raw = await client.callTool({ name: toolName, arguments: args }, undefined, {
            signal,
            timeout: this.timeoutMs,
          });
        } catch (err) {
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
      },
    );
  }

  async dispose(): Promise<void> {
    // One-shot backend: nothing is retained between operations.
  }

  private async createTransport(server: ServerDef): Promise<StdioClientTransport | StreamableHTTPClientTransport> {
    const transport = server.transport;
    if (transport.kind === "stdio") {
      // Spawn the command as-is; never use a shell. Cross-platform process
      // semantics (Windows quoting, PATHEXT/.cmd lookup) are delegated to
      // the SDK, which spawns via cross-spawn with `shell: false`.
      return new StdioClientTransport({
        command: transport.command,
        args: transport.args,
        env: mergedEnv(transport.env),
        cwd: transport.cwd,
        stderr: "ignore",
      });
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
      // `auth` headers merge LAST so fresh tokens win over static config.
      let authHeaders: Record<string, string> = {};
      if (this.auth) {
        try {
          authHeaders = await this.auth(server);
        } catch (err) {
          throw new Error(
            `mcp2cli: server "${server.id}": auth failed: ${messageOf(err)}`,
          );
        }
      }
      return new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { ...transport.headers, ...authHeaders } },
      });
    }
    const _exhaustive: never = transport;
    throw new Error(
      `mcp2cli: server "${server.id}": unsupported transport: ${JSON.stringify(_exhaustive)}`,
    );
  }

  private async withClient<T>(
    server: ServerDef,
    opName: string,
    op: (client: Client, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const client = new Client(
      { name: this.clientName, version: this.clientVersion },
      { capabilities: {} },
    );
    const { signal, cancel } = withTimeout(this.timeoutMs);
    try {
      try {
        await client.connect(await this.createTransport(server), {
          signal,
          timeout: this.timeoutMs,
        });
      } catch (err) {
        // createTransport errors already carry server context; avoid
        // double-wrapping them.
        if (err instanceof Error && err.message.startsWith("mcp2cli: ")) throw err;
        // Never include env/header values — only the SDK error message.
        throw new Error(
          `mcp2cli: server "${server.id}": ${opName}: connect failed: ${messageOf(err)}`,
        );
      }
      return await op(client, signal);
    } finally {
      cancel();
      // Reap the spawned process / tear down the session. Never mask the
      // operation's own result with a close error.
      await client.close().catch(() => {});
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
