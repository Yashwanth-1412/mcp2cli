import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type {
  CallResult,
  ExecutionBackend,
  GetPromptResult,
  PromptDef,
  ReadResourceResult,
  ResourceDef,
  ResourceTemplateDef,
  ServerDef,
  ToolDef,
} from "../core/types.js";
import {
  connectHttpWithFallback,
  makeSse,
  makeStreamable,
} from "./httpTransport.js";

// HTTP servers are reached via Streamable HTTP with a one-time fallback to
// legacy SSE (`GET /sse` + `POST /messages`); see `./httpTransport.js`.

/** Constructor options for {@link DirectSpawnBackend}. */
export interface DirectSpawnOptions {
  /**
   * Per-operation timeout in milliseconds, applied to connect + request via
   * an AbortController. Defaults to 30s; 0 (or Infinity) disables it.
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

/** Rolling stderr capture window (chars) kept per spawned server process. */
const STDERR_TAIL_CHARS = 4096;
/** Max stderr tail chars appended to connect-failure errors. */
const STDERR_TAIL_REPORT_CHARS = 2048;

/**
 * Resolve the per-operation timeout: an explicit value wins, otherwise
 * `MCP2CLI_TIMEOUT_MS` (a non-negative integer) from the given env, else 30s.
 * 0 is the disabled sentinel (no timeout) and passes through unchanged;
 * invalid/negative env values fall back to the default. Exported for reuse
 * (daemon backend) and testing.
 */
export function resolveTimeoutMs(
  env: Record<string, string | undefined> = process.env,
  explicit?: number,
): number {
  if (explicit !== undefined) return explicit;
  const raw = env.MCP2CLI_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_TIMEOUT_MS;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * AbortSignal that fires after `ms`; call `cancel` to disarm it. A
 * non-positive or non-finite `ms` (0 / Infinity disabled sentinel) never
 * fires and sets no timer.
 */
function withTimeout(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  if (!Number.isFinite(ms) || ms <= 0) {
    return { signal: controller.signal, cancel: () => {} };
  }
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
    this.timeoutMs = resolveTimeoutMs(process.env, opts.timeoutMs);
    this.clientName = opts.clientName ?? DEFAULT_CLIENT_NAME;
    this.clientVersion = opts.clientVersion ?? DEFAULT_CLIENT_VERSION;
    this.auth = opts.auth;
  }

  /**
   * Timeout passed to SDK request options. The disabled sentinel (0 /
   * Infinity) must not reach the SDK: `timeout: 0` would abort every
   * request immediately and Infinity overflows Node's timer. Omitting it
   * lets the SDK apply its own default instead.
   */
  private get sdkTimeout(): number | undefined {
    return this.timeoutMs > 0 && Number.isFinite(this.timeoutMs)
      ? this.timeoutMs
      : undefined;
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
              timeout: this.sdkTimeout,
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
            timeout: this.sdkTimeout,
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

  async listResources(server: ServerDef): Promise<ResourceDef[]> {
    return this.withClient(server, "listResources", async (client, signal) => {
      const resources: ResourceDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listResources"]>>;
        try {
          page = await client.listResources(cursor ? { cursor } : undefined, {
            signal,
            timeout: this.sdkTimeout,
          });
        } catch (err) {
          throw new Error(
            `mcp2cli: server "${server.id}": listResources failed: ${messageOf(err)}`,
          );
        }
        for (const resource of page.resources) {
          resources.push({
            uri: resource.uri,
            name: resource.name,
            ...(resource.description !== undefined ? { description: resource.description } : {}),
            ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return resources;
    });
  }

  async listResourceTemplates(server: ServerDef): Promise<ResourceTemplateDef[]> {
    return this.withClient(server, "listResourceTemplates", async (client, signal) => {
      const templates: ResourceTemplateDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listResourceTemplates"]>>;
        try {
          page = await client.listResourceTemplates(cursor ? { cursor } : undefined, {
            signal,
            timeout: this.sdkTimeout,
          });
        } catch (err) {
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
    });
  }

  async readResource(server: ServerDef, uri: string): Promise<ReadResourceResult> {
    return this.withClient(server, `readResource "${uri}"`, async (client, signal) => {
      let raw: Awaited<ReturnType<Client["readResource"]>>;
      try {
        raw = await client.readResource({ uri }, {
          signal,
          timeout: this.sdkTimeout,
        });
      } catch (err) {
        throw new Error(
          `mcp2cli: server "${server.id}": readResource "${uri}" failed: ${messageOf(err)}`,
        );
      }
      return { contents: Array.isArray(raw.contents) ? [...raw.contents] : [] };
    });
  }

  async listPrompts(server: ServerDef): Promise<PromptDef[]> {
    return this.withClient(server, "listPrompts", async (client, signal) => {
      const prompts: PromptDef[] = [];
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<Client["listPrompts"]>>;
        try {
          page = await client.listPrompts(cursor ? { cursor } : undefined, {
            signal,
            timeout: this.sdkTimeout,
          });
        } catch (err) {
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
    });
  }

  async getPrompt(
    server: ServerDef,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<GetPromptResult> {
    return this.withClient(server, `getPrompt "${name}"`, async (client, signal) => {
      let raw: Awaited<ReturnType<Client["getPrompt"]>>;
      try {
        raw = await client.getPrompt({ name, arguments: toStringArgs(args) }, {
          signal,
          timeout: this.sdkTimeout,
        });
      } catch (err) {
        throw new Error(
          `mcp2cli: server "${server.id}": getPrompt "${name}" failed: ${messageOf(err)}`,
        );
      }
      const result: GetPromptResult = {
        messages: Array.isArray(raw.messages) ? [...raw.messages] : [],
      };
      if (raw.description !== undefined) result.description = raw.description;
      return result;
    });
  }

  private async createTransport(server: ServerDef): Promise<StdioClientTransport> {
    const transport = server.transport;
    if (transport.kind !== "stdio") {
      throw new Error(
        `mcp2cli: server "${server.id}": unsupported transport: ${transport.kind}`,
      );
    }
    // Spawn the command as-is; never use a shell. Cross-platform process
    // semantics (Windows quoting, PATHEXT/.cmd lookup) are delegated to
    // the SDK, which spawns via cross-spawn with `shell: false`.
    return new StdioClientTransport({
      command: transport.command,
      args: transport.args,
      env: mergedEnv(transport.env),
      cwd: transport.cwd,
      stderr: "pipe",
    });
  }

  /**
   * Parse the http URL for `server`. Never includes header values (may be
   * secrets) in the error.
   */
  private httpUrl(server: ServerDef): URL {
    const transport = server.transport;
    if (transport.kind !== "http") {
      throw new Error(`mcp2cli: server "${server.id}": not an http server`);
    }
    try {
      return new URL(transport.url);
    } catch {
      throw new Error(`mcp2cli: server "${server.id}": invalid http url`);
    }
  }

  /**
   * Static transport headers merged with fresh auth headers (auth wins on
   * key conflicts). Values may be secrets: passed through, never logged.
   */
  private async httpHeaders(server: ServerDef): Promise<Record<string, string>> {
    const transport = server.transport;
    if (transport.kind !== "http") return {};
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
    return { ...transport.headers, ...authHeaders };
  }

  /**
   * HTTP variant of {@link withClient}: tries Streamable HTTP, then retries
   * once with legacy SSE (fresh client per attempt). The op runs on the
   * first connected client; the client is always closed afterwards.
   */
  private async withHttpClient<T>(
    server: ServerDef,
    opName: string,
    op: (client: Client, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const url = this.httpUrl(server);
    const headers = await this.httpHeaders(server);
    const { signal, cancel } = withTimeout(this.timeoutMs);
    try {
      const client = await connectHttpWithFallback({
        attempts: [() => makeStreamable(url, headers), () => makeSse(url, headers)],
        makeClient: () => this.newClient(),
        connect: (c, transport) =>
          c.connect(transport, { signal, timeout: this.sdkTimeout }),
        timeoutMs: this.timeoutMs,
        serverId: server.id,
        opName,
      });
      try {
        return await op(client, signal);
      } finally {
        await client.close().catch(() => {});
      }
    } finally {
      cancel();
    }
  }

  private newClient(): Client {
    return new Client(
      { name: this.clientName, version: this.clientVersion },
      { capabilities: {} },
    );
  }

  private async withClient<T>(
    server: ServerDef,
    opName: string,
    op: (client: Client, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (server.transport.kind === "http") {
      return this.withHttpClient(server, opName, op);
    }
    const client = this.newClient();
    const { signal, cancel } = withTimeout(this.timeoutMs);
    let transport: StdioClientTransport | undefined;
    let stderrTail = "";
    try {
      transport = await this.createTransport(server);
      // Rolling capture of the server's stderr (pipe mode): attached before
      // connect so early startup errors are not lost. Never emitted on
      // success — only appended to connect-failure errors below.
      const stderrStream = transport.stderr;
      if (stderrStream) {
        stderrStream.on("data", (chunk: unknown) => {
          stderrTail = `${stderrTail}${String(chunk)}`.slice(-STDERR_TAIL_CHARS);
        });
      }
      try {
        await client.connect(transport, {
          signal,
          timeout: this.sdkTimeout,
        });
      } catch (err) {
        // createTransport errors already carry server context; avoid
        // double-wrapping them.
        if (err instanceof Error && err.message.startsWith("mcp2cli: ")) throw err;
        // Never include env/header values — only the SDK error message, plus
        // the server's recent stderr tail (often the real startup error).
        const tail = stderrTail.trim().slice(-STDERR_TAIL_REPORT_CHARS);
        const suffix = tail ? `\n--- server stderr (tail) ---\n${tail}` : "";
        throw new Error(
          `mcp2cli: server "${server.id}": ${opName}: connect failed: ${messageOf(err)}${suffix}`,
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
