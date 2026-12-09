import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { registryPath } from "../../src/core/paths.js";
import { loadRegistry, saveRegistry } from "../../src/registry/registry.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-remove-test-"));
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
      // Interactive gates read ctx.env: scrub CI-runner values so the
      // picker stays enabled under CI (see prompt.test.ts gate matrix).
      CI: undefined,
      MCP2CLI_NO_INTERACTIVE: undefined,
      TERM: "xterm-256color",
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
  return { ctx, tmp };
}

function memIo(
  overrides: Partial<CliIo> = {},
): CliIo & { outText(): string; errText(): string } {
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

function lineReader(lines: string[]): () => Promise<string> {
  const queue = [...lines];
  return async () => queue.shift() ?? "";
}

function baseServer(id: string, overrides: Partial<ServerDef> = {}): ServerDef {
  return {
    id,
    name: id,
    transport: { kind: "stdio", command: "npx", args: [id], env: {} },
    enabled: true,
    sourceRefs: [],
    fingerprint: `${id}-test-seed`,
    ...overrides,
  };
}

function seed(ctx: FsContext, ids: string[]): void {
  saveRegistry(ctx, { version: 1, servers: ids.map((id) => baseServer(id)) });
}

function registryIds(ctx: FsContext): string[] {
  return loadRegistry(ctx).servers.map((server) => server.id);
}

describe("remove interactive (bare remove picker)", () => {
  it("TTY bare remove with 1-2 + y empties the registry", async () => {
    const { ctx } = makeCtx();
    seed(ctx, ["alpha", "beta"]);

    const io = memIo({ isTTY: true, readLine: lineReader(["1-2", "y"]) });
    expect(await main(["node", "mcp2cli", "remove"], ctx, io)).toBe(0);

    expect(registryIds(ctx)).toEqual([]);
    expect(existsSync(registryPath(ctx))).toBe(true);
    expect(readFileSync(registryPath(ctx), "utf8")).toContain('"servers": []');
    expect(io.outText()).toContain("alpha");
    expect(io.outText()).toContain("beta");
    expect(io.errText()).toContain("[y/N]");
    expect(io.outText()).toContain("Removed 2 server(s): alpha, beta.");
  });

  it("all + n declined leaves the registry intact", async () => {
    const { ctx } = makeCtx();
    seed(ctx, ["alpha", "beta"]);

    const io = memIo({ isTTY: true, readLine: lineReader(["all", "n"]) });
    expect(await main(["node", "mcp2cli", "remove"], ctx, io)).toBe(0);

    expect(registryIds(ctx)).toEqual(["alpha", "beta"]);
    expect(io.outText()).toContain("Cancelled");
    expect(io.errText()).toContain("[y/N]");
  });

  it("non-TTY bare remove is a usage error, never a prompt", async () => {
    const { ctx } = makeCtx();
    seed(ctx, ["alpha", "beta"]);

    const io = memIo();
    expect(await main(["node", "mcp2cli", "remove"], ctx, io)).toBe(2);
    expect(io.errText()).toContain("remove requires a server id (non-interactive)");
    expect(registryIds(ctx)).toEqual(["alpha", "beta"]);
  });

  it("removing a muted server unmutes first (harness entry restored, registry entry gone)", async () => {
    const { ctx } = makeCtx();
    const cfgDir = join(ctx.home, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "opencode.json");
    writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          mcp: {
            fixture: { type: "local", command: ["npx", "tsx", "server.ts"], enabled: true },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    saveRegistry(ctx, {
      version: 1,
      servers: [
        baseServer("fixture", {
          sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "global" }],
        }),
      ],
    });
    const readEnabled = (): boolean | undefined =>
      (JSON.parse(readFileSync(cfgPath, "utf8")) as {
        mcp: Record<string, { enabled?: boolean }>;
      }).mcp.fixture?.enabled;

    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    expect(readEnabled()).toBe(false);

    const ioRemove = memIo();
    expect(await main(["node", "mcp2cli", "remove", "fixture"], ctx, ioRemove)).toBe(0);

    expect(readEnabled()).toBe(true);
    expect(registryIds(ctx)).toEqual([]);
    expect(ioRemove.outText()).toContain('Removed server "fixture"');
  });

  it("explicit remove <id> still works non-interactively", async () => {
    const { ctx } = makeCtx();
    seed(ctx, ["alpha", "beta"]);

    const io = memIo();
    expect(await main(["node", "mcp2cli", "remove", "alpha"], ctx, io)).toBe(0);

    expect(registryIds(ctx)).toEqual(["beta"]);
    expect(io.outText()).toContain('Removed server "alpha"');
  });
});
