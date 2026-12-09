import { describe, expect, it } from "vitest";
import {
  coerceFlagValue,
  compileToolParams,
  mergeAllOf,
  resolveRefs,
  toKebabCase,
  validateArgs,
  type ParamDef,
} from "../../src/schema/schema.js";
import type { ToolDef } from "../../src/core/types.js";

function tool(schema: Record<string, unknown>): ToolDef {
  return { name: "do-thing", inputSchema: schema };
}

describe("resolveRefs", () => {
  it("inlines $defs refs", () => {
    const out = resolveRefs({
      type: "object",
      properties: { level: { $ref: "#/$defs/IntEnum" } },
      $defs: { IntEnum: { type: "integer", enum: [1, 2, 3] } },
    }) as Record<string, Record<string, unknown>>;
    const props = out["properties"] as Record<string, Record<string, unknown>>;
    expect(props["level"]).toMatchObject({ type: "integer", enum: [1, 2, 3] });
    expect(props["level"]).not.toHaveProperty("$ref");
  });

  it("inlines #/definitions refs and nested property pointers", () => {
    const out = resolveRefs({
      definitions: { Name: { type: "string", minLength: 1 } },
      properties: {
        a: { $ref: "#/definitions/Name" },
        b: { $ref: "#/properties/a" },
      },
    }) as Record<string, Record<string, unknown>>;
    const props = out["properties"] as Record<string, Record<string, unknown>>;
    expect(props["a"]).toMatchObject({ type: "string" });
    expect(props["b"]).toMatchObject({ type: "string" });
  });

  it("sibling keys win over referenced ones", () => {
    const out = resolveRefs({
      properties: {
        x: { $ref: "#/$defs/Thing", description: "outer wins" },
      },
      $defs: { Thing: { type: "string", description: "inner" } },
    }) as Record<string, Record<string, unknown>>;
    const props = out["properties"] as Record<string, Record<string, unknown>>;
    expect(props["x"]["description"]).toBe("outer wins");
    expect(props["x"]["type"]).toBe("string");
  });

  it("leaves dangling refs intact", () => {
    const out = resolveRefs({
      properties: { x: { $ref: "#/$defs/Missing" } },
    }) as Record<string, Record<string, unknown>>;
    const props = out["properties"] as Record<string, Record<string, unknown>>;
    expect(props["x"]["$ref"]).toBe("#/$defs/Missing");
  });

  it("leaves remote refs intact", () => {
    const out = resolveRefs({
      properties: { x: { $ref: "https://example.com/schema.json#/Thing" } },
    }) as Record<string, Record<string, unknown>>;
    const props = out["properties"] as Record<string, Record<string, unknown>>;
    expect(props["x"]["$ref"]).toBe("https://example.com/schema.json#/Thing");
  });

  it("does not hang on cyclic refs and preserves them", () => {
    const out = resolveRefs({
      properties: { root: { $ref: "#/$defs/Node" } },
      $defs: {
        Node: {
          type: "object",
          properties: { child: { $ref: "#/$defs/Node" } },
        },
      },
    }) as Record<string, Record<string, unknown>>;
    const root = out["properties"]["root"] as Record<string, unknown>;
    const child = (root["properties"] as Record<string, Record<string, unknown>>)["child"];
    expect(child["$ref"]).toBe("#/$defs/Node");
  });

  it("does not mutate its input", () => {
    const input = { properties: { x: { $ref: "#/$defs/T" } }, $defs: { T: { type: "string" } } };
    resolveRefs(input);
    expect(input.properties.x).toEqual({ $ref: "#/$defs/T" });
  });
});

describe("mergeAllOf", () => {
  it("merges properties and unions required", () => {
    const out = mergeAllOf({
      type: "object",
      allOf: [
        { properties: { a: { type: "string" } }, required: ["a"] },
        { properties: { b: { type: "number" } }, required: ["b"] },
      ],
    });
    expect(out).not.toHaveProperty("allOf");
    expect(out["properties"]).toMatchObject({ a: { type: "string" }, b: { type: "number" } });
    expect(out["required"]).toEqual(["a", "b"]);
  });

  it("keeps own keys over branch keys", () => {
    const out = mergeAllOf({
      type: "object",
      description: "mine",
      allOf: [{ description: "theirs", title: "T" }],
    });
    expect(out["description"]).toBe("mine");
    expect(out["title"]).toBe("T");
  });

  it("is a no-op without allOf", () => {
    expect(mergeAllOf({ type: "string" })).toEqual({ type: "string" });
  });
});

describe("compileToolParams", () => {
  const intEnumTool = tool({
    type: "object",
    properties: {
      level: { $ref: "#/$defs/IntEnum" },
      projectId: { type: "string" },
    },
    required: ["level"],
    $defs: { IntEnum: { type: "integer", enum: [1, 2, 3] } },
  });

  it("resolves $defs IntEnum ref params with typed choices", () => {
    const params = compileToolParams(intEnumTool);
    const level = params.find((p) => p.name === "level");
    expect(level).toMatchObject({
      name: "level",
      flag: "--level",
      type: "enum",
      required: true,
      choices: [1, 2, 3],
    });
  });

  it("coerces '2' to number 2 for integer enums", () => {
    const params = compileToolParams(intEnumTool);
    const level = params.find((p) => p.name === "level")!;
    const v = coerceFlagValue(level, "2");
    expect(v).toBe(2);
    expect(typeof v).toBe("number");
  });

  it("handles string enums via $ref", () => {
    const params = compileToolParams(
      tool({
        type: "object",
        properties: { color: { $ref: "#/$defs/Color" } },
        $defs: { Color: { type: "string", enum: ["red", "green"] } },
      }),
    );
    expect(params[0]).toMatchObject({ type: "enum", choices: ["red", "green"] });
    expect(coerceFlagValue(params[0], "green")).toBe("green");
  });

  it("unwraps Optional[Enum] anyOf-null to an optional enum", () => {
    const params = compileToolParams(
      tool({
        type: "object",
        properties: {
          mode: {
            description: "outer",
            anyOf: [{ $ref: "#/$defs/Mode" }, { type: "null" }],
          },
        },
        required: ["mode"],
        $defs: { Mode: { type: "string", enum: ["a", "b"] } },
      }),
    );
    expect(params[0]).toMatchObject({
      type: "enum",
      required: false,
      choices: ["a", "b"],
      description: "outer",
    });
  });

  it("maps nested object params to json", () => {
    const params = compileToolParams(
      tool({
        type: "object",
        properties: {
          filter: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      }),
    );
    expect(params[0].type).toBe("json");
    expect(coerceFlagValue(params[0], '{"path":"x"}')).toEqual({ path: "x" });
  });

  it("merges top-level allOf into the param list with required union", () => {
    const params = compileToolParams(
      tool({
        type: "object",
        allOf: [
          { properties: { a: { type: "string" } }, required: ["a"] },
          { properties: { b: { type: "number" } }, required: ["b"] },
        ],
      }),
    );
    expect(params.map((p) => p.name).sort()).toEqual(["a", "b"]);
    expect(params.every((p) => p.required)).toBe(true);
  });

  it("preserves original names and kebab-cases flags", () => {
    const params = compileToolParams(
      tool({
        type: "object",
        properties: {
          projectId: { type: "string" },
          api_key: { type: "string" },
        },
      }),
    );
    expect(params[0]).toMatchObject({ name: "projectId", flag: "--project-id" });
    expect(params[1]).toMatchObject({ name: "api_key", flag: "--api-key" });
  });

  it("classifies arrays with itemsType and booleans", () => {
    const params = compileToolParams(
      tool({
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          count: { type: "array", items: { type: "integer" } },
          verbose: { type: "boolean" },
        },
      }),
    );
    expect(params[0]).toMatchObject({ type: "array", itemsType: "string" });
    expect(params[1]).toMatchObject({ type: "array", itemsType: "integer" });
    expect(params[2].type).toBe("boolean");
    expect(coerceFlagValue(params[1], ["1", "2"])).toEqual([1, 2]);
  });

  it("returns [] when there are no properties", () => {
    expect(compileToolParams(tool({ type: "object" }))).toEqual([]);
  });
});

describe("toKebabCase", () => {
  it("converts camelCase, snake_case and acronyms", () => {
    expect(toKebabCase("projectId")).toBe("project-id");
    expect(toKebabCase("project_id")).toBe("project-id");
    expect(toKebabCase("APIKey")).toBe("api-key");
    expect(toKebabCase("myURLValue")).toBe("my-url-value");
    expect(toKebabCase("already-kebab")).toBe("already-kebab");
    expect(toKebabCase("verbose")).toBe("verbose");
  });
});

describe("validateArgs", () => {
  const t = tool({
    type: "object",
    properties: {
      count: { type: "integer" },
      name: { type: "string" },
    },
    required: ["count", "name"],
  });

  it("accepts valid args", () => {
    expect(validateArgs(t, { count: 2, name: "x" })).toEqual({ ok: true });
  });

  it("flags missing required properties by name", () => {
    const r = validateArgs(t, {});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.includes('"count"'))).toBe(true);
      expect(r.errors.some((e) => e.includes('"name"'))).toBe(true);
    }
  });

  it("flags wrong types naming the property", () => {
    const r = validateArgs(t, { count: "two", name: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.includes('"count"'))).toBe(true);
    }
  });

  it("validates resolved $ref enums", () => {
    const et = tool({
      type: "object",
      properties: { level: { $ref: "#/$defs/IntEnum" } },
      $defs: { IntEnum: { type: "integer", enum: [1, 2, 3] } },
    });
    expect(validateArgs(et, { level: 2 })).toEqual({ ok: true });
    const bad = validateArgs(et, { level: 9 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.some((e) => e.includes('"level"'))).toBe(true);
  });
});

describe("coerceFlagValue", () => {
  const param = (over: Partial<ParamDef> & { name: string }): ParamDef => ({
    flag: `--${over.name}`,
    type: "string",
    required: false,
    schema: {},
    ...over,
  });

  it("parses numbers and integers, throwing on garbage", () => {
    expect(coerceFlagValue(param({ name: "n", type: "number" }), "2.5")).toBe(2.5);
    expect(coerceFlagValue(param({ name: "n", type: "integer" }), "2")).toBe(2);
    expect(() => coerceFlagValue(param({ name: "n", type: "integer" }), "2.5")).toThrow(/integer/);
    expect(() => coerceFlagValue(param({ name: "n", type: "number" }), "abc")).toThrow(/number/);
  });

  it("rejects unknown enum values", () => {
    const p = param({ name: "level", type: "enum", choices: [1, 2, 3] });
    expect(() => coerceFlagValue(p, "9")).toThrow(/--level/);
  });

  it("parses booleans", () => {
    const p = param({ name: "v", type: "boolean" });
    expect(coerceFlagValue(p, "true")).toBe(true);
    expect(coerceFlagValue(p, "false")).toBe(false);
  });

  it("collects arrays and throws on bad JSON", () => {
    const p = param({ name: "f", type: "json", schema: { type: "object" } });
    expect(() => coerceFlagValue(p, "{oops")).toThrow(/JSON/);
    const arr = param({ name: "t", type: "array", itemsType: "string" });
    expect(coerceFlagValue(arr, ["a", "b"])).toEqual(["a", "b"]);
    expect(coerceFlagValue(arr, "a")).toEqual(["a"]);
  });
});
