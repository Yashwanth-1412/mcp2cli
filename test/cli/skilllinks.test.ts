import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { skillsStoreDir } from "../../src/core/paths.js";
import type { FsContext } from "../../src/core/types.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string; opencodeBase: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-skilllinks-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // The OpenCode config base is platform/env dependent (APPDATA on win32,
  // XDG_CONFIG_HOME elsewhere); pin both into the temp home so an inherited
  // runner env (e.g. ubuntu CI's XDG_CONFIG_HOME) cannot leak in.
  const isWin = process.platform === "win32";
  const opencodeBase = isWin
    ? join(home, "AppData", "Roaming", "opencode")
    : join(home, ".config", "opencode");
  // Global Claude config pointing at the fixture server + an OpenCode home,
  // so skill-link targets include both .agents/skills and opencode/skills.
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
      },
    }),
    "utf8",
  );
  mkdirSync(opencodeBase, { recursive: true });
  const ctx: FsContext = {
    home,
    cwd,
    platform: process.platform,
    env: {
      ...process.env,
      ...(isWin
        ? { APPDATA: join(home, "AppData", "Roaming") }
        : { XDG_CONFIG_HOME: join(home, ".config") }),
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
  return { ctx, tmp, opencodeBase };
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

describe("auto skill linking (init / remove)", () => {
  it(
    "init links skills into detected harness dirs; remove unlinks them",
    async () => {
      const { ctx, opencodeBase } = makeCtx();
      const agentsDest = join(ctx.home, ".agents", "skills", "mcp2cli-fixture", "SKILL.md");
      const opencodeDest = join(opencodeBase, "skills", "mcp2cli-fixture", "SKILL.md");

      const ioInit = memIo();
      expect(await main(["node", "mcp2cli", "init"], ctx, ioInit)).toBe(0);
      expect(existsSync(join(skillsStoreDir(ctx), "fixture", "SKILL.md"))).toBe(true);
      expect(existsSync(agentsDest)).toBe(true);
      expect(existsSync(opencodeDest)).toBe(true);
      expect(ioInit.outText()).toContain("linked into");

      const ioDoctor = memIo();
      expect(await main(["node", "mcp2cli", "doctor", "--offline"], ctx, ioDoctor)).toBe(0);
      expect(ioDoctor.outText()).toContain("skills fixture: linked");

      const ioRemove = memIo();
      expect(await main(["node", "mcp2cli", "remove", "fixture"], ctx, ioRemove)).toBe(0);
      expect(existsSync(agentsDest)).toBe(false);
      expect(existsSync(opencodeDest)).toBe(false);
      expect(ioRemove.outText()).toContain("Skill links removed");
    },
    120_000,
  );

  it(
    "--no-link-skills keeps skills only in the canonical store + project copy",
    async () => {
      const { ctx } = makeCtx();
      const io = memIo();
      expect(await main(["node", "mcp2cli", "init", "--no-link-skills"], ctx, io)).toBe(0);
      expect(existsSync(join(skillsStoreDir(ctx), "fixture", "SKILL.md"))).toBe(true);
      expect(
        existsSync(join(ctx.home, ".agents", "skills", "mcp2cli-fixture", "SKILL.md")),
      ).toBe(false);
      expect(
        existsSync(join(ctx.cwd, ".agents", "skills", "mcp2cli-fixture", "SKILL.md")),
      ).toBe(true);
    },
    120_000,
  );
});
