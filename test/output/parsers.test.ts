import { describe, expect, it } from "vitest";
import {
  parseKnownTextResult,
  parseListPages,
  parseNetworkRequests,
  unwrapResult,
} from "../../src/output/output.js";
import type { CallResult } from "../../src/core/types.js";

function callResult(content: unknown[]): CallResult {
  return { content, isError: false };
}

describe("unwrapResult fenced JSON", () => {
  it("parses a fenced json block", () => {
    const result = callResult([
      { type: "text", text: "```json\n{\"title\":\"Fixture\",\"items\":[1,2,3]}\n```" },
    ]);
    expect(unwrapResult(result)).toEqual({ title: "Fixture", items: [1, 2, 3] });
  });

  it("keeps raw text when the fence is not JSON", () => {
    const text = "```json\nnot json\n```";
    expect(unwrapResult(callResult([{ type: "text", text }]))).toBe(text);
  });
});

describe("parseListPages", () => {
  it("parses page lines with selected marker", () => {
    const text =
      "1: Alpha (https://example.com/alpha)\n2: Beta (https://example.com/beta) [selected]\n3: Gamma (https://example.com/gamma)";
    expect(parseListPages(text)).toEqual([
      { id: 1, title: "Alpha", url: "https://example.com/alpha", selected: false },
      { id: 2, title: "Beta", url: "https://example.com/beta", selected: true },
      { id: 3, title: "Gamma", url: "https://example.com/gamma", selected: false },
    ]);
  });

  it("returns null for non-listing text", () => {
    expect(parseListPages("hello world")).toBeNull();
  });
});

describe("parseNetworkRequests", () => {
  it("parses reqid/method/url/status shapes and skips headers", () => {
    const text = [
      "## Network requests",
      "Showing 1-3 of 3 (Page 1 of 1)",
      "reqid=42 GET https://example.com/api (200)",
      "[POST] https://example.com/submit [201]",
      "7 https://example.com/plain 404",
    ].join("\n");
    const parsed = parseNetworkRequests(text);
    expect(parsed).toHaveLength(3);
    expect(parsed![0]).toEqual({
      reqid: 42,
      method: "GET",
      url: "https://example.com/api",
      status: 200,
    });
    expect(parsed![1]).toMatchObject({ method: "POST", url: "https://example.com/submit", status: 201 });
    expect(parsed![2]).toMatchObject({ reqid: 7, url: "https://example.com/plain", status: 404 });
  });

  it("returns null for empty-history text", () => {
    expect(parseNetworkRequests("## Network requests\nNo requests found.")).toBeNull();
  });
});

describe("parseKnownTextResult", () => {
  it("passes non-strings and unknown tools through unchanged", () => {
    const obj = { a: 1 };
    expect(parseKnownTextResult("list_pages", obj)).toBe(obj);
    expect(parseKnownTextResult("echo_text", "plain")).toBe("plain");
    expect(parseKnownTextResult("list_pages", "nope")).toBe("nope");
  });
});
