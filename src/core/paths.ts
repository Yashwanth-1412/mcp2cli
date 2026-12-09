import { join } from "node:path";
import type { FsContext } from "./types.js";

/**
 * Platform config/cache/data directories (XDG on Linux/macOS conventions
 * where harnesses expect them, AppData on Windows). Pure functions of
 * FsContext so tests can inject a fake home.
 */
export function configDir(ctx: FsContext): string {
  if (ctx.env.MCP2CLI_CONFIG_DIR) return ctx.env.MCP2CLI_CONFIG_DIR;
  if (ctx.platform === "win32") {
    return join(ctx.env.APPDATA ?? join(ctx.home, "AppData", "Roaming"), "mcp2cli");
  }
  if (ctx.platform === "darwin") {
    return join(ctx.home, ".config", "mcp2cli");
  }
  return join(ctx.env.XDG_CONFIG_HOME ?? join(ctx.home, ".config"), "mcp2cli");
}

export function cacheDir(ctx: FsContext): string {
  if (ctx.env.MCP2CLI_CACHE_DIR) return ctx.env.MCP2CLI_CACHE_DIR;
  if (ctx.platform === "win32") {
    return join(
      ctx.env.LOCALAPPDATA ?? join(ctx.home, "AppData", "Local"),
      "mcp2cli",
      "cache",
    );
  }
  if (ctx.platform === "darwin") {
    return join(ctx.home, "Library", "Caches", "mcp2cli");
  }
  return join(ctx.env.XDG_CACHE_HOME ?? join(ctx.home, ".cache"), "mcp2cli");
}

export function registryPath(ctx: FsContext): string {
  return join(configDir(ctx), "registry.json");
}

export function schemaCachePath(ctx: FsContext, serverId: string): string {
  return join(cacheDir(ctx), "schemas", `${serverId}.json`);
}

export function statsPath(ctx: FsContext): string {
  return join(cacheDir(ctx), "usage.jsonl");
}

export function skillsStoreDir(ctx: FsContext): string {
  return join(configDir(ctx), "skills");
}

/** Default FsContext from the real process environment. */
export function defaultFsContext(): FsContext {
  return {
    home: process.env.HOME ?? process.env.USERPROFILE ?? "/",
    cwd: process.cwd(),
    platform: process.platform,
    env: process.env,
  };
}
