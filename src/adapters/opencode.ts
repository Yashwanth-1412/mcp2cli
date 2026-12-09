import type { DiscoveredServer, FsContext, Transport } from "../core/types.js";
import {
  createAdapter,
  implicitFsContext,
  isRecord,
  joinFor,
  makeHttpTransport,
  makeSource,
  makeStdioTransport,
  parseJsonLoose,
  projectRootFromConfig,
  resolveScope,
  stringArray,
  summarizeTransport,
} from "./common.js";

export const OPENCODE_ADAPTER_ID = "opencode";

/** OpenCode global config (JSON, with JSONC tolerated by the parser). */
export function opencodeGlobalPaths(ctx: FsContext): string[] {
  const base =
    ctx.platform === "win32"
      ? joinFor(
          ctx,
          ctx.env.APPDATA ?? joinFor(ctx, ctx.home, "AppData", "Roaming"),
          "opencode",
        )
      : joinFor(
          ctx,
          ctx.env.XDG_CONFIG_HOME ?? joinFor(ctx, ctx.home, ".config"),
          "opencode",
        );
  return [joinFor(ctx, base, "opencode.json"), joinFor(ctx, base, "opencode.jsonc")];
}

/** OpenCode project config at the repository root. */
export function opencodeProjectPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.cwd, "opencode.json"), joinFor(ctx, ctx.cwd, "opencode.jsonc")];
}

function opencodeTransport(entry: Record<string, unknown>): Transport | undefined {
  const command = entry.command;

  if (Array.isArray(command) && typeof command[0] === "string") {
    return makeStdioTransport(
      command[0],
      command.slice(1),
      entry.environment ?? entry.env,
      entry.cwd,
    );
  }

  if (typeof command === "string") {
    return makeStdioTransport(
      command,
      stringArray(entry.args),
      entry.environment ?? entry.env,
      entry.cwd,
    );
  }

  if (typeof entry.url === "string") {
    return makeHttpTransport(entry.url, entry.headers);
  }

  return undefined;
}

export function parseOpencodeConfig(
  filePath: string,
  content: string,
  ctx: FsContext = implicitFsContext(),
): DiscoveredServer[] {
  const document = parseJsonLoose(content);
  if (!isRecord(document) || !isRecord(document.mcp)) return [];

  const scopeInfo = resolveScope(
    filePath,
    ctx,
    opencodeGlobalPaths(ctx),
    (path) => projectRootFromConfig(path, 1),
  );

  const servers: DiscoveredServer[] = [];
  for (const [key, entry] of Object.entries(document.mcp)) {
    if (!isRecord(entry)) continue;
    const transport = opencodeTransport(entry);
    if (!transport) continue;
    servers.push({
      name: key,
      transport,
      enabled: entry.enabled !== false && entry.disabled !== true,
      source: makeSource(OPENCODE_ADAPTER_ID, filePath, key, scopeInfo),
      displaySummary: summarizeTransport(transport),
    });
  }
  return servers;
}

export const opencodeAdapter = createAdapter({
  id: OPENCODE_ADAPTER_ID,
  displayName: "OpenCode",
  globalPaths: opencodeGlobalPaths,
  projectPaths: opencodeProjectPaths,
  parse: parseOpencodeConfig,
});
