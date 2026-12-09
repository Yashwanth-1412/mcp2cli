import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import type { FsContext } from "../../src/core/types.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string; cfgPath: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-initslash-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // Global Claude config (remove-entry mute path) + OpenCode/Claude homes so
  // slash targets for both harnesses are detected.
  const cfgPath = join(home, ".claude.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        fixture: { command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
      },
    }),
    "utf8",
  );
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const ctx: FsContext = {
    home,
    cwd,
    platform: process.platform,
    env: {
      ...process.env,
      // Interactive gates read ctx.env: scrub CI-runner values so the TTY
      // mute picker stays enabled under CI.
      CI: undefined,
      MCP2CLI_NO_INTERACTIVE: undefined,
      TERM: "xterm-256color",
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
  return { ctx, tmp, cfgPath };
}

function memIo(overrides: Partial<CliIo> = {}): CliIo & { outText(): string; errText(): string } {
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
    ...overrides,
    outText: () => output,
    errText: () => errorOutput,
  };
}

function configHasFixture(cfgPath: string): boolean {
  const doc = JSON.parse(readFileSync(cfgPath, "utf8")) as {
    mcpServers?: Record<string, unknown>;
  };
  return doc.mcpServers?.fixture !== undefined;
}

/** Slash files may live under the current preferred dir or its legacy form. */
function slashInstalled(home: string): boolean {
  const candidates = [
    join(home, ".claude", "skills", "mcp2cli-mute", "SKILL.md"),
    join(home, ".claude", "commands", "mcp2cli-mute.md"),
    join(home, ".config", "opencode", "commands", "mcp2cli-mute.md"),
    join(home, ".config", "opencode", "command", "mcp2cli-mute.md"),
  ];
  return candidates.some((p) => existsSync(p));
}

describe("init slash/mute integration", () => {
  it(
    "default init installs slash commands but does not mute (non-TTY)",
    async () => {
      const { ctx, cfgPath } = makeCtx();
      const io = memIo();
      expect(await main(["node", "mcp2cli", "init"], ctx, io)).toBe(0);
      expect(configHasFixture(cfgPath)).toBe(true);
      expect(slashInstalled(ctx.home)).toBe(true);
      expect(io.outText()).toContain("mcp2cli mute <server>");
    },
    120_000,
  );

  it(
    "init --mute mutes converted servers; --no-slash skips slash files",
    async () => {
      const { ctx, cfgPath } = makeCtx();
      const io = memIo();
      expect(await main(["node", "mcp2cli", "init", "--mute", "--no-slash"], ctx, io)).toBe(0);
      expect(configHasFixture(cfgPath)).toBe(false);
      expect(slashInstalled(ctx.home)).toBe(false);
    },
    120_000,
  );

  it(
    "TTY init prompts to mute (default via injected answer); --yes never implies mute",
    async () => {
      const yesCtx = makeCtx();
      const ioYes = memIo({ isTTY: true, stdinText: "1\n" });
      expect(await main(["node", "mcp2cli", "init"], yesCtx.ctx, ioYes)).toBe(0);
      expect(configHasFixture(yesCtx.cfgPath)).toBe(false);

      const flagCtx = makeCtx();
      const ioFlag = memIo({ isTTY: true, stdinText: "y\n" });
      expect(
        await main(["node", "mcp2cli", "init", "--yes", "--no-slash"], flagCtx.ctx, ioFlag),
      ).toBe(0);
      expect(configHasFixture(flagCtx.cfgPath)).toBe(true);
      expect(slashInstalled(flagCtx.ctx.home)).toBe(false);
    },
    180_000,
  );
});
