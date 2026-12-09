/**
 * Schema compiler: turn an MCP ToolDef inputSchema (JSON Schema) into a
 * clean CLI parameter model plus a validator.
 *
 * Handles the shapes real-world servers emit (notably FastMCP/Pydantic):
 * enums tucked in $defs and referenced via $ref, Optional[X] as
 * anyOf [X, null], allOf merges, nested objects/arrays.
 *
 * Pure functions only. No logging, no telemetry, no I/O.
 */
import Ajv2020Default from "ajv/dist/2020.js";
import AjvDefault from "ajv";
import type { ToolDef } from "../core/types.js";

/** CLI-facing parameter classification. */
export type ParamType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "enum"
  | "array"
  | "object"
  | "json";

export interface ParamDef {
  /** Original property name as declared in the tool schema. */
  name: string;
  /** CLI flag, e.g. "--project-id". */
  flag: string;
  type: ParamType;
  required: boolean;
  description?: string;
  /** Enum choices preserved as original JSON values (numbers stay numbers). */
  choices?: unknown[];
  default?: unknown;
  /** Element type for `array` params (e.g. "string", "integer"). */
  itemsType?: string;
  /** Resolved (refs inlined, allOf merged, nullability unwrapped) subschema. */
  schema: Record<string, unknown>;
}

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

// ---------------------------------------------------------------------------
// kebab-case
// ---------------------------------------------------------------------------

/** Convert camelCase / snake_case / SCREAMING names to kebab-case. */
export function toKebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase()
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function toFlag(name: string): string {
  return `--${toKebabCase(name)}`;
}

// ---------------------------------------------------------------------------
// resolveRefs
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Decode a local JSON-Pointer ref like "#/$defs/Foo" into path segments. */
function parseLocalPointer(ref: string): string[] | null {
  if (!ref.startsWith("#")) return null;
  const frag = ref.slice(1);
  if (frag === "") return [];
  if (!frag.startsWith("/")) return null;
  return frag
    .slice(1)
    .split("/")
    .map((s) => decodeURIComponent(s.replace(/~1/g, "/").replace(/~0/g, "~")));
}

function lookupPointer(root: unknown, segments: string[]): unknown {
  let cur = root;
  for (const seg of segments) {
    if (Array.isArray(cur)) {
      const i = Number(seg);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined;
      cur = cur[i];
    } else if (isPlainObject(cur)) {
      if (!(seg in cur)) return undefined;
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

/**
 * Deep-inline local refs (`#/$defs/X`, `#/definitions/X`,
 * `#/properties/...`). Returns a new value; the input is not mutated.
 *
 * - Sibling keys next to `$ref` win over the referenced object's keys.
 * - Cyclic refs are left as-is (`$ref` preserved) instead of recursing
 *   forever. Dangling or remote refs are likewise left intact.
 */
export function resolveRefs<T>(schema: T): T {
  // Clone so pointer lookup sees the pristine document and callers keep
  // their input untouched (schemas are plain JSON).
  const root = JSON.parse(JSON.stringify(schema)) as unknown;

  function resolve(node: unknown, seen: string[]): unknown {
    if (Array.isArray(node)) return node.map((v) => resolve(v, seen));
    if (!isPlainObject(node)) return node;

    const ref = node["$ref"];
    if (typeof ref === "string") {
      const segments = parseLocalPointer(ref);
      if (segments === null) {
        // Remote ref — leave intact, but still resolve sibling subtrees.
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node)) {
          out[k] = k === "$ref" ? v : resolve(v, seen);
        }
        return out;
      }
      if (seen.includes(ref)) return node; // cycle: leave as-is
      const target = lookupPointer(root, segments);
      if (target === undefined || !isPlainObject(target)) {
        if (target === undefined) {
          // Dangling ref: keep $ref, resolve the rest.
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(node)) {
            out[k] = k === "$ref" ? v : resolve(v, seen);
          }
          return out;
        }
        // Ref to a non-object (unlikely) — replace with the value.
        return target;
      }
      const resolvedTarget = resolve(target, [...seen, ref]) as Record<string, unknown>;
      const siblings: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === "$ref") continue;
        siblings[k] = resolve(v, seen);
      }
      if (!isPlainObject(resolvedTarget)) return { ...siblings };
      return { ...resolvedTarget, ...siblings };
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = resolve(v, seen);
    return out;
  }

  return resolve(root, []) as T;
}

// ---------------------------------------------------------------------------
// mergeAllOf
// ---------------------------------------------------------------------------

/**
 * Fold `allOf` branches into the schema: `properties` merge (later
 * branches win), `required` unions, other keys default to the schema's own
 * values ("own keys win"). Returns a new object without `allOf`.
 */
export function mergeAllOf(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(schema["allOf"])) return { ...schema };
  const branches = schema["allOf"] as unknown[];
  const { allOf: _dropped, ...own } = schema;
  void _dropped;

  const mergedProps: Record<string, unknown> = isPlainObject(own["properties"])
    ? { ...(own["properties"] as Record<string, unknown>) }
    : {};
  const mergedRequired: unknown[] = Array.isArray(own["required"])
    ? [...(own["required"] as unknown[])]
    : [];
  const result: Record<string, unknown> = { ...own };
  let hasProps = isPlainObject(own["properties"]);
  let hasRequired = Array.isArray(own["required"]);

  for (const raw of branches) {
    if (!isPlainObject(raw)) continue; // boolean schemas: nothing to merge
    const branch = mergeAllOf(raw);
    for (const [k, v] of Object.entries(branch)) {
      if (k === "properties" && isPlainObject(v)) {
        Object.assign(mergedProps, v);
        hasProps = true;
      } else if (k === "required" && Array.isArray(v)) {
        for (const r of v) if (!mergedRequired.includes(r)) mergedRequired.push(r);
        hasRequired = true;
      } else if (!(k in result)) {
        result[k] = v;
      } else if (
        isPlainObject(result[k]) &&
        isPlainObject(v) &&
        k !== "properties"
      ) {
        result[k] = { ...(v as Record<string, unknown>), ...(result[k] as Record<string, unknown>) };
      }
    }
  }

  if (hasProps) result["properties"] = mergedProps;
  if (hasRequired) result["required"] = mergedRequired;
  return result;
}

// ---------------------------------------------------------------------------
// compileToolParams
// ---------------------------------------------------------------------------

function isNullBranch(b: unknown): boolean {
  if (!isPlainObject(b)) return false;
  if (b["type"] === "null") return true;
  if (Array.isArray(b["enum"]) && (b["enum"] as unknown[]).length === 1) {
    return (b["enum"] as unknown[])[0] === null;
  }
  return false;
}

/** Unwrap Optional[X] (`anyOf`/`oneOf` of [X, null]) → { schema, nullable }. */
function unwrapNullable(s: Record<string, unknown>): {
  schema: Record<string, unknown>;
  nullable: boolean;
} {
  for (const key of ["anyOf", "oneOf"] as const) {
    const v = s[key];
    if (!Array.isArray(v) || v.length !== 2) continue;
    const [a, b] = v as unknown[];
    const nonNull = isNullBranch(a) ? b : isNullBranch(b) ? a : undefined;
    if (nonNull === undefined || !isPlainObject(nonNull)) continue;
    const { [key]: _drop, ...siblings } = s;
    void _drop;
    const inner = mergeAllOf(nonNull);
    return { schema: { ...inner, ...siblings }, nullable: true };
  }
  return { schema: s, nullable: false };
}

function classify(s: Record<string, unknown>): {
  type: ParamType;
  choices?: unknown[];
  itemsType?: string;
} {
  if (Array.isArray(s["enum"])) {
    return { type: "enum", choices: [...(s["enum"] as unknown[])] };
  }
  const t = s["type"];
  switch (t) {
    case "boolean":
      return { type: "boolean" };
    case "string":
      return { type: "string" };
    case "number":
      return { type: "number" };
    case "integer":
      return { type: "integer" };
    case "array": {
      const items = s["items"];
      const itemsType =
        isPlainObject(items) && typeof items["type"] === "string"
          ? (items["type"] as string)
          : "string";
      return { type: "array", itemsType };
    }
    case "object":
      return { type: "json" };
    default: {
      // Leftover unions / typeless complex shapes travel as JSON blobs.
      if (
        isPlainObject(s["properties"]) ||
        s["anyOf"] !== undefined ||
        s["oneOf"] !== undefined ||
        s["allOf"] !== undefined ||
        s["items"] !== undefined
      ) {
        return { type: "json" };
      }
      return { type: "string" };
    }
  }
}

/**
 * Compile a tool's inputSchema into CLI parameters. Property `name`
 * preserves the original key; `flag` is its kebab-case form.
 */
export function compileToolParams(tool: ToolDef): ParamDef[] {
  const resolved = mergeAllOf(
    resolveRefs(tool.inputSchema) as Record<string, unknown>,
  );
  const props = resolved["properties"];
  if (!isPlainObject(props)) return [];
  const requiredList = Array.isArray(resolved["required"])
    ? (resolved["required"] as unknown[]).filter(
        (r): r is string => typeof r === "string",
      )
    : [];

  return Object.entries(props).map(([name, raw]) => {
    const base = isPlainObject(raw) ? mergeAllOf(raw) : {};
    const { schema: unwrapped, nullable } = unwrapNullable(base);
    const { type, choices, itemsType } = classify(unwrapped);
    const param: ParamDef = {
      name,
      flag: toFlag(name),
      type,
      required: !nullable && requiredList.includes(name),
      schema: unwrapped,
    };
    if (typeof unwrapped["description"] === "string") {
      param.description = unwrapped["description"] as string;
    }
    if ("default" in unwrapped) param.default = unwrapped["default"];
    if (choices !== undefined) param.choices = choices;
    if (itemsType !== undefined) param.itemsType = itemsType;
    return param;
  });
}

// ---------------------------------------------------------------------------
// validateArgs
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// validateArgs
// ---------------------------------------------------------------------------

interface AjvErrorLike {
  keyword: string;
  instancePath: string;
  message?: string;
  params: Record<string, unknown>;
}

type ValidateFn = ((d: unknown) => boolean) & {
  errors?: AjvErrorLike[] | null;
};

interface AjvInstance {
  compile(s: unknown): ValidateFn;
}

/**
 * Validate `args` against the tool's (ref-resolved) inputSchema.
 * Human-readable errors always name the offending property.
 *
 * Uses the JSON Schema 2020-12 dialect (modern Pydantic-style schemas use
 * `$defs`, `prefixItems`, etc.), falling back to Ajv's default dialect if
 * a schema declares otherwise. Formats are off (no ajv-formats dependency).
 */
export function validateArgs(
  tool: ToolDef,
  args: Record<string, unknown>,
): ValidationResult {
  const resolved = resolveRefs(tool.inputSchema);
  // Prefer the 2020-12 dialect; fall back to the default Ajv dialect
  // (e.g. when $schema pins an older draft Ajv2020 rejects).
  const candidates: Array<new (o?: object) => AjvInstance> = [];
  if (typeof Ajv2020Default === "function") {
    candidates.push(Ajv2020Default as unknown as new (o?: object) => AjvInstance);
  }
  candidates.push(AjvDefault as unknown as new (o?: object) => AjvInstance);
  let validate: ValidateFn | null = null;
  let lastError: unknown = null;
  for (const AjvClass of candidates) {
    try {
      const ajv: AjvInstance = new AjvClass({
        strict: false,
        allErrors: true,
        validateFormats: false,
      });
      validate = ajv.compile(resolved);
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!validate) {
    return {
      ok: false,
      errors: [`invalid tool schema: ${(lastError as Error)?.message ?? lastError}`],
    };
  }
  const valid = validate(args);
  if (valid) return { ok: true };
  const errors = (validate.errors ?? []).map((e) => {
    if (e.keyword === "required") {
      return `property "${String(e.params["missingProperty"])}" is required`;
    }
    const path = e.instancePath
      ? e.instancePath
          .split("/")
          .slice(1)
          .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))
          .join(".")
      : "";
    const who = path ? `property "${path}"` : "arguments";
    if (e.keyword === "additionalProperties") {
      return `${who}: unexpected property "${String(e.params["additionalProperty"])}"`;
    }
    if (e.keyword === "enum") {
      return `${who} ${e.message ?? "has an invalid value"}`;
    }
    return `${who} ${e.message ?? "is invalid"}`;
  });
  return { ok: false, errors: errors.length > 0 ? errors : ["arguments are invalid"] };
}

// ---------------------------------------------------------------------------
// coerceFlagValue
// ---------------------------------------------------------------------------

function last(raw: string | string[]): string {
  return Array.isArray(raw) ? (raw[raw.length - 1] ?? "") : raw;
}

function coerceScalar(text: string, kind: string, paramName: string): unknown {
  if (kind === "number") {
    const n = Number(text);
    if (text.trim() === "" || Number.isNaN(n)) {
      throw new Error(`flag ${toFlag(paramName)}: expected a number, got ${JSON.stringify(text)}`);
    }
    return n;
  }
  if (kind === "integer" || kind === "boolean-int-guard") {
    const n = Number(text);
    if (text.trim() === "" || !Number.isInteger(n)) {
      throw new Error(`flag ${toFlag(paramName)}: expected an integer, got ${JSON.stringify(text)}`);
    }
    return n;
  }
  if (kind === "boolean") {
    const t = text.trim().toLowerCase();
    if (t === "true" || t === "1" || t === "yes" || t === "") return true;
    if (t === "false" || t === "0" || t === "no") return false;
    throw new Error(`flag ${toFlag(paramName)}: expected a boolean, got ${JSON.stringify(text)}`);
  }
  return text;
}

/**
 * Convert CLI string value(s) to the typed value for `param`.
 * - number/integer parse (throw on invalid)
 * - enum matches against `choices` by stringified value, returning the
 *   ORIGINAL typed choice (e.g. int 2, not "2"); throw on no match
 * - boolean parsing is available but callers typically handle boolean
 *   flags via presence/absence
 * - array collects repeated values (coerced per itemsType)
 * - object/json values are JSON.parsed (throw on invalid)
 */
export function coerceFlagValue(param: ParamDef, raw: string | string[]): unknown {
  switch (param.type) {
    case "boolean":
      return coerceScalar(last(raw), "boolean", param.name);
    case "number":
      return coerceScalar(last(raw), "number", param.name);
    case "integer":
      return coerceScalar(last(raw), "integer", param.name);
    case "enum": {
      const text = last(raw);
      const match = (param.choices ?? []).find((c) => String(c) === text);
      if (match === undefined) {
        const want =
          (param.choices ?? []).map((c) => JSON.stringify(c)).join(", ") || "nothing";
        throw new Error(
          `flag ${param.flag}: invalid value ${JSON.stringify(text)}, expected one of: ${want}`,
        );
      }
      return match;
    }
    case "array": {
      const list = Array.isArray(raw) ? raw : [raw];
      const kind = param.itemsType ?? "string";
      if (kind === "number" || kind === "integer" || kind === "boolean") {
        return list.map((v) => coerceScalar(v, kind, param.name));
      }
      const itemChoices = isPlainObject(param.schema["items"])
        ? ((param.schema["items"] as Record<string, unknown>)["enum"] as unknown[] | undefined)
        : undefined;
      if (Array.isArray(itemChoices)) {
        return list.map((v) => {
          const m = itemChoices.find((c) => String(c) === v);
          if (m === undefined) {
            throw new Error(
              `flag ${param.flag}: invalid value ${JSON.stringify(v)}, expected one of: ${itemChoices.map((c) => JSON.stringify(c)).join(", ")}`,
            );
          }
          return m;
        });
      }
      if (kind === "object") {
        return list.map((v) => {
          try {
            return JSON.parse(v) as unknown;
          } catch {
            throw new Error(`flag ${param.flag}: expected JSON, got ${JSON.stringify(v)}`);
          }
        });
      }
      return [...list];
    }
    case "object":
    case "json": {
      const text = last(raw);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error(`flag ${param.flag}: expected JSON, got ${JSON.stringify(text)}`);
      }
    }
    default:
      return last(raw);
  }
}
