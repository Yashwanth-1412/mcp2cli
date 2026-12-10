import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { delimiter, join, resolve } from "node:path";
import { backendKind, createBackend } from "./backend.js";
import { DaemonBackend } from "../client/daemonBackend.js";
import { daemonSocketPath, daemonTokenPath, sendDaemonRequest } from "../daemon/server.js";
import {
  commandBasename,
  findDevToolsActivePort,
  formatDuration,
  parseProcessList,
  probeTcpPort,
} from "./diag.js";
import { cacheDir, registryPath, skillsStoreDir, statsPath } from "../core/paths.js";
import type { ExecutionBackend, FsContext, ToolDef, Transport } from "../core/types.js";
import type { DiscoveredServer } from "../core/types.js";
import {
  fingerprint,
  getServer,
  listServers,
  loadRegistry,
  mergeDiscovered,
  removeServer,
  saveRegistry,
  slugify,
  upsertServer,
} from "../registry/registry.js";
import type { Registry } from "../registry/registry.js";
import type { ServerDef } from "../core/types.js";
import {
  loadSchemaCache,
  removeSchemaCache,
  saveSchemaCache,
  schemaHash,
} from "../schema/cache.js";
import { aggregate, readEvents, resetStats } from "../stats/stats.js";
import { discoverServers, formatTable } from "./discover.js";
import type { DiscoveredWithFile } from "./discover.js";
import { expandedResolvedServer, resolveServerForExecution } from "../registry/resolve.js";
import {
  McpOAuthProvider,
  clearStoredCredentials,
  storedStatus,
} from "../auth/oauth.js";
import type { StoredLoginStatus } from "../auth/oauth.js";
import { CliError, err, out, supportsAnsi } from "./io.js";
import type { CliIo } from "./io.js";
import { createPrompt, isInteractive } from "./prompt.js";
import type { PickCandidate, PickGroup } from "./prompt.js";
import { removeSkillFiles, writeSkillFiles, type WrittenSkill } from "./skillwrite.js";
import { skillInstallName, skillLinkStatus } from "../skills/install.js";
import { loadManifest, runMute, runSlash, runUnmute } from "./mute.js";
import { fuzzySuggestions } from "./toolargs.js";

/**
 * Static top-level commands: scan / init / list / doctor / stats /
 * remove / update / alias. All take an explicit FsContext + CliIo so tests
 * can inject temp dirs and capture output; nothing here reads
 * `process.env.HOME` except via `ctx`.
 */

/** Built-in command names (dynamic `<server> <tool>` routing yields to these). */
export const TOP_COMMANDS = [
  "init",
  "scan",
  "list",
  "search",
  "doctor",
  "stats",
  "remove",
  "update",
  "alias",
  "add",
  "login",
  "logout",
  "defaults",
  "daemon",
  "mute",
  "unmute",
  "muted",
  "slash",
  "completion",
] as const;

/** Warn when a registry id collides with a built-in command name. */
export function reservedNameWarnings(registry: { servers: ServerDef[] }): string[] {
  const reserved = new Set<string>(TOP_COMMANDS as readonly string[]);
  return registry.servers
    .filter((server) => reserved.has(server.id))
    .map(
      (server) =>
        `warning: server id "${server.id}" collides with a built-in command; ` +
        `the tool namespace still works via \`mcp2cli ${server.id} <tool>\` (dynamic routing runs first)`,
    );
}

function shortError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const firstLine = message.split("\n", 1)[0] ?? message;
  // Never echo env values: backend errors already exclude them; belt-and-braces
  // truncation keeps tables readable.
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
}

function describeTransport(server: DiscoveredServer): string {
  return server.displaySummary;
}

export function printDiscovered(io: CliIo, discovered: DiscoveredWithFile[]): void {
  if (discovered.length === 0) {
    out(io, "No MCP servers found in harness configs.");
    out(io, "Checked Claude Code, Cursor, Codex and OpenCode config locations.");
    return;
  }
  out(io, `Found ${discovered.length} MCP server${discovered.length === 1 ? "" : "s"}:`);
  const rows = discovered.map((server) => [
    server.name,
    server.source.harness,
    server.source.scope,
    server.enabled ? "enabled" : "disabled",
    describeTransport(server),
  ]);
  io.stdout(
    `${formatTable(["server", "harness", "scope", "status", "summary"], rows)}\n`,
  );
}

// --- picker candidate grouping (shared by remove / alias / init-mute) -------

const HARNESS_DISPLAY: Record<string, string> = {
  "claude-code": "Claude Code",
  cursor: "Cursor",
  codex: "Codex",
  opencode: "OpenCode",
  manual: "Manual",
};

/** Picker hint for one converted server: cached tool count plus muted state. */
function serverPickHint(ctx: FsContext, server: ServerDef): string | undefined {
  const parts: string[] = [];
  const cache = loadSchemaCache(ctx, server.id);
  if (cache && cache.tools.length > 0) parts.push(`${cache.tools.length} tools`);
  if (loadManifest(ctx, server.id)) parts.push("muted");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Group converted servers by primary sourceRef harness+scope for pickers:
 * the first non-manual ref wins (else harness "manual", scope "global").
 * Group order and within-group order follow first appearance / list order.
 */
function groupedServerCandidates(ctx: FsContext, servers: ServerDef[]): PickGroup[] {
  const groups: PickGroup[] = [];
  const byKey = new Map<string, PickGroup>();
  for (const server of servers) {
    const nonManual = server.sourceRefs.find((ref) => ref.harness !== "manual");
    const harness = nonManual?.harness ?? server.sourceRefs[0]?.harness ?? "manual";
    const scope = nonManual?.scope ?? "global";
    const key = `${harness}\0${scope}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        title: `${HARNESS_DISPLAY[harness] ?? harness} (${scope})`,
        candidates: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    const hint = serverPickHint(ctx, server);
    group.candidates.push({
      id: server.id,
      label: server.id,
      ...(hint !== undefined ? { hint } : {}),
    });
  }
  return groups;
}

// --- scan -------------------------------------------------------------------

export interface ScanOptions {
  /** Emit a JSON array instead of the padded table. */
  json?: boolean;
}

export async function runScan(
  ctx: FsContext,
  io: CliIo,
  opts: ScanOptions = {},
): Promise<number> {
  const discovered = discoverServers(ctx, io);
  if (opts.json) {
    io.stdout(
      `${JSON.stringify(
        discovered.map((server) => ({
          name: server.name,
          harness: server.source.harness,
          scope: server.source.scope,
          status: server.enabled ? "enabled" : "disabled",
          summary: server.displaySummary,
        })),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  printDiscovered(io, discovered);
  return 0;
}

// --- init -------------------------------------------------------------------

export interface InitOptions {
  yes?: boolean;
  /** Link generated skills into detected harness skill dirs. Default true. */
  linkSkills?: boolean;
  /** Install ~/.local/bin/mcp2cli shim at the end of init. Default true. */
  installBin?: boolean;
  /**
   * Mute raw MCP for converted servers at the end of init (disable entries in
   * harness configs, reversible via `unmute`). Default false: on a TTY init
   * asks (default No); `--yes` never implies mute.
   */
  mute?: boolean;
  /** Install harness slash-command files (/mcp2cli-mute, /mcp2cli-unmute). Default true. */
  slash?: boolean;
}

/**
 * Persist one converted server: registry upsert, schema cache, and generated
 * skills (canonical store plus the `<cwd>/.agents` copy). Shared by `init`
 * (per discovered server) and `add` (per manually defined server).
 *
 * When `opts.registry` is provided the def is upserted into that in-memory
 * registry WITHOUT saving — the caller saves once after converting all
 * servers. Otherwise (the `add` path) the registry is loaded, updated and
 * saved immediately, preserving the old behavior.
 */
export function convertAndStore(
  ctx: FsContext,
  _io: CliIo,
  def: ServerDef,
  tools: ToolDef[],
  opts: { linkSkills?: boolean; registry?: Registry } = {},
): WrittenSkill {
  if (opts.registry) {
    upsertServer(opts.registry, def);
  } else {
    const registry = loadRegistry(ctx);
    upsertServer(registry, def);
    saveRegistry(ctx, registry);
  }
  saveSchemaCache(ctx, def.id, tools);
  return writeSkillFiles(ctx, def, tools, { linkSkills: opts.linkSkills });
}

export async function runInit(
  ctx: FsContext,
  io: CliIo,
  opts: InitOptions = {},
): Promise<number> {
  // One Prompt for the whole run so the stdinText cursor is shared across
  // the project-probe picker and the mute picker below.
  const prompt = createPrompt(io);
  const discovered = discoverServers(ctx, io);
  printDiscovered(io, discovered);
  if (discovered.length === 0) return 1;

  // Disabled-in-harness entries are never probed.
  const disabledSkipped = discovered.filter((server) => !server.enabled);
  let eligible = discovered.filter((server) => server.enabled);

  // SAFETY: project-scope stdio servers execute local commands — probe them
  // only with explicit consent.
  const projectStdio = eligible.filter(
    (server) => server.source.scope === "project" && server.transport.kind === "stdio",
  );
  let skipped: DiscoveredWithFile[] = [...disabledSkipped];
  if (projectStdio.length > 0 && !opts.yes) {
    if (isInteractive(io, ctx, { yes: opts.yes })) {
      const pickedNames = new Set(
        await prompt.pick(
          projectStdio.map((server) => ({
            id: server.name,
            label: server.name,
            hint: server.displaySummary,
          })),
          "Probe which project-scope servers",
        ),
      );
      const unpicked = projectStdio.filter((server) => !pickedNames.has(server.name));
      if (unpicked.length > 0) {
        skipped = [...disabledSkipped, ...unpicked];
        eligible = eligible.filter((server) => !unpicked.includes(server));
        out(io, `Skipping ${unpicked.length} project-scope stdio server(s) (declined).`);
      }
    } else {
      skipped = [...disabledSkipped, ...projectStdio];
      eligible = eligible.filter((server) => !projectStdio.includes(server));
      out(
        io,
        `Skipping ${projectStdio.length} project-scope stdio server${projectStdio.length === 1 ? "" : "s"} ` +
          `(non-TTY, no --yes; re-run with --yes to include them).`,
      );
    }
  }

  // Dedupe BEFORE probing: one live probe per transport fingerprint. The
  // representative carries the real fingerprint so tools map back onto the
  // merged def; a failed probe fails its whole fingerprint group.
  const representatives = new Map<string, DiscoveredServer>();
  for (const server of eligible) {
    const hash = fingerprint(server.transport);
    if (!representatives.has(hash)) representatives.set(hash, server);
  }
  const reps = [...representatives.values()];
  const probed: { server: DiscoveredServer; tools: Awaited<ReturnType<ExecutionBackend["listTools"]>> }[] = [];
  const failed: { server: DiscoveredServer; error: string }[] = [];
  const failedFingerprints = new Set<string>();
  // Bounded probe concurrency (4 at a time), preserving representative order.
  for (let i = 0; i < reps.length; i += 4) {
    const chunk = reps.slice(i, i + 4);
    const results = await Promise.all(
      chunk.map(async (server) => {
        const backend = createBackend(ctx, server);
        try {
          const tools = await backend.listTools(
            expandedResolvedServer(ctx, {
              id: server.name,
              name: server.name,
              transport: server.transport,
              enabled: server.enabled,
              daemon: server.daemon,
              sourceRefs: [server.source],
              fingerprint: fingerprint(server.transport),
            }),
          );
          return { server, tools, error: undefined as string | undefined };
        } catch (error) {
          return { server, tools: undefined, error: shortError(error) };
        } finally {
          await backend.dispose();
        }
      }),
    );
    for (const result of results) {
      if (result.error !== undefined || result.tools === undefined) {
        failed.push({ server: result.server, error: result.error ?? "unknown error" });
        failedFingerprints.add(fingerprint(result.server.transport));
      } else {
        probed.push({ server: result.server, tools: result.tools });
      }
    }
  }

  const convertible = eligible.filter(
    (server) => !failedFingerprints.has(fingerprint(server.transport)),
  );
  const merged = mergeDiscovered(convertible);
  const toolsByFingerprint = new Map<string, typeof probed[number]["tools"]>();
  for (const entry of probed) {
    toolsByFingerprint.set(fingerprint(entry.server.transport), entry.tools);
  }

  const registry = loadRegistry(ctx);
  for (const server of merged) {
    // Preserve user prefs across re-init: carry defaults/daemon/oauth from
    // the existing entry when the freshly discovered def lacks them.
    const existing = getServer(registry, server.id);
    if (existing) {
      if (server.defaults === undefined && existing.defaults !== undefined) {
        server.defaults = { ...existing.defaults };
      }
      if (server.daemon === undefined && existing.daemon !== undefined) {
        server.daemon = existing.daemon;
      }
      if (server.oauth === undefined && existing.oauth !== undefined) {
        server.oauth = existing.oauth;
      }
    }
    upsertServer(registry, server);
  }
  saveRegistry(ctx, registry);

  const linkResults: WrittenSkill[] = [];
  for (const server of merged) {
    const tools = toolsByFingerprint.get(server.fingerprint) ?? [];
    linkResults.push(
      convertAndStore(ctx, io, server, tools, { linkSkills: opts.linkSkills, registry }),
    );
  }

  for (const warning of reservedNameWarnings(registry)) {
    err(io, warning);
  }

  out(io, "");
  out(
    io,
    `Converted ${merged.length} server${merged.length === 1 ? "" : "s"}: ${merged.map((server) => server.id).join(", ") || "(none)"}`,
  );
  for (const entry of failed) {
    err(io, `  failed: ${entry.server.name} — ${entry.error}`);
  }
  for (const server of skipped) {
    out(
      io,
      server.enabled
        ? `  skipped: ${server.name} (project-scope stdio, no --yes)`
        : `  skipped: ${server.name} (disabled in harness config)`,
    );
  }
  const linkedCount = linkResults.reduce((n, r) => n + r.linked.length, 0);
  if (linkedCount > 0) {
    out(io, `  Skills linked into ${linkedCount} harness location(s).`);
  }
  const skippedSeen = new Set<string>();
  for (const result of linkResults) {
    for (const skippedLink of result.skipped) {
      const key = `${skippedLink.root}|${skippedLink.reason}`;
      if (!skippedSeen.has(key)) {
        skippedSeen.add(key);
        err(io, `  skill link skipped in ${skippedLink.root}: ${skippedLink.reason}`);
      }
    }
  }
  if (merged.length > 0) {
    const first = merged[0]!;
    const firstTools = toolsByFingerprint.get(first.fingerprint) ?? [];
    const firstTool = firstTools[0]?.name ?? "<tool>";
    out(io, "");
    out(io, "Next steps:");
    out(io, `  mcp2cli ${first.id} --list`);
    out(io, `  mcp2cli ${first.id} ${firstTool} --help`);
    out(io, `  Skills written to ${skillsStoreDir(ctx)}/${first.id}/ (+ agent copy at .agents/skills/${skillInstallName(first.id)}/)`);
  }
  if (merged.length > 0 && opts.installBin !== false) {
    installBinaryShim(ctx, io);
  }

  // Post-conversion harness integration. Slash-command files are additive and
  // marker-guarded (never overwrite foreign files), so they install by
  // default like skill linking; `--no-slash` opts out. Muting rewrites the
  // user's harness configs, so it is explicit opt-in only: `--mute`, or a
  // TTY prompt defaulting to No. `--yes` never implies mute.
  if (merged.length > 0) {
    if (opts.slash !== false) {
      await runSlash(ctx, io, "install");
    }
    const muteServers = async (servers: ServerDef[]): Promise<void> => {
      for (const server of servers) {
        try {
          await runMute(ctx, io, server.id);
        } catch (error) {
          err(io, `  mute ${server.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    if (opts.mute) {
      await muteServers(merged);
    } else if (isInteractive(io, ctx, { yes: opts.yes })) {
      const picked = new Set(
        await prompt.pickGrouped(
          groupedServerCandidates(ctx, merged),
          "Mute which converted servers",
        ),
      );
      const subset = merged.filter((server) => picked.has(server.id));
      if (subset.length > 0) {
        await muteServers(subset);
      } else {
        out(io, `Tip: mute anytime with "mcp2cli mute <server>" (or /mcp2cli-mute inside your harness).`);
      }
    } else {
      out(io, `Tip: mute anytime with "mcp2cli mute <server>" (or /mcp2cli-mute inside your harness).`);
    }
  }
  return merged.length > 0 ? 0 : 1;
}

// --- add --------------------------------------------------------------------

/** Names that cannot become a server id (built-in / reserved top-level commands). */
const ADD_RESERVED_NAMES = new Set<string>([...TOP_COMMANDS, "help"]);

/** Options for `mcp2cli add <name>` (mirrors the commander flags in main.ts). */
export interface AddOptions {
  url?: string;
  header?: string[];
  oauth?: boolean;
  command?: string;
  arg?: string[];
  env?: string[];
  stdio?: string;
  cwd?: string;
  noProbe?: boolean;
  force?: boolean;
  /** Link the generated skill into detected harness skill dirs. Default true. */
  linkSkills?: boolean;
  /** Per-server backend override: true force daemon, false force direct spawn. */
  daemon?: boolean;
  /**
   * Test seam forwarded to the interactive login an `--oauth` add runs
   * itself on a TTY (one-shot save → login → re-probe). Production callers
   * omit it; `runLogin` then builds the real provider.
   */
  loginOptions?: LoginOptions;
}

/**
 * Split a shell-like command line into words. Supports single quotes
 * (literal), double quotes (backslash escapes `"`, `$`, `` ` ``, `\` and
 * newline), and backslash escapes outside quotes. Throws CliError (exit 2)
 * on unterminated quotes.
 */
export function splitShellWords(input: string): string[] {
  const words: string[] = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  const push = (): void => {
    if (hasToken) {
      words.push(current);
      current = "";
      hasToken = false;
    }
  };
  while (i < input.length) {
    const c = input[i]!;
    if (inSingle) {
      if (c === "'") {
        inSingle = false;
      } else {
        current += c;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (c === '"') {
        inDouble = false;
        i += 1;
        continue;
      }
      if (c === "\\" && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n") {
          current += next;
          i += 2;
          continue;
        }
      }
      current += c;
      i += 1;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (c === "\\") {
      if (i + 1 < input.length) {
        current += input[i + 1]!;
        hasToken = true;
        i += 2;
      } else {
        // Trailing backslash: nothing to escape; drop it.
        i += 1;
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") {
      push();
      i += 1;
      continue;
    }
    current += c;
    hasToken = true;
    i += 1;
  }
  if (inSingle || inDouble) {
    throw new CliError("mcp2cli: --stdio has an unterminated quote", 2);
  }
  push();
  return words;
}

/** Parse `--header K:V` (split on the FIRST colon; the value may contain colons). */
function parseHeaderEntry(raw: string): [string, string] {
  const idx = raw.indexOf(":");
  if (idx <= 0) {
    throw new CliError(
      `mcp2cli: invalid --header ${JSON.stringify(raw)}; expected K:V (e.g. --header "Authorization: Bearer TOKEN")`,
      2,
    );
  }
  const key = raw.slice(0, idx).trim();
  if (!key) {
    throw new CliError(
      `mcp2cli: invalid --header ${JSON.stringify(raw)}; expected K:V`,
      2,
    );
  }
  let value = raw.slice(idx + 1);
  // Tolerate the conventional "K: V" spacing with a single leading space.
  if (value.startsWith(" ")) value = value.slice(1);
  return [key, value];
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse `--env K=V` (split on the FIRST `=`). */
function parseEnvEntry(raw: string): [string, string] {
  const idx = raw.indexOf("=");
  if (idx <= 0) {
    throw new CliError(
      `mcp2cli: invalid --env ${JSON.stringify(raw)}; expected K=V (e.g. --env TOKEN=secret)`,
      2,
    );
  }
  const key = raw.slice(0, idx).trim();
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new CliError(
      `mcp2cli: invalid --env ${JSON.stringify(raw)}; expected K=V with a valid env name`,
      2,
    );
  }
  return [key, raw.slice(idx + 1)];
}

/**
 * Manually add a server that exists in no harness config. Exactly one of
 * `--url`, `--stdio` or `--command` is required. The registry id is
 * `slugify(name)`; conflicts are resolved before any probe, and a failed
 * probe saves nothing (unless `--no-probe`). Exception: `--oauth` with no
 * usable stored token — the deliberately non-interactive probe could only
 * ever 401, and `login` requires a saved entry — saves first, then logs in
 * interactively on a TTY and re-probes in the same invocation; off a TTY it
 * saves without probing and prints the `login` + `update` follow-ups.
 *
 * Manual add is explicit user intent: no project-approval gate applies
 * (unlike `init`, which prompts before probing project-scope servers).
 */
export async function runAdd(
  ctx: FsContext,
  io: CliIo,
  name: string,
  opts: AddOptions = {},
): Promise<number> {
  const id = slugify(name);
  if (!/[a-zA-Z0-9]/.test(name)) {
    throw new CliError(
      `mcp2cli: invalid server name ${JSON.stringify(name)} (slug is empty); pick another name`,
      2,
    );
  }
  if (ADD_RESERVED_NAMES.has(id)) {
    throw new CliError(
      `mcp2cli: server name ${JSON.stringify(name)} collides with built-in command "${id}"; pick another name`,
      2,
    );
  }

  const transportCount =
    (opts.url !== undefined ? 1 : 0) +
    (opts.stdio !== undefined ? 1 : 0) +
    (opts.command !== undefined ? 1 : 0);
  if (transportCount !== 1) {
    throw new CliError(
      "mcp2cli: add requires exactly one of --url, --stdio or --command " +
        '(usage: mcp2cli add <name> --url <url> | --stdio "<cmd>" | --command <exe> [--arg ...])',
      2,
    );
  }
  if (opts.oauth && opts.url === undefined) {
    throw new CliError("mcp2cli: --oauth requires --url", 2);
  }

  let transport: Transport;
  let oauth: boolean | undefined;
  if (opts.url !== undefined) {
    if (opts.cwd !== undefined) {
      throw new CliError("mcp2cli: --cwd only applies to stdio servers (--stdio/--command)", 2);
    }
    const headers: Record<string, string> = {};
    for (const raw of opts.header ?? []) {
      const [key, value] = parseHeaderEntry(raw);
      headers[key] = value;
    }
    transport = { kind: "http", url: opts.url, headers };
    if (opts.oauth) oauth = true;
  } else {
    let command: string;
    let args: string[];
    const env: Record<string, string> = {};
    if (opts.stdio !== undefined) {
      const words = splitShellWords(opts.stdio);
      let cursor = 0;
      // Leading KEY=VALUE tokens before the executable become env.
      while (cursor < words.length) {
        const word = words[cursor]!;
        const eq = word.indexOf("=");
        if (eq <= 0 || !ENV_KEY_PATTERN.test(word.slice(0, eq))) break;
        env[word.slice(0, eq)] = word.slice(eq + 1);
        cursor += 1;
      }
      const rest = words.slice(cursor);
      if (rest.length === 0) {
        throw new CliError(
          "mcp2cli: --stdio must include a command (env-only input has no executable)",
          2,
        );
      }
      command = rest[0]!;
      args = rest.slice(1);
    } else {
      command = opts.command!;
      args = [...(opts.arg ?? [])];
    }
    for (const raw of opts.env ?? []) {
      const [key, value] = parseEnvEntry(raw);
      env[key] = value;
    }
    transport =
      opts.cwd !== undefined
        ? { kind: "stdio", command, args, env, cwd: opts.cwd }
        : { kind: "stdio", command, args, env };
  }

  const def: ServerDef = {
    id,
    name,
    transport,
    enabled: true,
    sourceRefs: [{ harness: "manual", path: registryPath(ctx), key: name, scope: "global" }],
    fingerprint: fingerprint(transport),
    ...(oauth === true ? { oauth: true as const } : {}),
    ...(opts.daemon !== undefined ? { daemon: opts.daemon } : {}),
  };

  // Conflict handling BEFORE any probe (probes spawn processes / hit network).
  const registry = loadRegistry(ctx);
  const sameFingerprint = registry.servers.find(
    (server) => server.fingerprint === def.fingerprint,
  );
  if (sameFingerprint) {
    out(io, `Server already added as "${sameFingerprint.id}" (same configuration).`);
    return 0;
  }
  if (getServer(registry, id) && !opts.force) {
    throw new CliError(
      `mcp2cli: server id "${id}" already exists with a different configuration; ` +
        "re-run with --force to replace it",
      2,
    );
  }

  // `--oauth` with no usable stored token cannot pass the pre-save probe
  // (the probe resolver is deliberately non-interactive, so it gets a 401),
  // and `login` requires the server to already be in the registry — a
  // chicken-and-egg dead-end. Break it by saving first, then logging in
  // interactively on a TTY and re-probing with the stored token; off a TTY
  // (scripts/headless) save without probing and print the follow-ups.
  const serverUrl = opts.url;
  const needsOAuthLogin =
    oauth === true &&
    serverUrl !== undefined &&
    !opts.noProbe &&
    !(await storedStatus(ctx, serverUrl)).loggedIn;

  let tools: ToolDef[];
  let loginPending = false;
  if (opts.noProbe) {
    tools = [];
  } else if (needsOAuthLogin) {
    if (getServer(registry, id)) {
      // --force replace: drop stale skill files (rewritten just below).
      removeSkillFiles(ctx, id);
    }
    convertAndStore(ctx, io, def, [], { linkSkills: opts.linkSkills });
    if (isInteractive(io, ctx)) {
      const loginCode = await runLogin(ctx, io, id, opts.loginOptions ?? {});
      if (loginCode !== 0) {
        err(
          io,
          `mcp2cli: saved server "${id}" but OAuth login did not complete; ` +
            `retry with: mcp2cli login ${id} && mcp2cli update ${id}`,
        );
        return 1;
      }
      const backend = createBackend(ctx, def);
      try {
        tools = await backend.listTools(expandedResolvedServer(ctx, def));
      } catch (error) {
        err(
          io,
          `mcp2cli: logged in to "${id}" but cannot reach server "${id}": ${shortError(error)}; ` +
            `retry with: mcp2cli update ${id}`,
        );
        return 1;
      } finally {
        await backend.dispose();
      }
    } else {
      tools = [];
      loginPending = true;
    }
  } else {
    const backend = createBackend(ctx, def);
    try {
      tools = await backend.listTools(expandedResolvedServer(ctx, def));
    } catch (error) {
      err(io, `mcp2cli: cannot reach server "${id}": ${shortError(error)}`);
      return 1;
    } finally {
      await backend.dispose();
    }
  }

  if (getServer(loadRegistry(ctx), id)) {
    // --force replace: drop stale skill files so removed tools leave no
    // orphaned reference pages behind.
    removeSkillFiles(ctx, id);
  }
  const written = convertAndStore(ctx, io, def, tools, { linkSkills: opts.linkSkills });

  out(io, `Added server "${id}".`);
  if (written.linked.length > 0) {
    out(io, `Skills linked into ${written.linked.length} harness location(s).`);
  }
  for (const skippedLink of written.skipped) {
    err(io, `  skill link skipped in ${skippedLink.root}: ${skippedLink.reason}`);
  }
  out(io, "");
  out(io, "Next steps:");
  if (oauth === true && (opts.noProbe || loginPending)) {
    // Saved but not logged in / not probed: name the exact follow-ups
    // instead of a bare `--list` that misleadingly shows 0 tools.
    out(io, `  mcp2cli login ${id}`);
    out(io, `  mcp2cli update ${id}`);
    out(io, `  mcp2cli ${id} --list`);
    err(
      io,
      `hint: "${id}" requires OAuth login before its tools can be listed; ` +
        `the tool list stays empty until "mcp2cli update ${id}" caches them with the stored token.`,
    );
  } else {
    out(io, `  mcp2cli ${id} --list`);
    if (tools.length > 0) {
      out(io, `  mcp2cli ${id} ${tools[0]!.name} --help`);
    }
  }
  out(io, `  Skills written to ${skillsStoreDir(ctx)}/${id}/ (+ agent copy at .agents/skills/${skillInstallName(id)}/)`);
  return 0;
}

// --- list -------------------------------------------------------------------

export interface ListOptions {
  /** Emit a JSON array instead of the human summary lines. */
  json?: boolean;
  /** Human output: list every tool name instead of the first 10. */
  verbose?: boolean;
}

export async function runList(
  ctx: FsContext,
  io: CliIo,
  opts: ListOptions = {},
): Promise<number> {
  const registry = loadRegistry(ctx);
  const servers = listServers(registry);
  if (servers.length === 0) {
    if (opts.json) io.stdout("[]\n");
    else out(io, 'No converted servers yet. Run "mcp2cli init" to convert harness configs.');
    return 0;
  }
  for (const warning of reservedNameWarnings(registry)) {
    err(io, warning);
  }
  const entries = servers.map((server) => ({
    server,
    cache: loadSchemaCache(ctx, server.id),
  }));
  if (opts.json) {
    io.stdout(
      `${JSON.stringify(
        entries.map(({ server, cache }) => ({
          id: server.id,
          name: server.name,
          tools: cache?.tools.length ?? 0,
          names: cache?.tools.map((tool) => tool.name) ?? [],
        })),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  for (const { server, cache } of entries) {
    if (!cache) {
      out(io, `${server.id} — (no schema cache; run "mcp2cli update")`);
      continue;
    }
    const names = cache.tools.map((tool) => tool.name);
    const shown = opts.verbose ? names.join(", ") : names.slice(0, 10).join(", ");
    const extra = opts.verbose ? 0 : names.length - Math.min(names.length, 10);
    out(
      io,
      `${server.id} — ${cache.tools.length} tool${cache.tools.length === 1 ? "" : "s"}: ${shown}${extra > 0 ? ` … (+${extra} more; "mcp2cli ${server.id} --list")` : ""}`,
    );
  }
  return 0;
}

// --- search -----------------------------------------------------------------

export interface SearchOptions {
  /** Emit full-description JSON matches instead of one-line human rows. */
  json?: boolean;
}

/** Tool names/descriptions longer than this are ellipsized in the human list. */
const SEARCH_DESCRIPTION_CHARS = 80;
/** Maximum human search rows before the "narrow the query" footer. */
const SEARCH_ROW_CAP = 50;

/**
 * Search every converted server's cached tool names and descriptions.
 * Read-only: uses the schema cache, never probes a server.
 */
export async function runSearch(
  ctx: FsContext,
  io: CliIo,
  query: string,
  opts: SearchOptions = {},
): Promise<number> {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    throw new CliError("mcp2cli: search needs a non-empty query", 2);
  }
  const registry = loadRegistry(ctx);
  const matches: { server: string; name: string; description: string }[] = [];
  for (const server of listServers(registry)) {
    const cache = loadSchemaCache(ctx, server.id);
    if (!cache) continue;
    for (const tool of cache.tools) {
      const description = tool.description ?? "";
      if (
        !tool.name.toLowerCase().includes(needle) &&
        !description.toLowerCase().includes(needle)
      ) {
        continue;
      }
      matches.push({ server: server.id, name: tool.name, description });
    }
  }
  if (opts.json) {
    io.stdout(`${JSON.stringify(matches, null, 2)}\n`);
    return 0;
  }
  if (matches.length === 0) {
    out(io, `No tools matched ${JSON.stringify(query)}.`);
    return 0;
  }
  const shown = matches.slice(0, SEARCH_ROW_CAP);
  for (const match of shown) {
    const description =
      match.description.length > SEARCH_DESCRIPTION_CHARS
        ? `${match.description.slice(0, SEARCH_DESCRIPTION_CHARS - 1).trimEnd()}\u2026`
        : match.description;
    out(
      io,
      `${match.server}: ${match.name}${description ? ` — ${description}` : ""}`,
    );
  }
  const remaining = matches.length - shown.length;
  if (remaining > 0) {
    out(io, `… and ${remaining} more (narrow the query)`);
  }
  return 0;
}

// --- doctor -----------------------------------------------------------------

export interface DoctorOptions {
  offline?: boolean;
  json?: boolean;
}

export type DoctorServerStatus = "ok" | "missing-cache" | "stale" | "unreachable";

export interface DoctorServerResult {
  id: string;
  status: DoctorServerStatus;
  backend: string;
  detail: string;
}

export interface DoctorCdpResult {
  server: string;
  found: boolean;
  port?: number;
  reachable?: boolean;
  ageMs?: number;
  path?: string;
}

export interface DoctorDuplicateResult {
  server: string;
  pids: number[];
  needles: string[];
}

/** Env vars doctor inventories (names + set/unset only, never values). */
const DOCTOR_ENV_KEYS = [
  "MCP2CLI_TIMEOUT_MS",
  "MCP2CLI_DAEMON",
  "MCP2CLI_DAEMON_TTL_MS",
  "MCP2CLI_CONFIG_DIR",
  "MCP2CLI_CACHE_DIR",
] as const;

function doctorEnvInventory(ctx: FsContext): Record<string, boolean> {
  const env: Record<string, boolean> = {};
  for (const key of DOCTOR_ENV_KEYS) {
    env[key] = ctx.env[key] !== undefined;
  }
  return env;
}

function printDoctorEnv(ctx: FsContext, io: CliIo): void {
  for (const [key, isSet] of Object.entries(doctorEnvInventory(ctx))) {
    out(io, `env ${key}: ${isSet ? "set" : "unset"}`);
  }
}

export async function runDoctor(
  ctx: FsContext,
  io: CliIo,
  opts: DoctorOptions = {},
): Promise<number> {
  const registry: Registry = loadRegistry(ctx);
  const servers = listServers(registry);
  if (servers.length === 0) {
    if (opts.json) {
      const daemonInfo = await daemonPing(ctx);
      io.stdout(
        `${JSON.stringify(
          {
            servers: [],
            daemon: daemonInfo.running
              ? {
                  running: true,
                  pid: daemonInfo.pid,
                  socketPath: daemonInfo.socketPath,
                  idleRemainingMs: daemonInfo.idleRemainingMs,
                  clients: daemonInfo.clients,
                  servers: daemonInfo.servers,
                }
              : { running: false, socketPath: daemonInfo.socketPath },
            skills: {},
            cdp: [],
            duplicates: [],
            env: doctorEnvInventory(ctx),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    out(io, 'No converted servers yet. Run "mcp2cli init" first.');
    printDoctorEnv(ctx, io);
    return 0;
  }
  for (const warning of reservedNameWarnings(registry)) {
    err(io, warning);
  }

  // --- collect structured results first -------------------------------------
  const serverResults: DoctorServerResult[] = new Array(servers.length);
  if (opts.offline) {
    servers.forEach((server, index) => {
      const cache = loadSchemaCache(ctx, server.id);
      serverResults[index] = {
        id: server.id,
        status: cache ? "ok" : "missing-cache",
        backend: backendKind(ctx, server),
        detail: cache
          ? `offline; ${cache.tools.length} cached tool(s)`
          : "no schema cache; re-run online or use update",
      };
    });
  } else {
    // Bounded probe concurrency (4 at a time), preserving row order.
    for (let i = 0; i < servers.length; i += 4) {
      const chunk = servers.slice(i, i + 4);
      const chunkResults = await Promise.all(
        chunk.map(async (server): Promise<DoctorServerResult> => {
          const kind = backendKind(ctx, server);
          const backend = createBackend(ctx, server);
          let live: Awaited<ReturnType<ExecutionBackend["listTools"]>>;
          try {
            live = await backend.listTools(expandedResolvedServer(ctx, server));
          } catch (error) {
            return {
              id: server.id,
              status: "unreachable",
              backend: kind,
              detail: shortError(error),
            };
          } finally {
            await backend.dispose();
          }
          const cache = loadSchemaCache(ctx, server.id);
          if (!cache) {
            return {
              id: server.id,
              status: "missing-cache",
              backend: kind,
              detail: `${live.length} live tool(s); run update`,
            };
          }
          return schemaHash(live) === cache.schemaHash
            ? {
                id: server.id,
                status: "ok",
                backend: kind,
                detail: `${live.length} tool(s), cache fresh`,
              }
            : {
                id: server.id,
                status: "stale",
                backend: kind,
                detail: `live differs from cache; run "mcp2cli update ${server.id}"`,
              };
        }),
      );
      for (let j = 0; j < chunkResults.length; j += 1) {
        serverResults[i + j] = chunkResults[j]!;
      }
    }
  }

  const skills: Record<string, string[]> = {};
  for (const server of servers) {
    skills[server.id] = skillLinkStatus(ctx, server.id)
      .filter((state) => state.status === "linked")
      .map((state) => state.label);
  }

  const daemon = await daemonPing(ctx);

  // `ps` output is fetched ONCE per doctor run (lazily — only when a server
  // needs duplicate detection) and parsed per needle set below.
  let psStdout: string | null | undefined;
  const matchingPids = async (needles: string[]): Promise<number[]> => {
    if (psStdout === undefined) {
      try {
        const { stdout } = await promisify(execFile)("ps", ["-axo", "pid=,command="], {
          timeout: 3000,
        });
        psStdout = stdout;
      } catch {
        psStdout = null;
      }
    }
    if (psStdout === null) return [];
    const pids = new Set<number>();
    for (const needle of needles) {
      for (const pid of parseProcessList(psStdout, needle)) pids.add(pid);
    }
    return [...pids];
  };

  const cdpByServer = new Map<string, DoctorCdpResult>();
  const duplicatesByServer = new Map<string, DoctorDuplicateResult>();
  for (const server of servers) {
    const transportDesc =
      server.transport.kind === "stdio"
        ? `${server.transport.command} ${server.transport.args.join(" ")}`
        : server.transport.url;
    const haystack = `${server.id} ${transportDesc}`.toLowerCase();
    if (/chrome|devtools|cdp|helium/.test(haystack)) {
      const cdp = findDevToolsActivePort(ctx);
      if (!cdp) {
        cdpByServer.set(server.id, { server: server.id, found: false });
      } else {
        const reachable = await probeTcpPort(cdp.port);
        cdpByServer.set(server.id, {
          server: server.id,
          found: true,
          port: cdp.port,
          reachable,
          ageMs: cdp.ageMs,
          path: cdp.path,
        });
      }
    }
    if (process.platform !== "win32" && server.transport.kind === "stdio") {
      const needle = commandBasename(server.transport.command);
      const generic = ["npx", "node", "uvx", "python", "python3", "bun", "deno", "npm"];
      if (needle.length > 3 && !generic.includes(needle)) {
        const needles = [needle];
        if (/chrome|devtools|cdp|helium/.test(haystack) && !needles.includes("chrome-devtools-mcp")) {
          needles.push("chrome-devtools-mcp");
        }
        const pids = await matchingPids(needles);
        if (pids.length >= 2) {
          duplicatesByServer.set(server.id, { server: server.id, pids, needles });
        }
      }
    }
  }
  const cdp = servers.flatMap((server) =>
    cdpByServer.has(server.id) ? [cdpByServer.get(server.id)!] : [],
  );
  const duplicates = servers.flatMap((server) =>
    duplicatesByServer.has(server.id) ? [duplicatesByServer.get(server.id)!] : [],
  );

  // --- output -----------------------------------------------------------------
  if (opts.json) {
    io.stdout(
      `${JSON.stringify(
        {
          servers: serverResults,
          daemon: daemon.running
            ? {
                running: true,
                pid: daemon.pid,
                socketPath: daemon.socketPath,
                idleRemainingMs: daemon.idleRemainingMs,
                clients: daemon.clients,
                servers: daemon.servers,
              }
            : { running: false, socketPath: daemon.socketPath },
          skills,
          cdp,
          duplicates,
          env: doctorEnvInventory(ctx),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(
      `${formatTable(
        ["server", "status", "backend", "detail"],
        serverResults.map((result) => [result.id, result.status, result.backend, result.detail]),
      )}\n`,
    );
    for (const server of servers) {
      const linkedLabels = skills[server.id] ?? [];
      if (linkedLabels.length > 0) {
        out(io, `skills ${server.id}: linked (${linkedLabels.join(", ")})`);
      } else {
        err(
          io,
          `skills ${server.id}: not linked into any harness skill dir — run "mcp2cli update ${server.id}"`,
        );
      }
    }
    if (daemon.running) {
      out(
        io,
        `daemon: running pid=${daemon.pid} clients=${daemon.clients} idle_remaining=${formatDuration(daemon.idleRemainingMs)} socket=${daemon.socketPath}`,
      );
    } else {
      out(io, `daemon: not running (socket ${daemon.socketPath})`);
    }
    printDoctorEnv(ctx, io);
    for (const server of servers) {
      const cdpEntry = cdpByServer.get(server.id);
      if (cdpEntry) {
        if (!cdpEntry.found) {
          err(
            io,
            `cdp ${server.id}: no DevToolsActivePort found under known browser profile dirs`,
          );
        } else {
          const line = `cdp ${server.id}: DevToolsActivePort port=${cdpEntry.port} age=${formatDuration(cdpEntry.ageMs ?? null)} reachable=${cdpEntry.reachable ? "yes" : "no"} (${cdpEntry.path})`;
          if (cdpEntry.reachable) out(io, line);
          else err(io, line);
        }
      }
      const dup = duplicatesByServer.get(server.id);
      if (dup) {
        err(
          io,
          `duplicate-client risk: ${dup.pids.length} processes match ${dup.needles.map((n) => `"${n}"`).join(" or ")} (pids ${dup.pids.join(", ")}); ` +
            `the harness MCP client and mcp2cli (daemon/direct) may hold separate connections to the same server`,
        );
      }
    }
  }

  // Any non-ok server (missing-cache, stale, unreachable) fails the run, as
  // does a DevTools port file that exists but is unreachable. A missing
  // DevToolsActivePort file is a warning only.
  const failed =
    serverResults.some((result) => result.status !== "ok") ||
    cdp.some((entry) => entry.found && entry.reachable === false);
  return failed ? 1 : 0;
}

// --- stats ------------------------------------------------------------------

export interface StatsOptions {
  server?: string;
  json?: boolean;
  reset?: boolean;
  yes?: boolean;
}

export async function runStats(
  ctx: FsContext,
  io: CliIo,
  opts: StatsOptions = {},
): Promise<number> {
  const file = statsPath(ctx);
  if (opts.reset) {
    if (!opts.yes && isInteractive(io, ctx, { json: opts.json })) {
      const confirmed = await createPrompt(io).askYesNo(
        "Delete all usage stats? This cannot be undone.",
      );
      if (!confirmed) {
        if (opts.json) {
          io.stdout(`${JSON.stringify({ reset: false, cancelled: true }, null, 2)}\n`);
        } else {
          out(io, "Cancelled — usage stats kept.");
        }
        return 0;
      }
    }
    await resetStats(file);
    if (opts.json) {
      io.stdout(`${JSON.stringify({ reset: true }, null, 2)}\n`);
    } else {
      out(io, "Stats cleared.");
    }
    return 0;
  }
  const events = (await readEvents(file)).filter(
    (event) => !opts.server || event.serverId === opts.server,
  );
  const agg = aggregate(events);
  if (opts.json) {
    io.stdout(`${JSON.stringify(agg, null, 2)}\n`);
    return 0;
  }
  if (agg.generatedFrom === 0) {
    out(
      io,
      opts.server
        ? `No usage recorded for server "${opts.server}".`
        : "No usage recorded yet.",
    );
    return 0;
  }
  const serverRows = Object.entries(agg.servers).map(([id, bucket]) => [
    id,
    String(bucket.calls),
    String(bucket.okCalls),
    String(bucket.errorCalls),
    String(bucket.errorRate),
    String(bucket.p50DurationMs),
    String(bucket.truncated),
    bucket.lastUsed ?? "-",
  ]);
  io.stdout(
    `${formatTable(
      ["server", "calls", "ok", "errors", "err-rate", "p50-ms", "trunc", "last-used"],
      serverRows,
    )}\n`,
  );
  const toolRows = Object.entries(agg.tools)
    .sort(([aKey, a], [bKey, b]) => b.calls - a.calls || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
    .map(([id, bucket]) => [
      id,
      String(bucket.calls),
      String(bucket.okCalls),
      String(bucket.errorCalls),
      String(bucket.p50DurationMs),
    ]);
  const shownTools = toolRows.slice(0, 25);
  io.stdout(
    `\n${formatTable(["tool", "calls", "ok", "errors", "p50-ms"], shownTools)}\n`,
  );
  const hiddenTools = toolRows.length - shownTools.length;
  if (hiddenTools > 0) {
    out(io, `… and ${hiddenTools} more (stats --json for all)`);
  }
  return 0;
}

// --- remove -----------------------------------------------------------------

export async function runRemove(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
): Promise<number> {
  const registry = loadRegistry(ctx);
  if (!getServer(registry, serverId)) {
    throw new CliError(
      `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
      1,
    );
  }
  // Muted servers have disabled harness entries whose backups live in the
  // mute manifest; removing mcp2cli state first would strand them disabled
  // with no way to restore. Unmute first, and abort if that fails.
  const manifest = loadManifest(ctx, serverId);
  if (manifest) {
    const mutedDir = join(cacheDir(ctx), "muted", serverId);
    let unmuteCode: number;
    try {
      unmuteCode = await runUnmute(ctx, io, serverId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CliError(
        `server "${serverId}" is muted and could not be unmuted (${reason}); ` +
          `fix with mcp2cli unmute ${serverId} (manifest kept at ${mutedDir}) then remove again`,
        1,
      );
    }
    if (unmuteCode !== 0) {
      throw new CliError(
        `server "${serverId}" is muted and could not be unmuted (unmute exited ${unmuteCode}); ` +
          `fix with mcp2cli unmute ${serverId} (manifest kept at ${mutedDir}) then remove again`,
        1,
      );
    }
  }
  removeServer(registry, serverId);
  saveRegistry(ctx, registry);
  removeSchemaCache(ctx, serverId);
  const unlinked = removeSkillFiles(ctx, serverId);
  out(
    io,
    `Removed server "${serverId}" (registry entry, schema cache, generated skills). Original harness configs were not touched.`,
  );
  if (unlinked.length > 0) {
    out(io, `Skill links removed from ${unlinked.length} location(s).`);
  }
  return 0;
}

// --- remove interactive -----------------------------------------------------

/**
 * `mcp2cli remove` with no server on a TTY: grouped numbered multi-select
 * picker (numbers, ranges, `all`, or exact ids), then a mandatory
 * confirmation before anything is deleted. Cancelling (empty, q, quit,
 * cancel, or EOF, or a declined confirm) leaves the registry untouched
 * and returns 0.
 * Picker display goes to stderr via the shared Prompt infrastructure.
 */
export async function runRemoveInteractive(ctx: FsContext, io: CliIo): Promise<number> {
  const servers = listServers(loadRegistry(ctx));
  if (servers.length === 0) {
    out(io, 'No converted servers yet. Run "mcp2cli init" first.');
    return 0;
  }

  const prompt = createPrompt(io);
  const ids = await prompt.pickGrouped(groupedServerCandidates(ctx, servers), "Remove");
  if (ids.length === 0) {
    out(io, "Cancelled — nothing removed.");
    return 0;
  }

  const confirmed = await prompt.askYesNo(
    `Remove ${ids.length} server(s) (${ids.join(", ")})? This deletes registry entries, schema cache and generated skills (harness configs untouched).`,
  );
  if (!confirmed) {
    out(io, "Cancelled — nothing removed.");
    return 0;
  }

  const removed: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await runRemove(ctx, io, id);
      removed.push(id);
    } catch (error) {
      failed.push(id);
      err(io, `  failed to remove "${id}": ${shortError(error)}`);
    }
  }
  if (failed.length === 0) {
    out(io, `Removed ${removed.length} server(s): ${removed.join(", ")}.`);
    return 0;
  }
  out(
    io,
    `Removed ${removed.length} of ${ids.length} server(s): ${removed.join(", ") || "(none)"}.`,
  );
  err(io, `Failed to remove ${failed.length} server(s): ${failed.join(", ")}.`);
  return 1;
}

// --- update -----------------------------------------------------------------

export async function runUpdate(
  ctx: FsContext,
  io: CliIo,
  serverId?: string,
  opts: { linkSkills?: boolean; force?: boolean } = {},
): Promise<number> {
  const registry = loadRegistry(ctx);
  let targets = listServers(registry);
  if (serverId) {
    const found = getServer(registry, serverId);
    if (!found) {
      throw new CliError(
        `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
        1,
      );
    }
    targets = [found];
  }
  if (targets.length === 0) {
    out(io, 'No converted servers yet. Run "mcp2cli init" first.');
    return 0;
  }
  let failures = 0;
  let touched = false;
  {
    for (const server of targets) {
      // Resolve live values from the source config first; the resolved def
      // is what gets probed and (on success) persisted back — saveRegistry
      // re-redacts the values on write.
      let resolved: ServerDef;
      try {
        resolved = resolveServerForExecution(ctx, server);
      } catch (error) {
        failures += 1;
        err(io, `${server.id}: unreachable — ${shortError(error)}`);
        continue;
      }
      const backend = createBackend(ctx, resolved);
      let live: Awaited<ReturnType<ExecutionBackend["listTools"]>>;
      try {
        live = await backend.listTools(expandedResolvedServer(ctx, resolved));
      } catch (error) {
        failures += 1;
        err(io, `${server.id}: unreachable — ${shortError(error)}`);
        await backend.dispose();
        continue;
      }
      await backend.dispose();
      const previous = loadSchemaCache(ctx, server.id);
      const unchanged = previous !== undefined && schemaHash(live) === previous.schemaHash;
      if (unchanged && opts.force !== true) {
        // Always regenerate the skill files: generator improvements
        // (recipes, examples, linking) must reach existing installs even
        // when the server schema did not change. Rendering is
        // deterministic, so this is a cheap no-op when already current.
        const skillPath = join(skillsStoreDir(ctx), server.id, "SKILL.md");
        let before: string | undefined;
        try {
          before = readFileSync(skillPath, "utf8");
        } catch {
          before = undefined;
        }
        writeSkillFiles(ctx, resolved, live, { linkSkills: opts.linkSkills });
        let after: string | undefined;
        try {
          after = readFileSync(skillPath, "utf8");
        } catch {
          after = undefined;
        }
        out(
          io,
          before !== after
            ? `${server.id}: unchanged (${live.length} tool(s)); skill refreshed`
            : `${server.id}: unchanged (${live.length} tool(s))`,
        );
      } else {
        saveSchemaCache(ctx, server.id, live);
        writeSkillFiles(ctx, resolved, live, { linkSkills: opts.linkSkills });
        out(
          io,
          opts.force === true && unchanged
            ? `${server.id}: updated (forced; ${live.length} tool(s))`
            : `${server.id}: updated (${live.length} tool(s))`,
        );
      }
      upsertServer(registry, resolved);
      touched = true;
    }
  }
  if (touched) saveRegistry(ctx, registry);
  return failures === 0 ? 0 : 1;
}

// --- alias ------------------------------------------------------------------

const SHIM_MARKER = "# mcp2cli managed shim";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Install (or refresh) a `~/.local/bin/mcp2cli` shim exec-ing this binary,
 * so `mcp2cli` is on PATH after a source checkout run. A foreign file at
 * the destination is left untouched. Called at the end of `init`.
 */
export function installBinaryShim(ctx: FsContext, io: CliIo): void {
  const destDir = join(ctx.home, ".local", "bin");
  const dest = join(destDir, ctx.platform === "win32" ? "mcp2cli.cmd" : "mcp2cli");
  try {
    if (existsSync(dest)) {
      let head = "";
      try {
        head = readFileSync(dest, "utf8").slice(0, 200);
      } catch {
        head = "";
      }
      if (!head.includes(SHIM_MARKER)) {
        out(
          io,
          `Note: ${dest} already exists and is not managed by mcp2cli; leaving it alone (try "npm i -g ." to install mcp2cli on PATH).`,
        );
        return;
      }
    }
    const target = resolveBinary();
    if (!target.includes("/") && !target.includes("\\")) {
      out(
        io,
        `Note: could not locate the mcp2cli binary path to shim; install with "npm i -g ." instead.`,
      );
      return;
    }
    mkdirSync(destDir, { recursive: true });
    if (ctx.platform === "win32") {
      // Windows batch shim: quote the node target (and any quote in the path)
      // and forward all arguments. The marker stays in the second line.
      const quotedTarget = target.replace(/"/g, '""');
      writeFileSync(
        dest,
        `@echo off\r\nREM ${SHIM_MARKER} — regenerated by "mcp2cli init"\r\nnode "${quotedTarget}" %*\r\n`,
        "utf8",
      );
    } else {
      writeFileSync(
        dest,
        `#!/bin/sh\n${SHIM_MARKER} — regenerated by "mcp2cli init"\nexec node ${shellQuote(target)} "$@"\n`,
        { mode: 0o755 },
      );
      try {
        chmodSync(dest, 0o755);
      } catch {
        // Best effort; writeFileSync mode usually suffices on POSIX.
      }
    }
    const inPath = (ctx.env.PATH ?? "").split(delimiter).includes(destDir);
    if (inPath) {
      out(io, `Installed mcp2cli shim at ${dest}`);
    } else {
      out(
        io,
        `Installed mcp2cli shim at ${dest} (note: ${destDir} is not in PATH — add it, or run "npm i -g .")`,
      );
    }
  } catch (error) {
    err(io, `Could not install mcp2cli shim at ${dest}: ${shortError(error)}`);
  }
}

interface DaemonStatusInfo {
  running: boolean;
  pid: number;
  socketPath: string;
  idleTtlMs: number;
  idleRemainingMs: number | null;
  clients: number;
  servers: string[];
  staleSocket: boolean;
}

async function daemonPing(ctx: FsContext): Promise<DaemonStatusInfo> {
  const socketPath = daemonSocketPath(ctx);
  let token = "";
  try {
    token = readFileSync(daemonTokenPath(ctx), "utf8").trim();
  } catch {
    token = "";
  }
  if (token) {
    try {
      const res = await sendDaemonRequest(
        socketPath,
        { id: "status", token, op: "ping" },
        2000,
      );
      if (res.ok) {
        const record =
          typeof res.result === "object" && res.result !== null
            ? (res.result as Record<string, unknown>)
            : {};
        const servers = Array.isArray(record.servers)
          ? record.servers.filter((s): s is string => typeof s === "string")
          : [];
        return {
          running: true,
          pid: typeof record.pid === "number" ? record.pid : -1,
          socketPath,
          idleTtlMs: typeof record.idleTtlMs === "number" ? record.idleTtlMs : 0,
          idleRemainingMs:
            typeof record.idleRemainingMs === "number" ? record.idleRemainingMs : null,
          clients: typeof record.clients === "number" ? record.clients : servers.length,
          servers,
          staleSocket: false,
        };
      }
    } catch {
      // Fall through to not-running below.
    }
  }
  return {
    running: false,
    pid: -1,
    socketPath,
    idleTtlMs: 0,
    idleRemainingMs: null,
    clients: 0,
    servers: [],
    staleSocket: existsSync(socketPath),
  };
}

/** `mcp2cli daemon status|stop|restart` — control-plane for the shared daemon. */
export async function runDaemon(
  ctx: FsContext,
  io: CliIo,
  action: string = "status",
  opts: { json?: boolean } = {},
): Promise<number> {
  if (action === "status") {
    const status = await daemonPing(ctx);
    if (opts.json) {
      io.stdout(
        `${JSON.stringify(
          {
            running: status.running,
            pid: status.pid,
            socketPath: status.socketPath,
            idleRemainingMs: status.idleRemainingMs,
            servers: status.servers,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    if (!status.running) {
      out(io, `daemon: not running (socket ${status.socketPath})`);
      return 0;
    }
    out(io, `daemon: running pid=${status.pid}`);
    out(io, `  socket: ${status.socketPath}`);
    out(
      io,
      `  idle ttl: ${formatDuration(status.idleTtlMs)} (remaining ${formatDuration(status.idleRemainingMs)})`,
    );
    out(
      io,
      `  clients: ${status.clients}${status.servers.length > 0 ? ` [${status.servers.join(", ")}]` : ""}`,
    );
    return 0;
  }
  if (action === "stop") {
    const status = await daemonPing(ctx);
    if (!status.running) {
      if (opts.json) {
        io.stdout(
          `${JSON.stringify({ action: "stop", running: false, changed: false }, null, 2)}\n`,
        );
      } else {
        out(io, "daemon: not running");
      }
      return 0;
    }
    await new DaemonBackend({ ctx }).closeDaemon();
    if (opts.json) {
      io.stdout(
        `${JSON.stringify({ action: "stop", running: false, changed: true }, null, 2)}\n`,
      );
    } else {
      out(io, "daemon: stopped");
    }
    return 0;
  }
  if (action === "restart") {
    const status = await daemonPing(ctx);
    if (status.running) {
      await new DaemonBackend({ ctx }).closeDaemon();
      // Wait for the old process to actually exit (listener closed, files
      // unlinked) before starting its replacement, or the new daemon can
      // race the old one's teardown and get orphaned by its cleanup.
      for (let i = 0; i < 50; i++) {
        const gone = await daemonPing(ctx);
        if (!gone.running) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const backend = new DaemonBackend({ ctx, fallbackToDirectSpawn: false });
    await backend.start();
    const after = await daemonPing(ctx);
    if (opts.json) {
      io.stdout(
        `${JSON.stringify(
          {
            action: "restart",
            running: after.running,
            pid: after.pid,
            socketPath: after.socketPath,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      out(
        io,
        after.running
          ? `daemon: restarted (pid ${after.pid})`
          : "daemon: start requested but not answering yet",
      );
    }
    return after.running ? 0 : 1;
  }
  const suggestions = fuzzySuggestions(action, ["status", "stop", "restart"]);
  const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  throw new CliError(
    `unknown daemon action ${JSON.stringify(action)}: expected status|stop|restart.${hint}`,
    2,
  );
}

export interface DefaultsOptions {
  unset?: string;
  clear?: boolean;
}

/** `mcp2cli defaults <server> [key=value ...]` — registry-level arg defaults. */
export async function runDefaults(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
  pairs: string[] = [],
  opts: DefaultsOptions = {},
): Promise<number> {
  const registry = loadRegistry(ctx);
  const server = getServer(registry, serverId);
  if (!server) {
    throw new CliError(
      `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
      1,
    );
  }
  const hasUnset = opts.unset !== undefined && opts.unset !== "";
  if (opts.clear && (hasUnset || pairs.length > 0)) {
    throw new CliError("--clear cannot be combined with --unset or key=value pairs", 2);
  }
  if (hasUnset && pairs.length > 0) {
    throw new CliError("--unset cannot be combined with key=value pairs", 2);
  }
  if (opts.clear) {
    server.defaults = undefined;
    saveRegistry(ctx, registry);
    out(io, `Cleared defaults for "${serverId}".`);
    return 0;
  }
  if (hasUnset) {
    const unsetKey = opts.unset!;
    const had = server.defaults?.[unsetKey] !== undefined;
    if (server.defaults) delete server.defaults[unsetKey];
    if (server.defaults && Object.keys(server.defaults).length === 0) {
      server.defaults = undefined;
    }
    saveRegistry(ctx, registry);
    out(
      io,
      had
        ? `Removed default "${unsetKey}" for "${serverId}".`
        : `No default "${unsetKey}" set for "${serverId}".`,
    );
    return 0;
  }
  if (pairs.length > 0) {
    const defaults: Record<string, string> = { ...(server.defaults ?? {}) };
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        throw new CliError(
          `invalid default ${JSON.stringify(pair)}: expected key=value`,
          2,
        );
      }
      defaults[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    server.defaults = defaults;
    saveRegistry(ctx, registry);
    out(io, `Defaults for "${serverId}":`);
    for (const key of Object.keys(defaults).sort()) {
      out(io, `  ${key}=${defaults[key]}`);
    }
    return 0;
  }
  const defaults = server.defaults ?? {};
  const keys = Object.keys(defaults).sort();
  if (keys.length === 0) {
    out(
      io,
      `No defaults set for "${serverId}". Set one with: mcp2cli defaults ${serverId} pageId=selected`,
    );
  } else {
    out(io, `Defaults for "${serverId}":`);
    for (const key of keys) {
      out(io, `  ${key}=${defaults[key]}`);
    }
  }
  return 0;
}

function resolveBinary(): string {
  const invoked = process.argv[1];
  if (invoked && (invoked.includes("/") || invoked.includes("\\"))) {
    return resolve(invoked);
  }
  return "mcp2cli";
}

export async function runAlias(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
  shortName?: string,
): Promise<number> {
  const short = shortName ?? serverId;
  if (!/^[A-Za-z0-9._-]+$/.test(short) || short === "." || short === "..") {
    throw new CliError(
      `mcp2cli: invalid alias name ${JSON.stringify(short)}; use only letters, digits, ".", "_" or "-" (and not "." or "..")`,
      2,
    );
  }
  const registry = loadRegistry(ctx);
  if (!getServer(registry, serverId)) {
    throw new CliError(
      `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
      1,
    );
  }
  const bin = resolveBinary();
  if (ctx.platform === "win32" && bin.includes('"')) {
    throw new CliError(
      `mcp2cli: cannot create Windows alias shim: binary path ${JSON.stringify(bin)} contains a double quote`,
      2,
    );
  }
  const binDir = join(ctx.home, ".local", "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const shimPath = join(binDir, short);
  // Never clobber a foreign file (mirrors installBinaryShim's marker guard):
  // refuse when a destination exists without our marker. Checked for every
  // destination first, so a refusal writes nothing.
  const destinations =
    ctx.platform === "win32" ? [shimPath, `${shimPath}.cmd`] : [shimPath];
  for (const dest of destinations) {
    if (existsSync(dest)) {
      let content = "";
      try {
        content = readFileSync(dest, "utf8");
      } catch {
        content = "";
      }
      if (!content.includes(SHIM_MARKER)) {
        throw new CliError(
          `mcp2cli: ${dest} already exists and is not a mcp2cli-managed shim; refusing to overwrite (existing file left untouched)`,
          1,
        );
      }
    }
  }
  writeFileSync(
    shimPath,
    `#!/bin/sh\n${SHIM_MARKER} — regenerated by "mcp2cli alias"\nexec ${shellQuote(bin)} ${shellQuote(serverId)} "$@"\n`,
    {
      mode: 0o755,
    },
  );
  try {
    chmodSync(shimPath, 0o755);
  } catch {
    // Non-fatal (e.g. Windows/FAT semantics); the shebang shim still exists.
  }
  if (ctx.platform === "win32") {
    writeFileSync(
      `${shimPath}.cmd`,
      `@echo off\r\nREM ${SHIM_MARKER} — regenerated by "mcp2cli alias"\r\nnode "${bin}" "${serverId}" %*\r\n`,
      "utf8",
    );
    out(io, `Wrote Windows shim ${shimPath}.cmd as well (POSIX sh shim at ${shimPath}).`);
  }
  out(io, `Alias created: ${shimPath} -> mcp2cli ${serverId}`);
  const pathEntries = (ctx.env.PATH ?? "").split(delimiter);
  if (!pathEntries.includes(binDir)) {
    err(io, `warning: ${binDir} is not on PATH; add it to use "${short}" directly.`);
  }
  return 0;
}

// --- login / logout ---------------------------------------------------------

/** Env truthiness: defined and trimmed-lowercase not in ['', '0', 'false', 'no'] (same definition as prompt.ts). */
function envTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

/**
 * Whether this environment is headless/SSH, where a loopback browser login
 * can never complete: an SSH session (`SSH_CONNECTION`/`SSH_TTY` non-empty,
 * any platform), CI truthy, `TERM=dumb`, or Linux with neither `DISPLAY`
 * nor `WAYLAND_DISPLAY` set. `io` is kept for signature symmetry with the
 * surrounding CLI helpers (detection is purely env/platform based).
 */
export function isHeadlessEnv(ctx: FsContext, io: CliIo): boolean {
  void io;
  const env = ctx.env;
  if ((env.SSH_CONNECTION ?? "").trim() !== "") return true;
  if ((env.SSH_TTY ?? "").trim() !== "") return true;
  if (envTruthy(env.CI)) return true;
  if ((env.TERM ?? "").trim() === "dumb") return true;
  if (
    ctx.platform === "linux" &&
    (env.DISPLAY ?? "").trim() === "" &&
    (env.WAYLAND_DISPLAY ?? "").trim() === ""
  ) {
    return true;
  }
  return false;
}

/** Extra opts handed to a login `providerFactory` alongside the positional args. */
export interface LoginProviderFactoryOpts {
  manualCallback?: (authorizeUrl: string) => Promise<string>;
  onAuthorizeUrl?: (authorizeUrl: string, redirectUri: string) => void;
  opener?: (url: string) => void | Promise<void>;
}

/**
 * The `onAuthorizeUrl` printer passed to `providerFactory`: callable as
 * `(authorizeUrl, redirectUri)`, and carrying the factory opts as properties
 * so factories expecting an opts object in this position can read
 * `.onAuthorizeUrl` (itself) / `.manualCallback` / `.opener` off it.
 */
export type OnAuthorizeUrlPrinter = ((
  authorizeUrl: string,
  redirectUri: string,
) => void) &
  LoginProviderFactoryOpts;

/** Options for `mcp2cli login <server>` (mirrors the commander flags in main.ts). */
export interface LoginOptions {
  /** Headless mode: print the authorize URL, paste back the redirect URL. */
  manual?: boolean;
  /** Print the stored login status only (no network, no login). */
  status?: boolean;
  /**
   * Test seam: build the OAuth provider for a server URL. Receives the
   * resolved manual callback (undefined for loopback mode) so tests can
   * compose it with a mock fetch function, plus the `onAuthorizeUrl`
   * printer for loopback mode (undefined when a manual callback is in use)
   * and a plain opts object carrying both. Defaults to the real
   * `McpOAuthProvider` (plus `opener` when given).
   */
  providerFactory?: (
    serverUrl: string,
    manualCallback: ((authorizeUrl: string) => Promise<string>) | undefined,
    onAuthorizeUrl?: OnAuthorizeUrlPrinter,
    factoryOpts?: LoginProviderFactoryOpts,
  ) => McpOAuthProvider;
  /** Browser opener override for loopback mode (tests). */
  opener?: (url: string) => void | Promise<void>;
  /** Manual-mode callback override (tests). */
  manualCallback?: (authorizeUrl: string) => Promise<string>;
}

/** Origin + pathname only (no query, hash, or credentials) for status display. */
function displayServerUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" || u.pathname === "" ? "" : u.pathname;
    return `${u.origin}${path}`;
  } catch {
    return url;
  }
}

function printStoredStatus(
  io: CliIo,
  serverId: string,
  url: string,
  status: StoredLoginStatus,
): void {
  out(io, `Server: ${serverId}`);
  out(io, `URL: ${displayServerUrl(url)}`);
  out(io, `Logged in: ${status.loggedIn ? "yes" : "no"}`);
  out(io, `Expires: ${status.expiresAt ?? "never"}`);
  out(io, `Scopes: ${status.scopes?.join(" ") ?? "-"}`);
  out(io, `Authorization server: ${status.authorizationServer ?? "-"}`);
}

/**
 * Normalize a pasted redirect value: an http(s) URL token is used as-is;
 * a bare query containing `code=` (the user copied only the query, or it
 * sits among surrounding words) is wrapped onto the loopback callback URL,
 * taking the first whitespace-delimited token that carries `code=`.
 * Anything else (including a bare code without `code=`) yields "" so the
 * caller throws its existing CliError.
 */
function normalizePastedRedirect(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0]!;
  if (first.startsWith("http://") || first.startsWith("https://")) return first;
  const token = tokens.find((entry) => entry.includes("code="));
  if (!token) return "";
  if (token.startsWith("http://") || token.startsWith("https://")) return token;
  const query = token.startsWith("?") ? token.slice(1) : token;
  return `http://127.0.0.1/callback?${query}`;
}

/**
 * Default headless callback for `--manual` (and auto-detected headless
 * logins): prints the authorize URL (a terminal-clickable OSC8 hyperlink
 * when stdout is a TTY), then resolves with the redirect URL the user
 * pastes back (via `io.readLine`, else the first non-empty `io.stdinText`
 * line for tests), normalized by {@link normalizePastedRedirect}.
 */
function defaultManualCallback(
  io: CliIo,
  ctx?: FsContext,
): (authorizeUrl: string) => Promise<string> {
  return async (authorizeUrl: string) => {
    out(io, "Open this URL in your browser:");
    out(
      io,
      supportsAnsi(io, ctx?.env)
        ? `\x1b]8;;${authorizeUrl}\x07${authorizeUrl}\x1b]8;;\x07`
        : authorizeUrl,
    );
    err(io, "Open the URL above in a browser on any device and approve access.");
    err(
      io,
      "Your browser will land on a http://127.0.0.1/callback... address that fails to load — " +
        "that is expected. Copy the FULL address-bar URL and paste it here:",
    );
    if (io.readLine) {
      const line = normalizePastedRedirect(await io.readLine());
      if (line !== "") return line;
      throw new CliError(
        "mcp2cli: no redirect URL pasted; re-run login and complete the browser step",
        2,
      );
    }
    if (io.stdinText !== undefined) {
      const rawLine = io.stdinText
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find((entry) => entry.length > 0);
      const line = rawLine ? normalizePastedRedirect(rawLine) : "";
      if (line) return line;
      throw new CliError(
        "mcp2cli: no redirect URL on stdin; paste the URL you were sent to",
        2,
      );
    }
    throw new CliError(
      "mcp2cli: cannot read the pasted redirect URL (no interactive input); " +
        "re-run in a TTY or pipe the redirect URL on stdin",
      2,
    );
  };
}

/**
 * Explicit interactive login for one remote HTTP server. Unlike tool calls
 * (which only resolve OAuth when `MCP2CLI_OAUTH` or `server.oauth` opts in),
 * this command is always opt-in. `--status` prints stored state only.
 */
export async function runLogin(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
  opts: LoginOptions = {},
): Promise<number> {
  if (opts.manual && opts.status) {
    throw new CliError("mcp2cli: --manual and --status are mutually exclusive", 2);
  }
  const registry = loadRegistry(ctx);
  const server = getServer(registry, serverId);
  if (!server) {
    throw new CliError(
      `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
      1,
    );
  }
  if (opts.status) {
    if (server.transport.kind !== "http") {
      out(io, `Server: ${server.id}`);
      out(io, "Transport: stdio (OAuth login only applies to remote HTTP servers).");
      out(io, "Logged in: no");
      return 0;
    }
    printStoredStatus(io, server.id, server.transport.url, await storedStatus(ctx, server.transport.url));
    return 0;
  }
  if (server.transport.kind !== "http") {
    throw new CliError(
      `mcp2cli: server "${serverId}" is not a remote HTTP server (stdio transport); ` +
        'OAuth login only applies to HTTP servers added with "mcp2cli add --url".',
      2,
    );
  }
  const url = server.transport.url;
  // On headless/SSH hosts a loopback browser login can never arrive, so
  // fall back to the manual paste flow automatically (unless the caller
  // already picked a mode: --manual, an injected callback, or an opener).
  const headless =
    !opts.manual && !opts.manualCallback && !opts.opener && isHeadlessEnv(ctx, io);
  const manualCallback =
    opts.manual || headless
      ? (opts.manualCallback ?? defaultManualCallback(io, ctx))
      : opts.manualCallback;
  // Loopback logins print the authorize URL (plus an ssh -L hint when the
  // redirect URI carries an explicit port) before the opener runs.
  let onAuthorizeUrl: OnAuthorizeUrlPrinter | undefined;
  if (!manualCallback) {
    const printer = ((authorizeUrl: string, redirectUri: string) => {
      err(io, `Authorize URL: ${authorizeUrl}`);
      let port = "";
      try {
        port = new URL(redirectUri).port;
      } catch {
        port = "";
      }
      if (port !== "") {
        err(
          io,
          `If this browser is on another machine, forward the loopback port first: ssh -L ${port}:127.0.0.1:${port} <this-host>`,
        );
      }
    }) as OnAuthorizeUrlPrinter;
    printer.manualCallback = manualCallback;
    printer.opener = opts.opener;
    printer.onAuthorizeUrl = printer;
    onAuthorizeUrl = printer;
  }
  const factoryOpts: LoginProviderFactoryOpts = {
    manualCallback,
    onAuthorizeUrl,
    ...(opts.opener ? { opener: opts.opener } : {}),
  };
  const factory =
    opts.providerFactory ??
    ((
      serverUrl: string,
      cb: ((authorizeUrl: string) => Promise<string>) | undefined,
      onAuthorizeUrlArg?: OnAuthorizeUrlPrinter,
      factoryOptsArg?: LoginProviderFactoryOpts,
    ) =>
      new McpOAuthProvider({
        ctx,
        serverUrl,
        ...(opts.opener ? { opener: opts.opener } : {}),
        ...(cb ? { manualCallback: cb } : {}),
        ...((factoryOptsArg?.onAuthorizeUrl ?? onAuthorizeUrlArg)
          ? { onAuthorizeUrl: factoryOptsArg?.onAuthorizeUrl ?? onAuthorizeUrlArg }
          : {}),
      }));
  const provider = factory(url, manualCallback, onAuthorizeUrl, factoryOpts);
  if (headless) {
    err(io, "Headless/SSH environment detected — no browser will be opened here.");
    err(io, "Open the URL printed next on any device, then paste the redirect URL back here.");
  } else if (!opts.manual) {
    err(io, `Opening browser to log in to "${serverId}"...`);
    err(io, `If no browser opens, re-run with: mcp2cli login ${serverId} --manual`);
  }
  try {
    await provider.login();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    err(io, `mcp2cli: login failed for "${serverId}": ${message.split("\n", 1)[0]}`);
    return 1;
  }
  // Tokens are persisted by the provider; summarize from stored state only
  // (never echo tokens or the pasted redirect URL, which carries the code).
  const status = await provider.status();
  out(io, `Logged in to "${serverId}".`);
  out(io, `Expires: ${status.expiresAt ?? "never"}`);
  out(io, `Scopes: ${status.scopes?.join(" ") ?? "-"}`);
  return 0;
}

/** Delete stored OAuth state for one server (tokens, client, discovery). */
export async function runLogout(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
): Promise<number> {
  const registry = loadRegistry(ctx);
  const server = getServer(registry, serverId);
  if (!server) {
    throw new CliError(
      `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
      1,
    );
  }
  if (server.transport.kind !== "http") {
    out(io, `No stored credentials for "${serverId}" (stdio transport keeps no OAuth state).`);
    return 0;
  }
  const cleared = await clearStoredCredentials(ctx, server.transport.url);
  out(
    io,
    cleared
      ? `Logged out from "${serverId}" (stored credentials cleared).`
      : `No stored credentials for "${serverId}".`,
  );
  return 0;
}

// --- login / logout / alias interactive -------------------------------------

/**
 * Stored-credential presence for one HTTP server URL: a persisted token set
 * exists (`McpOAuthProvider.loadTokens()` reads `tokens.json` locally; no
 * network). Expired tokens still count as stored credentials.
 */
async function hasStoredCredentials(ctx: FsContext, serverUrl: string): Promise<boolean> {
  try {
    const provider = new McpOAuthProvider({ ctx, serverUrl, allowInteractive: false });
    const tokens = await provider.loadTokens();
    return tokens?.access_token !== undefined && tokens.access_token !== "";
  } catch {
    return false;
  }
}

/** Picker hint from stored state: `storedStatus` (local reads only) + token presence. */
async function credentialHint(ctx: FsContext, server: ServerDef): Promise<string> {
  if (server.transport.kind !== "http") return "";
  const url = server.transport.url;
  const status = await storedStatus(ctx, url);
  if (status.loggedIn) return "logged in";
  if (await hasStoredCredentials(ctx, url)) return "stored login expired";
  return "not logged in";
}

/** `mcp2cli login` with no server on a TTY: pick remote (HTTP) servers, then log in to each. */
export async function runLoginInteractive(
  ctx: FsContext,
  io: CliIo,
  opts: { manual?: boolean } = {},
): Promise<number> {
  const servers = listServers(loadRegistry(ctx)).filter(
    (server) => server.transport.kind === "http",
  );
  if (servers.length === 0) {
    out(
      io,
      'No remote (HTTP) servers found. Add one with "mcp2cli add <name> --url <url>" or run "mcp2cli init" first.',
    );
    return 0;
  }
  const candidates: PickCandidate[] = [];
  for (const server of servers) {
    candidates.push({
      id: server.id,
      label: server.id,
      hint: await credentialHint(ctx, server),
    });
  }
  const prompt = createPrompt(io);
  const picked = await prompt.pickGrouped(
    [{ title: "Remote (HTTP) servers", candidates }],
    "Log in to",
  );
  if (picked.length === 0) {
    out(io, "Cancelled — nothing logged in.");
    return 0;
  }
  let failed = false;
  for (const id of picked) {
    try {
      const code = await runLogin(
        ctx,
        io,
        id,
        opts.manual !== undefined ? { manual: opts.manual } : {},
      );
      if (code !== 0) failed = true;
    } catch (error) {
      failed = true;
      err(io, `  login ${id} failed: ${shortError(error)}`);
    }
  }
  return failed ? 1 : 0;
}

/** `mcp2cli logout` with no server on a TTY: pick logged-in remote servers, confirm, then log out. */
export async function runLogoutInteractive(ctx: FsContext, io: CliIo): Promise<number> {
  const withCredentials: ServerDef[] = [];
  for (const server of listServers(loadRegistry(ctx))) {
    if (server.transport.kind !== "http") continue;
    if (await hasStoredCredentials(ctx, server.transport.url)) withCredentials.push(server);
  }
  if (withCredentials.length === 0) {
    out(io, "No logged-in remote servers.");
    return 0;
  }
  const candidates: PickCandidate[] = [];
  for (const server of withCredentials) {
    candidates.push({
      id: server.id,
      label: server.id,
      hint: await credentialHint(ctx, server),
    });
  }
  const prompt = createPrompt(io);
  const picked = await prompt.pickGrouped(
    [{ title: "Remote (HTTP) servers", candidates }],
    "Log out from",
  );
  if (picked.length === 0) {
    out(io, "Cancelled — nothing logged out.");
    return 0;
  }
  const confirmed = await prompt.askYesNo(
    `Log out ${picked.length} server(s) (${picked.join(", ")})? Stored credentials will be deleted.`,
  );
  if (!confirmed) {
    out(io, "Cancelled — nothing logged out.");
    return 0;
  }
  let failed = false;
  for (const id of picked) {
    try {
      const code = await runLogout(ctx, io, id);
      if (code !== 0) failed = true;
    } catch (error) {
      failed = true;
      err(io, `  logout ${id} failed: ${shortError(error)}`);
    }
  }
  return failed ? 1 : 0;
}

/** `mcp2cli alias` with no server on a TTY: pick a server, then ask for the alias name. */
export async function runAliasInteractive(ctx: FsContext, io: CliIo): Promise<number> {
  const servers = listServers(loadRegistry(ctx));
  const prompt = createPrompt(io);
  const picked = await prompt.pickGrouped(groupedServerCandidates(ctx, servers), "Alias");
  if (picked.length === 0) {
    out(io, "Cancelled — no alias created.");
    return 0;
  }
  const id = picked[0]!;
  const answer = (await prompt.ask(`Alias name [${id}]: `)).trim();
  const alias = answer || undefined;
  return runAlias(ctx, io, id, alias);
}
