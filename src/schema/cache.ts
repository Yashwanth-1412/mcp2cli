import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { schemaCachePath } from "../core/paths.js";
import { canonicalJson } from "../registry/registry.js";
import type { FsContext, ToolDef } from "../core/types.js";

/**
 * On-disk schema cache: one JSON file per server under the cache dir
 * (`schemas/<serverId>.json`). Lets the CLI build per-tool flags and help
 * without spawning the server on every invocation.
 */

export interface SchemaCacheEntry {
  serverId: string;
  /** ISO timestamp of the last successful `tools/list` probe. */
  fetchedAt: string;
  /** sha256 over `canonicalJson(tools)` — used for stale/changed detection. */
  schemaHash: string;
  tools: ToolDef[];
}

/** sha256 over the canonical JSON of a `tools/list` payload. */
export function schemaHash(tools: ToolDef[]): string {
  return createHash("sha256").update(canonicalJson(tools), "utf8").digest("hex");
}

function isToolDef(value: unknown): value is ToolDef {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.name === "string" &&
    typeof rec.inputSchema === "object" &&
    rec.inputSchema !== null
  );
}

function normalizeEntry(value: unknown, serverId: string): SchemaCacheEntry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (!Array.isArray(rec.tools)) return undefined;
  const tools = (rec.tools as unknown[]).filter(isToolDef).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
  }));
  const fetchedAt =
    typeof rec.fetchedAt === "string" && rec.fetchedAt ? rec.fetchedAt : undefined;
  if (!fetchedAt) return undefined;
  const schemaHashValue =
    typeof rec.schemaHash === "string" && rec.schemaHash
      ? rec.schemaHash
      : schemaHash(tools);
  return { serverId, fetchedAt, schemaHash: schemaHashValue, tools };
}

/** Write (atomically) the cached tool list for `serverId`. */
export function saveSchemaCache(
  ctx: FsContext,
  serverId: string,
  tools: ToolDef[],
): SchemaCacheEntry {
  const entry: SchemaCacheEntry = {
    serverId,
    fetchedAt: new Date().toISOString(),
    schemaHash: schemaHash(tools),
    tools,
  };
  const target = schemaCachePath(ctx, serverId);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(entry, null, 2);
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, `${payload}\n`, { mode: 0o600 });
    try {
      renameSync(tmp, target);
    } catch {
      // Windows cannot always replace an existing destination atomically.
      rmSync(target, { force: true });
      renameSync(tmp, target);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  return entry;
}

/** Read the cached tool list for `serverId`; missing/corrupt yields `undefined`. */
export function loadSchemaCache(
  ctx: FsContext,
  serverId: string,
): SchemaCacheEntry | undefined {
  let text: string;
  try {
    text = readFileSync(schemaCachePath(ctx, serverId), "utf8");
  } catch {
    return undefined;
  }
  try {
    return normalizeEntry(JSON.parse(text), serverId);
  } catch {
    return undefined;
  }
}

/** Delete the cached tool list for `serverId` (missing file is a no-op). */
export function removeSchemaCache(ctx: FsContext, serverId: string): void {
  rmSync(schemaCachePath(ctx, serverId), { force: true });
}
