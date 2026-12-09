import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import { loadRegistry, saveRegistry } from "../../src/registry/registry.js";
import { saveSchemaCache } from "../../src/schema/cache.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-doctor-init-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const ctx: FsContext = {
    home,
    cwd,
    platform: process.platform,
    env: {
      ...process.env,
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
  return { ctx, tmp };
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

function fixtureTools(): { name: string; description: string; inputSchema: unknown }[] {
  return [
    {
      name: "echo_text",
      description: "Echo",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
  ];
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(stdinText?: string): MemIo {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    stdinText,
    isTTY: false,
    outText: () => output,
    errText: () => errorOutput,
  };
}

describe("init dedupe + disabled skip; doctor exit codes + --json", () => {
  it(
    "init dedupes identical transports across harnesses into one server",
    async () => {
      const { ctx } = makeCtx();
      const entry = { command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} };
      writeFileSync(
        join(ctx.home, ".claude.json"),
        JSON.stringify({ mcpServers: { fixture: entry } }),
      );
      mkdirSync(join(ctx.home, ".cursor"), { recursive: true });
      writeFileSync(
        join(ctx.home, ".cursor", "mcp.json"),
        JSON.stringify({ mcpServers: { fixture: entry } }),
      );

      const io = memIo();
      expect(await main(["node", "mcp2cli", "init"], ctx, io)).toBe(0);

      const registry = loadRegistry(ctx);
      expect(registry.servers).toHaveLength(1);
      expect(registry.servers[0]?.id).toBe("fixture");
      expect(registry.servers[0]?.sourceRefs).toHaveLength(2);
      // The converted summary lists the merged server exactly once.
      expect(io.outText()).toContain("Converted 1 server: fixture");
    },
    60_000,
  );

  it(
    "init skips disabled servers without probing them",
    async () => {
      const { ctx } = makeCtx();
      writeFileSync(
        join(ctx.home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            fixture: { command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
            old: {
              command: "__mcp2cli_definitely_missing_cmd__",
              args: [],
              env: {},
              disabled: true,
            },
          },
        }),
      );

      const io = memIo();
      expect(await main(["node", "mcp2cli", "init"], ctx, io)).toBe(0);

      const registry = loadRegistry(ctx);
      expect(registry.servers.map((server) => server.id)).toEqual(["fixture"]);
      expect(io.outText()).toContain("skipped: old (disabled in harness config)");
      expect(io.outText()).toContain("disabled");
    },
    60_000,
  );

  it("doctor --json --offline reports ok with a seeded schema cache", async () => {
    const { ctx } = makeCtx();
    saveRegistry(ctx, { version: 1, servers: [fixtureServer()] });
    saveSchemaCache(ctx, "fixture", fixtureTools());

    const io = memIo();
    const code = await main(["node", "mcp2cli", "doctor", "--offline", "--json"], ctx, io);
    expect(code).toBe(0);

    const payload = JSON.parse(io.outText()) as {
      servers: { id: string; status: string; backend: string; detail: string }[];
      daemon: { running: boolean };
      skills: Record<string, string[]>;
      cdp: unknown[];
      duplicates: unknown[];
    };
    expect(payload.servers).toHaveLength(1);
    expect(payload.servers[0]?.status).toBe("ok");
    expect(typeof payload.servers[0]?.backend).toBe("string");
    expect(payload.servers[0]?.backend.length).toBeGreaterThan(0);
    expect(payload.skills).toHaveProperty("fixture");
    expect(payload.daemon.running).toBe(false);
    expect(Array.isArray(payload.cdp)).toBe(true);
    expect(Array.isArray(payload.duplicates)).toBe(true);
  });

  it("doctor --json --offline exits 1 with missing-cache when no cache exists", async () => {
    const { ctx } = makeCtx();
    saveRegistry(ctx, { version: 1, servers: [fixtureServer()] });

    const io = memIo();
    const code = await main(["node", "mcp2cli", "doctor", "--offline", "--json"], ctx, io);
    expect(code).toBe(1);

    const payload = JSON.parse(io.outText()) as {
      servers: { id: string; status: string }[];
    };
    expect(payload.servers).toHaveLength(1);
    expect(payload.servers[0]?.status).toBe("missing-cache");
  });

  it("doctor --json with an empty registry emits the normal JSON shape with empty collections", async () => {
    const { ctx } = makeCtx();
    // No registry seeded: empty-registry doctor must still emit valid JSON.
    const io = memIo();
    const code = await main(["node", "mcp2cli", "doctor", "--offline", "--json"], ctx, io);
    expect(code).toBe(0);

    const payload = JSON.parse(io.outText()) as {
      servers: unknown[];
      daemon: { running: boolean; socketPath: string };
      skills: Record<string, string[]>;
      cdp: unknown[];
      duplicates: unknown[];
      env: Record<string, boolean>;
    };
    expect(Object.keys(payload)).toEqual([
      "servers",
      "daemon",
      "skills",
      "cdp",
      "duplicates",
      "env",
    ]);
    expect(payload.servers).toEqual([]);
    expect(payload.skills).toEqual({});
    expect(payload.cdp).toEqual([]);
    expect(payload.duplicates).toEqual([]);
    expect(payload.daemon.running).toBe(false);
    expect(typeof payload.daemon.socketPath).toBe("string");
    // Env inventory: names + booleans only, never values.
    expect(Object.keys(payload.env).sort()).toEqual(
      [
        "MCP2CLI_CACHE_DIR",
        "MCP2CLI_CONFIG_DIR",
        "MCP2CLI_DAEMON",
        "MCP2CLI_DAEMON_TTL_MS",
        "MCP2CLI_TIMEOUT_MS",
      ].sort(),
    );
    for (const value of Object.values(payload.env)) {
      expect(typeof value).toBe("boolean");
    }
    expect(payload.env["MCP2CLI_CONFIG_DIR"]).toBe(true);
    expect(payload.env["MCP2CLI_CACHE_DIR"]).toBe(true);
  });

  it("doctor --offline exits 1 without a cache and 0 once updated", async () => {
    const { ctx } = makeCtx();
    saveRegistry(ctx, { version: 1, servers: [fixtureServer()] });

    expect(await main(["node", "mcp2cli", "doctor", "--offline"], ctx, memIo())).toBe(1);

    saveSchemaCache(ctx, "fixture", fixtureTools());
    const io = memIo();
    expect(await main(["node", "mcp2cli", "doctor", "--offline"], ctx, io)).toBe(0);
    expect(io.outText()).toContain("ok");
  });
});
