import { readFileSync } from "node:fs";
import { coerceFlagValue, compileToolParams, toFlag, toKebabCase } from "../schema/schema.js";
import type { ParamDef } from "../schema/schema.js";
import type { ToolDef } from "../core/types.js";
import { CliError } from "./io.js";

/**
 * Levenshtein edit distance (case-insensitive). Small two-row DP, no
 * dependency — used for "did you mean" suggestions on unknown
 * server/tool/flag/action names.
 */
export function levenshteinDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, j) => j);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current.push(
        Math.min(
          current[j - 1]! + 1, // insertion
          previous[j]! + 1, // deletion
          previous[j - 1]! + cost, // substitution / match
        ),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

/**
 * Closest-name suggestions for `input`: candidates within edit distance 2
 * (candidate length <= 6) or 3 (longer candidates), at most 3 results,
 * sorted by distance then alphabetically. Duplicates are ignored.
 */
export function fuzzySuggestions(
  input: string,
  candidates: readonly string[],
  maxSuggestions = 3,
): string[] {
  const seen = new Set<string>();
  const scored: { name: string; distance: number }[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const distance = levenshteinDistance(input, candidate);
    const threshold = candidate.length <= 6 ? 2 : 3;
    if (distance <= threshold) scored.push({ name: candidate, distance });
  }
  scored.sort(
    (x, y) =>
      x.distance - y.distance || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0),
  );
  return scored.slice(0, Math.max(0, maxSuggestions)).map((entry) => entry.name);
}

/**
 * Manual flag parser for dynamic `<server> <tool>` calls.
 *
 * Design decision: this path deliberately does NOT use commander. Per-tool
 * flags are generated at runtime from `compileToolParams`, and we need
 * `--flag` / `--no-flag` boolean pairs, repeatable array flags, `@filepath`
 * JSON loading, and `--req-json` / `--stdin` merging with conflict rules —
 * none of which commander expresses cleanly for dynamic schemas. (Static
 * top-level commands in main.ts DO use commander.)
 *
 * Grammar:
 * - string/number/integer/enum : `--flag value` or `--flag=value`
 * - boolean                    : `--flag`, `--flag=true`, `--no-flag`
 * - array                      : repeatable `--flag value`
 * - object/json                : `--flag '<json>'` or `--flag @filepath`
 * - `--req-json '<json>'` merges object args; `--stdin` reads JSON args
 *   from stdin. Merge precedence: explicit flags win over JSON blobs;
 *   when `--req-json` and `--stdin` set the same key to different values
 *   that is a conflict (exit 2).
 * - tool-output options on every call: `--pretty`, `--raw`,
 *   `--fields a,b.c`, `--head N`, `--max-bytes N`. A parameter whose flag
 *   collides with an output option wins (the output option is unavailable
 *   for that tool and the help text says so).
 */

export interface ToolOutputOptions {
  pretty: boolean;
  raw: boolean;
  fields: string[];
  head?: number;
  maxBytes?: number;
  /**
   * Per-call timeout in milliseconds (overrides MCP2CLI_TIMEOUT_MS).
   * 0 disables the timeout.
   */
  timeoutMs?: number;
  /** Print string results verbatim instead of JSON-quoted. */
  text: boolean;
  /** json: apply known text-shape parsers + fenced-JSON parsing. text: verbatim strings. */
  format?: "json" | "text";
}

export interface ParsedToolArgs {
  /** Coerced tool arguments, ready for `validateArgs`. */
  values: Record<string, unknown>;
  output: ToolOutputOptions;
}

export interface ParseToolArgsOptions {
  /** stdin content (already read by the caller when `--stdin` is passed). */
  stdinText?: string;
  readFile?: (path: string) => string;
}

/** Output option names (their `--` flags) available on every tool call. */
export const OUTPUT_OPTION_NAMES = ["pretty", "raw", "fields", "head", "max-bytes", "text", "format", "timeout"] as const;

export type OutputOptionName = (typeof OUTPUT_OPTION_NAMES)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** All `--` spellings that address `param` (kebab flag + verbatim alias). */
export function paramFlagSpellings(param: ParamDef): string[] {
  const spellings = [param.flag];
  const verbatim = `--${param.name}`;
  if (verbatim !== param.flag) spellings.push(verbatim);
  return spellings;
}

/**
 * The literal value "selected" for a page-ish / non-string param is a
 * sentinel deferred past coercion: the caller resolves it via the
 * server's `list_pages` tool before validation (see toolcall.ts).
 */
export function shouldDeferSelected(param: ParamDef): boolean {
  return param.type === "integer" || param.type === "number" || /page/i.test(param.name);
}

/** Concrete dummy value for help examples (never a live secret). */
export function dummyValue(param: ParamDef): string {
  if (param.type === "enum" && param.choices && param.choices.length > 0) {
    return JSON.stringify(param.choices[0]);
  }
  if (param.default !== undefined) return JSON.stringify(param.default);
  const n = param.name.toLowerCase();
  if (param.type === "boolean") return "true";
  if (param.type === "integer" || param.type === "number") return "1";
  if (param.type === "array") return "example";
  if (param.type === "object" || param.type === "json") return `'{"key":"value"}'`;
  if (/url|uri/.test(n)) return "https://example.com";
  if (/path|file|dir/.test(n)) return "/tmp/example";
  if (/_id$|^id$/.test(n)) return "1";
  return "example";
}

/** `--no-…` spellings for a boolean param. */
export function booleanNegationSpellings(param: ParamDef): string[] {
  const kebab = toKebabCase(param.name);
  const spellings = [`--no-${kebab}`];
  const verbatim = `--no-${param.name}`;
  if (verbatim !== spellings[0]) spellings.push(verbatim);
  return spellings;
}

/**
 * Output options shadowed by same-named tool params (param wins).
 * Returns the set of shadowed option names, e.g. `new Set(["pretty"])`.
 */
export function shadowedOutputOptions(tool: ToolDef): Set<OutputOptionName> {
  const params = compileToolParams(tool);
  const flagSet = new Set<string>();
  for (const param of params) {
    for (const spelling of paramFlagSpellings(param)) flagSet.add(spelling);
  }
  const shadowed = new Set<OutputOptionName>();
  for (const name of OUTPUT_OPTION_NAMES) {
    if (flagSet.has(`--${name}`)) shadowed.add(name);
  }
  return shadowed;
}

function splitFlag(token: string): { name: string; inlineValue?: string } {
  const eq = token.indexOf("=");
  if (eq < 0) return { name: token };
  return { name: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
}

function isBooleanish(text: string): boolean {
  return /^(true|false|1|0|yes|no)$/i.test(text.trim());
}

function parseWholeNumber(raw: string, flag: string): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new CliError(`flag ${flag}: expected an integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

export function parseToolArgs(
  rawArgs: string[],
  tool: ToolDef,
  opts: ParseToolArgsOptions = {},
): ParsedToolArgs {
  const readFile = opts.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const params = compileToolParams(tool);
  const byFlag = new Map<string, ParamDef>();
  const negations = new Map<string, ParamDef>();
  for (const param of params) {
    for (const spelling of paramFlagSpellings(param)) {
      if (!byFlag.has(spelling)) byFlag.set(spelling, param);
    }
    if (param.type === "boolean") {
      for (const spelling of booleanNegationSpellings(param)) {
        if (!negations.has(spelling)) negations.set(spelling, param);
      }
    }
  }
  const shadowed = shadowedOutputOptions(tool);
  const isOutputFlag = (name: string): name is `--${OutputOptionName}` =>
    (OUTPUT_OPTION_NAMES as readonly string[]).includes(name.slice(2)) &&
    !shadowed.has(name.slice(2) as OutputOptionName);

  const output: ToolOutputOptions = { pretty: false, raw: false, fields: [], text: false };
  const scalarRaw = new Map<string, string>();
  const arrayRaw = new Map<string, string[]>();
  let reqJsonText: string | undefined;
  let wantStdin = false;

  const takeValue = (
    flag: string,
    inlineValue: string | undefined,
    i: number,
  ): { value: string; next: number } => {
    if (inlineValue !== undefined) return { value: inlineValue, next: i + 1 };
    const next = rawArgs[i + 1];
    // Negative numbers are values, not flags (`--page-id -1`).
    const negativeNumber = /^-(?:\d+(?:\.\d+)?|\.\d+)$/;
    if (
      next === undefined ||
      (next.startsWith("-") && next !== "-" && !negativeNumber.test(next))
    ) {
      throw new CliError(
        `flag ${flag}: expects a value (use ${flag}=<value> when the value starts with "-")`,
      );
    }
    return { value: next, next: i + 2 };
  };

  let i = 0;
  while (i < rawArgs.length) {
    const token = rawArgs[i]!;
    if (token === "--") {
      const rest = rawArgs.slice(i + 1);
      if (rest.length > 0) {
        throw new CliError(`unexpected argument: ${rest[0]}`);
      }
      break;
    }
    if (!token.startsWith("--") || token === "--") {
      if (token === "-h" || token === "-?") break; // handled earlier; unreachable
      throw new CliError(
        token.startsWith("-")
          ? `unknown flag ${token} (see \`--help\`)`
          : `unexpected argument: ${token}`,
      );
    }
    const { name, inlineValue } = splitFlag(token);

    // Boolean negations for boolean params (checked before output flags so a
    // param like `--no-cache` keeps working even if oddly named).
    const negated = negations.get(name);
    if (negated) {
      if (inlineValue !== undefined) {
        throw new CliError(`flag ${name}: does not take a value`);
      }
      scalarRaw.set(negated.name, "false");
      i += 1;
      continue;
    }

    const param = byFlag.get(name);
    if (param) {
      if (param.type === "boolean") {
        if (inlineValue !== undefined) {
          scalarRaw.set(param.name, inlineValue);
          i += 1;
        } else {
          const next = rawArgs[i + 1];
          if (next !== undefined && isBooleanish(next)) {
            scalarRaw.set(param.name, next);
            i += 2;
          } else {
            scalarRaw.set(param.name, "true");
            i += 1;
          }
        }
        continue;
      }
      if (param.type === "array") {
        const { value, next } = takeValue(name, inlineValue, i);
        const list = arrayRaw.get(param.name) ?? [];
        list.push(value);
        arrayRaw.set(param.name, list);
        i = next;
        continue;
      }
      const { value, next } = takeValue(name, inlineValue, i);
      if ((param.type === "object" || param.type === "json") && value.startsWith("@")) {
        const filePath = value.slice(1);
        if (!filePath) throw new CliError(`flag ${name}: "@" needs a file path`);
        let content: string;
        try {
          content = readFile(filePath);
        } catch {
          throw new CliError(`flag ${name}: cannot read file ${JSON.stringify(filePath)}`);
        }
        scalarRaw.set(param.name, content);
      } else {
        scalarRaw.set(param.name, value);
      }
      i = next;
      continue;
    }

    // Unambiguous alias for the output --format option, for tools whose own
    // `format` parameter shadows it (e.g. chrome-devtools evaluate_script,
    // whose --format takes function|script). Param `format` still wins for
    // the literal --format flag.
    if (name === "--output-format" && !byFlag.has(name)) {
      const { value, next } = takeValue(name, inlineValue, i);
      if (value !== "json" && value !== "text") {
        throw new CliError(
          `flag ${name}: expected "json" or "text", got ${JSON.stringify(value)}`,
        );
      }
      output.format = value;
      if (value === "text") output.text = true;
      i = next;
      continue;
    }

    if (isOutputFlag(name)) {
      const opt = name.slice(2) as OutputOptionName;
      switch (opt) {
        case "pretty":
        case "raw":
        case "text": {
          if (inlineValue !== undefined) {
            throw new CliError(`flag ${name}: does not take a value`);
          }
          output[opt] = true;
          i += 1;
          break;
        }
        case "fields": {
          const { value, next } = takeValue(name, inlineValue, i);
          output.fields.push(
            ...value.split(",").map((part) => part.trim()).filter(Boolean),
          );
          i = next;
          break;
        }
        case "head":
        case "max-bytes": {
          const { value, next } = takeValue(name, inlineValue, i);
          const parsed = parseWholeNumber(value, name);
          if (opt === "head") output.head = parsed;
          else output.maxBytes = parsed;
          i = next;
          break;
        }
        case "timeout": {
          const { value, next } = takeValue(name, inlineValue, i);
          const parsed = parseWholeNumber(value, name);
          if (!Number.isInteger(parsed) || parsed < 0) {
            throw new CliError(
              `flag ${name}: expected a non-negative integer (0 disables the timeout)`,
            );
          }
          output.timeoutMs = parsed;
          i = next;
          break;
        }
        case "format": {
          const { value, next } = takeValue(name, inlineValue, i);
          if (value !== "json" && value !== "text") {
            throw new CliError(
              `flag ${name}: expected "json" or "text", got ${JSON.stringify(value)}`,
            );
          }
          output.format = value;
          if (value === "text") output.text = true;
          i = next;
          break;
        }
      }
      continue;
    }

    if (name === "--req-json") {
      const { value, next } = takeValue(name, inlineValue, i);
      reqJsonText = value;
      i = next;
      continue;
    }
    if (name === "--stdin") {
      if (inlineValue !== undefined) {
        throw new CliError("flag --stdin: does not take a value");
      }
      wantStdin = true;
      i += 1;
      continue;
    }
    const knownFlags = [
      ...byFlag.keys(),
      ...negations.keys(),
      "--req-json",
      "--stdin",
      ...OUTPUT_OPTION_NAMES.filter((opt) => !shadowed.has(opt)).map((opt) => `--${opt}`),
      ...(shadowed.has("format") ? ["--output-format"] : []),
    ];
    const suggestions = fuzzySuggestions(name, knownFlags);
    const suggestionText =
      suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    throw new CliError(`unknown flag ${name} (see \`--help\`).${suggestionText}`);
  }

  // --- JSON blobs -----------------------------------------------------------
  let stdinObj: Record<string, unknown> = {};
  if (wantStdin) {
    const text = opts.stdinText ?? "";
    if (text.trim() === "") {
      throw new CliError("flag --stdin: no JSON input on stdin");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliError("flag --stdin: stdin is not valid JSON");
    }
    if (!isRecord(parsed)) {
      throw new CliError("flag --stdin: stdin JSON must be an object");
    }
    stdinObj = parsed;
  }
  let reqJsonObj: Record<string, unknown> = {};
  if (reqJsonText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(reqJsonText);
    } catch {
      throw new CliError("flag --req-json: not valid JSON");
    }
    if (!isRecord(parsed)) {
      throw new CliError("flag --req-json: JSON must be an object");
    }
    reqJsonObj = parsed;
  }

  // Blob-vs-blob conflicts are errors; explicit flags win over blobs.
  const merged: Record<string, unknown> = { ...stdinObj };
  for (const [key, value] of Object.entries(reqJsonObj)) {
    if (
      Object.hasOwn(merged, key) &&
      JSON.stringify(merged[key]) !== JSON.stringify(value)
    ) {
      throw new CliError(
        `conflicting values for ${JSON.stringify(key)}: --req-json and --stdin disagree`,
      );
    }
    merged[key] = value;
  }

  // --- Coerce explicit flags -------------------------------------------------
  const values: Record<string, unknown> = { ...merged };
  const byName = new Map(params.map((param) => [param.name, param]));
  for (const [name, raw] of scalarRaw) {
    const param = byName.get(name)!;
    if (raw === "selected" && shouldDeferSelected(param)) {
      values[name] = "selected";
      continue;
    }
    try {
      values[name] = coerceFlagValue(param, raw);
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error));
    }
  }
  for (const [name, raws] of arrayRaw) {
    const param = byName.get(name)!;
    try {
      values[name] = coerceFlagValue(param, raws);
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error));
    }
  }

  return { values, output };
}

/** One-line type rendering for help output. */
function displayParamType(param: ParamDef): string {
  let base: string = param.type;
  if (param.type === "array") base = `array<${param.itemsType ?? "string"}>`;
  if (param.type === "enum" && param.choices) {
    base = `enum: ${param.choices.map((choice) => JSON.stringify(choice)).join(" | ")}`;
  }
  return base;
}

/** Full `--help` text for `mcp2cli <server> <tool>`. */
export function toolHelpText(
  serverId: string,
  tool: { name: string; description?: string; inputSchema?: unknown } & {
    inputSchema: Record<string, unknown>;
  },
): string {
  const params = compileToolParams(tool);
  const shadowed = shadowedOutputOptions(tool);
  const lines: string[] = [
    `Usage: mcp2cli ${serverId} ${tool.name} [options] [--req-json '<json>'] [--stdin]`,
    "",
  ];
  const description =
    typeof tool.description === "string" && tool.description.trim()
      ? tool.description.trim()
      : "No description provided.";
  lines.push(description, "");

  lines.push("Parameters:");
  if (params.length === 0) {
    lines.push("  (none)");
  } else {
    for (const param of params) {
      const bits: string[] = [displayParamType(param)];
      bits.push(param.required ? "required" : "optional");
      if (param.default !== undefined) {
        bits.push(`default: ${JSON.stringify(param.default)}`);
      }
      const detail = bits.join(", ");
      lines.push(`  ${param.flag} <${param.type === "boolean" ? "true|false" : "value"}>  (${detail})`);
      if (param.description) lines.push(`      ${param.description}`);
      if (param.type === "array") lines.push("      (repeatable)");
      if (param.type === "boolean") lines.push(`      (also: --no-${toKebabCase(param.name)})`);
      const aliases = paramFlagSpellings(param).slice(1);
      if (aliases.length > 0) lines.push(`      (also: ${aliases.join(", ")})`);
    }
  }
  lines.push(
    "",
    "JSON inputs:",
    "  --req-json '<json>'   Merge object args from a JSON string.",
    "  --stdin               Read object args as JSON from stdin.",
    "  Explicit flags win over --req-json/--stdin values.",
    "",
    "Output options:",
  );
  const optLine = (name: OutputOptionName, text: string): void => {
    if (!shadowed.has(name)) lines.push(text);
  };
  optLine("pretty", "  --pretty              Pretty-print JSON output.");
  optLine("text", "  --text                Print string results verbatim (no JSON quoting).");
  optLine(
    "format",
    "  --format json|text    json: parse known text shapes (list_pages/network) and fenced JSON so --fields works; text: verbatim strings. Alias: --output-format.",
  );
  optLine("raw", "  --raw                 Print the full CallToolResult envelope.");
  optLine("fields", "  --fields a,b.c        Project output down to dotted field paths.");
  optLine("head", "  --head N              Keep the first N array elements.");
  optLine("max-bytes", "  --max-bytes N         Truncate output to N UTF-8 bytes.");
  optLine("timeout", "  --timeout <ms>        Per-call timeout in milliseconds (0 = no timeout; or MCP2CLI_TIMEOUT_MS).");
  for (const name of shadowed) {
    lines.push(
      name === "format"
        ? "  (note: --format is a tool parameter here; use --output-format for the output option)"
        : `  (note: --${name} is a tool parameter here, not the output option)`,
    );
  }
  lines.push(
    "",
    "Examples:",
    `  mcp2cli ${serverId} ${tool.name} --help`,
    params.length > 0
      ? `  mcp2cli ${serverId} ${tool.name} ${params
          .slice(0, 3)
          .map((p) => (p.type === "boolean" ? p.flag : `${p.flag} ${dummyValue(p)}`))
          .join(" ")}`
      : `  mcp2cli ${serverId} ${tool.name}`,
  );
  return `${lines.join("\n")}\n`;
}

/** Short help for `mcp2cli <server>` (list/search/tools overview). */
export function serverHelpText(
  serverId: string,
  tools: { name: string; description?: string }[],
): string {
  const lines = [
    `Usage: mcp2cli ${serverId} <tool> [options]`,
    `       mcp2cli ${serverId} --list [--verbose] [--limit <n>] [--json]`,
    `       mcp2cli ${serverId} --search <query> [--json]`,
    `       mcp2cli ${serverId} resources [templates | <uri>]`,
    `       mcp2cli ${serverId} prompts [<name> [--arg k=v ...]]`,
    "",
    `Server "${serverId}" exposes ${tools.length} tool${tools.length === 1 ? "" : "s"}:`,
    "",
  ];
  const sortedTools = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const tool of sortedTools.slice(0, 25)) {
    const desc = !tool.description
      ? ""
      : tool.description.length > 80
        ? ` — ${tool.description.slice(0, 79)}…`
        : ` — ${tool.description}`;
    lines.push(`  ${tool.name}${desc}`);
  }
  if (sortedTools.length > 25) {
    lines.push(
      `  … and ${sortedTools.length - 25} more (run \`mcp2cli ${serverId} --list\` or \`--search <query>\`)`,
    );
  }
  lines.push("", `Run \`mcp2cli ${serverId} <tool> --help\` for per-tool flags.`);
  return `${lines.join("\n")}\n`;
}

export { toFlag };
