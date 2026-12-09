import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { registryPath } from "../core/paths.js";
import type {
  DiscoveredServer,
  FsContext,
  ServerDef,
  SourceRef,
  Transport,
} from "../core/types.js";

/**
 * Normalized server store. The registry is local-only, versioned, and
 * written atomically (temp file + rename).
 *
 * Import-by-reference: harness-imported servers persist only source
 * references — every env/header value in the stored transport is replaced
 * with SOURCE_REF_SENTINEL (keys preserved) and the live values are resolved
 * from the source config at execution time (see registry/resolve.ts).
 * Manually added servers (only `manual` sourceRefs) persist their transport
 * verbatim in the 0600 file. Fingerprints are computed over the full
 * transport and are never logged or printed.
 */
export const SOURCE_REF_SENTINEL = "__mcp2cli_source_ref__";

export interface Registry {
  version: 1;
  servers: ServerDef[];
}

export type RegistryFile = Registry;

export function emptyRegistry(): Registry {
  return { version: 1, servers: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTransport(value: unknown): value is Transport {
  if (!isRecord(value)) return false;
  if (value.kind === "stdio") {
    return (
      typeof value.command === "string" &&
      Array.isArray(value.args) &&
      isRecord(value.env)
    );
  }
  if (value.kind === "http") {
    return typeof value.url === "string" && isRecord(value.headers);
  }
  return false;
}

/** Deterministic JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(",")}}`;
}

/**
 * sha256 over the canonical transport definition. Env/header values are
 * included so two servers with the same command but different credentials
 * are not conflated.
 */
export function fingerprint(server: ServerDef | Transport): string {
  const transport = isTransport(server) ? server : server.transport;
  return createHash("sha256").update(canonicalJson(transport), "utf8").digest("hex");
}

/** Lowercase, hyphenated stable id. */
export function slugify(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "server";
}

export { slugify as slug };

const HARNESS_SHORT: Record<string, string> = {
  "claude-code": "claude",
  claude: "claude",
  cursor: "cursor",
  codex: "codex",
  opencode: "opencode",
};

export function harnessShort(harness: string): string {
  const mapped = HARNESS_SHORT[harness.toLowerCase()];
  if (mapped) return mapped;
  return slugify(harness).split("-")[0] || "server";
}

function sourceKey(source: SourceRef): string {
  return [source.harness, source.path, source.key, source.scope].join("\u0000");
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/**
 * Collapse discovered servers by transport fingerprint, then namespace ids
 * when different physical servers share a name. Id collisions between
 * harnesses become `<name>-<harness short>` (e.g. `github-claude`).
 */
export function mergeDiscovered(discovered: DiscoveredServer[]): ServerDef[] {
  const byFingerprint = new Map<string, ServerDef>();

  for (const item of discovered) {
    const hash = fingerprint(item.transport);
    const existing = byFingerprint.get(hash);

    if (existing) {
      if (!existing.sourceRefs.some((ref) => sourceKey(ref) === sourceKey(item.source))) {
        existing.sourceRefs.push(item.source);
      }
      existing.enabled = existing.enabled || item.enabled;
      continue;
    }

    byFingerprint.set(hash, {
      id: slugify(item.name),
      name: item.name,
      transport: item.transport,
      enabled: item.enabled,
      sourceRefs: [item.source],
      fingerprint: hash,
    });
  }

  const defs = [...byFingerprint.values()];

  const byBaseId = new Map<string, ServerDef[]>();
  for (const def of defs) {
    const group = byBaseId.get(def.id);
    if (group) group.push(def);
    else byBaseId.set(def.id, [def]);
  }

  const used = new Set<string>();
  const result: ServerDef[] = [];

  for (const def of defs) {
    const group = byBaseId.get(def.id)!;
    let id = def.id;
    if (group.length > 1) {
      const harness = def.sourceRefs[0]?.harness ?? "";
      id = `${def.id}-${harnessShort(harness)}`;
    }
    id = uniqueId(id, used);
    used.add(id);
    result.push({ ...def, id });
  }

  return result;
}

function normalizeTransport(value: unknown): Transport | undefined {
  if (!isRecord(value)) return undefined;

  if (value.kind === "stdio" && typeof value.command === "string") {
    const args = Array.isArray(value.args)
      ? value.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    const env: Record<string, string> = {};
    if (isRecord(value.env)) {
      for (const [key, raw] of Object.entries(value.env)) {
        if (typeof raw === "string") env[key] = raw;
      }
    }
    const transport: Transport = { kind: "stdio", command: value.command, args, env };
    if (typeof value.cwd === "string" && value.cwd) transport.cwd = value.cwd;
    return transport;
  }

  if (value.kind === "http" && typeof value.url === "string") {
    const headers: Record<string, string> = {};
    if (isRecord(value.headers)) {
      for (const [key, raw] of Object.entries(value.headers)) {
        if (typeof raw === "string") headers[key] = raw;
      }
    }
    return { kind: "http", url: value.url, headers };
  }

  return undefined;
}

function normalizeSourceRef(value: unknown): SourceRef | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.harness !== "string" ||
    typeof value.path !== "string" ||
    typeof value.key !== "string"
  ) {
    return undefined;
  }
  const scope = value.scope === "project" ? "project" : "global";
  const source: SourceRef = {
    harness: value.harness,
    path: value.path,
    key: value.key,
    scope,
  };
  if (scope === "project" && typeof value.projectRoot === "string") {
    source.projectRoot = value.projectRoot;
  }
  return source;
}

function normalizeServer(value: unknown): ServerDef | undefined {
  if (!isRecord(value)) return undefined;

  const name =
    typeof value.name === "string" && value.name
      ? value.name
      : typeof value.id === "string" && value.id
        ? value.id
        : undefined;
  if (!name) return undefined;

  const transport = normalizeTransport(value.transport);
  if (!transport) return undefined;

  const sourceRefs = Array.isArray(value.sourceRefs)
    ? value.sourceRefs
        .map((ref) => normalizeSourceRef(ref))
        .filter((ref): ref is SourceRef => Boolean(ref))
    : [];

  return {
    id:
      typeof value.id === "string" && value.id
        ? value.id
        : slugify(name),
    name,
    transport,
    enabled: value.enabled !== false,
    sourceRefs,
    fingerprint:
      typeof value.fingerprint === "string" && value.fingerprint
        ? value.fingerprint
        : fingerprint(transport),
    ...(value.oauth === true ? { oauth: true as const } : {}),
    ...(typeof value.daemon === "boolean" ? { daemon: value.daemon } : {}),
    ...(isRecord(value.defaults)
      ? {
          defaults: Object.fromEntries(
            Object.entries(value.defaults)
              .filter(
                ([, v]) =>
                  typeof v === "string" || typeof v === "number" || typeof v === "boolean",
              )
              .map(([k, v]) => [k, String(v)]),
          ) as Record<string, string>,
        }
      : {}),
  };
}

/** Parse an already-decoded registry document, tolerating older shapes. */
export function registryFromUnknown(value: unknown): Registry {
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.servers)
      ? value.servers
      : [];

  const servers = list
    .map((server) => normalizeServer(server))
    .filter((server): server is ServerDef => Boolean(server));

  return { version: 1, servers };
}

/** Read the registry; a missing, unreadable or corrupt file yields empty. */
export function loadRegistry(ctx: FsContext): Registry {
  let text: string;
  try {
    text = readFileSync(registryPath(ctx), "utf8");
  } catch {
    return emptyRegistry();
  }

  try {
    return registryFromUnknown(JSON.parse(text));
  } catch {
    return emptyRegistry();
  }
}

/** A server whose transport must be resolved from its source config. */
function isSourcedServer(server: ServerDef): boolean {
  return server.sourceRefs.some((ref) => ref.harness !== "manual");
}

/** Replace every env/header value with the sentinel, preserving keys. */
function redactTransport(transport: Transport): Transport {
  if (transport.kind === "stdio") {
    const env: Record<string, string> = {};
    for (const key of Object.keys(transport.env)) env[key] = SOURCE_REF_SENTINEL;
    const redacted: Transport = {
      kind: "stdio",
      command: transport.command,
      args: [...transport.args],
      env,
    };
    if (transport.cwd !== undefined) redacted.cwd = transport.cwd;
    return redacted;
  }
  const headers: Record<string, string> = {};
  for (const key of Object.keys(transport.headers)) headers[key] = SOURCE_REF_SENTINEL;
  return { kind: "http", url: transport.url, headers };
}

function copyTransport(transport: Transport): Transport {
  if (transport.kind === "stdio") {
    const copy: Transport = {
      kind: "stdio",
      command: transport.command,
      args: [...transport.args],
      env: { ...transport.env },
    };
    if (transport.cwd !== undefined) copy.cwd = transport.cwd;
    return copy;
  }
  return { kind: "http", url: transport.url, headers: { ...transport.headers } };
}

/** Write the registry via temp file + rename. */
export function saveRegistry(ctx: FsContext, registry: Registry): void {
  const target = registryPath(ctx);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });

  // Deep-copy so callers keep their live objects; harness-imported servers
  // persist only source references (values redacted), manual servers verbatim.
  // Fingerprints are preserved as computed over the full transport.
  const servers = registry.servers.map((server) => ({
    ...server,
    sourceRefs: server.sourceRefs.map((ref) => ({ ...ref })),
    transport: isSourcedServer(server)
      ? redactTransport(server.transport)
      : copyTransport(server.transport),
  }));

  const payload = JSON.stringify({ version: 1, servers }, null, 2);
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;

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
}

export function getServer(registry: Registry, id: string): ServerDef | undefined {
  return registry.servers.find((server) => server.id === id);
}

export function listServers(registry: Registry): ServerDef[] {
  return [...registry.servers];
}

export function upsertServer(registry: Registry, server: ServerDef): Registry {
  const index = registry.servers.findIndex((entry) => entry.id === server.id);
  if (index >= 0) registry.servers[index] = server;
  else registry.servers.push(server);
  return registry;
}

export function removeServer(registry: Registry, id: string): boolean {
  const before = registry.servers.length;
  registry.servers = registry.servers.filter((server) => server.id !== id);
  return registry.servers.length !== before;
}
