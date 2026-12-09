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

export const CURSOR_ADAPTER_ID = "cursor";

/** Cursor reads global servers from ~/.cursor/mcp.json. */
export function cursorGlobalPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.home, ".cursor", "mcp.json")];
}

/** Cursor reads project servers from <project>/.cursor/mcp.json. */
export function cursorProjectPaths(ctx: FsContext): string[] {
  return [joinFor(ctx, ctx.cwd, ".cursor", "mcp.json")];
}

export function parseCursorConfig(
  filePath: string,
  content: string,
  ctx: FsContext = implicitFsContext(),
): DiscoveredServer[] {
  const scopeInfo = resolveScope(
    filePath,
    ctx,
    cursorGlobalPaths(ctx),
    (path) => projectRootFromConfig(path, 2),
  );

  const servers: DiscoveredServer[] = [];
  for (const [key, entry] of Object.entries(readMcpServers(content))) {
    const transport = transportFromJsonEntry(entry);
    if (!transport) continue;
    servers.push({
      name: key,
      transport,
      enabled: entryEnabled(entry),
      source: makeSource(CURSOR_ADAPTER_ID, filePath, key, scopeInfo),
      displaySummary: summarizeTransport(transport),
    });
  }
  return servers;
}

export const cursorAdapter = createAdapter({
  id: CURSOR_ADAPTER_ID,
  displayName: "Cursor",
  globalPaths: cursorGlobalPaths,
  projectPaths: cursorProjectPaths,
  parse: parseCursorConfig,
});
