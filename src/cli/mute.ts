import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { joinFor, parseJsonLoose } from "../adapters/common.js";
import { cacheDir } from "../core/paths.js";
import { getServer, listServers, loadRegistry } from "../registry/registry.js";
import { installServerSkill } from "../skills/install.js";
import type { FsContext, ServerDef } from "../core/types.js";
import { CliError, err, out, stdinIsTTY, type CliIo } from "./io.js";

/**
 * Mute/unmute: disable a server's raw MCP entry in its harness config so
 * the harness no longer loads its schemas into context, while mcp2cli
 * keeps working through its cached schema + CLI. Fully reversible:
 * originals are backed up under `<cacheDir>/muted/<serverId>/` with a
 * manifest; unmute restores byte-identical files when nothing else
 * changed them, and merges the entry back when the user edited meanwhile.
 *
 * Per-harness mechanism:
 * - OpenCode / Codex: native `enabled = false` flag.
 * - Claude Code / Cursor JSON: entry removed from `mcpServers`
 *   (no reliable disable flag), restored on unmute.
 *
 * Takes effect next harness session (running sessions keep their
 * already-connected MCP clients).
 */

type MuteMode = "disable-flag" | "remove-entry";

interface MutedFile {
  path: string;
  harness: string;
  key: string;
  scope: string;
  mode: MuteMode;
  backupFile: string;
  mutatedSha256: string;
}

interface MuteManifest {
  version: 1;
  serverId: string;
  mutedAt: string;
  files: MutedFile[];
}

function mutedDir(ctx: FsContext, serverId: string): string {
  return joinFor(ctx, cacheDir(ctx), "muted", serverId);
}

function basenameFor(ctx: FsContext, path: string): string {
  return (ctx.platform === "win32" ? win32 : posix).basename(path);
}

function dirnameFor(ctx: FsContext, path: string): string {
  return (ctx.platform === "win32" ? win32 : posix).dirname(path);
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modeForHarness(harness: string): MuteMode {
  return harness === "opencode" || harness === "codex" ? "disable-flag" : "remove-entry";
}

function entryContainer(doc: Record<string, unknown>, harness: string): Record<string, unknown> | undefined {
  if (harness === "opencode") return isRecord(doc.mcp) ? doc.mcp : undefined;
  if (harness === "codex") return isRecord(doc.mcp_servers) ? doc.mcp_servers : undefined;
  return isRecord(doc.mcpServers) ? doc.mcpServers : undefined;
}

function parseConfigFile(path: string, content: string): Record<string, unknown> | undefined {
  if (path.endsWith(".toml")) {
    try {
      const parsed = parseToml(content) as unknown;
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  const parsed = parseJsonLoose(content);
  return isRecord(parsed) ? parsed : undefined;
}

function serializeConfigFile(path: string, doc: Record<string, unknown>): string {
  if (path.endsWith(".toml")) return stringifyToml(doc);
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function loadManifest(ctx: FsContext, serverId: string): MuteManifest | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(joinFor(ctx, mutedDir(ctx, serverId), "manifest.json"), "utf8"),
    ) as MuteManifest;
    return parsed.version === 1 && Array.isArray(parsed.files) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

let atomicReplaceCounter = 0;

/**
 * Atomically replace `targetPath` with `data`: write a temp file in the
 * same directory, then rename over the target, so a crash mid-write can
 * never leave a truncated harness config. When `mode` is omitted the
 * existing file's mode is preserved (`statSync & 0o777`), defaulting to
 * `0o600` for a not-yet-existing target. The temp file is removed on
 * failure (and after a successful rename it no longer exists).
 */
function atomicReplaceSync(
  ctx: FsContext,
  targetPath: string,
  data: string | Buffer,
  mode?: number,
): void {
  void ctx;
  let effectiveMode = mode;
  if (effectiveMode === undefined) {
    try {
      effectiveMode = statSync(targetPath).mode & 0o777;
    } catch {
      effectiveMode = 0o600;
    }
  }
  atomicReplaceCounter += 1;
  const tmpPath = `${targetPath}.mcp2cli-tmp-${process.pid}-${atomicReplaceCounter}`;
  try {
    writeFileSync(tmpPath, data, { mode: effectiveMode });
    renameSync(tmpPath, targetPath);
  } finally {
    // No-op after a successful rename (tmpPath is gone); cleans up on failure.
    rmSync(tmpPath, { force: true });
  }
}

function requireServer(ctx: FsContext, serverId: string): ServerDef {
  const server = getServer(loadRegistry(ctx), serverId);
  if (!server) {
    throw new CliError(
      `unknown server "${serverId}". Run "mcp2cli list" to see converted servers.`,
      1,
    );
  }
  return server;
}

export interface MuteOptions {
  /** Structured JSON output for agents/scripts (instead of prose). */
  json?: boolean;
}

function emitJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function fileSummaries(files: MutedFile[]): { path: string; harness: string; mode: MuteMode }[] {
  return files.map((f) => ({ path: f.path, harness: f.harness, mode: f.mode }));
}

/** `mcp2cli mute <server> [--json]` — disable the raw MCP entry in harness configs. */
export async function runMute(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
  opts: MuteOptions = {},
): Promise<number> {
  const server = requireServer(ctx, serverId);
  const existingManifest = loadManifest(ctx, serverId);
  if (existingManifest) {
    if (opts.json) {
      emitJson(io, { server: serverId, status: "already-muted", files: fileSummaries(existingManifest.files) });
    } else {
      out(io, `"${serverId}" is already muted (unmute with: mcp2cli unmute ${serverId}).`);
    }
    return 0;
  }

  const refs = server.sourceRefs.filter((ref) => ref.harness !== "manual");
  if (refs.length === 0) {
    throw new CliError(
      `"${serverId}" has no harness config entry to mute (manual servers are not loaded as MCP by any harness). ` +
        `Use "mcp2cli list" to see imported servers.`,
      1,
    );
  }

  const dir = mutedDir(ctx, serverId);
  const files: MutedFile[] = [];
  const alreadyDisabled: string[] = [];
  const seenPaths = new Set<string>();

  for (const [index, ref] of refs.entries()) {
    if (seenPaths.has(ref.path)) continue;
    seenPaths.add(ref.path);
    if (!existsSync(ref.path)) continue;
    const original = readFileSync(ref.path);
    const doc = parseConfigFile(ref.path, original.toString("utf8"));
    const container = doc ? entryContainer(doc, ref.harness) : undefined;
    const entry = container?.[ref.key];
    if (!doc || !container || !isRecord(entry)) continue;

    const mode = modeForHarness(ref.harness);
    if (mode === "disable-flag") {
      if (entry.enabled === false) {
        // Already disabled natively: the desired end state holds, so
        // record it instead of silently skipping (which would make an
        // all-disabled server look like a missing entry below).
        alreadyDisabled.push(ref.path);
        continue;
      }
      entry.enabled = false;
    } else {
      delete container[ref.key];
    }

    const backupFile = `original-${index}-${basenameFor(ctx, ref.path)}`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(joinFor(ctx, dir, backupFile), original, { mode: 0o600 });
    const mutated = serializeConfigFile(ref.path, doc);
    atomicReplaceSync(ctx, ref.path, mutated);
    files.push({
      path: ref.path,
      harness: ref.harness,
      key: ref.key,
      scope: ref.scope,
      mode,
      backupFile,
      mutatedSha256: sha256(Buffer.from(mutated, "utf8")),
    });
  }

  if (files.length === 0) {
    if (alreadyDisabled.length > 0) {
      // Nothing changed, so no manifest: mcp2cli has nothing to restore
      // on unmute. Re-enabling is the harness config's own toggle.
      installServerSkill(ctx, serverId);
      if (opts.json) {
        emitJson(io, { server: serverId, status: "already-disabled", files: [], alreadyDisabled });
      } else {
        out(
          io,
          `"${serverId}" is already disabled natively in ${alreadyDisabled.join(", ")}; nothing to mute. ` +
            `Re-enable it in the harness config to load its raw MCP tools again.`,
        );
      }
      return 0;
    }
    throw new CliError(
      `could not locate "${serverId}" in its harness config(s); run "mcp2cli init" to re-import, then mute again.`,
      1,
    );
  }

  const manifest: MuteManifest = {
    version: 1,
    serverId,
    mutedAt: new Date().toISOString(),
    files,
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(joinFor(ctx, dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  // The skill is the replacement context: make sure it is linked.
  installServerSkill(ctx, serverId);

  if (opts.json) {
    emitJson(io, { server: serverId, status: "muted", files: fileSummaries(files), alreadyDisabled });
    return 0;
  }

  out(io, `Muted "${serverId}" in ${files.length} config file(s):`);
  for (const file of files) {
    out(io, `  ${file.path} (${file.harness}, ${file.mode === "disable-flag" ? "enabled=false" : "entry removed"})`);
  }
  for (const path of alreadyDisabled) {
    out(io, `  ${path} (already disabled natively; left unchanged)`);
  }
  out(io, "Original configs are backed up by mcp2cli; restore anytime with: mcp2cli unmute " + serverId);
  out(io, "Takes effect next harness session — running sessions keep their connected MCP tools until restarted.");
  return 0;
}

/** `mcp2cli unmute <server> [--json]` — restore the raw MCP entry from backup. */
export async function runUnmute(
  ctx: FsContext,
  io: CliIo,
  serverId: string,
  opts: MuteOptions = {},
): Promise<number> {
  // No registry lookup: unmute works from the manifest alone, so it still
  // restores configs even if the registry entry was removed while muted.
  const manifest = loadManifest(ctx, serverId);
  if (!manifest) {
    if (opts.json) {
      emitJson(io, { server: serverId, status: "not-muted" });
    } else {
      out(io, `"${serverId}" is not muted.`);
    }
    return 0;
  }

  const dir = mutedDir(ctx, serverId);
  const failures: string[] = [];

  for (const file of manifest.files) {
    const backupPath = joinFor(ctx, dir, file.backupFile);
    if (!existsSync(backupPath)) {
      failures.push(`${file.path}: backup missing (${backupPath})`);
      continue;
    }
    const backupBytes = readFileSync(backupPath);
    let currentBytes: Buffer | undefined;
    try {
      currentBytes = readFileSync(file.path);
    } catch {
      currentBytes = undefined;
    }

    if (currentBytes && sha256(currentBytes) === file.mutatedSha256) {
      // Untouched since mute: restore byte-identical.
      atomicReplaceSync(ctx, file.path, backupBytes);
      continue;
    }

    // Edited meanwhile: merge the original entry back into the current
    // config instead of overwriting the user's changes.
    const backupDoc = parseConfigFile(file.path, backupBytes.toString("utf8"));
    const currentDoc =
      currentBytes !== undefined
        ? parseConfigFile(file.path, currentBytes.toString("utf8"))
        : undefined;
    const backupContainer = backupDoc ? entryContainer(backupDoc, file.harness) : undefined;
    const backupEntry = backupContainer?.[file.key];
    if (!currentDoc || !backupContainer || !isRecord(backupEntry)) {
      failures.push(`${file.path}: could not merge-restore (config changed or unparsable); restore manually from ${backupPath}`);
      continue;
    }
    let container = entryContainer(currentDoc, file.harness);
    if (!container) {
      const containerKey =
        file.harness === "opencode" ? "mcp" : file.harness === "codex" ? "mcp_servers" : "mcpServers";
      container = {};
      currentDoc[containerKey] = container;
    }
    if (file.mode === "disable-flag") {
      const existingEntry = container[file.key];
      const existing: Record<string, unknown> = isRecord(existingEntry) ? existingEntry : {};
      const mergedEntry: Record<string, unknown> = { ...existing };
      if (Object.hasOwn(backupEntry, "enabled")) mergedEntry.enabled = backupEntry.enabled;
      else delete mergedEntry.enabled;
      container[file.key] = mergedEntry;
    } else {
      container[file.key] = JSON.parse(JSON.stringify(backupEntry)) as Record<string, unknown>;
    }
    atomicReplaceSync(ctx, file.path, serializeConfigFile(file.path, currentDoc));
  }

  if (failures.length > 0) {
    for (const failure of failures) err(io, `unmute: ${failure}`);
    err(io, `Manifest kept at ${dir} so you can retry after fixing the above.`);
    if (opts.json) {
      emitJson(io, { server: serverId, status: "error", failures });
    }
    return 1;
  }

  rmSync(dir, { recursive: true, force: true });
  if (opts.json) {
    emitJson(io, { server: serverId, status: "unmuted", files: fileSummaries(manifest.files) });
  } else {
    out(io, `Unmuted "${serverId}" (original harness config entries restored). Takes effect next harness session.`);
  }
  return 0;
}

/** `mcp2cli muted [--json]` — list currently muted servers. */
export async function runMuted(ctx: FsContext, io: CliIo, opts: MuteOptions = {}): Promise<number> {
  const root = joinFor(ctx, cacheDir(ctx), "muted");
  let ids: string[] = [];
  try {
    ids = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    ids = [];
  }
  const muted = ids.filter((id) => loadManifest(ctx, id) !== undefined);
  if (opts.json) {
    emitJson(io, {
      muted: muted.map((id) => ({
        server: id,
        files: loadManifest(ctx, id)!.files.map((f) => f.path),
      })),
    });
    return 0;
  }
  if (muted.length === 0) {
    out(io, "No muted servers. Mute one with: mcp2cli mute <server>");
    return 0;
  }
  out(io, "Muted servers (raw MCP disabled in harness configs):");
  for (const id of muted) {
    const manifest = loadManifest(ctx, id)!;
    out(io, `  ${id}  (${manifest.files.map((f) => f.path).join(", ")})`);
  }
  return 0;
}

// --- interactive picking (human TTY way; agents use explicit args) -----------

async function promptLine(io: CliIo, question: string): Promise<string> {
  if (io.readLine) {
    io.stderr(question);
    return io.readLine();
  }
  if (!stdinIsTTY(io)) return "";
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise<string>((resolveAnswer) => {
      rl.question(question, resolveAnswer);
    });
  } finally {
    rl.close();
  }
}

function isYesAnswer(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes";
}

interface PickCandidate {
  id: string;
  label: string;
}

/**
 * Numbered multi-select picker; returns ids in candidate order, or
 * undefined on cancel/EOF. Loops on bad input.
 *
 * Grammar: tokens split on commas/spaces; each token is a 1-indexed
 * number, an inclusive range like `1-3`, the word `all`, or an exact
 * server id. Duplicates are removed and the result preserves candidate
 * order. An invalid token prints an error naming it and re-prompts.
 */
async function pickServers(
  io: CliIo,
  candidates: PickCandidate[],
  verb: string,
): Promise<string[] | undefined> {
  candidates.forEach((candidate, index) => {
    out(io, `  ${index + 1}) ${candidate.label}`);
  });
  for (;;) {
    const answer = (
      await promptLine(
        io,
        `${verb} which servers? (numbers, ranges like 1-3, names, or all; Enter to cancel): `,
      )
    ).trim();
    if (!answer || ["q", "quit", "cancel"].includes(answer.toLowerCase())) return undefined;
    const tokens = answer.split(/[\s,]+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const selected = new Set<string>();
    let invalidToken: string | undefined;
    for (const token of tokens) {
      if (token.toLowerCase() === "all") {
        for (const candidate of candidates) selected.add(candidate.id);
        continue;
      }
      if (/^\d+$/.test(token)) {
        const picked = candidates[Number(token) - 1];
        if (!picked) {
          invalidToken = token;
          break;
        }
        selected.add(picked.id);
        continue;
      }
      const range = /^(\d+)-(\d+)$/.exec(token);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (start < 1 || start > end || end > candidates.length) {
          invalidToken = token;
          break;
        }
        for (let index = start; index <= end; index += 1) {
          selected.add(candidates[index - 1]!.id);
        }
        continue;
      }
      const byId = candidates.find((c) => c.id === token);
      if (byId) {
        selected.add(byId.id);
        continue;
      }
      invalidToken = token;
      break;
    }
    if (invalidToken !== undefined) {
      err(
        io,
        `  invalid token ${JSON.stringify(invalidToken)} — no server matching it; try numbers, ranges like 1-3, names, or all.`,
      );
      continue;
    }
    return candidates.filter((c) => selected.has(c.id)).map((c) => c.id);
  }
}

/**
 * Apply mute/unmute to each picked id in candidate order, continuing past
 * per-server failures. Returns 1 if any server failed, else 0.
 */
async function applyToPickedServers(
  io: CliIo,
  ids: string[],
  opts: MuteOptions,
  verb: "mute" | "unmute",
  pastTense: "Muted" | "Unmuted",
  runOne: (id: string) => Promise<number>,
): Promise<number> {
  const succeeded: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      const code = await runOne(id);
      if (code === 0) succeeded.push(id);
      else failed.push(id);
    } catch (error) {
      failed.push(id);
      const message = error instanceof Error ? error.message : String(error);
      err(io, `${verb} ${JSON.stringify(id)} failed: ${message}`);
    }
  }
  if (!opts.json) {
    if (failed.length === 0) {
      out(io, `${pastTense} ${succeeded.length} server(s): ${succeeded.join(", ")}.`);
    } else if (succeeded.length === 0) {
      out(io, `${pastTense} 0 of ${ids.length} server(s) (failed: ${failed.join(", ")}).`);
    } else {
      out(
        io,
        `${pastTense} ${succeeded.length} of ${ids.length} server(s): ${succeeded.join(", ")} (failed: ${failed.join(", ")}).`,
      );
    }
  }
  return failed.length > 0 ? 1 : 0;
}

/** `mcp2cli mute` with no server on a TTY: pick from converted servers, then confirm. */
export async function runMuteInteractive(
  ctx: FsContext,
  io: CliIo,
  opts: MuteOptions = {},
): Promise<number> {
  const servers = listServers(loadRegistry(ctx));
  if (servers.length === 0) {
    out(io, `No converted servers yet. Run "mcp2cli init" first.`);
    return 0;
  }
  out(io, "Converted servers:");
  const candidates = servers.map((s) => ({
    id: s.id,
    label: `${s.id}${loadManifest(ctx, s.id) ? "  [muted]" : ""}`,
  }));
  const ids = await pickServers(io, candidates, "Mute");
  if (!ids) {
    out(io, "Cancelled — nothing muted.");
    return 0;
  }
  const confirm = await promptLine(
    io,
    `Mute ${ids.length} server(s) (${ids.join(", ")})? This disables their raw MCP entries in harness config(s) (reversible). [y/N] `,
  );
  if (!isYesAnswer(confirm)) {
    out(io, "Cancelled — nothing muted.");
    return 0;
  }
  return applyToPickedServers(io, ids, opts, "mute", "Muted", (id) => runMute(ctx, io, id, opts));
}

/** `mcp2cli unmute` with no server on a TTY: pick from muted servers, then confirm. */
export async function runUnmuteInteractive(
  ctx: FsContext,
  io: CliIo,
  opts: MuteOptions = {},
): Promise<number> {
  const servers = listServers(loadRegistry(ctx)).filter((s) => loadManifest(ctx, s.id));
  if (servers.length === 0) {
    out(io, "No muted servers. Mute one with: mcp2cli mute <server>");
    return 0;
  }
  out(io, "Muted servers:");
  const candidates = servers.map((s) => ({ id: s.id, label: s.id }));
  const ids = await pickServers(io, candidates, "Unmute");
  if (!ids) {
    out(io, "Cancelled — nothing unmuted.");
    return 0;
  }
  const confirm = await promptLine(
    io,
    `Unmute ${ids.length} server(s) (${ids.join(", ")})? Their raw MCP entries are restored in harness config(s). [y/N] `,
  );
  if (!isYesAnswer(confirm)) {
    out(io, "Cancelled — nothing unmuted.");
    return 0;
  }
  return applyToPickedServers(io, ids, opts, "unmute", "Unmuted", (id) =>
    runUnmute(ctx, io, id, opts),
  );
}

// --- slash command files -----------------------------------------------------

const SLASH_MARKER = "<!-- generated by mcp2cli slash install -->";

function muteInstructions(serverRef: string): string {
  return `${SLASH_MARKER}
Server argument: ${serverRef}. If it is empty, run \`mcp2cli list\` and ask me which server to mute before doing anything else.

Run \`mcp2cli mute <server>\` for that server. After it succeeds, confirm: the raw MCP entry is disabled in the harness config (this takes effect next session), and from now on use the \`mcp2cli-<server>\` skill and \`mcp2cli <server> <tool>\` commands instead of the raw MCP tools. Do not call the raw MCP tools for this server again in this session.
`;
}

function unmuteInstructions(serverRef: string): string {
  return `${SLASH_MARKER}
Server argument: ${serverRef}. If it is empty, run \`mcp2cli muted\` and ask me which server to unmute before doing anything else.

Run \`mcp2cli unmute <server>\` for that server. After it succeeds, confirm the raw MCP entry was restored (takes effect next session; until then the mcp2cli CLI and skill remain available).
`;
}

/** Claude skills form: folder name is the command; never auto-invoked. */
function claudeMuteTemplate(): string {
  return `---
description: Disable raw MCP for a server; use mcp2cli CLI + skill instead
argument-hint: "[server]"
disable-model-invocation: true
allowed-tools:
  - Bash(mcp2cli mute *)
  - Bash(mcp2cli list *)
---
${muteInstructions("$ARGUMENTS")}`;
}

function claudeUnmuteTemplate(): string {
  return `---
description: Re-enable raw MCP for a muted server
argument-hint: "[server]"
disable-model-invocation: true
allowed-tools:
  - Bash(mcp2cli unmute *)
  - Bash(mcp2cli muted *)
---
${unmuteInstructions("$ARGUMENTS")}`;
}

/** OpenCode commands: `description` is the only frontmatter field we set. */
function opencodeMuteTemplate(): string {
  return `---
description: Disable raw MCP for a server; use mcp2cli CLI + skill instead
---
${muteInstructions("$ARGUMENTS")}`;
}

function opencodeUnmuteTemplate(): string {
  return `---
description: Re-enable raw MCP for a muted server
---
${unmuteInstructions("$ARGUMENTS")}`;
}

/** Cursor commands are plain markdown; there is no $ARGUMENTS placeholder. */
function cursorMuteCommand(): string {
  return muteInstructions("the text after /mcp2cli-mute");
}

function cursorUnmuteCommand(): string {
  return unmuteInstructions("the text after /mcp2cli-unmute");
}

const CURSOR_RULE = `---
description: Prefer mcp2cli CLI over raw MCP for converted servers
alwaysApply: true
---
${SLASH_MARKER}
# mcp2cli

For servers listed by \`mcp2cli list\`, prefer the CLI (\`mcp2cli <server> <tool>\`) and the \`mcp2cli-<server>\` skill over raw MCP tools to save context. Run \`mcp2cli mute <server>\` to disable the raw MCP entry in the harness config (reversible with \`mcp2cli unmute <server>\`); changes apply next session.
`;

interface SlashTarget {
  label: string;
  dir: string;
  files: Record<string, string>;
  /** False for legacy locations: never installed, but still cleaned up on uninstall. */
  install: boolean;
}

/** OpenCode config dir, resolved as in src/skills/install.ts. */
function opencodeConfigDir(ctx: FsContext): string {
  return ctx.platform === "win32"
    ? joinFor(ctx, ctx.env.APPDATA ?? joinFor(ctx, ctx.home, "AppData", "Roaming"), "opencode")
    : joinFor(ctx, ctx.env.XDG_CONFIG_HOME ?? joinFor(ctx, ctx.home, ".config"), "opencode");
}

function claudeSlashTargets(ctx: FsContext, claudeDir: string): SlashTarget[] {
  return [
    {
      label: "claude/skills",
      dir: joinFor(ctx, claudeDir, "skills"),
      files: {
        "mcp2cli-mute/SKILL.md": claudeMuteTemplate(),
        "mcp2cli-unmute/SKILL.md": claudeUnmuteTemplate(),
      },
      install: true,
    },
    // Legacy pre-skills location: uninstall-only, so stale installs get cleaned.
    {
      label: "claude/commands (legacy)",
      dir: joinFor(ctx, claudeDir, "commands"),
      files: {
        "mcp2cli-mute.md": claudeMuteTemplate(),
        "mcp2cli-unmute.md": claudeUnmuteTemplate(),
      },
      install: false,
    },
  ];
}

function opencodeSlashTargets(ctx: FsContext, opencodeBase: string): SlashTarget[] {
  return [
    {
      label: "opencode/commands",
      dir: joinFor(ctx, opencodeBase, "commands"),
      files: {
        "mcp2cli-mute.md": opencodeMuteTemplate(),
        "mcp2cli-unmute.md": opencodeUnmuteTemplate(),
      },
      install: true,
    },
    // Legacy singular dir: uninstall-only.
    {
      label: "opencode/command (legacy)",
      dir: joinFor(ctx, opencodeBase, "command"),
      files: {
        "mcp2cli-mute.md": opencodeMuteTemplate(),
        "mcp2cli-unmute.md": opencodeUnmuteTemplate(),
      },
      install: false,
    },
  ];
}

function cursorSlashTargets(ctx: FsContext, cursorDir: string): SlashTarget[] {
  return [
    {
      label: "cursor/commands",
      dir: joinFor(ctx, cursorDir, "commands"),
      files: {
        "mcp2cli-mute.md": cursorMuteCommand(),
        "mcp2cli-unmute.md": cursorUnmuteCommand(),
      },
      install: true,
    },
    {
      label: "cursor/rules",
      dir: joinFor(ctx, cursorDir, "rules"),
      files: { "mcp2cli.mdc": CURSOR_RULE },
      install: true,
    },
  ];
}

/** User-level (global) slash targets under the harness homes in `ctx.home`. */
function globalSlashTargets(ctx: FsContext): SlashTarget[] {
  const targets: SlashTarget[] = [];
  const claudeDir = joinFor(ctx, ctx.home, ".claude");
  if (existsSync(claudeDir) || existsSync(joinFor(ctx, ctx.home, ".claude.json"))) {
    targets.push(...claudeSlashTargets(ctx, claudeDir));
  }
  const opencodeDir = opencodeConfigDir(ctx);
  if (existsSync(opencodeDir)) {
    targets.push(...opencodeSlashTargets(ctx, opencodeDir));
  }
  const cursorDir = joinFor(ctx, ctx.home, ".cursor");
  if (existsSync(cursorDir)) {
    targets.push(...cursorSlashTargets(ctx, cursorDir));
  }
  return targets;
}

/**
 * Project-level slash targets in `ctx.cwd` (`.claude/skills`,
 * `.opencode/commands`, `.cursor/…`) for harness project signals present
 * there. Opt-in via `--project`: files land in the repo working tree.
 */
function projectSlashTargets(ctx: FsContext): SlashTarget[] {
  const targets: SlashTarget[] = [];
  const claudeDir = joinFor(ctx, ctx.cwd, ".claude");
  if (existsSync(claudeDir) || existsSync(joinFor(ctx, ctx.cwd, ".mcp.json"))) {
    targets.push(...claudeSlashTargets(ctx, claudeDir));
  }
  const opencodeDir = joinFor(ctx, ctx.cwd, ".opencode");
  if (
    existsSync(opencodeDir) ||
    existsSync(joinFor(ctx, ctx.cwd, "opencode.json")) ||
    existsSync(joinFor(ctx, ctx.cwd, "opencode.jsonc"))
  ) {
    targets.push(...opencodeSlashTargets(ctx, opencodeDir));
  }
  const cursorDir = joinFor(ctx, ctx.cwd, ".cursor");
  if (existsSync(cursorDir)) {
    targets.push(...cursorSlashTargets(ctx, cursorDir));
  }
  return targets;
}

export interface SlashOptions {
  /** Install into the current project instead of user (global) harness dirs. */
  project?: boolean;
}

/** `mcp2cli slash install|uninstall [--project]` — generate harness slash-command files. */
export async function runSlash(
  ctx: FsContext,
  io: CliIo,
  action: string = "install",
  opts: SlashOptions = {},
): Promise<number> {
  if (action !== "install" && action !== "uninstall") {
    throw new CliError(
      `unknown slash action ${JSON.stringify(action)}: expected install|uninstall`,
      2,
    );
  }
  const targets = opts.project ? projectSlashTargets(ctx) : globalSlashTargets(ctx);
  if (targets.length === 0) {
    out(
      io,
      opts.project
        ? "No supported harness project signals detected in the current directory (looked for .claude/ or .mcp.json, .opencode/ or opencode.json(c), .cursor/)."
        : "No supported harness homes detected (looked for ~/.claude, the OpenCode config dir, ~/.cursor).",
    );
    return 0;
  }
  if (action === "install") {
    for (const target of targets) {
      if (!target.install) continue;
      mkdirSync(target.dir, { recursive: true });
      for (const [name, content] of Object.entries(target.files)) {
        const dest = joinFor(ctx, target.dir, name);
        mkdirSync(dirnameFor(ctx, dest), { recursive: true });
        if (existsSync(dest)) {
          let existing = "";
          try {
            existing = readFileSync(dest, "utf8");
          } catch {
            existing = "";
          }
          if (!existing.includes(SLASH_MARKER)) {
            err(io, `slash: skipped ${dest} (exists and not generated by mcp2cli)`);
            continue;
          }
        }
        writeFileSync(dest, content, "utf8");
        out(io, `slash: wrote ${dest}`);
      }
    }
    out(io, "Slash commands: /mcp2cli-mute <server> and /mcp2cli-unmute <server> (restart your harness session if they do not appear).");
    return 0;
  }
  // uninstall
  for (const target of targets) {
    for (const name of Object.keys(target.files)) {
      const dest = joinFor(ctx, target.dir, name);
      if (!existsSync(dest)) continue;
      let existing = "";
      try {
        existing = readFileSync(dest, "utf8");
      } catch {
        existing = "";
      }
      if (!existing.includes(SLASH_MARKER)) {
        err(io, `slash: left ${dest} in place (not generated by mcp2cli)`);
        continue;
      }
      rmSync(dest, { force: true });
      out(io, `slash: removed ${dest}`);
    }
  }
  return 0;
}
