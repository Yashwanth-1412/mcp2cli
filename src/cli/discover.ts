import { existsSync, readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { allAdapters } from "../adapters/index.js";
import { sanitizeJsonc, stripBom } from "../adapters/common.js";
import type { DiscoveredServer, FsContext } from "../core/types.js";
import { err } from "./io.js";
import type { CliIo } from "./io.js";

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

/**
 * True when an existing candidate file cannot be parsed at all (as opposed
 * to valid-but-empty config). JSON files are probed with the same tolerant
 * JSONC sanitizer the adapters use; TOML files with smol-toml.
 */
function looksMalformed(filePath: string, content: string): boolean {
  if (/\.toml$/i.test(filePath)) {
    try {
      parseToml(content);
      return false;
    } catch {
      return true;
    }
  }
  try {
    JSON.parse(sanitizeJsonc(stripBom(content)));
    return false;
  } catch {
    return true;
  }
}

export function discoverServers(ctx: FsContext, io?: CliIo): DiscoveredWithFile[] {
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
        parsed = [];
      }
      for (const server of parsed) {
        found.push({ ...server, file: filePath });
      }
      if (io && parsed.length === 0 && looksMalformed(filePath, content)) {
        err(io, `warning: could not parse ${filePath} (skipping)`);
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
