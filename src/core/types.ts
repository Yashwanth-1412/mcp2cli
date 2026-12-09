/**
 * Core domain types for mcp2cli.
 *
 * These types are the contract between modules (harness adapters, registry,
 * schema compiler, runtime backends, skill generator, stats). Keep them
 * dependency-free and stable: parallel workstreams build against them.
 */

/** How to reach an MCP server. */
export type Transport =
  | {
      kind: "stdio";
      command: string;
      args: string[];
      /** Env values may be literal secrets from the source config; never log them. */
      env: Record<string, string>;
      cwd?: string;
    }
  | {
      kind: "http";
      url: string;
      /** Header values may contain secrets; never log them. */
      headers: Record<string, string>;
    };

/** Where a server definition came from (a harness config file). */
export interface SourceRef {
  /** Adapter id, e.g. "claude-code" | "cursor" | "codex" | "opencode". */
  harness: string;
  /** Absolute path of the config file it was read from. */
  path: string;
  /** Server key inside that file, e.g. the name under `mcpServers`. */
  key: string;
  scope: "global" | "project";
  /** Project root when scope === "project". */
  projectRoot?: string;
}

/**
 * A server as discovered in a harness config, before registry dedupe.
 * `displaySummary` is safe to print (no secrets, no env values).
 */
export interface DiscoveredServer {
  name: string;
  transport: Transport;
  enabled: boolean;
  /** Per-server backend override (see ServerDef.daemon). */
  daemon?: boolean;
  source: SourceRef;
  displaySummary: string;
}

/**
 * A canonical server in the registry. The same physical server discovered
 * via multiple harnesses collapses into one entry with several sourceRefs.
 */
export interface ServerDef {
  /** Stable registry id (slug). May be namespaced on conflict, e.g. "github-claude". */
  id: string;
  name: string;
  transport: Transport;
  enabled: boolean;
  sourceRefs: SourceRef[];
  /** Hash of canonical transport definition; used for dedupe/conflict detection. */
  fingerprint: string;
  /**
   * Opt-in OAuth for remote HTTP servers added manually (`mcp2cli add --oauth`).
   * When true, the auth header resolver attempts a Bearer token for this
   * server even if OAuth is not enabled globally via the environment.
   */
  oauth?: boolean;
  /**
   * Per-server backend override: false forces one-shot direct spawn,
   * true forces the persistent daemon. Undefined follows MCP2CLI_DAEMON
   * (default auto: daemon when the built daemon entry is runnable,
   * direct spawn otherwise — e.g. tsx source runs).
   */
  daemon?: boolean;
  /**
   * Registry-level default argument values (raw strings, coerced per
   * tool parameter at call time). Managed via `mcp2cli defaults`.
   */
  defaults?: Record<string, string>;
}

/** One tool as advertised by an MCP server (`tools/list` entry). */
export interface ToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

/** Result of an MCP `tools/call`, normalized across transports. */
export interface CallResult {
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

/** One resource as advertised by an MCP server (`resources/list` entry). */
export interface ResourceDef {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

/** One resource template as advertised by an MCP server. */
export interface ResourceTemplateDef {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
}

/** One argument accepted by an MCP prompt. */
export interface PromptArgumentDef {
  name: string;
  description?: string;
  required?: boolean;
}

/** One prompt as advertised by an MCP server (`prompts/list` entry). */
export interface PromptDef {
  name: string;
  description?: string;
  arguments?: PromptArgumentDef[];
}

/** One prompt message: passthrough object, never interpreted locally. */
export type PromptMessage = unknown;

/** Result of an MCP `resources/read`: contents passthrough. */
export interface ReadResourceResult {
  contents: unknown[];
}

/** Result of an MCP `prompts/get`: description plus passthrough messages. */
export interface GetPromptResult {
  description?: string;
  messages: PromptMessage[];
}

/**
 * Pluggable execution layer. v0.1 ships DirectSpawnBackend; an auto-idle
 * DaemonBackend implements the same interface in v1.0. The CLI, schema
 * cache and stats layers must not care which backend served a call.
 */
export interface ExecutionBackend {
  listTools(server: ServerDef): Promise<ToolDef[]>;
  callTool(
    server: ServerDef,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallResult>;
  dispose(): Promise<void>;
  listResources?(server: ServerDef): Promise<ResourceDef[]>;
  listResourceTemplates?(server: ServerDef): Promise<ResourceTemplateDef[]>;
  readResource?(server: ServerDef, uri: string): Promise<ReadResourceResult>;
  listPrompts?(server: ServerDef): Promise<PromptDef[]>;
  getPrompt?(
    server: ServerDef,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<GetPromptResult>;
}

/**
 * One local usage record for `mcp2cli stats`.
 *
 * Privacy contract: stats are stored ONLY on the user's machine
 * (append-only JSONL under the cache dir). Nothing is ever uploaded;
 * there is no telemetry. Never record argument values, env values,
 * or response bodies — sizes and outcomes only.
 */
export interface StatsEvent {
  /** ISO timestamp. */
  ts: string;
  serverId: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  /** Byte length of the JSON arguments sent. */
  requestBytes: number;
  /** Byte length of the result payload returned to the caller. */
  responseBytes: number;
  /** True when output shaping truncated the response. */
  truncated: boolean;
  /** Backend that served the call (statistics/diagnostics only). */
  backend?: "daemon" | "direct";
  error?: string;
}

/** Injectable filesystem context (keeps adapters pure and testable). */
export interface FsContext {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
}
