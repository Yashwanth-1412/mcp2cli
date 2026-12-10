import type { CallResult } from "../core/types.js";

/** Options for {@link formatValue}. */
export interface FormatOptions {
  /** When true, emit 2-space indented JSON; otherwise compact. */
  pretty?: boolean;
}

/** Result of {@link truncateBytes}. */
export interface TruncateResult {
  text: string;
  truncated: boolean;
}

/** Marker appended when {@link truncateBytes} cuts the input. */
export const TRUNCATION_MARKER = "\n…[truncated]";

interface TextBlock {
  type: "text";
  text: string;
}

function isTextBlock(item: unknown): item is TextBlock {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "text" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

/**
 * Reduce a normalized tool-call result to the value the CLI prints:
 * - `structuredContent` wins when present.
 * - A single text block that parses as JSON returns the parsed value.
 * - A single text block that is not JSON returns the raw string.
 * - Anything else returns the content array as-is.
 */
export function unwrapResult(result: CallResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const { content } = result;
  if (content.length === 1 && isTextBlock(content[0])) {
    const text = content[0].text;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // evaluate_script-style results often wrap JSON in a fenced block;
      // unwrap it so --fields/--head/jq work on the parsed value.
      const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
      if (fenced) {
        try {
          return JSON.parse(fenced[1]!) as unknown;
        } catch {
          // Not actually JSON inside the fence; fall through to raw text.
        }
      }
      return text;
    }
  }
  return content;
}

/** Serialize a value as JSON: compact by default, 2-space when `pretty`. */
export function formatValue(value: unknown, opts: FormatOptions = {}): string {
  const json = JSON.stringify(value, null, opts.pretty ? 2 : undefined);
  return json === undefined ? "null" : json;
}

/** One parsed chrome-devtools `list_pages` entry. */
export interface ParsedPage {
  id: number;
  title: string;
  url: string;
  selected: boolean;
}

/**
 * Parse chrome-devtools `list_pages` text output:
 * `2: Beta (https://example.com/beta) [selected]`
 * Returns null when no line matches (caller keeps the raw string).
 */
export function parseListPages(text: string): ParsedPage[] | null {
  const pages: ParsedPage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+):\s*(.*?)\s*\(([^()]*)\)\s*(\[selected\])?\s*$/.exec(line);
    if (!match) continue;
    pages.push({
      id: Number(match[1]),
      title: match[2]!.trim(),
      url: match[3]!,
      selected: match[4] !== undefined,
    });
  }
  return pages.length > 0 ? pages : null;
}

/** One parsed chrome-devtools `list_network_requests` entry (best effort). */
export interface ParsedNetworkRequest {
  reqid?: number;
  method?: string;
  url: string;
  status?: number;
}

/**
 * Best-effort parse of chrome-devtools network-request text lines.
 * Recognizes per-line `reqid=`/leading ids, `[METHOD]` or bare methods,
 * the first http(s) URL token, and `(200)`/`[200]`/trailing status codes.
 * Header/footer lines are skipped; returns null when nothing parses.
 */
export function parseNetworkRequests(text: string): ParsedNetworkRequest[] | null {
  const requests: ParsedNetworkRequest[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("##") || /^showing\b/i.test(line) || /^no requests/i.test(line)) {
      continue;
    }
    const url = /(https?:\/\/[^\s"']+)/.exec(line)?.[1];
    if (!url) continue;
    const entry: ParsedNetworkRequest = { url };
    const reqid = /reqid=(\d+)/i.exec(line)?.[1] ?? /^\s*(\d+)[\s:.-]/.exec(line)?.[1];
    if (reqid !== undefined) entry.reqid = Number(reqid);
    const method =
      /\[(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\]/i.exec(line)?.[1] ??
      /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.exec(line)?.[1];
    if (method !== undefined) entry.method = method.toUpperCase();
    const status =
      /\((\d{3})\)/.exec(line)?.[1] ??
      /\[(\d{3})\]/.exec(line)?.[1] ??
      /\s(\d{3})\s*$/.exec(line)?.[1];
    if (status !== undefined) entry.status = Number(status);
    requests.push(entry);
  }
  return requests.length > 0 ? requests : null;
}

/**
 * Apply the known-shape text parsers for a tool by name. Non-string values
 * and unparseable text pass through unchanged (never throws).
 */
export function parseKnownTextResult(toolName: string, value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (toolName === "list_pages") return parseListPages(value) ?? value;
  if (toolName === "list_network_requests") return parseNetworkRequests(value) ?? value;
  return value;
}

/**
 * Recursively project `value` by dotted paths. Arrays traversed by a
 * non-numeric segment project element-wise: the remaining path applies to
 * each element (elements where nothing matches are dropped), so
 * `threads.title` over `{threads: [{title}, …]}` yields
 * `{threads: [{title}, …]}`. When every segment at an array level is
 * numeric, it indexes a single element instead (`threads.0.title`).
 * Returns `found: false` when no path matches anything.
 */
function projectByPaths(
  value: unknown,
  paths: string[][],
): { found: boolean; value?: unknown } {
  if (paths.some((path) => path.length === 0)) return { found: true, value };

  if (Array.isArray(value)) {
    if (paths.every((path) => /^\d+$/.test(path[0]!))) {
      const byIndex = new Map<number, string[][]>();
      for (const path of paths) {
        const index = Number(path[0]);
        const group = byIndex.get(index);
        if (group) group.push(path.slice(1));
        else byIndex.set(index, [path.slice(1)]);
      }
      const out: unknown[] = [];
      let any = false;
      for (const [index, subPaths] of byIndex) {
        if (index >= value.length) continue;
        const hit = projectByPaths(value[index], subPaths);
        if (hit.found) {
          out[index] = hit.value;
          any = true;
        }
      }
      return any ? { found: true, value: out } : { found: false };
    }
    const out: unknown[] = [];
    for (const item of value) {
      const hit = projectByPaths(item, paths);
      if (hit.found) out.push(hit.value);
    }
    if (out.length > 0) return { found: true, value: out };
    return value.length === 0 ? { found: true, value: out } : { found: false };
  }

  if (typeof value !== "object" || value === null) return { found: false };
  const record = value as Record<string, unknown>;
  const groups = new Map<string, string[][]>();
  for (const path of paths) {
    const head = path[0]!;
    const group = groups.get(head);
    if (group) group.push(path.slice(1));
    else groups.set(head, [path.slice(1)]);
  }
  const out: Record<string, unknown> = {};
  let any = false;
  for (const [key, subPaths] of groups) {
    if (!Object.hasOwn(record, key)) continue;
    const hit = projectByPaths(record[key], subPaths);
    if (hit.found) {
      out[key] = hit.value;
      any = true;
    }
  }
  return any ? { found: true, value: out } : { found: false };
}

function projectValue(value: unknown, fields: string[]): unknown {
  if (typeof value !== "object" || value === null) return value;
  const paths = fields
    .map((field) => field.split(".").filter((part) => part.length > 0))
    .filter((path) => path.length > 0);
  if (paths.length === 0) return {};
  const hit = projectByPaths(value, paths);
  return hit.found ? hit.value : {};
}

/**
 * Project objects (or each element of an array) down to the given dotted
 * field paths (e.g. `["a.b", "id"]`). Nested arrays project element-wise
 * (`threads.title` keeps every element's title); a numeric segment indexes
 * one element (`threads.0.title`). Missing paths are omitted. Primitives
 * pass through untouched.
 */
export function applyFields(value: unknown, fields: string[]): unknown {
  if (fields.length === 0) return value;
  if (Array.isArray(value)) return value.map((item) => projectValue(item, fields));
  return projectValue(value, fields);
}

/**
 * Keep the first `n` elements of an array. Non-arrays (including objects
 * with array values) pass through untouched.
 */
export function applyHead(value: unknown, n: number): unknown {
  if (Array.isArray(value)) return value.slice(0, Math.max(0, n));
  return value;
}

/**
 * Cut `text` to `maxBytes` UTF-8 bytes on a character boundary and append
 * {@link TRUNCATION_MARKER}. Returns the input unchanged when it already
 * fits. `maxBytes` is clamped at 0.
 */
export function truncateBytes(text: string, maxBytes: number): TruncateResult {
  const budget = Math.max(0, Math.floor(maxBytes));
  if (Buffer.byteLength(text, "utf8") <= budget) {
    return { text, truncated: false };
  }
  let bytes = 0;
  let end = 0;
  // Iterating with for..of walks whole code points, so slicing at `end`
  // never splits a surrogate pair, and the byte budget check guarantees we
  // never split a multi-byte UTF-8 sequence either.
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > budget) break;
    bytes += size;
    end += ch.length;
  }
  return { text: text.slice(0, end) + TRUNCATION_MARKER, truncated: true };
}
