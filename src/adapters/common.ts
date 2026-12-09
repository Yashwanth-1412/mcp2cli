import { dirname, isAbsolute, normalize, posix, relative, resolve, sep, win32 } from "node:path";
import type { DiscoveredServer, FsContext, SourceRef, Transport } from "../core/types.js";

/**
 * Join using the *target* platform's rules (from FsContext), not the host
 * `path.join` — same determinism rule as src/core/paths.ts, so candidate
 * paths are correct on Windows CI and under injected test contexts.
 */
export function joinFor(ctx: FsContext, ...parts: string[]): string {
  return (ctx.platform === "win32" ? win32 : posix).join(...parts);
}

/**
 * Shared adapter helpers.
 *
 * Parsers only read config text: they never execute a server, resolve a
 * secret, or mutate a file. Display summaries are built from the transport
 * command/URL only — env and header values never reach them.
 */

export type JsonObject = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Small JSONC sanitizer used only as a fallback after JSON.parse fails.
 * Strips `//` and block comments plus trailing commas while leaving string
 * contents (including escaped quotes) untouched.
 */
export function sanitizeJsonc(input: string): string {
  const len = input.length;
  let withoutComments = "";
  let i = 0;
  let inString = false;

  while (i < len) {
    const ch = input[i]!;

    if (inString) {
      withoutComments += ch;
      if (ch === "\\") {
        if (i + 1 < len) withoutComments += input[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < len && input[i] !== "\n" && input[i] !== "\r") i += 1;
      continue;
    }

    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }

    withoutComments += ch;
    i += 1;
  }

  let result = "";
  i = 0;
  inString = false;

  while (i < withoutComments.length) {
    const ch = withoutComments[i]!;

    if (inString) {
      result += ch;
      if (ch === "\\") {
        if (i + 1 < withoutComments.length) result += withoutComments[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j]!)) j += 1;
      if (withoutComments[j] === "}" || withoutComments[j] === "]") {
        i += 1;
        continue;
      }
    }

    result += ch;
    i += 1;
  }

  return result;
}

/** Parse strict JSON first, falling back to tolerant JSONC parsing. */
export function parseJsonLoose(content: string): unknown {
  const text = stripBom(content);
  if (!text.trim()) return undefined;

  try {
    return JSON.parse(text);
  } catch {
    // Fall through to the JSONC sanitizer.
  }

  try {
    return JSON.parse(sanitizeJsonc(text));
  } catch {
    return undefined;
  }
}

export function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** Object map of string values (accepts primitive TOML scalar values). */
export function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") result[key] = raw;
    else if (typeof raw === "number" || typeof raw === "boolean") result[key] = String(raw);
  }
  return result;
}

export function makeStdioTransport(
  command: unknown,
  args: unknown,
  env: unknown,
  cwd?: unknown,
): Transport | undefined {
  if (typeof command !== "string" || command.trim() === "") return undefined;
  const transport: Transport = {
    kind: "stdio",
    command,
    args: stringArray(args),
    env: stringRecord(env),
  };
  if (typeof cwd === "string" && cwd.trim() !== "") transport.cwd = cwd;
  return transport;
}

export function makeHttpTransport(url: unknown, headers: unknown): Transport | undefined {
  if (typeof url !== "string" || url.trim() === "") return undefined;
  return { kind: "http", url, headers: stringRecord(headers) };
}

/** Read a Claude/Cursor-style `mcpServers` map from a JSON(C) document. */
export function readMcpServers(content: string): JsonObject {
  const doc = parseJsonLoose(content);
  if (!isRecord(doc) || !isRecord(doc.mcpServers)) return {};
  return doc.mcpServers;
}

export function transportFromJsonEntry(entry: unknown): Transport | undefined {
  if (!isRecord(entry)) return undefined;

  if (typeof entry.command === "string") {
    return makeStdioTransport(entry.command, entry.args, entry.env, entry.cwd);
  }

  if (Array.isArray(entry.command) && typeof entry.command[0] === "string") {
    return makeStdioTransport(
      entry.command[0],
      entry.command.slice(1),
      entry.env,
      entry.cwd,
    );
  }

  if (typeof entry.url === "string") {
    return makeHttpTransport(entry.url, entry.headers);
  }

  return undefined;
}

export function entryEnabled(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  return entry.enabled !== false && entry.disabled !== true;
}

const SECRET_FLAG =
  /^--?(?:api[-_]?key|apikey|token|secret|password|passwd|auth|authorization|bearer|key|access[-_]?token)$/i;
const SECRET_ASSIGNMENT =
  /^[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*=/i;

/** URL safe to print: credentials, query string and fragment are dropped. */
export function displayUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const origin = `${url.protocol}//${url.host}${url.pathname}`;
    return origin === `${url.protocol}//${url.host}/` ? `${url.protocol}//${url.host}` : origin;
  } catch {
    return raw
      .split(/[?#]/, 1)[0]!
      .replace(/\/\/[^/@]*@/, "//");
  }
}

/** Secret-free, human-readable transport summary. */
export function summarizeTransport(transport: Transport): string {
  if (transport.kind === "http") {
    return `http: ${displayUrl(transport.url)}`;
  }

  const tokens = [transport.command, ...transport.args];
  const safe: string[] = [];
  let redactNext = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;

    if (index > 0 && redactNext) {
      safe.push("***");
      redactNext = false;
      continue;
    }

    const equals = token.indexOf("=");
    if (index > 0 && equals > 0) {
      const flag = token.slice(0, equals);
      if (SECRET_FLAG.test(flag) || SECRET_ASSIGNMENT.test(token)) {
        safe.push(`${flag}=***`);
        continue;
      }
    }

    if (index > 0 && SECRET_FLAG.test(token)) {
      safe.push(token);
      redactNext = true;
      continue;
    }

    safe.push(token);
  }

  return `stdio: ${safe.join(" ")}`;
}

/**
 * Default context for callers that invoke `parse` directly. The real CLI
 * passes an explicit FsContext through `candidatePaths` before parsing.
 */
export function implicitFsContext(): FsContext {
  return {
    home: process.env.HOME ?? process.env.USERPROFILE ?? "/",
    cwd: process.cwd(),
    platform: process.platform,
    env: process.env,
  };
}

function comparablePath(path: string, platform: NodeJS.Platform): string {
  const normalized = normalize(resolve(path));
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export interface ScopeInfo {
  scope: "global" | "project";
  projectRoot?: string;
}

/** Resolve global vs project scope from the config path. */
export function resolveScope(
  filePath: string,
  ctx: FsContext,
  globalPaths: string[],
  fallbackProjectRoot: (path: string) => string,
): ScopeInfo {
  const target = comparablePath(filePath, ctx.platform);

  for (const globalPath of globalPaths) {
    if (comparablePath(globalPath, ctx.platform) === target) return { scope: "global" };
  }

  const cwd = comparablePath(ctx.cwd, ctx.platform);
  const rel = relative(cwd, target);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    return { scope: "project", projectRoot: ctx.cwd };
  }

  return { scope: "project", projectRoot: fallbackProjectRoot(filePath) };
}

export function makeSource(
  harness: string,
  filePath: string,
  key: string,
  scopeInfo: ScopeInfo,
): SourceRef {
  const source: SourceRef = {
    harness,
    path: filePath,
    key,
    scope: scopeInfo.scope,
  };
  if (scopeInfo.scope === "project" && scopeInfo.projectRoot) {
    source.projectRoot = scopeInfo.projectRoot;
  }
  return source;
}

export interface AdapterDefinition {
  id: string;
  displayName: string;
  globalPaths(ctx: FsContext): string[];
  projectPaths(ctx: FsContext): string[];
  parse(filePath: string, content: string, ctx?: FsContext): DiscoveredServer[];
}

/**
 * Wraps an adapter definition. `parse` itself only inspects text; the most
 * recent FsContext is remembered solely to tag SourceRef scope correctly
 * after `candidatePaths` has been called (the CLI always calls it first).
 */
export function createAdapter(definition: AdapterDefinition): {
  id: string;
  displayName: string;
  candidatePaths(ctx: FsContext): string[];
  parse(filePath: string, content: string): DiscoveredServer[];
} {
  let lastCtx: FsContext | undefined;

  return {
    id: definition.id,
    displayName: definition.displayName,
    candidatePaths(ctx: FsContext): string[] {
      lastCtx = ctx;
      return [...definition.globalPaths(ctx), ...definition.projectPaths(ctx)];
    },
    parse(filePath: string, content: string): DiscoveredServer[] {
      return definition.parse(filePath, content, lastCtx);
    },
  };
}

/** Build the fallback project root for a config file nested one level deep. */
export function projectRootFromConfig(filePath: string, depth = 1): string {
  let root = filePath;
  for (let i = 0; i < depth; i += 1) root = dirname(root);
  return root;
}

export function joinHome(home: string, ...parts: string[]): string {
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(home) || home.startsWith("\\\\");
  return (isWindowsPath ? win32 : posix).join(home, ...parts);
}
