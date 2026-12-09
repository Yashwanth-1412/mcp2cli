import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installBinaryShim } from "../../src/cli/commands.js";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { opencodeGlobalPaths } from "../../src/adapters/opencode.js";
import { statsPath } from "../../src/core/paths.js";
import type { FsContext, ServerDef, ToolDef } from "../../src/core/types.js";
import { saveRegistry } from "../../src/registry/registry.js";
import { saveSchemaCache } from "../../src/schema/cache.js";
import { appendEvent } from "../../src/stats/stats.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-qol-test-"));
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
    transport: { kind: "stdio", command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
    enabled: true,
    sourceRefs: [],
    fingerprint: "test-seed",
  };
}

function seedRegistry(ctx: FsContext, servers: ServerDef[] = [fixtureServer()]): void {
  saveRegistry(ctx, { version: 1, servers });
}

function tool(name: string, description?: string): ToolDef {
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    inputSchema: { type: "object", properties: {}, required: [] },
  };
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

describe("argument parsing QOL", () => {
  it(
    "accepts negative numeric values for tool flags",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(
        ["node", "mcp2cli", "fixture", "needs_page", "--page-id", "-1"],
        ctx,
        io,
      );
      expect(code).toBe(0);
      expect(JSON.parse(io.outText())).toEqual({ pageId: -1 });
    },
    120_000,
  );

  it(
    "--format text prints string results verbatim",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      const code = await main(
        ["node", "mcp2cli", "fixture", "plain_text", "--message", "hi", "--format", "text"],
        ctx,
        io,
      );
      expect(code).toBe(0);
      expect(io.outText().trim()).toBe("hi");
    },
    120_000,
  );
});

describe("discovery JSON output", () => {
  it("scan --json emits name/harness/scope/status/summary without secrets", async () => {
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
    const code = await main(["node", "mcp2cli", "scan", "--json"], ctx, io);
    expect(code).toBe(0);
    const rows = JSON.parse(io.outText()) as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        name: "demo",
        harness: "claude-code",
        scope: "global",
        status: "enabled",
        summary: "stdio: __mcp2cli_definitely_missing_cmd__",
      },
    ]);
    expect(io.outText()).not.toContain("super-secret-value");
  });

  it("warns about a malformed discovered config file", async () => {
    const { ctx } = makeCtx();
    const bad = join(ctx.home, ".claude.json");
    writeFileSync(bad, "{ this is not json ");
    const io = memIo();
    const code = await main(["node", "mcp2cli", "scan"], ctx, io);
    expect(code).toBe(0);
    expect(io.errText()).toContain(`warning: could not parse ${bad}`);
  });
});

describe("list output", () => {
  it("list --json returns all names; --verbose prints them without the cap", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx, [
      {
        id: "demo",
        name: "Demo Server",
        transport: { kind: "stdio", command: "npx", args: [], env: {} },
        enabled: true,
        sourceRefs: [],
        fingerprint: "demo",
      },
    ]);
    const names = Array.from({ length: 12 }, (_, i) => `tool-${String(i).padStart(2, "0")}`);
    saveSchemaCache(ctx, "demo", names.map((name) => tool(name)));

    const ioJson = memIo();
    expect(await main(["node", "mcp2cli", "list", "--json"], ctx, ioJson)).toBe(0);
    expect(JSON.parse(ioJson.outText())).toEqual([
      { id: "demo", name: "Demo Server", tools: 12, names },
    ]);

    const ioDefault = memIo();
    expect(await main(["node", "mcp2cli", "list"], ctx, ioDefault)).toBe(0);
    expect(ioDefault.outText()).toContain("+2 more");

    const ioVerbose = memIo();
    expect(await main(["node", "mcp2cli", "list", "--verbose"], ctx, ioVerbose)).toBe(0);
    expect(ioVerbose.outText()).toContain("tool-11");
    expect(ioVerbose.outText()).not.toContain("more");
  });
});

describe("search command", () => {
  function seedSearch(ctx: FsContext): void {
    seedRegistry(ctx, [
      {
        id: "alpha",
        name: "Alpha",
        transport: { kind: "stdio", command: "npx", args: [], env: {} },
        enabled: true,
        sourceRefs: [],
        fingerprint: "alpha",
      },
      {
        id: "beta",
        name: "Beta",
        transport: { kind: "stdio", command: "npx", args: [], env: {} },
        enabled: true,
        sourceRefs: [],
        fingerprint: "beta",
      },
    ]);
    const longDescription = `${"Issue ".repeat(20)}needle tail`;
    saveSchemaCache(ctx, "alpha", [
      tool("search_issues", "Search open issues"),
      tool("read_file", "Read a file"),
      tool("long_result", longDescription),
    ]);
    saveSchemaCache(ctx, "beta", [tool("issue_create", "Create an issue")]);
  }

  it("matches tool names and descriptions case-insensitively", async () => {
    const { ctx } = makeCtx();
    seedSearch(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "search", "ISSUE"], ctx, io)).toBe(0);
    expect(io.outText()).toContain("alpha: search_issues — Search open issues");
    expect(io.outText()).toContain("beta: issue_create — Create an issue");
    expect(io.outText()).not.toContain("read_file");
  });

  it("--json returns full descriptions and empty queries are usage errors", async () => {
    const { ctx } = makeCtx();
    seedSearch(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "search", "needle", "--json"], ctx, io)).toBe(0);
    const rows = JSON.parse(io.outText()) as Array<Record<string, string>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ server: "alpha", name: "long_result" });
    expect(rows[0]!.description).toContain("needle tail");

    const ioEmpty = memIo();
    expect(await main(["node", "mcp2cli", "search", ""], ctx, ioEmpty)).toBe(2);
    expect(ioEmpty.errText()).toMatch(/non-empty query/i);
  });
});

describe("stats table", () => {
  it("sorts tools by calls and caps the human table at 25 rows", async () => {
    const { ctx } = makeCtx();
    const file = statsPath(ctx);
    const total = 27;
    for (let i = 0; i < total; i += 1) {
      const name = `tool-${String(i).padStart(2, "0")}`;
      const calls = total - i;
      for (let n = 0; n < calls; n += 1) {
        await appendEvent(file, {
          ts: `2026-12-09T10:${String(n).padStart(2, "0")}:00.000Z`,
          serverId: "srv",
          tool: name,
          ok: true,
          durationMs: 10,
          requestBytes: 1,
          responseBytes: 2,
          truncated: false,
        });
      }
    }

    const io = memIo();
    expect(await main(["node", "mcp2cli", "stats"], ctx, io)).toBe(0);
    const text = io.outText();
    expect(text.indexOf("srv/tool-00")).toBeLessThan(text.indexOf("srv/tool-01"));
    expect(text).toContain("… and 2 more (stats --json for all)");
    expect(text).not.toContain("srv/tool-26");

    const ioJson = memIo();
    expect(await main(["node", "mcp2cli", "stats", "--json"], ctx, ioJson)).toBe(0);
    const aggregate = JSON.parse(ioJson.outText()) as {
      tools: Record<string, { calls: number }>;
    };
    expect(aggregate.tools["srv/tool-26"]?.calls).toBe(1);
  });
});

describe("Windows and XDG paths", () => {
  it("installs a managed Windows batch shim into a win32 context", () => {
    const { ctx } = makeCtx();
    ctx.platform = "win32";
    const io = memIo();
    installBinaryShim(ctx, io);
    const dest = join(ctx.home, ".local", "bin", "mcp2cli.cmd");
    expect(existsSync(dest)).toBe(true);
    const content = readFileSync(dest, "utf8");
    expect(content).toContain("@echo off");
    expect(content).toContain("mcp2cli managed shim");
    expect(content).toContain("%*");
  });

  it("opencode global paths follow XDG_CONFIG_HOME and APPDATA", () => {
    const linux: FsContext = {
      home: "/home/u",
      cwd: "/work",
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/xdg/config" },
    };
    expect(opencodeGlobalPaths(linux)).toEqual([
      "/xdg/config/opencode/opencode.json",
      "/xdg/config/opencode/opencode.jsonc",
    ]);

    const fallback: FsContext = { home: "/home/u", cwd: "/work", platform: "linux", env: {} };
    expect(opencodeGlobalPaths(fallback)[0]).toBe("/home/u/.config/opencode/opencode.json");

    const windows: FsContext = {
      home: "C:\\Users\\u",
      cwd: "C:\\work",
      platform: "win32",
      env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" },
    };
    expect(opencodeGlobalPaths(windows)[0]).toBe(
      "C:\\Users\\u\\AppData\\Roaming\\opencode\\opencode.json",
    );
  });
});
