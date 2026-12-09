import type { DiscoveredServer, FsContext } from "../core/types.js";
import {
  createAdapter,
  joinFor,
  entryEnabled,
  implicitFsContext,
  makeSource,
  projectRootFromConfig,
  readMcpServers,
  resolveScope,
  summarizeTransport,
  transportFromJsonEntry,
} from "./common.js";

export const CLAUDE_ADAPTER_ID = "claude-code";

/**
 * Claude Code stores user-scope MCP servers in `~/.claude.json` and project
 * scope servers in `.mcp.json` at the project root. Both use the same
 * `mcpServers` object shape.
 */
export function claudeGlobalPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.home, ".claude.json")];
}

export function claudeProjectPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.cwd, ".mcp.json")];
}

export function parseClaudeConfig(
  filePath: string,
  content: string,
  ctx: FsContext = implicitFsContext(),
): DiscoveredServer[] {
  const scopeInfo = resolveScope(
    filePath,
    ctx,
    claudeGlobalPaths(ctx),
    (path) => projectRootFromConfig(path, 1),
  );

  const servers: DiscoveredServer[] = [];
  for (const [key, entry] of Object.entries(readMcpServers(content))) {
    const transport = transportFromJsonEntry(entry);
    if (!transport) continue;
    servers.push({
      name: key,
      transport,
      enabled: entryEnabled(entry),
      source: makeSource(CLAUDE_ADAPTER_ID, filePath, key, scopeInfo),
      displaySummary: summarizeTransport(transport),
    });
  }
  return servers;
}

export const claudeAdapter = createAdapter({
  id: CLAUDE_ADAPTER_ID,
  displayName: "Claude Code",
  globalPaths: claudeGlobalPaths,
  projectPaths: claudeProjectPaths,
  parse: parseClaudeConfig,
});
