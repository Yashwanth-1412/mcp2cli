import { pathToFileURL } from "node:url";
import express from "express";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createFixtureServer } from "./server.js";

/**
 * Legacy-SSE-only MCP fixture (no Streamable HTTP endpoint).
 *
 * SDK example idiom: `GET /sse` opens the event stream (the server tells the
 * client to `POST /messages`), `POST /messages` delivers client messages.
 * A Streamable HTTP client POSTing to `/sse` gets a 404 from the GET-only
 * route, which is exactly what triggers the client-side SSE fallback.
 *
 * Requires `FIXTURE_PORT` in the environment (no default); binds
 * `127.0.0.1` only. Only the latest SSE connection is tracked — tests use
 * it sequentially.
 */

async function main(): Promise<void> {
  const raw = process.env.FIXTURE_PORT;
  if (!raw) {
    throw new Error("test/fixtures/server-sse.ts: FIXTURE_PORT is required");
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`test/fixtures/server-sse.ts: invalid FIXTURE_PORT: ${raw}`);
  }

  const server = createFixtureServer();
  const app = express();
  app.use(express.json());

  let transport: SSEServerTransport | undefined;
  app.get("/sse", async (req, res) => {
    transport = new SSEServerTransport("/messages", res);
    await server.connect(transport);
  });
  app.post("/messages", async (req, res) => {
    if (!transport) {
      res.status(400).send("no SSE connection established");
      return;
    }
    await transport.handlePostMessage(req, res, req.body);
  });

  await new Promise<void>((resolve) => {
    app.listen(port, "127.0.0.1", () => resolve());
  });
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
