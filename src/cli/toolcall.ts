import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { joinFor } from "../adapters/common.js";
import { cacheDir, statsPath } from "../core/paths.js";
import type { ExecutionBackend, ResourceTemplateDef, ServerDef, StatsEvent, ToolDef } from "../core/types.js";
import { backendKind, createBackend } from "./backend.js";
import type { FsContext } from "../core/types.js";
import { expandedResolvedServer } from "../registry/resolve.js";
import {
  applyFields,
  applyHead,
  formatValue,
  truncateBytes,
  parseKnownTextResult,
  unwrapResult,
} from "../output/output.js";
import { coerceFlagValue, compileToolParams, validateArgs } from "../schema/schema.js";
import { loadSchemaCache, saveSchemaCache, schemaHash } from "../schema/cache.js";
import type { SchemaCacheEntry } from "../schema/cache.js";
import { appendEvent } from "../stats/stats.js";
import { expandStringMap, lookupFromRecord } from "./envexpand.js";
import { CliError, err, out, readStdinText, stdoutIsTTY } from "./io.js";
import type { CliIo } from "./io.js";
import {
  fuzzySuggestions,
  levenshteinDistance,
  parseToolArgs,
  serverHelpText,
  shouldDeferSelected,
  toolHelpText,
  type ToolOutputOptions,
} from "./toolargs.js";

export { fuzzySuggestions, levenshteinDistance };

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
  const backend = createBackend(ctx, server);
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

/** Server-level dispatch: `mcp2cli <server> [--list|--search|--help|resources|prompts]`. */
export async function runServerLevel(
  ctx: FsContext,
  io: CliIo,
  server: ServerDef,
  args: string[],
): Promise<number> {
  const cache = await ensureSchemaCache(ctx, server);
  const [first, second, ...rest] = args;
  // NOTE: "resources" / "prompts" take precedence over a real tool with the
  // same name. A server that literally advertises a tool called "resources"
  // (or "prompts") cannot be reached by name; use the subcommands below.
  if (first === "resources") {
    return runResources(ctx, io, server, second, rest);
  }
  if (first === "prompts") {
    return runPrompts(ctx, io, server, second, rest);
  }
  if (first === undefined || first === "--list") {
    const listArgs = first === "--list" ? args.slice(1) : [];
    let verbose = false;
    let json = false;
    let limit: number | undefined;
    for (let i = 0; i < listArgs.length; i++) {
      const token = listArgs[i]!;
      if (token === "--help" || token === "-h") {
        io.stdout(serverHelpText(server.id, cache.tools));
        return 0;
      }
      if (token === "--verbose" || token === "-v") {
        verbose = true;
        continue;
      }
      if (token === "--json") {
        json = true;
        continue;
      }
      if (token === "--limit" || token.startsWith("--limit=")) {
        const raw = token === "--limit" ? listArgs[++i] : token.slice("--limit=".length);
        const parsed = raw === undefined ? NaN : Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new CliError(`flag --limit: expected a non-negative integer`);
        }
        limit = parsed;
        continue;
      }
      const suggestions = fuzzySuggestions(token, ["--verbose", "--limit", "--json", "--help"]);
      const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      throw new CliError(
        `unknown flag ${JSON.stringify(token)} for --list (try --verbose, --limit <n>, or --json).${hint}`,
      );
    }
    const sorted = [...cache.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const cap = limit ?? (verbose || json ? sorted.length : 50);
    const shownTools = sorted.slice(0, cap);
    if (json) {
      emitJson(
        io,
        shownTools.map((tool) => ({
          server: server.id,
          name: tool.name,
          description: tool.description ?? "",
        })),
      );
      return 0;
    }
    for (const tool of shownTools) {
      if (!tool.description) {
        out(io, tool.name);
        continue;
      }
      const desc = verbose
        ? tool.description
        : tool.description.length > 80
          ? `${tool.description.slice(0, 79)}…`
          : tool.description;
      out(io, `${tool.name} — ${desc}`);
    }
    if (sorted.length > shownTools.length) {
      out(
        io,
        `… and ${sorted.length - shownTools.length} more (use --search <query> or --list --limit ${sorted.length} --verbose)`,
      );
    }
    return 0;
  }
  if (first === "--help" || first === "-h") {
    io.stdout(serverHelpText(server.id, cache.tools));
    return 0;
  }
  if (first === "--search") {
    const searchArgs = args.slice(1);
    if (searchArgs.includes("--help") || searchArgs.includes("-h")) {
      io.stdout(serverHelpText(server.id, cache.tools));
      return 0;
    }
    let json = false;
    const positional: string[] = [];
    for (const token of searchArgs) {
      if (token === "--json") {
        json = true;
      } else if (token.startsWith("-")) {
        throw new CliError(
          `unknown flag ${JSON.stringify(token)} for --search (try --json or --help)`,
        );
      } else {
        positional.push(token);
      }
    }
    const rawQuery = positional[0];
    if (!rawQuery) throw new CliError(`usage: mcp2cli ${server.id} --search <query> [--json]`);
    const query = rawQuery.toLowerCase();
    const hits = cache.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(query) ||
        (tool.description ?? "").toLowerCase().includes(query),
    );
    if (json) {
      emitJson(
        io,
        hits.map((tool) => ({
          server: server.id,
          name: tool.name,
          description: tool.description ?? "",
        })),
      );
      return 0;
    }
    for (const tool of hits) {
      out(io, tool.description ? `${tool.name} — ${tool.description}` : tool.name);
    }
    return 0;
  }
  const suggestions = fuzzySuggestions(
    first,
    cache.tools.map((tool) => tool.name),
  );
  const suggestionText =
    suggestions.length > 0
      ? ` Did you mean: ${suggestions.join(", ")}? For exact tool names, run \`mcp2cli search ${first}\` or \`mcp2cli ${server.id} --list\`.`
      : "";
  throw new CliError(
    `unknown tool ${JSON.stringify(first)} for server "${server.id}" ` +
      `(run \`mcp2cli ${server.id} --list\` to see available tools)` +
      suggestionText,
    2,
  );
}

/** Parse repeatable `--arg k=v` prompt arguments (split on the first `=`). */
function parsePromptArgs(rawArgs: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  let i = 0;
  while (i < rawArgs.length) {
    const token = rawArgs[i]!;
    let value: string | undefined;
    if (token === "--arg") {
      const next = rawArgs[i + 1];
      if (next === undefined) throw new CliError("flag --arg: expects a value (k=v)");
      value = next;
      i += 2;
    } else if (token.startsWith("--arg=")) {
      value = token.slice("--arg=".length);
      i += 1;
    } else {
      throw new CliError(`unknown flag ${JSON.stringify(token)} (see \`--help\`)`);
    }
    const eq = value.indexOf("=");
    if (eq < 0) {
      throw new CliError(`flag --arg: expects k=v, got ${JSON.stringify(value)}`);
    }
    args[value.slice(0, eq)] = value.slice(eq + 1);
  }
  return args;
}

function emitJson(io: CliIo, value: unknown): string {
  const text = formatValue(value, { pretty: stdoutIsTTY(io) });
  io.stdout(`${text}\n`);
  return text;
}

function resourcesHelpText(serverId: string): string {
  return [
    `Usage: mcp2cli ${serverId} resources`,
    `       mcp2cli ${serverId} resources templates`,
    `       mcp2cli ${serverId} resources <uri>`,
    "",
    "List all resources and resource templates, list templates only,",
    "or read one resource by URI.",
    "Output is JSON (pretty-printed when stdout is a TTY).",
    "",
    "Examples:",
    `  mcp2cli ${serverId} resources`,
    `  mcp2cli ${serverId} resources templates`,
    `  mcp2cli ${serverId} resources file:///README.md`,
    "",
  ].join("\n");
}

function promptsHelpText(serverId: string): string {
  return [
    `Usage: mcp2cli ${serverId} prompts`,
    `       mcp2cli ${serverId} prompts <name> [--arg k=v ...]`,
    "",
    "List all prompts, or get one prompt by name with --arg k=v arguments.",
    "Output is JSON (pretty-printed when stdout is a TTY).",
    "",
    "Examples:",
    `  mcp2cli ${serverId} prompts`,
    `  mcp2cli ${serverId} prompts summarize --arg length=short`,
    "",
  ].join("\n");
}

async function runResources(
  ctx: FsContext,
  io: CliIo,
  server: ServerDef,
  second: string | undefined,
  rest: string[],
): Promise<number> {
  if (second === "--help" || second === "-h") {
    io.stdout(resourcesHelpText(server.id));
    return 0;
  }
  const backend = createBackend(ctx, server);
  const kind = backendKind(ctx, server);
  const expanded = expandedResolvedServer(ctx, server);
  try {
    if (second === undefined) {
      if (typeof backend.listResources !== "function" || typeof backend.listResourceTemplates !== "function") {
        throw new CliError(
          `mcp2cli: server "${server.id}" does not support resources (backend lacks listResources)`,
          1,
        );
      }
      const startedAt = Date.now();
      try {
        // listResources is required; templates are best-effort (a server
        // may support resources but not templates).
        const [resourcesResult, templatesResult] = await Promise.allSettled([
          backend.listResources(expanded),
          backend.listResourceTemplates(expanded),
        ]);
        if (resourcesResult.status === "rejected") throw resourcesResult.reason;
        const resources = resourcesResult.value;
        let templates: ResourceTemplateDef[] = [];
        if (templatesResult.status === "fulfilled") {
          templates = templatesResult.value;
        } else {
          err(io, `mcp2cli: templates unavailable: ${messageOf(templatesResult.reason)}`);
        }
        const text = emitJson(io, { resources, templates });
        await recordCall(ctx, {
          serverId: server.id,
          tool: "resources/list",
          backend: kind,
          durationMs: Date.now() - startedAt,
          requestBytes: 0,
          responseBytes: Buffer.byteLength(text, "utf8"),
          truncated: false,
          ok: true,
        });
        return 0;
      } catch (error) {
        await recordCall(ctx, {
          serverId: server.id,
          tool: "resources/list",
          backend: kind,
          durationMs: Date.now() - startedAt,
          requestBytes: 0,
          responseBytes: 0,
          truncated: false,
          ok: false,
          error: messageOf(error),
        });
        throw new CliError(messageOf(error), 1);
      }
    }
    if (second === "templates") {
      if (rest.length > 0) {
        throw new CliError(`usage: mcp2cli ${server.id} resources templates`);
      }
      if (typeof backend.listResourceTemplates !== "function") {
        throw new CliError(
          `mcp2cli: server "${server.id}" does not support resources (backend lacks listResourceTemplates)`,
          1,
        );
      }
      const startedAt = Date.now();
      try {
        const templates = await backend.listResourceTemplates(expanded);
        const text = emitJson(io, { templates });
        await recordCall(ctx, {
          serverId: server.id,
          tool: "resources/templates",
          backend: kind,
          durationMs: Date.now() - startedAt,
          requestBytes: 0,
          responseBytes: Buffer.byteLength(text, "utf8"),
          truncated: false,
          ok: true,
        });
        return 0;
      } catch (error) {
        await recordCall(ctx, {
          serverId: server.id,
          tool: "resources/templates",
          backend: kind,
          durationMs: Date.now() - startedAt,
          requestBytes: 0,
          responseBytes: 0,
          truncated: false,
          ok: false,
          error: messageOf(error),
        });
        throw new CliError(messageOf(error), 1);
      }
    }
    if (rest.length > 0) {
      throw new CliError(`usage: mcp2cli ${server.id} resources [<uri> | templates]`);
    }
    if (typeof backend.readResource !== "function") {
      throw new CliError(
        `mcp2cli: server "${server.id}" does not support resources (backend lacks readResource)`,
        1,
      );
    }
    const uri = second;
    const startedAt = Date.now();
    const requestBytes = Buffer.byteLength(JSON.stringify({ uri }), "utf8");
    try {
      const result = await backend.readResource(expanded, uri);
      const text = emitJson(io, result);
      await recordCall(ctx, {
        serverId: server.id,
        tool: "resources/read",
          backend: kind,
        durationMs: Date.now() - startedAt,
        requestBytes,
        responseBytes: Buffer.byteLength(text, "utf8"),
        truncated: false,
        ok: true,
      });
      return 0;
    } catch (error) {
      await recordCall(ctx, {
        serverId: server.id,
        tool: "resources/read",
          backend: kind,
        durationMs: Date.now() - startedAt,
        requestBytes,
        responseBytes: 0,
        truncated: false,
        ok: false,
        error: messageOf(error),
      });
      throw new CliError(messageOf(error), 1);
    }
  } finally {
    await backend.dispose();
  }
}

async function runPrompts(
  ctx: FsContext,
  io: CliIo,
  server: ServerDef,
  second: string | undefined,
  rest: string[],
): Promise<number> {
  if (second === "--help" || second === "-h") {
    io.stdout(promptsHelpText(server.id));
    return 0;
  }
  const backend = createBackend(ctx, server);
  const kind = backendKind(ctx, server);
  const expanded = expandedResolvedServer(ctx, server);
  try {
    if (second === undefined) {
      if (typeof backend.listPrompts !== "function") {
        throw new CliError(
          `mcp2cli: server "${server.id}" does not support prompts (backend lacks listPrompts)`,
          1,
        );
      }
      const startedAt = Date.now();
      try {
        const prompts = await backend.listPrompts(expanded);
        const text = emitJson(io, { prompts });
        await recordCall(ctx, {
          serverId: server.id,
          tool: "prompts/list",
          backend: kind,
          durationMs: Date.now() - startedAt,
          requestBytes: 0,
          responseBytes: Buffer.byteLength(text, "utf8"),
          truncated: false,
          ok: true,
        });
        return 0;
      } catch (error) {
        await recordCall(ctx, {
          serverId: server.id,
          tool: "prompts/list",
          backend: kind,
          durationMs: Date.now() - startedAt,
          requestBytes: 0,
          responseBytes: 0,
          truncated: false,
          ok: false,
          error: messageOf(error),
        });
        throw new CliError(messageOf(error), 1);
      }
    }
    if (typeof backend.getPrompt !== "function") {
      throw new CliError(
        `mcp2cli: server "${server.id}" does not support prompts (backend lacks getPrompt)`,
        1,
      );
    }
    // No local validation: missing required args are still sent; the server validates.
    const promptArgs = parsePromptArgs(rest);
    const startedAt = Date.now();
    const requestBytes = Buffer.byteLength(JSON.stringify(promptArgs), "utf8");
    try {
      const result = await backend.getPrompt(expanded, second, promptArgs);
      const text = emitJson(io, result);
      await recordCall(ctx, {
        serverId: server.id,
        tool: "prompts/get",
          backend: kind,
        durationMs: Date.now() - startedAt,
        requestBytes,
        responseBytes: Buffer.byteLength(text, "utf8"),
        truncated: false,
        ok: true,
      });
      return 0;
    } catch (error) {
      await recordCall(ctx, {
        serverId: server.id,
        tool: "prompts/get",
          backend: kind,
        durationMs: Date.now() - startedAt,
        requestBytes,
        responseBytes: 0,
        truncated: false,
        ok: false,
        error: messageOf(error),
      });
      throw new CliError(messageOf(error), 1);
    }
  } finally {
    await backend.dispose();
  }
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
      const allNames = cache.tools.map((entry) => entry.name);
      const maxInline = 12;
      const names =
        allNames.length === 0
          ? "(no tools cached)"
          : allNames.length <= maxInline
            ? allNames.join(", ")
            : `${allNames.slice(0, maxInline).join(", ")} … (+${allNames.length - maxInline} more; run \`mcp2cli ${server.id} --list\`)`;
      const suggestions = fuzzySuggestions(toolName, allNames);
      const suggestionText =
        suggestions.length > 0
          ? ` Did you mean: ${suggestions.join(", ")}? For exact tool names, run \`mcp2cli search ${toolName}\` or \`mcp2cli ${server.id} --list\`.`
          : "";
      throw new CliError(
        `unknown tool ${JSON.stringify(toolName)} for server "${server.id}". Available: ${names}${suggestionText}`,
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

  // --timeout overrides the per-call timeout for both backends via the
  // ctx env (createBackend resolves MCP2CLI_TIMEOUT_MS explicitly).
  // Server env expansion still uses the original ctx.
  const callCtx: FsContext =
    parsed.output.timeoutMs !== undefined
      ? { ...ctx, env: { ...ctx.env, MCP2CLI_TIMEOUT_MS: String(parsed.output.timeoutMs) } }
      : ctx;

  // Registry defaults fill unset params (explicit flags win). Raw string
  // defaults are coerced like flags; the "selected" sentinel is deferred
  // to live resolution below.
  for (const param of compileToolParams(tool)) {
    if (parsed.values[param.name] !== undefined) continue;
    const rawDefault = server.defaults?.[param.name];
    if (rawDefault === undefined) continue;
    if (rawDefault === "selected" && shouldDeferSelected(param)) {
      parsed.values[param.name] = "selected";
      continue;
    }
    try {
      parsed.values[param.name] = coerceFlagValue(param, rawDefault);
    } catch (error) {
      throw new CliError(
        `invalid default for ${param.flag} (registry defaults for "${server.id}"): ${messageOf(error)}`,
        2,
      );
    }
  }

  const backend = createBackend(callCtx, server);
  const kind = backendKind(callCtx, server);
  const expanded = expandedResolvedServer(ctx, server);

  await resolveSelectedValues(backend, expanded, server, tool, parsed.values);

  const validation = validateArgs(tool, parsed.values);
  if (!validation.ok) {
    throw new CliError(
      `invalid arguments for "${toolName}":\n  - ${validation.errors.join("\n  - ")}`,
      2,
    );
  }
  const requestBytes = Buffer.byteLength(JSON.stringify(parsed.values), "utf8");
  const startedAt = Date.now();
  const finish = (responseBytes: number, truncated: boolean, ok: boolean, error?: string) =>
    recordCall(ctx, {
      serverId: server.id,
      tool: toolName,
      backend: kind,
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
    const refreshed = await tryRefreshTools(callCtx, server);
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

  const { text, truncated } = shapeResult(raw, parsed.output, io, toolName);
  const responseBytes = Buffer.byteLength(text, "utf8");
  const ok = !raw.isError;
  await finish(responseBytes, truncated, ok, ok ? undefined : "tool returned isError");

  // One-time hint: direct spawn reboots stateful servers per call (browser
  // allow-prompts, lost console/network history). The daemon keeps the
  // connection (and its history) alive across calls. Tracked per server in
  // a marker file so restarts/stats resets don't re-trigger it.
  if (kind === "direct") {
    try {
      const count = bumpDirectTipCount(ctx, server.id);
      if (count === 2) {
        err(
          io,
          `tip: direct spawn for "${server.id}" loses stateful session history (console/network/page state); ` +
            `leave MCP2CLI_DAEMON unset (auto daemon in built installs) or set MCP2CLI_DAEMON=1 to reuse a persistent daemon.`,
        );
      }
    } catch {
      // Tips are best-effort; never fail the call because of the tip.
    }
  }

  if (!ok) {
    io.stderr(`${text}\n`);
    return 1;
  }
  io.stdout(`${text}\n`);
  return 0;
}

/**
 * Per-server direct-spawn call counter for the one-time daemon tip.
 * Reads `tips/<serverId>.direct.json` ({count}), increments, writes back.
 * Missing/corrupt markers count as 0. Returns the new count.
 */
function bumpDirectTipCount(ctx: FsContext, serverId: string): number {
  const safeId = serverId.replace(/[^A-Za-z0-9._-]/g, "_");
  const dir = joinFor(ctx, cacheDir(ctx), "tips");
  const path = joinFor(ctx, dir, `${safeId}.direct.json`);
  let count = 0;
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const value = (parsed as Record<string, unknown>).count;
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        count = value;
      }
    }
  } catch {
    count = 0;
  }
  count += 1;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify({ count }), "utf8");
  return count;
}

function shapeResult(
  result: { content: unknown[]; structuredContent?: Record<string, unknown>; isError: boolean },
  output: ToolOutputOptions,
  io: CliIo,
  toolName: string,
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
    let unwrapped = unwrapResult(result);
    if (output.format === "json") {
      unwrapped = parseKnownTextResult(toolName, unwrapped);
    }
    if (
      typeof unwrapped === "string" &&
      (output.fields.length > 0 || output.head !== undefined) &&
      output.format !== "json" &&
      !output.text
    ) {
      err(
        io,
        "mcp2cli: note: result is text; --fields/--head have no effect (try --format json to parse known shapes)",
      );
    }
    if (typeof unwrapped === "string" && output.text) {
      value = unwrapped;
    } else {
      const projected = applyFields(unwrapped, output.fields);
      value = output.head !== undefined ? applyHead(projected, output.head) : projected;
    }
  }
  const pretty = output.pretty || stdoutIsTTY(io);
  let text =
    typeof value === "string" && output.text && !output.raw
      ? value
      : formatValue(value, { pretty });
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

/**
 * Resolve the "selected" sentinel (e.g. --page-id selected, or a registry
 * default pageId=selected) by calling the server's list_pages tool and
 * extracting the selected entry's id. Mutates `values` in place.
 */
async function resolveSelectedValues(
  backend: ExecutionBackend,
  expanded: ServerDef,
  server: ServerDef,
  tool: ToolDef,
  values: Record<string, unknown>,
): Promise<void> {
  for (const param of compileToolParams(tool)) {
    if (values[param.name] !== "selected" || !shouldDeferSelected(param)) continue;
    let raw: Awaited<ReturnType<ExecutionBackend["callTool"]>>;
    try {
      raw = await backend.callTool(expanded, "list_pages", {});
    } catch {
      throw new CliError(
        `cannot resolve "selected" for ${param.flag}: list_pages call failed for server "${server.id}"`,
        2,
      );
    }
    const id = extractSelectedPageId(unwrapResult(raw));
    if (id === undefined) {
      throw new CliError(
        `cannot resolve "selected" for ${param.flag}: no [selected] page in list_pages output from "${server.id}"`,
        2,
      );
    }
    values[param.name] = id;
  }
}

function extractSelectedPageId(value: unknown): number | string | undefined {
  if (typeof value === "string") {
    const match = /^\s*(\d+):.*\[selected\]/m.exec(value);
    return match ? Number(match[1]) : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        if (record.selected === true) {
          const id = record.id ?? record.pageId;
          if (typeof id === "number" || typeof id === "string") return id;
        }
      }
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      const found = extractSelectedPageId(nested);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

async function tryRefreshTools(
  ctx: FsContext,
  server: ServerDef,
): Promise<SchemaCacheEntry | undefined> {
  const backend = createBackend(ctx, server);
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
    backend?: "daemon" | "direct";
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
  if (partial.backend !== undefined) event.backend = partial.backend;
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
