import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAlias } from "../../src/cli/commands.js";
import { CliError, type CliIo } from "../../src/cli/io.js";
import type { FsContext } from "../../src/core/types.js";
import { saveRegistry } from "../../src/registry/registry.js";

function makeCtx(platform: FsContext["platform"] = process.platform): {
  ctx: FsContext;
  tmp: string;
} {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-alias-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const ctx: FsContext = {
    home,
    cwd,
    platform,
    env: {
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
      PATH: join(home, ".local", "bin"),
    },
  };
  saveRegistry(ctx, {
    version: 1,
    servers: [
      {
        id: "fixture",
        name: "fixture",
        transport: { kind: "stdio", command: "npx", args: [], env: {} },
        enabled: true,
        sourceRefs: [],
        fingerprint: "test-seed",
      },
    ],
  });
  return { ctx, tmp };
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

describe("runAlias", () => {
  it("refuses to overwrite a foreign file at the alias destination", async () => {
    const { ctx } = makeCtx("linux");
    const binDir = join(ctx.home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const dest = join(binDir, "myalias");
    writeFileSync(dest, "foreign user script\n", "utf8");

    await expect(runAlias(ctx, memIo(), "fixture", "myalias")).rejects.toThrow(
      /left untouched/,
    );
    expect(readFileSync(dest, "utf8")).toBe("foreign user script\n");
  });

  it("rejects invalid short names with CliError exit 2", async () => {
    const { ctx } = makeCtx("linux");
    for (const bad of ["../evil", "..", ".", "a/b", "a\\b", "a b", "", "a$b"]) {
      const error = await runAlias(ctx, memIo(), "fixture", bad).catch((e: unknown) => e);
      expect(error, bad).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode, bad).toBe(2);
    }
    expect(existsSync(join(ctx.home, ".local", "bin"))).toBe(false);
  });

  it("writes a POSIX shim carrying the marker and a shell-quoted exec line", async () => {
    const { ctx } = makeCtx("linux");
    const io = memIo();
    expect(await runAlias(ctx, io, "fixture", "myalias")).toBe(0);

    const shimPath = join(ctx.home, ".local", "bin", "myalias");
    const content = readFileSync(shimPath, "utf8");
    expect(content).toContain("# mcp2cli managed shim");
    // exec <shell-quoted bin> <shell-quoted server> "$@"
    expect(content).toMatch(/exec '[^']+' 'fixture' "\$@"\n/);
    expect(io.outText()).toContain("Alias created:");
  });

  it("writes a Windows .cmd shim that invokes node", async () => {
    const { ctx, tmp } = makeCtx("linux");
    // Registry paths are joined with the target platform's rules (win32),
    // while this host's fs uses POSIX separators. Seed the registry at the
    // win32-joined relative path under a temp cwd so loadRegistry resolves
    // the same file the host fs sees.
    const originalCwd = process.cwd();
    process.chdir(tmp);
    try {
      ctx.platform = "win32";
      ctx.home = "home";
      ctx.cwd = "work";
      ctx.env = {
        MCP2CLI_CONFIG_DIR: "config",
        MCP2CLI_CACHE_DIR: "cache",
        PATH: "home\\.local\\bin",
      };
      writeFileSync(
        "config\\registry.json",
        `${JSON.stringify({
          version: 1,
          servers: [
            {
              id: "fixture",
              name: "fixture",
              transport: { kind: "stdio", command: "npx", args: [], env: {} },
              enabled: true,
              sourceRefs: [],
              fingerprint: "test-seed",
            },
          ],
        })}\n`,
        "utf8",
      );

      const io = memIo();
      expect(await runAlias(ctx, io, "fixture", "myalias")).toBe(0);

      const cmdPath = join(tmp, "home", ".local", "bin", "myalias.cmd");
      expect(existsSync(cmdPath)).toBe(true);
      const content = readFileSync(cmdPath, "utf8");
      expect(content).toContain("@echo off");
      expect(content).toContain("mcp2cli managed shim");
      expect(content).toMatch(/node "[^"]+" "fixture" %\*/);
    } finally {
      process.chdir(originalCwd);
    }
  });
});
