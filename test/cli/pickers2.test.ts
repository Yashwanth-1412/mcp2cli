import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  runAliasInteractive,
  runLoginInteractive,
  runLogoutInteractive,
  runStats,
} from "../../src/cli/commands.js";
import type { CliIo } from "../../src/cli/io.js";
import { McpOAuthProvider, oauthDirFor } from "../../src/auth/oauth.js";
import { statsPath } from "../../src/core/paths.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import { fingerprint, saveRegistry } from "../../src/registry/registry.js";
import { appendEvent } from "../../src/stats/stats.js";

/**
 * Interactive tests scrub CI / MCP2CLI_NO_INTERACTIVE / TERM from the fake
 * ctx env (explicit undefined / a real TERM) instead of spreading
 * process.env — otherwise CI runners (CI=true) would disable the pickers.
 */
function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-pickers2-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const ctx: FsContext = {
    home,
    cwd,
    platform: "linux",
    env: {
      CI: undefined,
      MCP2CLI_NO_INTERACTIVE: undefined,
      TERM: "xterm-256color",
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
      PATH: join(home, ".local", "bin"),
    },
  };
  return { ctx, tmp };
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(overrides: Partial<CliIo> = {}): MemIo {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    isTTY: true,
    ...overrides,
    outText: () => output,
    errText: () => errorOutput,
  };
}

function lineReader(lines: string[]): () => Promise<string> {
  const queue = [...lines];
  return async () => queue.shift() ?? "";
}

function httpServer(id = "remote", url = "http://127.0.0.1:9/mcp"): ServerDef {
  const transport = { kind: "http", url, headers: {} } as const;
  return {
    id,
    name: id,
    transport,
    enabled: true,
    sourceRefs: [{ harness: "manual", path: "registry", key: id, scope: "global" }],
    fingerprint: fingerprint(transport),
  };
}

function stdioServer(id = "fixture"): ServerDef {
  const transport = { kind: "stdio", command: "npx", args: [id], env: {} } as const;
  return {
    id,
    name: id,
    transport,
    enabled: true,
    sourceRefs: [{ harness: "manual", path: "registry", key: id, scope: "global" }],
    fingerprint: fingerprint(transport),
  };
}

function seed(ctx: FsContext, servers: ServerDef[]): void {
  saveRegistry(ctx, { version: 1, servers });
}

const REMOTE_URL = "http://127.0.0.1:9/mcp";

/** Seed a stored credential the simple way: provider.saveTokens writes tokens.json. */
async function seedStoredToken(ctx: FsContext, url = REMOTE_URL): Promise<void> {
  const provider = new McpOAuthProvider({ ctx, serverUrl: url, allowInteractive: false });
  await provider.saveTokens({ access_token: "seed-access", token_type: "Bearer" });
}

describe("login picker", () => {
  it("cancelling (Enter) performs no login attempt", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [httpServer("remote", REMOTE_URL)]);
    const io = memIo({ readLine: lineReader([""]) });

    expect(await runLoginInteractive(ctx, io)).toBe(0);

    expect(io.outText()).toContain("Cancelled");
    // The picker was displayed on stderr, and no OAuth state was created.
    expect(io.errText()).toContain("Remote (HTTP) servers");
    expect(io.errText()).toContain("remote");
    expect(existsSync(oauthDirFor(ctx, REMOTE_URL))).toBe(false);
  });

  it("with no HTTP servers it says so and exits 0", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [stdioServer("local")]);
    const io = memIo({ readLine: lineReader(["1"]) });

    expect(await runLoginInteractive(ctx, io)).toBe(0);
    expect(io.outText()).toContain("No remote (HTTP) servers");
  });
});

describe("logout picker", () => {
  it("declining the confirm keeps stored credentials", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [httpServer("remote", REMOTE_URL)]);
    await seedStoredToken(ctx);
    const tokensFile = join(oauthDirFor(ctx, REMOTE_URL), "tokens.json");
    expect(existsSync(tokensFile)).toBe(true);

    const io = memIo({ readLine: lineReader(["1", "n"]) });
    expect(await runLogoutInteractive(ctx, io)).toBe(0);

    expect(io.outText()).toContain("Cancelled");
    expect(existsSync(tokensFile)).toBe(true);
    const provider = new McpOAuthProvider({
      ctx,
      serverUrl: REMOTE_URL,
      allowInteractive: false,
    });
    expect((await provider.loadTokens())?.access_token).toBe("seed-access");
  });

  it("cancelling the pick keeps stored credentials", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [httpServer("remote", REMOTE_URL)]);
    await seedStoredToken(ctx);

    const io = memIo({ readLine: lineReader([""]) });
    expect(await runLogoutInteractive(ctx, io)).toBe(0);

    expect(io.outText()).toContain("Cancelled");
    expect(existsSync(join(oauthDirFor(ctx, REMOTE_URL), "tokens.json"))).toBe(true);
  });

  it("confirming deletes stored credentials", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [httpServer("remote", REMOTE_URL)]);
    await seedStoredToken(ctx);

    const io = memIo({ readLine: lineReader(["1", "y"]) });
    expect(await runLogoutInteractive(ctx, io)).toBe(0);

    expect(io.outText()).toContain('Logged out from "remote"');
    expect(existsSync(oauthDirFor(ctx, REMOTE_URL))).toBe(false);
  });

  it("with nothing stored it reports no logged-in remote servers", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [httpServer("remote", REMOTE_URL), stdioServer("local")]);
    const io = memIo({ readLine: lineReader(["1", "y"]) });

    expect(await runLogoutInteractive(ctx, io)).toBe(0);
    expect(io.outText()).toContain("No logged-in remote servers.");
  });
});

describe("alias picker", () => {
  it("picks a server, accepts a custom alias name, and writes the shim", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [stdioServer("fixture")]);
    const io = memIo({ readLine: lineReader(["1", "myalias"]) });

    expect(await runAliasInteractive(ctx, io)).toBe(0);

    const shimPath = join(ctx.home, ".local", "bin", "myalias");
    expect(existsSync(shimPath)).toBe(true);
    const content = readFileSync(shimPath, "utf8");
    expect(content).toContain("# mcp2cli managed shim");
    expect(content).toContain("'fixture'");
    expect(io.outText()).toContain("Alias created:");
    expect(io.errText()).toContain("Alias name [fixture]: ");
  });

  it("empty alias answer defaults to the server id", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [stdioServer("fixture")]);
    const io = memIo({ readLine: lineReader(["1", ""]) });

    expect(await runAliasInteractive(ctx, io)).toBe(0);
    expect(existsSync(join(ctx.home, ".local", "bin", "fixture"))).toBe(true);
  });

  it("cancelling the pick creates no shim", async () => {
    const { ctx } = makeCtx();
    seed(ctx, [stdioServer("fixture")]);
    const io = memIo({ readLine: lineReader([""]) });

    expect(await runAliasInteractive(ctx, io)).toBe(0);

    expect(io.outText()).toContain("Cancelled");
    expect(existsSync(join(ctx.home, ".local", "bin"))).toBe(false);
  });
});

describe("stats --reset confirmation", () => {
  async function seedUsage(ctx: FsContext): Promise<string> {
    const file = statsPath(ctx);
    await appendEvent(file, {
      ts: "2026-12-09T10:00:00.000Z",
      serverId: "srv",
      tool: "echo",
      ok: true,
      durationMs: 5,
      requestBytes: 10,
      responseBytes: 20,
      truncated: false,
    });
    expect(existsSync(file)).toBe(true);
    return file;
  }

  it("declined confirm keeps usage.jsonl", async () => {
    const { ctx } = makeCtx();
    const file = await seedUsage(ctx);
    const io = memIo({ readLine: lineReader(["n"]) });

    expect(await runStats(ctx, io, { reset: true })).toBe(0);

    expect(io.outText()).toContain("Cancelled — usage stats kept.");
    expect(existsSync(file)).toBe(true);
  });

  it("accepted confirm deletes usage.jsonl", async () => {
    const { ctx } = makeCtx();
    const file = await seedUsage(ctx);
    const io = memIo({ readLine: lineReader(["y"]) });

    expect(await runStats(ctx, io, { reset: true })).toBe(0);

    expect(io.outText()).toContain("Stats cleared.");
    expect(existsSync(file)).toBe(false);
  });

  it("non-TTY reset deletes without prompting", async () => {
    const { ctx } = makeCtx();
    const file = await seedUsage(ctx);
    const io = memIo({ isTTY: false });

    expect(await runStats(ctx, io, { reset: true })).toBe(0);

    expect(io.outText()).toContain("Stats cleared.");
    expect(existsSync(file)).toBe(false);
  });

  it("--yes reset deletes without prompting even on a TTY", async () => {
    const { ctx } = makeCtx();
    const file = await seedUsage(ctx);
    const io = memIo();

    expect(await runStats(ctx, io, { reset: true, yes: true })).toBe(0);

    expect(io.outText()).toContain("Stats cleared.");
    expect(existsSync(file)).toBe(false);
    expect(io.errText()).not.toContain("[y/N]");
  });
});
