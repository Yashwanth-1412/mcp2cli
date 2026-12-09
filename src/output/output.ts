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

function getPath(
  root: unknown,
  path: string[],
): { found: boolean; value?: unknown } {
  let current: unknown = root;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false };
      }
      current = current[index];
    } else if (typeof current === "object" && current !== null) {
      if (!Object.hasOwn(current, segment)) return { found: false };
      current = (current as Record<string, unknown>)[segment];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

function setPath(
  root: Record<string, unknown>,
  path: string[],
  value: unknown,
): void {
  let current: Record<string, unknown> | unknown[] = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i];
    const wantArray = /^\d+$/.test(path[i + 1]);
    if (Array.isArray(current)) {
      const index = Number(segment);
      const next = current[index];
      if (typeof next !== "object" || next === null) {
        const fresh: Record<string, unknown> | unknown[] = wantArray ? [] : {};
        current[index] = fresh;
        current = fresh;
      } else {
        current = next as Record<string, unknown> | unknown[];
      }
    } else {
      const next = current[segment];
      if (typeof next !== "object" || next === null) {
        const fresh: Record<string, unknown> | unknown[] = wantArray ? [] : {};
        current[segment] = fresh;
        current = fresh;
      } else {
        current = next as Record<string, unknown> | unknown[];
      }
    }
  }
  const last = path[path.length - 1];
  if (Array.isArray(current)) {
    current[Number(last)] = value;
  } else {
    current[last] = value;
  }
}

function projectValue(value: unknown, fields: string[]): unknown {
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const path = field.split(".").filter((part) => part.length > 0);
    if (path.length === 0) continue;
    const hit = getPath(value, path);
    if (hit.found) setPath(out, path, hit.value);
  }
  return out;
}

/**
 * Project objects (or each element of an array) down to the given dotted
 * field paths (e.g. `["a.b", "id"]`). Missing paths are omitted. Primitives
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
