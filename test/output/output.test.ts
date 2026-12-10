import { describe, expect, it } from "vitest";
import {
  TRUNCATION_MARKER,
  applyFields,
  applyHead,
  formatValue,
  truncateBytes,
  unwrapResult,
} from "../../src/output/output.js";
import type { CallResult } from "../../src/core/types.js";

function callResult(content: unknown[], extra?: Partial<CallResult>): CallResult {
  return { content, isError: false, ...extra };
}

describe("unwrapResult", () => {
  it("prefers structuredContent when present", () => {
    const structured = { answer: 42 };
    const result = callResult([{ type: "text", text: "ignored" }], {
      structuredContent: structured,
    });
    expect(unwrapResult(result)).toEqual({ answer: 42 });
  });

  it("parses a single JSON text block", () => {
    const result = callResult([{ type: "text", text: '{"a":1,"b":[2,3]}' }]);
    expect(unwrapResult(result)).toEqual({ a: 1, b: [2, 3] });
  });

  it("returns a single non-JSON text block as the raw string", () => {
    const result = callResult([{ type: "text", text: "just some prose" }]);
    expect(unwrapResult(result)).toBe("just some prose");
  });

  it("returns the content array when there are multiple blocks", () => {
    const content = [
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ];
    expect(unwrapResult(callResult(content))).toEqual(content);
  });

  it("returns the content array for a single non-text block", () => {
    const content = [
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ];
    expect(unwrapResult(callResult(content))).toEqual(content);
  });

  it("returns the empty content array as-is", () => {
    expect(unwrapResult(callResult([]))).toEqual([]);
  });
});

describe("formatValue", () => {
  it("emits compact JSON by default", () => {
    expect(formatValue({ a: 1, b: [2, 3] })).toBe('{"a":1,"b":[2,3]}');
  });

  it("emits 2-space indented JSON when pretty", () => {
    expect(formatValue({ a: 1 }, { pretty: true })).toBe('{\n  "a": 1\n}');
  });

  it("serializes primitives and null", () => {
    expect(formatValue("hi")).toBe('"hi"');
    expect(formatValue(null)).toBe("null");
    expect(formatValue(7)).toBe("7");
  });
});

describe("applyFields", () => {
  const value = {
    a: { b: 1, c: 2 },
    name: "x",
    nested: { deep: { leaf: true } },
  };

  it("projects top-level and dotted paths", () => {
    expect(applyFields(value, ["name", "a.b", "nested.deep.leaf"])).toEqual({
      name: "x",
      a: { b: 1 },
      nested: { deep: { leaf: true } },
    });
  });

  it("omits missing paths", () => {
    expect(applyFields(value, ["nope", "a.also-nope"])).toEqual({});
  });

  it("projects each element of an array", () => {
    const rows = [
      { id: 1, secret: "s1" },
      { id: 2, secret: "s2" },
    ];
    expect(applyFields(rows, ["id"])).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("projects nested arrays element-wise (threads.title)", () => {
    const data = {
      total: 2,
      threads: [
        { title: "A", status: "open", secret: 1 },
        { title: "B", status: "closed", secret: 2 },
      ],
    };
    expect(applyFields(data, ["threads.title", "threads.status"])).toEqual({
      threads: [
        { title: "A", status: "open" },
        { title: "B", status: "closed" },
      ],
    });
    expect(applyFields(data, ["total", "threads.title"])).toEqual({
      total: 2,
      threads: [{ title: "A" }, { title: "B" }],
    });
  });

  it("still indexes a single array element numerically", () => {
    const data = { threads: [{ title: "A" }, { title: "B" }] };
    expect(applyFields(data, ["threads.0.title"])).toEqual({
      threads: [{ title: "A" }],
    });
    expect(applyFields(data, ["threads.0.title", "threads.1.title"])).toEqual({
      threads: [{ title: "A" }, { title: "B" }],
    });
  });

  it("drops array elements with no match and keeps empty arrays", () => {
    const data = {
      threads: [{ title: "A" }, { status: "open" }],
      empty: [] as unknown[],
    };
    expect(applyFields(data, ["threads.title", "empty.title"])).toEqual({
      threads: [{ title: "A" }],
      empty: [],
    });
  });

  it("projects arrays nested inside array elements", () => {
    const data = {
      groups: [
        { items: [{ name: "x", secret: 1 }, { name: "y", secret: 2 }] },
        { items: [{ name: "z", secret: 3 }] },
      ],
    };
    expect(applyFields(data, ["groups.items.name"])).toEqual({
      groups: [{ items: [{ name: "x" }, { name: "y" }] }, { items: [{ name: "z" }] }],
    });
  });

  it("keeps a whole array field when the path ends at it", () => {
    const data = { threads: [{ title: "A" }], total: 1 };
    expect(applyFields(data, ["threads"])).toEqual({ threads: [{ title: "A" }] });
  });

  it("returns the value untouched when no fields are given", () => {
    expect(applyFields(value, [])).toBe(value);
  });

  it("passes primitives through", () => {
    expect(applyFields("str", ["a"])).toBe("str");
    expect(applyFields(5, ["a"])).toBe(5);
  });
});

describe("applyHead", () => {
  it("slices arrays to n", () => {
    expect(applyHead([1, 2, 3, 4], 2)).toEqual([1, 2]);
  });

  it("returns short arrays unchanged", () => {
    expect(applyHead([1], 10)).toEqual([1]);
  });

  it("passes non-arrays through untouched", () => {
    const obj = { items: [1, 2, 3] };
    expect(applyHead(obj, 1)).toBe(obj);
    expect(applyHead("text", 1)).toBe("text");
  });
});

describe("truncateBytes", () => {
  it("returns short text unchanged", () => {
    expect(truncateBytes("hello", 100)).toEqual({
      text: "hello",
      truncated: false,
    });
  });

  it("cuts ASCII on the byte boundary and appends the marker", () => {
    const out = truncateBytes("hello world", 5);
    expect(out.truncated).toBe(true);
    expect(out.text).toBe(`hello${TRUNCATION_MARKER}`);
  });

  it("never splits a multi-byte character", () => {
    // "é" is 2 bytes, "日" is 3 bytes in UTF-8.
    const text = "aé日b";
    const out = truncateBytes(text, 4);
    expect(out.truncated).toBe(true);
    // Budget 4 allows "a"(1) + "é"(2) = 3 bytes; "日" would exceed it.
    expect(out.text).toBe(`aé${TRUNCATION_MARKER}`);
    const bodyBytes = Buffer.byteLength(
      out.text.slice(0, out.text.length - TRUNCATION_MARKER.length),
      "utf8",
    );
    expect(bodyBytes).toBeLessThanOrEqual(4);
    // The kept prefix must decode cleanly (no replacement chars introduced).
    expect(out.text).not.toContain("�");
  });

  it("handles emoji (surrogate pairs) without splitting them", () => {
    const text = "ab😀cd";
    const out = truncateBytes(text, 6);
    expect(out.truncated).toBe(true);
    // "ab"(2) + "😀"(4) = 6 bytes exactly.
    expect(out.text).toBe(`ab😀${TRUNCATION_MARKER}`);
  });

  it("fits text that is exactly the budget", () => {
    expect(truncateBytes("abc", 3)).toEqual({ text: "abc", truncated: false });
  });
});
