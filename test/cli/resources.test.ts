import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { statsPath } from "../../src/core/paths.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import { saveRegistry } from "../../src/registry/registry.js";
import { readEvents } from "../../src/stats/stats.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");
const TIMEOUT = 60_000;

function makeCtx(): FsContext {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-resources-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    home,
    cwd,
    platform: process.platform,
    env: {
      ...process.env,
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
}

function fixtureServer(id = "fixture"): ServerDef {
  return {
    id,
    name: id,
    transport: {
      kind: "stdio",
      command: "npx",
      args: ["tsx", FIXTURE_SCRIPT],
      env: {},
    },
    enabled: true,
    sourceRefs: [],
    fingerprint: "test-seed",
  };
}

function seedRegistry(ctx: FsContext): void {
  saveRegistry(ctx, { version: 1, servers: [fixtureServer()] });
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(): MemIo {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    stdinText: "",
    isTTY: false,
    outText: () => output,
    errText: () => errorOutput,
  };
}

describe("DirectSpawnBackend resources/prompts", () => {
  it(
    "lists/reads resources, templates, and prompts",
    async () => {
      const backend = new DirectSpawnBackend();
      const server = fixtureServer();
      try {
        const resources = await backend.listResources!(server);
        expect(resources.map((r) => r.uri)).toContain("fixture://hello");

        const templates = await backend.listResourceTemplates!(server);
        expect(templates.map((t) => t.uriTemplate)).toContain("fixture://echo/{text}");

        const read = await backend.readResource!(server, "fixture://hello");
        expect(read.contents).toHaveLength(1);
        expect(read.contents[0]).toMatchObject({
          uri: "fixture://hello",
          text: "hello from fixture",
        });

        const echo = await backend.readResource!(server, "fixture://echo/abc");
        expect(echo.contents[0]).toMatchObject({ text: "abc" });

        const prompts = await backend.listPrompts!(server);
        expect(prompts.map((p) => p.name)).toContain("summarize");

        const prompt = await backend.getPrompt!(server, "summarize", { text: "hi" });
        expect(JSON.stringify(prompt.messages)).toContain("Summarize: hi");
      } finally {
        await backend.dispose();
      }
    },
    TIMEOUT,
  );
});

describe("cli resources/prompts (seeded registry)", () => {
  it(
    "resources list contains the fixture uri",
    async () => {
      const ctx = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(["node", "mcp2cli", "fixture", "resources"], ctx, io);
      expect(code).toBe(0);
      const parsed = JSON.parse(io.outText()) as {
        resources: { uri: string }[];
        templates: { uriTemplate: string }[];
      };
      expect(parsed.resources.map((r) => r.uri)).toContain("fixture://hello");
      expect(parsed.templates.map((t) => t.uriTemplate)).toContain("fixture://echo/{text}");
    },
    TIMEOUT,
  );

  it(
    "resources read returns fixture text",
    async () => {
      const ctx = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(
        ["node", "mcp2cli", "fixture", "resources", "fixture://hello"],
        ctx,
        io,
      );
      expect(code).toBe(0);
      expect(io.outText()).toContain("hello from fixture");
    },
    TIMEOUT,
  );

  it(
    "prompts get renders the summarize message",
    async () => {
      const ctx = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(
        ["node", "mcp2cli", "fixture", "prompts", "summarize", "--arg", "text=hi"],
        ctx,
        io,
      );
      expect(code).toBe(0);
      expect(io.outText()).toContain("Summarize: hi");
    },
    TIMEOUT,
  );

  it(
    "resources list records a stats event",
    async () => {
      const ctx = makeCtx();
      seedRegistry(ctx);
      expect(
        await main(["node", "mcp2cli", "fixture", "resources"], ctx, memIo()),
      ).toBe(0);
      const events = await readEvents(statsPath(ctx));
      expect(events.map((e) => e.tool)).toContain("resources/list");
    },
    TIMEOUT,
  );
});
