import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import { startDaemon } from "../../src/daemon/server.js";
import type { CliIo } from "../../src/cli/io.js";
import { getServer, loadRegistry, saveRegistry } from "../../src/registry/registry.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(extraEnv: Record<string, string> = {}): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-feedback-test-"));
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
      ...extraEnv,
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

function memIo(): CliIo & { outText(): string; errText(): string } {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    isTTY: false,
    outText: () => output,
    errText: () => errorOutput,
  };
}

describe("registry defaults + selected resolution", () => {
  it(
    "defaults pageId=selected resolves via list_pages; explicit flags and --pageId alias win",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);

      const ioSet = memIo();
      expect(
        await main(["node", "mcp2cli", "defaults", "fixture", "pageId=selected"], ctx, ioSet),
      ).toBe(0);
      expect(ioSet.outText()).toContain("pageId=selected");
      expect(getServer(loadRegistry(ctx), "fixture")?.defaults).toEqual({ pageId: "selected" });

      const ioDefault = memIo();
      expect(await main(["node", "mcp2cli", "fixture", "needs_page"], ctx, ioDefault)).toBe(0);
      expect(JSON.parse(ioDefault.outText())).toEqual({ pageId: 2 });

      const ioExplicit = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "needs_page", "--page-id", "3"], ctx, ioExplicit),
      ).toBe(0);
      expect(JSON.parse(ioExplicit.outText())).toEqual({ pageId: 3 });

      const ioAlias = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "needs_page", "--pageId", "1"], ctx, ioAlias),
      ).toBe(0);
      expect(JSON.parse(ioAlias.outText())).toEqual({ pageId: 1 });

      const ioUnset = memIo();
      expect(
        await main(["node", "mcp2cli", "defaults", "fixture", "--unset", "pageId"], ctx, ioUnset),
      ).toBe(0);
      expect(getServer(loadRegistry(ctx), "fixture")?.defaults).toBeUndefined();

      const ioMissing = memIo();
      expect(await main(["node", "mcp2cli", "fixture", "needs_page"], ctx, ioMissing)).not.toBe(0);
    },
    120_000,
  );
});

describe("--text and --format", () => {
  it(
    "--text prints string results verbatim",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "fixture", "plain_text", "--message", "hello", "--text"],
          ctx,
          io,
        ),
      ).toBe(0);
      expect(io.outText().trim()).toBe("hello");
    },
    120_000,
  );

  it(
    "--format json parses list_pages; --fields projects the parsed array",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);

      const ioPlain = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "list_pages", "--format", "json"], ctx, ioPlain),
      ).toBe(0);
      const pages = JSON.parse(ioPlain.outText()) as Array<Record<string, unknown>>;
      expect(pages).toHaveLength(3);
      expect(pages[1]).toMatchObject({ id: 2, selected: true });

      const ioFields = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "fixture", "list_pages", "--format", "json", "--fields", "id"],
          ctx,
          ioFields,
        ),
      ).toBe(0);
      expect(JSON.parse(ioFields.outText())).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    },
    120_000,
  );

  it(
    "fenced scripted output auto-parses so --fields works without --format",
    async () => {
      const { ctx } = makeCtx();
      seedRegistry(ctx);
      const io = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "scripted", "--fields", "title"], ctx, io),
      ).toBe(0);
      expect(JSON.parse(io.outText())).toEqual({ title: "Fixture" });
    },
    120_000,
  );
});

describe("direct-spawn tip", () => {
  it(
    "prints the daemon tip exactly on the second direct-spawn call",
    async () => {
      const { ctx } = makeCtx({ MCP2CLI_DAEMON: "off" });
      seedRegistry(ctx);

      const ioFirst = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "echo_text", "--text", "one"], ctx, ioFirst),
      ).toBe(0);
      expect(ioFirst.errText()).not.toContain("tip: direct spawn");

      const ioSecond = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "echo_text", "--text", "two"], ctx, ioSecond),
      ).toBe(0);
      expect(ioSecond.errText()).toContain("tip: direct spawn");
    },
    120_000,
  );
});

describe("daemon status/stop commands", () => {
  it("status reports the in-process daemon; stop shuts it down", async () => {
    const { ctx } = makeCtx();
    const handle = await startDaemon({ ctx });
    try {
      const ioStatus = memIo();
      expect(await main(["node", "mcp2cli", "daemon", "status"], ctx, ioStatus)).toBe(0);
      expect(ioStatus.outText()).toContain("daemon: running pid=");

      const ioStop = memIo();
      expect(await main(["node", "mcp2cli", "daemon", "stop"], ctx, ioStop)).toBe(0);
      expect(ioStop.outText()).toContain("daemon: stopped");
      await handle.waitClosed();

      const ioAfter = memIo();
      expect(await main(["node", "mcp2cli", "daemon", "status"], ctx, ioAfter)).toBe(0);
      expect(ioAfter.outText()).toContain("daemon: not running");
    } finally {
      await handle.close().catch(() => {});
    }
  }, 60_000);
});

describe("init installs the mcp2cli shim", () => {
  it("writes ~/.local/bin/mcp2cli with the managed marker", async () => {
    const { ctx } = makeCtx();
    writeFileSync(
      join(ctx.home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
        },
      }),
      "utf8",
    );
    const io = memIo();
    expect(await main(["node", "mcp2cli", "init"], ctx, io)).toBe(0);
    const shim = join(ctx.home, ".local", "bin", "mcp2cli");
    expect(existsSync(shim)).toBe(true);
    expect(readFileSync(shim, "utf8")).toContain("# mcp2cli managed shim");
    expect(io.outText()).toContain("Installed mcp2cli shim");
  }, 120_000);
});
