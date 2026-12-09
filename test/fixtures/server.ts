import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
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
  {
    name: "plain_text",
    description: "Return plain (non-JSON) text.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Text to return verbatim." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "list_pages",
    description: "List fixture pages (page 2 is selected).",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "needs_page",
    description: "Echo the pageId argument.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "integer", description: "Page ID." },
      },
      required: ["pageId"],
      additionalProperties: false,
    },
  },
  {
    name: "scripted",
    description: "Return fenced JSON like an evaluate_script result.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", description: "Script format (ignored by the fixture)." },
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
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: "fixture://hello",
        name: "Hello",
        mimeType: "text/plain",
      },
    ],
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
      {
        uriTemplate: "fixture://echo/{text}",
        name: "Echo",
        mimeType: "text/plain",
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri === "fixture://hello") {
      return {
        contents: [
          { uri, mimeType: "text/plain", text: "hello from fixture" },
        ],
      };
    }
    const prefix = "fixture://echo/";
    if (uri.startsWith(prefix)) {
      const segment = uri.slice(prefix.length);
      return {
        contents: [{ uri, mimeType: "text/plain", text: segment }],
      };
    }
    throw new Error(`Unknown resource: ${uri}`);
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: "summarize",
        description: "Summarize the given text.",
        arguments: [{ name: "text", description: "Text to summarize.", required: true }],
      },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = request.params.name;
    if (name !== "summarize") throw new Error(`Unknown prompt: ${name}`);
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const text = args["text"];
    if (typeof text !== "string") {
      throw new Error("Missing required argument: text");
    }
    return {
      description: "Summarize the given text.",
      messages: [
        { role: "user", content: { type: "text", text: `Summarize: ${text}` } },
      ],
    };
  });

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
      case "plain_text": {
        const text = args["message"] as string;
        return {
          content: [{ type: "text", text }],
        };
      }
      case "list_pages": {
        return {
          content: [
            {
              type: "text",
              text: "1: Alpha (https://example.com/alpha)\n2: Beta (https://example.com/beta) [selected]\n3: Gamma (https://example.com/gamma)",
            },
          ],
        };
      }
      case "needs_page": {
        const pageId = args["pageId"] as number;
        return {
          content: [{ type: "text", text: JSON.stringify({ pageId }) }],
        };
      }
      case "scripted": {
        return {
          content: [
            {
              type: "text",
              text: "```json\n{\"title\":\"Fixture\",\"items\":[1,2,3]}\n```",
            },
          ],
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
