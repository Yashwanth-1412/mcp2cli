import { statsPath } from "../core/paths.js";
import type { ExecutionBackend, ServerDef, StatsEvent, ToolDef } from "../core/types.js";
import { createBackend } from "./backend.js";
import type { FsContext } from "../core/types.js";
import { expandedResolvedServer } from "../registry/resolve.js";
import {
  applyFields,
  applyHead,
  formatValue,
  truncateBytes,
  unwrapResult,
} from "../output/output.js";
import { validateArgs } from "../schema/schema.js";
import { loadSchemaCache, saveSchemaCache, schemaHash } from "../schema/cache.js";
import type { SchemaCacheEntry } from "../schema/cache.js";
import { appendEvent } from "../stats/stats.js";
import { expandStringMap, lookupFromRecord } from "./envexpand.js";
import { CliError, err, out, readStdinText, stdoutIsTTY } from "./io.js";
import type { CliIo } from "./io.js";
import { parseToolArgs, serverHelpText, toolHelpText } from "./toolargs.js";

/**
 * Dynamic `<server> <tool>` execution: cache lookup (probe when missing),
 * flag parsing, validation, env expansion, timed backend call with one
 * schema-refresh retry, stats recording, and shaped output.
 */

const RETRY_PATTERN = /-32602|not found|unknown tool/i;

/** Copy of `server` with `${VAR}` / `${VAR:-default}` refs expanded. */
export function serverWithExpandedEnv(server: ServerDef, ctx: FsContext): ServerDef {
  const lookup = lookupFromRecord(ctx.env);
  if (server.transport.kind === "stdio") {
    return {
      ...server,
      transport: {
        ...server.transport,
        env: expandStringMap(server.transport.env, lookup),
      },
    };
  }
  return {
    ...server,
    transport: {
      ...server.transport,
      headers: expandStringMap(server.transport.headers, lookup),
    },
  };
}

/**
 * Load the schema cache, probing the server (`tools/list`) first when the
 * cache is missing. Throws CliError (exit 1) when the probe fails.
 */
export async function ensureSchemaCache(
  ctx: FsContext,
  server: ServerDef,
): Promise<SchemaCacheEntry> {
  const cached = loadSchemaCache(ctx, server.id);
  if (cached) return cached;
  const backend = createBackend(ctx);
  try {
    const tools = await backend.listTools(expandedResolvedServer(ctx, server));
    return saveSchemaCache(ctx, server.id, tools);
  } catch (error) {
    throw new CliError(
      `mcp2cli: cannot list tools for server "${server.id}": ${messageOf(error)}`,
      1,
    );
  } finally {
    await backend.dispose();
  }
}

/** Server-level dispatch: `mcp2cli <server> [--list|--search|--help]`. */
export async function runServerLevel(
  ctx: FsContext,
  io: CliIo,
  server: ServerDef,
  args: string[],
): Promise<number> {
  const cache = await ensureSchemaCache(ctx, server);
  const [first, second] = args;
  if (first === undefined || first === "--list") {
    for (const tool of [...cache.tools].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      out(io, tool.description ? `${tool.name} — ${tool.description}` : tool.name);
    }
    return 0;
  }
  if (first === "--help" || first === "-h") {
    io.stdout(serverHelpText(server.id, cache.tools));
    return 0;
  }
  if (first === "--search") {
    if (!second) throw new CliError(`usage: mcp2cli ${server.id} --search <query>`);
    const query = second.toLowerCase();
    const hits = cache.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(query) ||
        (tool.description ?? "").toLowerCase().includes(query),
    );
    for (const tool of hits) {
      out(io, tool.description ? `${tool.name} — ${tool.description}` : tool.name);
    }
    return 0;
  }
  throw new CliError(
    `unknown tool ${JSON.stringify(first)} for server "${server.id}" ` +
      `(run \`mcp2cli ${server.id} --list\` to see available tools)`,
    2,
  );
}

/** Execute `mcp2cli <server> <tool> [flags]`. Returns the process exit code. */
export async function runToolCall(
  ctx: FsContext,
  io: CliIo,
  server: ServerDef,
  toolName: string,
  rawArgs: string[],
): Promise<number> {
  let cache = await ensureSchemaCache(ctx, server);
  let tool: ToolDef | undefined = cache.tools.find((entry) => entry.name === toolName);

  // Unknown tool: refresh once in case the server redeployed, then give up
  // with a helpful list.
  if (!tool) {
    const refreshed = await tryRefreshTools(ctx, server);
    if (refreshed && refreshed.schemaHash !== cache.schemaHash) {
      cache = refreshed;
      tool = cache.tools.find((entry) => entry.name === toolName);
    }
    if (!tool) {
      const names = cache.tools.map((entry) => entry.name).join(", ") || "(no tools cached)";
      throw new CliError(
        `unknown tool ${JSON.stringify(toolName)} for server "${server.id}". Available: ${names}`,
        2,
      );
    }
  }

  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    io.stdout(toolHelpText(server.id, tool));
    return 0;
  }

  let stdinText: string | undefined = io.stdinText;
  if (rawArgs.includes("--stdin") && stdinText === undefined) {
    stdinText = await readStdinText(io);
  }
  const parsed = parseToolArgs(rawArgs, tool, { stdinText });

  const validation = validateArgs(tool, parsed.values);
  if (!validation.ok) {
    throw new CliError(
      `invalid arguments for "${toolName}":\n  - ${validation.errors.join("\n  - ")}`,
      2,
    );
  }

  const backend = createBackend(ctx);
  const expanded = expandedResolvedServer(ctx, server);
  const requestBytes = Buffer.byteLength(JSON.stringify(parsed.values), "utf8");
  const startedAt = Date.now();
  const finish = (responseBytes: number, truncated: boolean, ok: boolean, error?: string) =>
    recordCall(ctx, {
      serverId: server.id,
      tool: toolName,
      durationMs: Date.now() - startedAt,
      requestBytes,
      responseBytes,
      truncated,
      ok,
      error,
    });
  let raw: Awaited<ReturnType<ExecutionBackend["callTool"]>>;
  try {
    raw = await backend.callTool(expanded, toolName, parsed.values);
  } catch (error) {
    // The tool may have been renamed/redeployed: refresh the cache once and
    // retry a single time when the toolset actually changed.
    if (!RETRY_PATTERN.test(messageOf(error))) {
      await finish(0, false, false, messageOf(error));
      await backend.dispose();
      throw new CliError(
        `mcp2cli: server "${server.id}": callTool "${toolName}" failed: ${messageOf(error)}`,
        1,
      );
    }
    const refreshed = await tryRefreshTools(ctx, server);
    if (!refreshed || refreshed.schemaHash === cache.schemaHash) {
      await finish(0, false, false, messageOf(error));
      await backend.dispose();
      throw new CliError(
        `mcp2cli: server "${server.id}": callTool "${toolName}" failed: ${messageOf(error)}`,
        1,
      );
    }
    cache = refreshed;
    try {
      raw = await backend.callTool(expanded, toolName, parsed.values);
    } catch (retryError) {
      await finish(0, false, false, messageOf(retryError));
      await backend.dispose();
      throw new CliError(
        `mcp2cli: server "${server.id}": callTool "${toolName}" failed: ${messageOf(retryError)}`,
        1,
      );
    }
  } finally {
    await backend.dispose();
  }

  const { text, truncated } = shapeResult(raw, parsed.output, io);
  const responseBytes = Buffer.byteLength(text, "utf8");
  const ok = !raw.isError;
  await finish(responseBytes, truncated, ok, ok ? undefined : "tool returned isError");

  if (!ok) {
    io.stderr(`${text}\n`);
    return 1;
  }
  io.stdout(`${text}\n`);
  return 0;
}

function shapeResult(
  result: { content: unknown[]; structuredContent?: Record<string, unknown>; isError: boolean },
  output: { pretty: boolean; raw: boolean; fields: string[]; head?: number; maxBytes?: number },
  io: CliIo,
): { text: string; truncated: boolean } {
  let value: unknown;
  if (output.raw) {
    value = {
      content: result.content,
      ...(result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
      isError: result.isError,
    };
  } else {
    const unwrapped = unwrapResult(result);
    const projected = applyFields(unwrapped, output.fields);
    value = output.head !== undefined ? applyHead(projected, output.head) : projected;
  }
  const pretty = output.pretty || stdoutIsTTY(io);
  let text = formatValue(value, { pretty });
  let truncated = false;
  if (output.maxBytes !== undefined) {
    const cut = truncateBytes(text, output.maxBytes);
    text = cut.text;
    truncated = cut.truncated;
    if (truncated) {
      err(io, `mcp2cli: output truncated (--max-bytes ${output.maxBytes})`);
    }
  }
  return { text, truncated };
}

async function tryRefreshTools(
  ctx: FsContext,
  server: ServerDef,
): Promise<SchemaCacheEntry | undefined> {
  const backend = createBackend(ctx);
  try {
    const tools = await backend.listTools(expandedResolvedServer(ctx, server));
    if (schemaHash(tools) === loadSchemaCache(ctx, server.id)?.schemaHash) {
      return loadSchemaCache(ctx, server.id);
    }
    return saveSchemaCache(ctx, server.id, tools);
  } catch {
    return undefined;
  } finally {
    await backend.dispose();
  }
}

/** Record a stats event; stats failures never fail the tool call. */
async function recordCall(
  ctx: FsContext,
  partial: {
    serverId: string;
    tool: string;
    durationMs: number;
    requestBytes: number;
    responseBytes: number;
    truncated: boolean;
    ok: boolean;
    error?: string;
  },
): Promise<void> {
  const event: StatsEvent = {
    ts: new Date().toISOString(),
    serverId: partial.serverId,
    tool: partial.tool,
    ok: partial.ok,
    durationMs: partial.durationMs,
    requestBytes: partial.requestBytes,
    responseBytes: partial.responseBytes,
    truncated: partial.truncated,
  };
  if (partial.error !== undefined) event.error = partial.error;
  try {
    await appendEvent(statsPath(ctx), event);
  } catch {
    // Never fail the call because stats failed.
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
