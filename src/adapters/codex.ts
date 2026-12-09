import { parse as parseToml } from "smol-toml";
import type { DiscoveredServer, FsContext, Transport } from "../core/types.js";
import {
  createAdapter,
  implicitFsContext,
  isRecord,
  joinFor,
  makeHttpTransport,
  makeSource,
  makeStdioTransport,
  projectRootFromConfig,
  resolveScope,
  summarizeTransport,
} from "./common.js";

export const CODEX_ADAPTER_ID = "codex";

/** Codex user-scope config. */
export function codexGlobalPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.home, ".codex", "config.toml")];
}

/** Codex project-scope config. */
export function codexProjectPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.cwd, ".codex", "config.toml")];
}

function codexTransport(entry: Record<string, unknown>): Transport | undefined {
  if (typeof entry.command === "string") {
    return makeStdioTransport(entry.command, entry.args, entry.env, entry.cwd);
  }

  if (Array.isArray(entry.command) && typeof entry.command[0] === "string") {
    return makeStdioTransport(
      entry.command[0],
      entry.command.slice(1),
      entry.env,
      entry.cwd,
    );
  }

  if (typeof entry.url === "string") {
    const headers: Record<string, string> = {};
    if (isRecord(entry.http_headers)) {
      for (const [name, value] of Object.entries(entry.http_headers)) {
        if (typeof value === "string") headers[name] = value;
      }
    }
    // Codex stores the *name* of the env var holding the token, not its value.
    if (typeof entry.bearer_token_env_var === "string" && entry.bearer_token_env_var.trim()) {
      headers.Authorization = `Bearer \${${entry.bearer_token_env_var.trim()}}`;
    }
    return makeHttpTransport(entry.url, headers);
  }

  return undefined;
}

export function parseCodexConfig(
  filePath: string,
  content: string,
  ctx: FsContext = implicitFsContext(),
): DiscoveredServer[] {
  let document: unknown;
  try {
    document = parseToml(content);
  } catch {
    return [];
  }

  if (!isRecord(document) || !isRecord(document.mcp_servers)) return [];

  const scopeInfo = resolveScope(
    filePath,
    ctx,
    codexGlobalPaths(ctx),
    (path) => projectRootFromConfig(path, 2),
  );

  const servers: DiscoveredServer[] = [];
  for (const [key, entry] of Object.entries(document.mcp_servers)) {
    if (!isRecord(entry)) continue;
    const transport = codexTransport(entry);
    if (!transport) continue;
    servers.push({
      name: key,
      transport,
      enabled: entry.enabled !== false && entry.disabled !== true,
      source: makeSource(CODEX_ADAPTER_ID, filePath, key, scopeInfo),
      displaySummary: summarizeTransport(transport),
    });
  }
  return servers;
}

export const codexAdapter = createAdapter({
  id: CODEX_ADAPTER_ID,
  displayName: "Codex",
  globalPaths: codexGlobalPaths,
  projectPaths: codexProjectPaths,
  parse: parseCodexConfig,
});
