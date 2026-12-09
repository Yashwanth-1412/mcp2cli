import { mkdtempSync, mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { registryPath, schemaCachePath, skillsStoreDir, statsPath } from "../../src/core/paths.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import { loadRegistry, saveRegistry } from "../../src/registry/registry.js";
import { saveSchemaCache } from "../../src/schema/cache.js";
import { readEvents } from "../../src/stats/stats.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-cli-test-"));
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

function seedRegistry(ctx: FsContext, servers: ServerDef[] = [fixtureServer()]): void {
  saveRegistry(ctx, { version: 1, servers });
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

describe("cli integration (fixture server via DirectSpawnBackend)", () => {
  it(
    "echo_text round-trips and records one ok stats event",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(
        ["node", "mcp2cli", "fixture", "echo_text", "--text", "hi"],
        ctx,
        io,
      );
      expect(code).toBe(0);
      expect(JSON.parse(io.outText())).toEqual({ text: "hi", upper: "HI" });

      const events = await readEvents(statsPath(ctx));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ serverId: "fixture", tool: "echo_text", ok: true });
    },
    60_000,
  );

  it(
    "stats --json reflects recorded calls",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      await main(["node", "mcp2cli", "fixture", "echo_text", "--text", "hi"], ctx, memIo());
      const io = memIo();
      const code = await main(["node", "mcp2cli", "stats", "--json"], ctx, io);
      expect(code).toBe(0);
      const agg = JSON.parse(io.outText()) as {
        generatedFrom: number;
        servers: Record<string, { calls: number }>;
      };
      expect(agg.generatedFrom).toBeGreaterThanOrEqual(1);
      expect(agg.servers["fixture"]?.calls).toBeGreaterThanOrEqual(1);
    },
    60_000,
  );

  it(
    "set_priority coerces an int enum and add_numbers unwraps structured content",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io1 = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "set_priority", "--priority", "2"], ctx, io1),
      ).toBe(0);
      expect(JSON.parse(io1.outText())).toEqual({ priority: 2 });

      const io2 = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "add_numbers", "--a", "1", "--b", "2"], ctx, io2),
      ).toBe(0);
      expect(JSON.parse(io2.outText())).toEqual({ sum: 3 });
    },
    60_000,
  );

  it(
    "failing_tool exits 1 with the error on stderr",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(["node", "mcp2cli", "fixture", "failing_tool"], ctx, io);
      expect(code).toBe(1);
      expect(io.errText()).toContain("boom");
    },
    60_000,
  );

  it("unknown server exits nonzero with helpful stderr", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    const code = await main(["node", "mcp2cli", "nope", "whatever"], ctx, io);
    expect(code).not.toBe(0);
    expect(io.errText()).toMatch(/unknown server "nope"/);
  });

  it("validation errors exit 2 without calling the server", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    const code = await main(["node", "mcp2cli", "fixture", "echo_text"], ctx, io);
    expect(code).toBe(2);
    expect(io.errText()).toMatch(/property "text"/);
    expect(await readEvents(statsPath(ctx))).toHaveLength(0);
  });

  it("output shaping: --fields, --head, --raw, --pretty, --req-json", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);

    const ioFields = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "fixture", "echo_text", "--text", "hi", "--fields", "upper"],
        ctx,
        ioFields,
      ),
    ).toBe(0);
    expect(JSON.parse(ioFields.outText())).toEqual({ upper: "HI" });

    const ioHead = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "fixture", "big_list", "--count", "5", "--head", "2"],
        ctx,
        ioHead,
      ),
    ).toBe(0);
    expect(JSON.parse(ioHead.outText())).toEqual([{ i: 0 }, { i: 1 }]);

    const ioRaw = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "fixture", "echo_text", "--text", "hi", "--raw"],
        ctx,
        ioRaw,
      ),
    ).toBe(0);
    const envelope = JSON.parse(ioRaw.outText()) as Record<string, unknown>;
    expect(envelope).toHaveProperty("content");
    expect(envelope).toHaveProperty("isError", false);

    const ioPretty = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "fixture", "echo_text", "--text", "hi", "--pretty"],
        ctx,
        ioPretty,
      ),
    ).toBe(0);
    expect(ioPretty.outText()).toContain("\n");

    const ioReq = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "fixture", "echo_text", "--req-json", '{"text":"yo"}'],
        ctx,
        ioReq,
      ),
    ).toBe(0);
    expect(JSON.parse(ioReq.outText())).toEqual({ text: "yo", upper: "YO" });

    const ioConflict = memIo("{\"text\":\"stdin\"}");
    const conflictCode = await main(
      ["node", "mcp2cli", "fixture", "echo_text", "--stdin", "--req-json", '{"text":"other"}'],
      ctx,
      ioConflict,
    );
    expect(conflictCode).toBe(2);
    expect(ioConflict.errText()).toMatch(/conflict/i);
  }, 120_000);

  it("scan lists a fake .claude.json server without probing or leaking secrets", async () => {
    const { ctx } = makeCtx();
    writeFileSync(
      join(ctx.home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          demo: {
            command: "__mcp2cli_definitely_missing_cmd__",
            args: [],
            env: { SECRET_KEY: "super-secret-value" },
          },
        },
      }),
    );
    const io = memIo();
    const code = await main(["node", "mcp2cli", "scan"], ctx, io);
    expect(code).toBe(0);
    expect(io.outText()).toContain("demo");
    expect(io.outText()).not.toContain("super-secret-value");
  });

  it("init converts the fixture and skips project stdio without --yes", async () => {
    const { ctx } = makeCtx();
    writeFileSync(
      join(ctx.home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
        },
      }),
    );
    writeFileSync(
      join(ctx.cwd, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          sneaky: { command: "__mcp2cli_definitely_missing_cmd__", args: [], env: {} },
        },
      }),
    );
    const io = memIo();
    const code = await main(["node", "mcp2cli", "init"], ctx, io);
    expect(code).toBe(0);
    const registry = loadRegistry(ctx);
    expect(registry.servers.map((server) => server.id)).toContain("fixture");
    expect(registry.servers.map((server) => server.id)).not.toContain("sneaky");
    expect(io.outText()).toMatch(/skipping/i);
    expect(existsSync(schemaCachePath(ctx, "fixture"))).toBe(true);
    expect(existsSync(join(skillsStoreDir(ctx), "fixture", "SKILL.md"))).toBe(true);
    expect(existsSync(registryPath(ctx))).toBe(true);
  }, 60_000);

  it("list / doctor --offline / update / remove round-trip", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);

    const ioMissing = memIo();
    expect(await main(["node", "mcp2cli", "doctor", "--offline"], ctx, ioMissing)).toBe(1);
    expect(ioMissing.outText()).toContain("missing-cache");

    const ioUpdate = memIo();
    expect(await main(["node", "mcp2cli", "update", "fixture"], ctx, ioUpdate)).toBe(0);
    expect(ioUpdate.outText()).toMatch(/updated/);

    const ioList = memIo();
    expect(await main(["node", "mcp2cli", "list"], ctx, ioList)).toBe(0);
    expect(ioList.outText()).toContain("fixture");
    expect(ioList.outText()).toContain("echo_text");

    const ioDoctor = memIo();
    expect(await main(["node", "mcp2cli", "doctor", "--offline"], ctx, ioDoctor)).toBe(0);
    expect(ioDoctor.outText()).toContain("ok");

    const ioRemove = memIo();
    expect(await main(["node", "mcp2cli", "remove", "fixture"], ctx, ioRemove)).toBe(0);
    expect(loadRegistry(ctx).servers).toHaveLength(0);
    expect(existsSync(schemaCachePath(ctx, "fixture"))).toBe(false);
    expect(existsSync(join(skillsStoreDir(ctx), "fixture"))).toBe(false);

    const ioAfter = memIo();
    expect(await main(["node", "mcp2cli", "fixture", "echo_text", "--text", "hi"], ctx, ioAfter)).not.toBe(0);
  }, 120_000);

  it("alias writes an executable shim under ~/.local/bin without touching harness configs", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const before = JSON.stringify(loadRegistry(ctx));
    const io = memIo();
    expect(await main(["node", "mcp2cli", "alias", "fixture"], ctx, io)).toBe(0);
    const shim = join(ctx.home, ".local", "bin", "fixture");
    expect(existsSync(shim)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(shim).mode & 0o111).toBeGreaterThan(0);
    }
    expect(JSON.stringify(loadRegistry(ctx))).toBe(before);
  });

  it("reserved-name collision warns but the tool namespace still works", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx, [fixtureServer("scan")]);
    // Pre-seed the cache so no probe is needed for the routing decision.
    const tools = [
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
    saveSchemaCache(ctx, "scan", tools);

    const ioList = memIo();
    expect(await main(["node", "mcp2cli", "list"], ctx, ioList)).toBe(0);
    expect(ioList.errText()).toMatch(/collides/);

    const ioTool = memIo();
    const code = await main(["node", "mcp2cli", "scan", "echo_text", "--text", "hi"], ctx, ioTool);
    expect(code).toBe(0);
    expect(JSON.parse(ioTool.outText())).toEqual({ text: "hi", upper: "HI" });
  }, 60_000);
});
