import { readFileSync } from "node:fs";
import { joinFor } from "../adapters/common.js";
import { allAdapters } from "../adapters/index.js";
import { expandStringMap, lookupFromRecord } from "../cli/envexpand.js";
import { cacheDir } from "../core/paths.js";
import { fingerprint, SOURCE_REF_SENTINEL } from "./registry.js";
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

interface MutedManifestFile {
  path: string;
  backupFile: string;
  harness: string;
  key: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fallback for muted servers: mute removes Claude/Cursor entries from the
 * live harness config, so the live-source loop can no longer find them.
 * The byte-identical backup in `<cacheDir>/muted/<id>/` (written by
 * mute, see cli/mute.ts) still carries the original entry with the live
 * env/header values. Parse it with the matching adapter (same
 * prime-`candidatePaths` pattern as the live loop) and return the
 * transport for the manifest entry's key. Fully guarded: any failure
 * yields `undefined` so the caller can throw its existing error.
 */
function resolveFromMutedBackup(ctx: FsContext, server: ServerDef): Transport | undefined {
  try {
    const dir = joinFor(ctx, cacheDir(ctx), "muted", server.id);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(joinFor(ctx, dir, "manifest.json"), "utf8"));
    } catch {
      return undefined;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.files)) return undefined;

    for (const rawFile of parsed.files as unknown[]) {
      try {
        if (!isRecord(rawFile)) continue;
        const file: MutedManifestFile = {
          path: typeof rawFile.path === "string" ? rawFile.path : "",
          backupFile: typeof rawFile.backupFile === "string" ? rawFile.backupFile : "",
          harness: typeof rawFile.harness === "string" ? rawFile.harness : "",
          key: typeof rawFile.key === "string" ? rawFile.key : "",
        };
        if (!file.path || !file.backupFile || !file.harness || !file.key) continue;
        const adapter = allAdapters().find((entry) => entry.id === file.harness);
        if (!adapter) continue;
        let content: string;
        try {
          content = readFileSync(joinFor(ctx, dir, file.backupFile), "utf8");
        } catch {
          continue;
        }
        // Prime the adapter's FsContext so parsed SourceRefs are scope-tagged.
        adapter.candidatePaths(ctx);
        let discovered;
        try {
          discovered = adapter.parse(file.path, content);
        } catch {
          continue;
        }
        const match = discovered.find((entry) => entry.name === file.key);
        if (match) return match.transport;
      } catch {
        continue;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Return the live transport for a server. Transports without sentinel values
 * (manual servers, discovered-but-unsaved defs) are returned unchanged
 * without touching the filesystem. Otherwise sourceRefs are tried
 * project-scope first, then global, skipping `manual` refs; the first source
 * whose config still provides `ref.key` wins. When no live source matches
 * (e.g. the entry was muted out of a Claude/Cursor config), the pre-mute
 * backup under `<cacheDir>/muted/<server.id>/` is tried next. Throws when
 * nothing resolves (message carries the server id, never secret values).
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

  // Muted servers (Claude/Cursor remove-entry) no longer appear in the
  // live config; fall back to the pre-mute backup before giving up.
  const mutedTransport = resolveFromMutedBackup(ctx, server);
  if (mutedTransport) return mutedTransport;

  throw new Error(
    `mcp2cli: server "${server.id}" source config no longer provides this server; run mcp2cli update ${server.id}`,
  );
}

/**
 * Copy of `server` with the live transport. Env-variable expansion is left
 * to the caller (`expandedResolvedServer`).
 */
export function resolveServerForExecution(ctx: FsContext, server: ServerDef): ServerDef {
  const transport = resolveServerTransport(ctx, server);
  if (transport === server.transport) return { ...server, transport };
  // The stored fingerprint covers the sentinel transport; recompute it over
  // the live values so downstream identity (daemon/schema caches) matches
  // the transport actually executed.
  return { ...server, transport, fingerprint: fingerprint(transport) };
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
