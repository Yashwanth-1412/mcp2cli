import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export const SERVER_NAME = "mcp2cli-fixture";
export const SERVER_VERSION = "1.0.0";

export const SET_PRIORITY_INPUT_SCHEMA = {
  type: "object",
  properties: {
    priority: { $ref: "#/$defs/Priority" },
  },
  required: ["priority"],
  additionalProperties: false,
  $defs: {
    Priority: {
      type: "integer",
      enum: [1, 2, 3],
      description: "Task priority level (1=low, 2=medium, 3=high).",
    },
  },
} as const;

const TOOLS = [
  {
    name: "echo_text",
    description: "Echo text back with an uppercase variant.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to echo." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "add_numbers",
    description: "Add two numbers.",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "number" },
        b: { type: "number" },
      },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
  {
    name: "set_priority",
    description: "Set a task priority level.",
    inputSchema: SET_PRIORITY_INPUT_SCHEMA,
  },
  {
    name: "slow_tool",
    description: "Wait for ms milliseconds, then return ok.",
    inputSchema: {
      type: "object",
      properties: {
        ms: { type: "number", description: "Milliseconds to wait." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "failing_tool",
    description: "Always fails with isError=true.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "big_list",
    description: "Return a JSON array of {i} objects.",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "number", description: "Number of items." },
      },
      required: [],
      additionalProperties: false,
    },
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createFixtureServer(): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    switch (name) {
      case "echo_text": {
        const text = args["text"] as string;
        return {
          content: [
            { type: "text", text: JSON.stringify({ text, upper: text.toUpperCase() }) },
          ],
        };
      }
      case "add_numbers": {
        const a = args["a"] as number;
        const b = args["b"] as number;
        const sum = a + b;
        return {
          content: [{ type: "text", text: JSON.stringify({ sum }) }],
          structuredContent: { sum },
        };
      }
      case "set_priority": {
        const priority = args["priority"] as number;
        return {
          content: [{ type: "text", text: JSON.stringify({ priority }) }],
        };
      }
      case "slow_tool": {
        const ms = typeof args["ms"] === "number" ? (args["ms"] as number) : 200;
        await sleep(ms);
        return {
          content: [{ type: "text", text: "ok" }],
        };
      }
      case "failing_tool": {
        return {
          content: [{ type: "text", text: "boom" }],
          isError: true,
        };
      }
      case "big_list": {
        const count = typeof args["count"] === "number" ? (args["count"] as number) : 100;
        const items = Array.from({ length: count }, (_, i) => ({ i }));
        return {
          content: [{ type: "text", text: JSON.stringify(items) }],
        };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });

  return server;
}

async function main(): Promise<void> {
  const server = createFixtureServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const invokedAsMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
