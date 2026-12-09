import { readFileSync } from "node:fs";
import { allAdapters } from "../adapters/index.js";
import { expandStringMap, lookupFromRecord } from "../cli/envexpand.js";
import { SOURCE_REF_SENTINEL } from "./registry.js";
import type { FsContext, ServerDef, Transport } from "../core/types.js";

/**
 * Import-by-reference resolution. The registry stores sentinel placeholders
 * where harness-imported transports carry env/header values; the live values
 * are re-read from the source harness config on every execution so the
 * registry file never duplicates secrets.
 */

function hasSentinel(transport: Transport): boolean {
  const values =
    transport.kind === "stdio" ? Object.values(transport.env) : Object.values(transport.headers);
  return values.some((value) => value === SOURCE_REF_SENTINEL);
}

/**
 * Return the live transport for a server. Transports without sentinel values
 * (manual servers, discovered-but-unsaved defs) are returned unchanged
 * without touching the filesystem. Otherwise sourceRefs are tried
 * project-scope first, then global, skipping `manual` refs; the first source
 * whose config still provides `ref.key` wins. Throws when no source resolves
 * (message carries the server id, never secret values).
 */
export function resolveServerTransport(ctx: FsContext, server: ServerDef): Transport {
  if (!hasSentinel(server.transport)) return server.transport;

  const refs = [...server.sourceRefs].sort((a, b) => {
    const rank = (scope: string): number => (scope === "project" ? 0 : 1);
    return rank(a.scope) - rank(b.scope);
  });

  for (const ref of refs) {
    if (ref.harness === "manual") continue;
    let content: string;
    try {
      content = readFileSync(ref.path, "utf8");
    } catch {
      continue;
    }
    const adapter = allAdapters().find((entry) => entry.id === ref.harness);
    if (!adapter) continue;
    // Prime the adapter's FsContext so parsed SourceRefs are scope-tagged.
    adapter.candidatePaths(ctx);
    let discovered;
    try {
      discovered = adapter.parse(ref.path, content);
    } catch {
      continue;
    }
    const match = discovered.find((entry) => entry.name === ref.key);
    if (match) return match.transport;
  }

  throw new Error(
    `mcp2cli: server "${server.id}" source config no longer provides this server; run mcp2cli update ${server.id}`,
  );
}

/**
 * Copy of `server` with the live transport. Env-variable expansion is left
 * to the caller (`expandedResolvedServer`).
 */
export function resolveServerForExecution(ctx: FsContext, server: ServerDef): ServerDef {
  return { ...server, transport: resolveServerTransport(ctx, server) };
}

/** Resolve from the source config, then expand `${VAR}` refs. */
export function expandedResolvedServer(ctx: FsContext, server: ServerDef): ServerDef {
  const resolved = resolveServerForExecution(ctx, server);
  const lookup = lookupFromRecord(ctx.env);
  if (resolved.transport.kind === "stdio") {
    return {
      ...resolved,
      transport: {
        ...resolved.transport,
        env: expandStringMap(resolved.transport.env, lookup),
      },
    };
  }
  return {
    ...resolved,
    transport: {
      ...resolved.transport,
      headers: expandStringMap(resolved.transport.headers, lookup),
    },
  };
}
