import { describe, expect, it } from "vitest";
import { renderSkill } from "../../src/skills/skill.js";
import type { ServerDef, ToolDef } from "../../src/core/types.js";

const server: ServerDef = {
  id: "chrome-devtools",
  name: "Chrome DevTools",
  transport: { kind: "stdio", command: "npx", args: [], env: {} },
  enabled: true,
  sourceRefs: [],
  fingerprint: "sha256:test",
};

const tools: ToolDef[] = [
  {
    name: "list_pages",
    description: "List pages.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "select_page",
    description: "Select a page.",
    inputSchema: {
      type: "object",
      properties: { pageId: { type: "integer", description: "Page ID" } },
      required: ["pageId"],
    },
  },
  {
    name: "list_network_requests",
    description: "List network requests.",
    inputSchema: {
      type: "object",
      properties: { pageId: { type: "integer" } },
      required: ["pageId"],
    },
  },
  {
    name: "evaluate_script",
    description: "Evaluate JS.",
    inputSchema: {
      type: "object",
      properties: { expression: { type: "string" } },
      required: ["expression"],
    },
  },
  {
    name: "take_snapshot",
    description: "Take an a11y snapshot.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_info",
    description: "Get info.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
    outputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
];

describe("generated skill recipes", () => {
  const rendered = renderSkill(server, tools);
  const allReferences = [...rendered.references.values()].join("\n");

  it("includes tested selected-page recipes instead of generic placeholders", () => {
    expect(rendered.index).toContain("select(.selected)");
    expect(rendered.index).toContain("mcp2cli defaults chrome-devtools pageId=selected");
    expect(rendered.index).not.toContain("chrome-devtools defaults chrome-devtools");
    expect(rendered.index).toContain("page_id = next(");
    expect(rendered.index).not.toContain(".items[].id");
  });

  it("documents network, evaluate_script and snapshot recipes", () => {
    expect(rendered.index).toContain("list_network_requests --page-id selected --format json");
    expect(rendered.index).toContain("evaluate_script");
    expect(rendered.index).toContain("auto-parsed");
    expect(rendered.index).toContain("grep -oE");
  });

  it("uses the first real output field for the jq hint", () => {
    expect(rendered.index).toContain("get_info ... | jq '.title'");
  });

  it("reference pages carry concrete examples, not <value> placeholders", () => {
    expect(allReferences).toContain("## Example");
    expect(allReferences).toContain("--page-id 1");
    expect(allReferences).toContain("--url https://example.com");
    expect(allReferences).not.toContain("<value>");
  });
});
