import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, posix, win32 } from "node:path";
import type { FsContext } from "../core/types.js";

/**
 * Doctor diagnostics helpers: duplicate-process detection and
 * DevToolsActivePort discovery. Pure parsers are exported for tests;
 * filesystem/network probes are best-effort and never throw.
 */

function joinFor(ctx: FsContext, ...parts: string[]): string {
  return (ctx.platform === "win32" ? win32 : posix).join(...parts);
}

/** Extract pids whose command line contains `needle` from `ps -axo "pid=,command="` output. */
export function parseProcessList(output: string, needle: string): number[] {
  const pids: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    if (match[2]!.includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

/** Basename of a command path (POSIX or Windows separators). */
export function commandBasename(command: string): string {
  const parts = command.split(/[\\/]/);
  return parts[parts.length - 1] ?? command;
}

export interface DevToolsPortInfo {
  port: number;
  path: string;
  ageMs: number;
}

/**
 * Find the first existing DevToolsActivePort file under known Chromium-family
 * profile dirs (Linux ~/.config, macOS ~/Library/Application Support).
 * Returns null when none exists or is unparsable.
 */
export function findDevToolsActivePort(ctx: FsContext): DevToolsPortInfo | null {
  const roots = [
    joinFor(ctx, ctx.home, ".config", "google-chrome"),
    joinFor(ctx, ctx.home, ".config", "chromium"),
    joinFor(ctx, ctx.home, ".config", "helium"),
    joinFor(ctx, ctx.home, ".config", "BraveSoftware", "Brave-Browser"),
    joinFor(ctx, ctx.home, "Library", "Application Support", "Google", "Chrome"),
    joinFor(ctx, ctx.home, "Library", "Application Support", "Helium"),
    joinFor(ctx, ctx.home, "Library", "Application Support", "Chromium"),
    joinFor(ctx, ctx.home, "Library", "Application Support", "BraveSoftware", "Brave-Browser"),
    joinFor(ctx, ctx.home, "Library", "Application Support", "net.imput.helium"),
  ];
  // Root-level file first, then one profile level down (Default/, Profile 1/, ...)
  const candidates: string[] = [];
  for (const root of roots) {
    candidates.push(joinFor(ctx, root, "DevToolsActivePort"));
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidates.push(joinFor(ctx, root, entry.name, "DevToolsActivePort"));
        }
      }
    } catch {
      // Root missing/unreadable: the root-level candidate above still applies.
    }
  }
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const firstLine = readFileSync(file, "utf8").split(/\r?\n/, 1)[0] ?? "";
      const port = Number(firstLine.trim());
      if (!Number.isInteger(port) || port <= 0) continue;
      return { port, path: file, ageMs: Math.max(0, Date.now() - statSync(file).mtimeMs) };
    } catch {
      continue;
    }
  }
  return null;
}

/** TCP-connect probe for a localhost port. Resolves false on any failure. */
export function probeTcpPort(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Human duration: 950ms / 12.3s / 4.5m / 2.1h / 3.0d. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "unknown";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}
