import { existsSync, readFileSync } from "node:fs";
import { allAdapters } from "../adapters/index.js";
import type { DiscoveredServer, FsContext } from "../core/types.js";

/**
 * Shared discovery helper: for every adapter, resolve `candidatePaths`,
 * read the files that exist (silently skipping missing/unreadable ones),
 * and parse them into discovered servers. Pure file reads — nothing is
 * executed and no env/header values are printed by callers.
 */

export interface DiscoveredWithFile extends DiscoveredServer {
  /** Config file the entry was read from (== source.path). */
  file: string;
}

export function discoverServers(ctx: FsContext): DiscoveredWithFile[] {
  const found: DiscoveredWithFile[] = [];
  for (const adapter of allAdapters()) {
    let paths: string[];
    try {
      paths = adapter.candidatePaths(ctx);
    } catch {
      continue;
    }
    for (const filePath of paths) {
      let content: string;
      try {
        if (!existsSync(filePath)) continue;
        content = readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
      let parsed: DiscoveredServer[];
      try {
        parsed = adapter.parse(filePath, content);
      } catch {
        continue;
      }
      for (const server of parsed) {
        found.push({ ...server, file: filePath });
      }
    }
  }
  return found;
}

/** Pad a column table for human-readable scan output. */
export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => row[i]?.length ?? 0)),
  );
  const render = (cells: string[]): string =>
    cells.map((cell, i) => (cell ?? "").padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  return [render(headers), ...rows.map(render)].join("\n");
}
