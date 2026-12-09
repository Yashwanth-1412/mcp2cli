import { posix, win32 } from "node:path";
import type { FsContext } from "./types.js";

/**
 * Join path segments using the *target* platform's rules (from FsContext),
 * not the host's. This keeps these functions deterministic regardless of
 * where they run — e.g. a `platform: "linux"` context yields forward
 * slashes even when executed on a Windows host (and vice versa).
 */
function joinFor(ctx: FsContext, ...parts: string[]): string {
  return (ctx.platform === "win32" ? win32 : posix).join(...parts);
}

/**
 * Platform config/cache/data directories (XDG on Linux/macOS conventions
 * where harnesses expect them, AppData on Windows). Pure functions of
 * FsContext so tests can inject a fake home.
 */
export function configDir(ctx: FsContext): string {
  if (ctx.env.MCP2CLI_CONFIG_DIR) return ctx.env.MCP2CLI_CONFIG_DIR;
  if (ctx.platform === "win32") {
    return joinFor(ctx, ctx.env.APPDATA ?? joinFor(ctx, ctx.home, "AppData", "Roaming"), "mcp2cli");
  }
  if (ctx.platform === "darwin") {
    return joinFor(ctx, ctx.home, ".config", "mcp2cli");
  }
  return joinFor(ctx, ctx.env.XDG_CONFIG_HOME ?? joinFor(ctx, ctx.home, ".config"), "mcp2cli");
}

export function cacheDir(ctx: FsContext): string {
  if (ctx.env.MCP2CLI_CACHE_DIR) return ctx.env.MCP2CLI_CACHE_DIR;
  if (ctx.platform === "win32") {
    return joinFor(
      ctx,
      ctx.env.LOCALAPPDATA ?? joinFor(ctx, ctx.home, "AppData", "Local"),
      "mcp2cli",
      "cache",
    );
  }
  if (ctx.platform === "darwin") {
    return joinFor(ctx, ctx.home, "Library", "Caches", "mcp2cli");
  }
  return joinFor(ctx, ctx.env.XDG_CACHE_HOME ?? joinFor(ctx, ctx.home, ".cache"), "mcp2cli");
}

export function registryPath(ctx: FsContext): string {
  return joinFor(ctx, configDir(ctx), "registry.json");
}

export function schemaCachePath(ctx: FsContext, serverId: string): string {
  return joinFor(ctx, cacheDir(ctx), "schemas", `${serverId}.json`);
}

export function statsPath(ctx: FsContext): string {
  return joinFor(ctx, cacheDir(ctx), "usage.jsonl");
}

export function skillsStoreDir(ctx: FsContext): string {
  return joinFor(ctx, configDir(ctx), "skills");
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
