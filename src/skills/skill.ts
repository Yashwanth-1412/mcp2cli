/**
 * Static, deterministic agent-skill generator.
 *
 * A skill is a lean `SKILL.md` index (routing guidance + tool list) plus one
 * lazy-loaded reference file per tool. Everything here is a pure function of
 * the server definition and its `tools/list` payload: no timestamps, no
 * environment reads, tools sorted by name — so re-rendering an unchanged
 * schema produces byte-identical output.
 *
 * Tool descriptions, titles and server names are untrusted server text.
 * Every place they are embedded goes through {@link sanitizeDescription},
 * which strips markdown structure (fences, headings, links) and caps length.
 * That cannot make an injection "safe" to follow, but it keeps server text
 * from shaping the skill's structure or smuggling directives into headings.
 */

import type { ServerDef, ToolDef } from "../core/types.js";
import { compileToolParams, type ParamDef } from "../schema/schema.js";

export interface SkillRenderOptions {
  /** CLI name used in examples. Defaults to "mcp2cli". */
  binaryName?: string;
}

export interface RenderedSkill {
  /** Contents of `SKILL.md`. */
  index: string;
  /** Reference file contents, keyed by path relative to the skill directory. */
  references: Map<string, string>;
}

/** Hard cap for untrusted description text embedded in generated markdown. */
export const MAX_DESCRIPTION_CHARS = 400;

const SUMMARY_CHARS = 110;
const DEFAULT_CHARS = 60;
const ENUM_CHARS = 80;
const ENUM_ITEMS = 8;

/**
 * Normalize untrusted server text into a single plain-text line.
 *
 * - removes fenced-code blocks' fence lines (content stays as prose)
 * - removes backtick/tilde runs
 * - inlines markdown links and images to their label
 * - strips heading and blockquote markers
 * - collapses all whitespace/newlines
 * - truncates to {@link MAX_DESCRIPTION_CHARS}
 */
export function sanitizeDescription(text: string | null | undefined): string {
  if (typeof text !== "string" || text.length === 0) return "";

  let out = text.normalize("NFKC");

  // Fence lines (```lang, ```, ~~~) — drop the marker, keep the body text.
  out = out.replace(/^[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, " ");
  // Any remaining backtick / tilde runs become spaces.
  out = out.replace(/`+/g, " ");
  out = out.replace(/~{3,}/g, " ");

  // Images / links: keep the visible label only.
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

  // Heading, setext underline and blockquote markers.
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, "");
  out = out.replace(/^[ \t]{0,3}>[ \t]?/gm, "");
  out = out.replace(/^[ \t]{0,3}(?:={3,}|-{3,})[ \t]*$/gm, " ");

  // Collapse line breaks and runs of whitespace into one line.
  out = out.replace(/\s+/g, " ").trim();

  if (out.length > MAX_DESCRIPTION_CHARS) {
    out = `${out.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}\u2026`;
  }
  return out;
}

interface ParamRow {
  name: string;
  type: string;
  required: boolean;
  defaultValue: string;
  enumChoices: string;
}

interface OutputField {
  name: string;
}

/** Render a skill index plus one reference file per tool. */
export function renderSkill(
  server: ServerDef,
  tools: ToolDef[],
  opts: SkillRenderOptions = {},
): RenderedSkill {
  const binary = sanitizeIdentifier(opts.binaryName ?? "mcp2cli") || "mcp2cli";
  const serverId = sanitizeIdentifier(server.id) || "server";
  const serverName = sanitizeDescription(server.name) || serverId;

  const sortedTools = [...tools].sort((a, b) => codepointCompare(a.name, b.name));
  const referenceNames = allocateReferenceNames(sortedTools);

  const references = new Map<string, string>();
  for (const tool of sortedTools) {
    references.set(referenceNames.get(tool.name)!, renderReference(tool, binary, serverId));
  }

  const index = renderIndex({
    binary,
    serverId,
    serverName,
    tools: sortedTools,
    referenceNames,
  });

  return { index, references };
}

function renderIndex(input: {
  binary: string;
  serverId: string;
  serverName: string;
  tools: ToolDef[];
  referenceNames: Map<string, string>;
}): string {
  const { binary, serverId, serverName, tools, referenceNames } = input;
  const toolCount = tools.length;
  const description = sanitizeDescription(
    `Tools exposed by ${serverName} via mcp2cli (${toolCount} tool${toolCount === 1 ? "" : "s"}).`,
  );

  const lines: string[] = [
    "---",
    `name: mcp2cli-${serverId}`,
    `description: ${yamlString(description)}`,
    "---",
    "",
    `# mcp2cli-${serverId}`,
    "",
    `${serverName} — ${toolCount} tool${toolCount === 1 ? "" : "s"} available through \`${binary}\`.`,
    "",
    "## Command form",
    "",
    "```sh",
    `${binary} ${serverId} <tool> --flag value`,
    "```",
    "",
    "## Discovery",
    "",
    "```sh",
    `${binary} ${serverId} --list`,
    `${binary} ${serverId} --search <query>`,
    `${binary} ${serverId} <tool> --help`,
    "```",
    "",
    "## Routing guidance",
    "",
    `- Canonical invocation: \`${binary} ${serverId} <tool> --flag value\`.`,
    `- Inspect flags with \`${binary} ${serverId} <tool> --help\` before composing calls.`,
    "- Pass nested or unusual parameters with `--req-json '<json>'` (or `--stdin`).",
    "- Results are JSON on stdout: filter with `jq` before feeding another tool.",
  ];

  const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true);
  const destructive = tools.filter((tool) => tool.annotations?.destructiveHint === true);
  const mutating = tools.filter(
    (tool) =>
      tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false,
  );

  if (readOnly.length > 0) {
    lines.push(
      `- Read-only tools (${codeList(readOnly)}) are safe for bulk CLI use and pipelines.`,
    );
  }
  if (destructive.length > 0) {
    lines.push(
      `- Destructive tools (${codeList(destructive)}): confirm with the user before use.`,
    );
  }
  if (mutating.length > 0) {
    lines.push("- Mutating tools: prefer precise single calls over bulk loops or retries.");
  }

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const recipes: string[] = [];
  if (byName.has("list_pages")) {
    recipes.push(
      `${binary} ${serverId} list_pages --format json | jq -r '.[] | select(.selected) | .id'`,
    );
    if (byName.has("select_page")) {
      recipes.push(`${binary} ${serverId} select_page --page-id selected`);
    }
    recipes.push(`${binary} defaults ${serverId} pageId=selected`);
  }
  if (byName.has("list_network_requests")) {
    recipes.push(
      `${binary} ${serverId} list_network_requests --page-id selected --format json | jq '.[] | {method, url, status}'`,
    );
  }
  if (byName.has("evaluate_script")) {
    recipes.push(`${binary} ${serverId} evaluate_script --format json --fields <field>`);
  }
  const snapshotTool = tools.find((tool) => /snapshot/.test(tool.name));
  if (snapshotTool) {
    recipes.push(
      `${binary} ${serverId} ${snapshotTool.name} --text | grep -oE '\\[uid=[^]]+\\]' | head`,
    );
  }
  const withOutput = tools.find(
    (tool) => collectOutputFields(tool.outputSchema).length > 0,
  );
  if (withOutput) {
    const field = collectOutputFields(withOutput.outputSchema)[0]!.name;
    recipes.push(`${binary} ${serverId} ${withOutput.name} ... | jq '.${field}'`);
  }
  if (recipes.length === 0) {
    recipes.push(`${binary} ${serverId} <tool> ... | jq '.'`);
    recipes.push(`${binary} ${serverId} <tool> --req-json '{...}' | head -c 2000`);
  }
  lines.push("", "## Piping results", "", "```sh", ...recipes, "```", "");
  if (byName.has("list_pages")) {
    lines.push(
      "Python pattern (parse JSON; never scrape text lines):",
      "",
      "```python",
      "import json, subprocess",
      `pages = json.loads(subprocess.run(["${binary}", "${serverId}", "list_pages", "--format", "json"], capture_output=True, text=True, check=True).stdout)`,
      'page_id = next(p["id"] for p in pages if p["selected"])',
      "```",
      "",
    );
  }
  if (byName.has("evaluate_script")) {
    lines.push(
      "`evaluate_script` results are auto-parsed under `--format json` (fenced JSON is unwrapped), so `--fields` works on the parsed value.",
      "",
    );
  }
  lines.push(
    "Adjust the `jq` path to the tool's output shape; each reference lists the",
    "top-level fields when the server advertises an output schema.",
    "",
    "## Tools",
    "",
  );

  if (tools.length === 0) {
    lines.push("_No tools reported by this server._", "");
  } else {
    lines.push("| Tool | Summary |", "| --- | --- |");
    for (const tool of tools) {
      const ref = referenceNames.get(tool.name)!;
      const toolDisplay = escapeCell(tool.name);
      const summary = summarize(tool);
      lines.push(`| [\`${toolDisplay}\`](${ref}) | ${summary} |`);
    }
    lines.push("");
  }

  return ensureTrailingNewline(lines.join("\n"));
}

function renderReference(tool: ToolDef, binary: string, serverId: string): string {
  const lines: string[] = [`# ${inlineText(tool.name)}`, ""];

  const description = sanitizeDescription(tool.description);
  if (description) {
    lines.push(`_Server-provided description (untrusted):_ ${description}`, "");
  } else {
    lines.push("_No description provided._", "");
  }

  const params = collectParams(tool);
  lines.push("## Parameters", "");
  if (params.length === 0) {
    lines.push("_No parameters._");
  } else {
    lines.push(
      "| Name | Type | Required | Default | Enum choices |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const param of params) {
      lines.push(
        `| \`${escapeCell(param.name)}\` | ${escapeCell(param.type)} | ` +
          `${param.required ? "yes" : "no"} | ${escapeCell(param.defaultValue)} | ` +
          `${escapeCell(param.enumChoices)} |`,
      );
    }
  }
  lines.push(
    "",
    "## Example",
    "",
    "```sh",
    exampleCommand(binary, serverId, tool, params),
    "```",
    "",
  );

  const outputFields = collectOutputFields(tool.outputSchema);
  if (outputFields.length > 0) {
    lines.push(
      "## Output shape",
      "",
      `Structured output fields (jq hints): ${outputFields.map((field) => `\`.${inlineText(field.name)}\``).join(", ")}.`,
      "",
    );
  }

  return ensureTrailingNewline(lines.join("\n"));
}

function dummyForParamRow(param: ParamRow): string {
  if (param.enumChoices !== "-") {
    const first = param.enumChoices.split(",")[0]!.trim();
    if (first && first !== "…") return first;
  }
  if (param.defaultValue !== "-") return param.defaultValue;
  const n = param.name.toLowerCase();
  const t = param.type.toLowerCase();
  if (t === "boolean") return "true";
  if (t === "integer" || t === "number") return "1";
  if (t.includes("array")) return "example";
  if (t === "object" || t === "any" || t.includes("union")) return `'{"key":"value"}'`;
  if (/url|uri/.test(n)) return "https://example.com";
  if (/path|file|dir/.test(n)) return "/tmp/example";
  if (/_id$|^id$/.test(n)) return "1";
  return "example";
}

function exampleCommand(
  binary: string,
  serverId: string,
  tool: ToolDef,
  params: ParamRow[],
): string {
  const flag = (name: string): string =>
    `--${name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase()}`;
  const parts = params
    .slice(0, 3)
    .map((p) =>
      p.type.toLowerCase() === "boolean"
        ? flag(p.name)
        : `${flag(p.name)} ${dummyForParamRow(p)}`,
    );
  return `${binary} ${serverId} ${tool.name}${parts.length > 0 ? ` ${parts.join(" ")}` : ""}`;
}

/**
 * Parameter rows for a tool, compiled with the same {@link compileToolParams}
 * the CLI uses — so `$ref`/`$defs` targets are inlined, `allOf` branches are
 * merged (required unioned), and `anyOf: [X, null]` (Optional[X]) unwraps to
 * X's concrete schema with requiredness cleared. The type label is still
 * derived from the resolved subschema ({@link ParamDef.schema}) via the
 * existing {@link displayType} rules, which preserves the established labels
 * (a string enum reads `string`, `type: ["string", "null"]` reads
 * `string | null`, a bare enum reads `enum`, leftover unions read `union`)
 * while refs/allOf/Optional now resolve to their concrete types instead of
 * `any`/`union`.
 */
function collectParams(tool: ToolDef): ParamRow[] {
  // compileToolParams assumes a record schema; tolerate a missing/non-record
  // inputSchema at runtime (the old hand-rolled path treated it as empty).
  const normalized: ToolDef = {
    ...tool,
    inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : {},
  };
  return compileToolParams(normalized)
    .map(paramToRow)
    .sort((a, b) => codepointCompare(a.name, b.name));
}

function paramToRow(param: ParamDef): ParamRow {
  return {
    name: param.name,
    type: displayType(param.schema),
    required: param.required,
    defaultValue: formatDefault(param.default),
    enumChoices: formatEnum(param.choices ?? param.schema["enum"]),
  };
}

function collectOutputFields(
  outputSchema: Record<string, unknown> | undefined,
): OutputField[] {
  if (!isRecord(outputSchema) || !isRecord(outputSchema.properties)) return [];
  return Object.keys(outputSchema.properties)
    .sort(codepointCompare)
    .map((name) => ({ name }));
}

function displayType(property: Record<string, unknown>): string {
  const type = property.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) {
    const parts = type.filter((part): part is string => typeof part === "string");
    if (parts.length > 0) return parts.join(" | ");
  }
  if (Array.isArray(property.enum)) return "enum";
  if (property.oneOf !== undefined || property.anyOf !== undefined) return "union";
  return "any";
}

function formatDefault(value: unknown): string {
  if (value === undefined) return "-";
  let rendered: string;
  try {
    rendered = JSON.stringify(value) ?? String(value);
  } catch {
    rendered = String(value);
  }
  return truncate(rendered, DEFAULT_CHARS);
}

function formatEnum(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "-";
  const shown = value.slice(0, ENUM_ITEMS).map((item) => {
    try {
      return typeof item === "string" ? item : (JSON.stringify(item) ?? String(item));
    } catch {
      return String(item);
    }
  });
  let rendered = shown.join(", ");
  if (value.length > ENUM_ITEMS) rendered += ", \u2026";
  return truncate(rendered, ENUM_CHARS);
}

function summarize(tool: ToolDef): string {
  const description = sanitizeDescription(tool.description);
  if (!description) return "-";
  return escapeCell(truncate(description, SUMMARY_CHARS));
}

function allocateReferenceNames(tools: ToolDef[]): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const tool of tools) {
    const base = slugify(tool.name);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    names.set(tool.name, `references/${candidate}.md`);
  }
  return names;
}

function slugify(name: string): string {
  const slug = name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return slug || "tool";
}

/** Display form of an identifier: no backticks or line breaks, non-empty. */
function sanitizeIdentifier(name: string): string {
  return inlineText(name).trim() || "server";
}

function inlineText(text: string): string {
  return text.replace(/`/g, "'").replace(/[\r\n]+/g, " ").trim();
}

function codeList(tools: ToolDef[]): string {
  return tools.map((tool) => `\`${inlineText(tool.name)}\``).join(", ");
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ").trim() || "-";
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}\u2026`;
}

/** YAML double-quoted scalar (JSON strings are valid YAML). */
function yamlString(text: string): string {
  return JSON.stringify(text);
}

function ensureTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
