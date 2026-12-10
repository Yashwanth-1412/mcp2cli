import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { cacheDir, registryPath } from "../../src/core/paths.js";
import {
  fingerprint,
  SOURCE_REF_SENTINEL,
  saveRegistry,
} from "../../src/registry/registry.js";
import { expandedResolvedServer } from "../../src/registry/resolve.js";
import { saveSchemaCache } from "../../src/schema/cache.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-mute-test-"));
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
      CI: undefined,
      MCP2CLI_NO_INTERACTIVE: undefined,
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

/** Seed one opencode fixture server; returns its config path + original bytes. */
function seedOpencodeFixture(ctx: FsContext): { cfgPath: string; original: string } {
  const cfgDir = join(ctx.home, ".config", "opencode");
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "opencode.json");
  const original = `${JSON.stringify(
    {
      mcp: {
        fixture: { type: "local", command: ["npx", "tsx", "server.ts"], enabled: true },
      },
    },
    null,
    2,
  )}\n`;
  writeFileSync(cfgPath, original, "utf8");
  seed(
    ctx,
    baseServer({
      sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "global" }],
    }),
  );
  return { cfgPath, original };
}

function readEnabled(cfgPath: string): boolean | undefined {
  const doc = JSON.parse(readFileSync(cfgPath, "utf8")) as {
    mcp: Record<string, { enabled?: boolean }>;
  };
  return doc.mcp.fixture?.enabled;
}

/** Seed two opencode fixture servers in one config; returns its config path. */
function seedTwoOpencodeFixture(ctx: FsContext): { cfgPath: string; original: string } {
  const cfgDir = join(ctx.home, ".config", "opencode");
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "opencode.json");
  const original = `${JSON.stringify(
    {
      mcp: {
        fixture: { type: "local", command: ["npx", "tsx", "server.ts"], enabled: true },
        other: { type: "local", command: ["other"], enabled: true },
      },
    },
    null,
    2,
  )}\n`;
  writeFileSync(cfgPath, original, "utf8");
  saveRegistry(ctx, {
    version: 1,
    servers: [
      baseServer({
        sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "global" }],
      }),
      baseServer({
        id: "other",
        name: "other",
        sourceRefs: [{ harness: "opencode", path: cfgPath, key: "other", scope: "global" }],
      }),
    ],
  });
  return { cfgPath, original };
}

function readEnabledFor(cfgPath: string, key: string): boolean | undefined {
  const doc = JSON.parse(readFileSync(cfgPath, "utf8")) as {
    mcp: Record<string, { enabled?: boolean }>;
  };
  return doc.mcp[key]?.enabled;
}

function seed(ctx: FsContext, server: ServerDef): void {
  saveRegistry(ctx, { version: 1, servers: [server] });
}

function baseServer(overrides: Partial<ServerDef> = {}): ServerDef {
  return {
    id: "fixture",
    name: "fixture",
    transport: { kind: "stdio", command: "npx", args: [], env: {} },
    enabled: true,
    sourceRefs: [],
    fingerprint: "test-seed",
    ...overrides,
  };
}

describe("mute/unmute (opencode disable-flag)", () => {
  it("mutes via enabled=false and restores byte-identical when untouched", async () => {
    const { ctx } = makeCtx();
    const cfgDir = join(ctx.home, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "opencode.json");
    const original = `${JSON.stringify(
      {
        mcp: {
          fixture: { type: "local", command: ["npx", "tsx", "server.ts"], enabled: true },
          other: { type: "local", command: ["other"], enabled: true },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "global" }],
      }),
    );

    const ioMute = memIo();
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, ioMute)).toBe(0);
    const muted = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      mcp: Record<string, { enabled?: boolean }>;
    };
    expect(muted.mcp.fixture?.enabled).toBe(false);
    expect(muted.mcp.other?.enabled).toBe(true);

    const ioList = memIo();
    expect(await main(["node", "mcp2cli", "muted"], ctx, ioList)).toBe(0);
    expect(ioList.outText()).toContain("fixture");

    const ioUnmute = memIo();
    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, ioUnmute)).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("reports a natively disabled entry instead of failing to locate it", async () => {
    const { ctx } = makeCtx();
    const cfgDir = join(ctx.home, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "opencode.json");
    const original = `${JSON.stringify(
      {
        mcp: {
          fixture: { type: "local", command: ["npx", "tsx", "server.ts"], enabled: false },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "global" }],
      }),
    );

    const ioMute = memIo();
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, ioMute)).toBe(0);
    expect(ioMute.outText()).toContain("already disabled");
    expect(readFileSync(cfgPath, "utf8")).toBe(original);

    // mcp2cli changed nothing, so it recorded no mute to undo.
    const ioUnmute = memIo();
    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, ioUnmute)).toBe(0);
    expect(ioUnmute.outText()).toContain("not muted");
  });

  it("merges the entry back when the config was edited while muted", async () => {
    const { ctx } = makeCtx();
    const cfgDir = join(ctx.home, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "opencode.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcp: { fixture: { type: "local", command: ["npx"], enabled: true } },
      }),
      "utf8",
    );
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "global" }],
      }),
    );
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);

    // User edits the config while muted: adds an unrelated top-level key.
    const edited = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    edited.theme = "dark";
    writeFileSync(cfgPath, JSON.stringify(edited), "utf8");

    const io = memIo();
    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, io)).toBe(0);
    const restored = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      theme?: string;
      mcp: Record<string, { enabled?: boolean }>;
    };
    expect(restored.mcp.fixture?.enabled).toBe(true);
    expect(restored.theme).toBe("dark");
  });
});

describe("mute/unmute (claude remove-entry + codex toml)", () => {
  it("removes and restores a Claude mcpServers entry", async () => {
    const { ctx } = makeCtx();
    const cfgPath = join(ctx.home, ".claude.json");
    const original = `${JSON.stringify(
      {
        mcpServers: {
          fixture: { command: "npx", args: ["srv"] },
          other: { command: "other" },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "claude-code", path: cfgPath, key: "fixture", scope: "global" }],
      }),
    );

    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    const muted = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(muted.mcpServers.fixture).toBeUndefined();
    expect(muted.mcpServers.other).toEqual({ command: "other" });

    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, memIo())).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("toggles enabled=false in Codex TOML and restores bytes", async () => {
    const { ctx } = makeCtx();
    const cfgDir = join(ctx.home, ".codex");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.toml");
    const original = '[mcp_servers.fixture]\ncommand = "npx"\nargs = []\n\n[mcp_servers.other]\ncommand = "other"\n';
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "codex", path: cfgPath, key: "fixture", scope: "global" }],
      }),
    );

    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    const muted = readFileSync(cfgPath, "utf8");
    expect(muted).toContain("enabled = false");
    expect(muted).toContain('[mcp_servers.other]');

    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, memIo())).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("rejects muting a manual-only server", async () => {
    const { ctx } = makeCtx();
    seed(
      ctx,
      baseServer({
        sourceRefs: [
          { harness: "manual", path: registryPath(ctx), key: "fixture", scope: "global" },
        ],
      }),
    );
    const io = memIo();
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, io)).toBe(1);
    expect(io.errText()).toContain("no harness config entry to mute");
  });
});

describe("mute/unmute (cursor remove-entry)", () => {
  it("removes and restores a Cursor mcpServers entry byte-identically", async () => {
    const { ctx } = makeCtx();
    const cfgDir = join(ctx.home, ".cursor");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "mcp.json");
    const original = `${JSON.stringify(
      {
        mcpServers: {
          fixture: { command: "npx", args: ["srv"] },
          other: { command: "other" },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "cursor", path: cfgPath, key: "fixture", scope: "global" }],
      }),
    );

    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    const muted = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(muted.mcpServers.fixture).toBeUndefined();
    expect(muted.mcpServers.other).toEqual({ command: "other" });

    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, memIo())).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });
});

describe("mute/unmute (project scope)", () => {
  it("toggles enabled=false in a project opencode.json and restores bytes", async () => {
    const { ctx } = makeCtx();
    const cfgPath = join(ctx.cwd, "opencode.json");
    const original = `${JSON.stringify(
      {
        mcp: {
          fixture: { type: "local", command: ["npx", "tsx", "server.ts"], enabled: true },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "opencode", path: cfgPath, key: "fixture", scope: "project" }],
      }),
    );

    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    const muted = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      mcp: Record<string, { enabled?: boolean }>;
    };
    expect(muted.mcp.fixture?.enabled).toBe(false);

    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, memIo())).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("removes and restores a Claude project .mcp.json entry", async () => {
    const { ctx } = makeCtx();
    const cfgPath = join(ctx.cwd, ".mcp.json");
    const original = `${JSON.stringify(
      { mcpServers: { fixture: { command: "npx", args: ["srv"] } } },
      null,
      2,
    )}\n`;
    writeFileSync(cfgPath, original, "utf8");
    seed(
      ctx,
      baseServer({
        sourceRefs: [{ harness: "claude-code", path: cfgPath, key: "fixture", scope: "project" }],
      }),
    );

    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    const muted = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(muted.mcpServers.fixture).toBeUndefined();

    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, memIo())).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });
});

describe("slash install/uninstall", () => {
  it("writes claude/opencode commands and a cursor rule; uninstall removes them", async () => {
    const { ctx } = makeCtx();
    // Pin the OpenCode config base (APPDATA on win32, XDG_CONFIG_HOME
    // otherwise) inside the fake home so the test is hermetic.
    const xdgConfigHome = join(ctx.home, ".config");
    const appData = join(ctx.home, "AppData", "Roaming");
    ctx.env.XDG_CONFIG_HOME = xdgConfigHome;
    ctx.env.APPDATA = appData;
    const opencodeDir =
      ctx.platform === "win32" ? join(appData, "opencode") : join(xdgConfigHome, "opencode");
    mkdirSync(join(ctx.home, ".claude"), { recursive: true });
    mkdirSync(opencodeDir, { recursive: true });
    mkdirSync(join(ctx.home, ".cursor"), { recursive: true });

    const io = memIo();
    expect(await main(["node", "mcp2cli", "slash", "install"], ctx, io)).toBe(0);
    const claudeMute = join(ctx.home, ".claude", "skills", "mcp2cli-mute", "SKILL.md");
    const claudeUnmute = join(ctx.home, ".claude", "skills", "mcp2cli-unmute", "SKILL.md");
    const opencodeMute = join(opencodeDir, "commands", "mcp2cli-mute.md");
    const opencodeUnmute = join(opencodeDir, "commands", "mcp2cli-unmute.md");
    const cursorMute = join(ctx.home, ".cursor", "commands", "mcp2cli-mute.md");
    const cursorRule = join(ctx.home, ".cursor", "rules", "mcp2cli.mdc");
    const claudeMuteText = readFileSync(claudeMute, "utf8");
    expect(claudeMuteText).toContain("mcp2cli mute <server>");
    expect(claudeMuteText).toContain("disable-model-invocation: true");
    expect(claudeMuteText).toContain("Bash(mcp2cli mute *)");
    expect(existsSync(claudeUnmute)).toBe(true);
    const opencodeMuteText = readFileSync(opencodeMute, "utf8");
    expect(opencodeMuteText).toContain("description:");
    expect(opencodeMuteText).not.toContain("argument-hint");
    expect(opencodeMuteText).not.toContain("disable-model-invocation");
    expect(existsSync(opencodeUnmute)).toBe(true);
    expect(readFileSync(cursorMute, "utf8")).toContain("mcp2cli mute <server>");
    expect(readFileSync(cursorRule, "utf8")).toContain("alwaysApply: true");
    // Legacy locations are uninstall-only: install must not create them.
    expect(existsSync(join(ctx.home, ".claude", "commands", "mcp2cli-mute.md"))).toBe(false);
    expect(existsSync(join(opencodeDir, "command", "mcp2cli-mute.md"))).toBe(false);

    const ioOff = memIo();
    expect(await main(["node", "mcp2cli", "slash", "uninstall"], ctx, ioOff)).toBe(0);
    expect(existsSync(claudeMute)).toBe(false);
    expect(existsSync(claudeUnmute)).toBe(false);
    expect(existsSync(opencodeMute)).toBe(false);
    expect(existsSync(opencodeUnmute)).toBe(false);
    expect(existsSync(cursorMute)).toBe(false);
    expect(existsSync(cursorRule)).toBe(false);
  });

  it("never overwrites a foreign slash-command file", async () => {
    const { ctx } = makeCtx();
    const skillDir = join(ctx.home, ".claude", "skills", "mcp2cli-mute");
    mkdirSync(skillDir, { recursive: true });
    const foreign = join(skillDir, "SKILL.md");
    writeFileSync(foreign, "mine\n", "utf8");

    const io = memIo();
    expect(await main(["node", "mcp2cli", "slash", "install"], ctx, io)).toBe(0);
    expect(readFileSync(foreign, "utf8")).toBe("mine\n");
    expect(io.errText()).toContain("skipped");

    expect(await main(["node", "mcp2cli", "slash", "uninstall"], ctx, memIo())).toBe(0);
    expect(readFileSync(foreign, "utf8")).toBe("mine\n");
  });

  it("uninstall removes legacy generated locations", async () => {
    const { ctx } = makeCtx();
    const xdgConfigHome = join(ctx.home, ".config");
    const appData = join(ctx.home, "AppData", "Roaming");
    ctx.env.XDG_CONFIG_HOME = xdgConfigHome;
    ctx.env.APPDATA = appData;
    const opencodeDir =
      ctx.platform === "win32" ? join(appData, "opencode") : join(xdgConfigHome, "opencode");
    const marker = "<!-- generated by mcp2cli slash install -->\n";
    const legacyClaude = join(ctx.home, ".claude", "commands", "mcp2cli-mute.md");
    const legacyOpencode = join(opencodeDir, "command", "mcp2cli-mute.md");
    mkdirSync(join(ctx.home, ".claude", "commands"), { recursive: true });
    mkdirSync(join(opencodeDir, "command"), { recursive: true });
    writeFileSync(legacyClaude, marker, "utf8");
    writeFileSync(legacyOpencode, marker, "utf8");

    expect(await main(["node", "mcp2cli", "slash", "uninstall"], ctx, memIo())).toBe(0);
    expect(existsSync(legacyClaude)).toBe(false);
    expect(existsSync(legacyOpencode)).toBe(false);
  });

  it("installs project-level slash files with --project and leaves global dirs alone", async () => {
    const { ctx } = makeCtx();
    // Project harness signals in cwd: .mcp.json (claude), opencode.json, .cursor/.
    writeFileSync(join(ctx.cwd, ".mcp.json"), "{}\n", "utf8");
    writeFileSync(join(ctx.cwd, "opencode.json"), "{}\n", "utf8");
    mkdirSync(join(ctx.cwd, ".cursor"), { recursive: true });

    expect(await main(["node", "mcp2cli", "slash", "install", "--project"], ctx, memIo())).toBe(0);
    const claudeSkill = join(ctx.cwd, ".claude", "skills", "mcp2cli-mute", "SKILL.md");
    const opencodeCmd = join(ctx.cwd, ".opencode", "commands", "mcp2cli-mute.md");
    const cursorCmd = join(ctx.cwd, ".cursor", "commands", "mcp2cli-mute.md");
    const cursorRule = join(ctx.cwd, ".cursor", "rules", "mcp2cli.mdc");
    expect(readFileSync(claudeSkill, "utf8")).toContain("disable-model-invocation: true");
    expect(existsSync(opencodeCmd)).toBe(true);
    expect(existsSync(cursorCmd)).toBe(true);
    expect(readFileSync(cursorRule, "utf8")).toContain("alwaysApply: true");
    // Global (home) dirs untouched by a project install.
    expect(existsSync(join(ctx.home, ".claude", "skills", "mcp2cli-mute", "SKILL.md"))).toBe(false);

    expect(await main(["node", "mcp2cli", "slash", "uninstall", "--project"], ctx, memIo())).toBe(0);
    expect(existsSync(claudeSkill)).toBe(false);
    expect(existsSync(opencodeCmd)).toBe(false);
    expect(existsSync(cursorCmd)).toBe(false);
    expect(existsSync(cursorRule)).toBe(false);
  });
});

describe("mute/unmute interactive + --json (two ways)", () => {
  it("TTY bare mute picks by number and confirms", async () => {
    const { ctx } = makeCtx();
    const { cfgPath } = seedOpencodeFixture(ctx);
    const io = memIo({ isTTY: true, readLine: lineReader(["1", "y"]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, io)).toBe(0);
    expect(readEnabled(cfgPath)).toBe(false);
    expect(io.errText()).toContain("[y/N]");
  });

  it("TTY bare mute cancels on empty answer and on declined confirm", async () => {
    const { ctx } = makeCtx();
    const { cfgPath, original } = seedOpencodeFixture(ctx);
    const ioCancel = memIo({ isTTY: true, readLine: lineReader([""]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, ioCancel)).toBe(0);
    expect(ioCancel.outText()).toContain("Cancelled");
    expect(readFileSync(cfgPath, "utf8")).toBe(original);

    const ioDecline = memIo({ isTTY: true, readLine: lineReader(["fixture", "n"]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, ioDecline)).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("TTY bare unmute picks from muted servers", async () => {
    const { ctx } = makeCtx();
    const { cfgPath, original } = seedOpencodeFixture(ctx);
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    const io = memIo({ isTTY: true, readLine: lineReader(["1", "yes"]) });
    expect(await main(["node", "mcp2cli", "unmute"], ctx, io)).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("non-TTY bare mute/unmute is a usage error, never a prompt", async () => {
    const { ctx } = makeCtx();
    seedOpencodeFixture(ctx);
    const ioMute = memIo();
    expect(await main(["node", "mcp2cli", "mute"], ctx, ioMute)).toBe(2);
    expect(ioMute.errText()).toContain("requires a server id");
    const ioUnmute = memIo();
    expect(await main(["node", "mcp2cli", "unmute"], ctx, ioUnmute)).toBe(2);
    expect(ioUnmute.errText()).toContain("requires a server id");
  });

  it("--json gives structured results for agents/scripts", async () => {
    const { ctx } = makeCtx();
    const { cfgPath, original } = seedOpencodeFixture(ctx);

    const ioMute = memIo();
    expect(await main(["node", "mcp2cli", "mute", "fixture", "--json"], ctx, ioMute)).toBe(0);
    const mutedResult = JSON.parse(ioMute.outText()) as {
      server: string;
      status: string;
      files: { path: string; harness: string; mode: string }[];
    };
    expect(mutedResult).toMatchObject({ server: "fixture", status: "muted" });
    expect(mutedResult.files).toHaveLength(1);
    expect(mutedResult.files[0]).toMatchObject({ harness: "opencode", mode: "disable-flag" });
    expect(readEnabled(cfgPath)).toBe(false);

    const ioMuted = memIo();
    expect(await main(["node", "mcp2cli", "muted", "--json"], ctx, ioMuted)).toBe(0);
    const mutedList = JSON.parse(ioMuted.outText()) as {
      muted: { server: string; files: string[] }[];
    };
    expect(mutedList.muted).toHaveLength(1);
    expect(mutedList.muted[0]?.server).toBe("fixture");

    const ioUnmute = memIo();
    expect(await main(["node", "mcp2cli", "unmute", "fixture", "--json"], ctx, ioUnmute)).toBe(0);
    expect(JSON.parse(ioUnmute.outText())).toMatchObject({ server: "fixture", status: "unmuted" });
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });

  it("--json without a server is a usage error (agents must be explicit)", async () => {
    const { ctx } = makeCtx();
    seedOpencodeFixture(ctx);
    const io = memIo({ isTTY: true, readLine: lineReader(["1", "y"]) });
    expect(await main(["node", "mcp2cli", "mute", "--json"], ctx, io)).toBe(2);
    expect(io.errText()).toContain("requires a server id");
  });

  it("TTY bare mute multi-selects via range 1-2", async () => {
    const { ctx } = makeCtx();
    const { cfgPath } = seedTwoOpencodeFixture(ctx);
    const io = memIo({ isTTY: true, readLine: lineReader(["1-2", "y"]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, io)).toBe(0);
    expect(readEnabledFor(cfgPath, "fixture")).toBe(false);
    expect(readEnabledFor(cfgPath, "other")).toBe(false);
    expect(io.errText()).toContain("Mute which servers?");
    expect(io.errText()).toContain("OpenCode (global)");
    expect(io.errText()).toContain("1) fixture");
    expect(io.errText()).toContain("2) other");
    expect(io.outText()).not.toContain("1) fixture");
    expect(io.errText()).toContain("Mute 2 server(s) (fixture, other)?");
    expect(io.errText()).toContain("[y/N]");
    expect(io.outText()).toContain("Muted 2 server(s): fixture, other.");
  });

  it("TTY bare mute multi-selects via the all token", async () => {
    const { ctx } = makeCtx();
    const { cfgPath } = seedTwoOpencodeFixture(ctx);
    const io = memIo({ isTTY: true, readLine: lineReader(["all", "y"]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, io)).toBe(0);
    expect(readEnabledFor(cfgPath, "fixture")).toBe(false);
    expect(readEnabledFor(cfgPath, "other")).toBe(false);
  });

  it("TTY bare mute excludes already-muted servers from the picker", async () => {
    const { ctx } = makeCtx();
    const { cfgPath } = seedTwoOpencodeFixture(ctx);
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
    expect(readEnabledFor(cfgPath, "fixture")).toBe(false);
    expect(readEnabledFor(cfgPath, "other")).toBe(true);

    const io = memIo({ isTTY: true, readLine: lineReader(["all", "y"]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, io)).toBe(0);
    // "all" muted only the remaining candidate; fixture was already muted.
    expect(readEnabledFor(cfgPath, "other")).toBe(false);
    expect(readEnabledFor(cfgPath, "fixture")).toBe(false);
    expect(io.errText()).toContain("1) other");
    expect(io.errText()).not.toMatch(/^\s*\d+\) fixture(?:\s|$)/m);
    expect(io.errText()).toContain("Mute 1 server(s) (other)?");
  });

  it("TTY bare mute re-prompts on an invalid token, then succeeds", async () => {
    const { ctx } = makeCtx();
    const { cfgPath } = seedOpencodeFixture(ctx);
    const io = memIo({ isTTY: true, readLine: lineReader(["bogus", "1", "y"]) });
    expect(await main(["node", "mcp2cli", "mute"], ctx, io)).toBe(0);
    expect(io.errText()).toContain("bogus");
    expect(io.errText().split("Mute which servers?").length - 1).toBe(2);
    expect(readEnabled(cfgPath)).toBe(false);
  });
});

describe("mute seams (P0-1 fallback, P0-2 permissions, P0-3a manifest-only unmute)", () => {
  it(
    "P0-1: a muted Claude server with env secrets still resolves from the backup, and the CLI still calls it",
    async () => {
      const { ctx } = makeCtx();
      ctx.env.MCP2CLI_DAEMON = "off";
      const cfgPath = join(ctx.home, ".claude.json");
      const original = `${JSON.stringify(
        {
          mcpServers: {
            fixture: {
              command: "npx",
              args: ["tsx", FIXTURE_SCRIPT],
              env: { TOKEN: "placeholder-secret" },
            },
            other: { command: "other" },
          },
        },
        null,
        2,
      )}\n`;
      writeFileSync(cfgPath, original, "utf8");
      const def = baseServer({
        transport: {
          kind: "stdio",
          command: "npx",
          args: ["tsx", FIXTURE_SCRIPT],
          env: { TOKEN: SOURCE_REF_SENTINEL },
        },
        sourceRefs: [{ harness: "claude-code", path: cfgPath, key: "fixture", scope: "global" }],
      });
      seed(ctx, def);
      // Seeded schema (feedback.test.ts pattern) so the CLI call below goes
      // straight to the (direct-spawn) tool call without a probe spawn.
      saveSchemaCache(ctx, "fixture", [
        {
          name: "echo_text",
          description: "Echo text back with an uppercase variant.",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
      ]);

      expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);
      const muted = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(muted.mcpServers.fixture).toBeUndefined();

      // Mute removed the live entry, so resolution must fall back to the
      // pre-mute backup instead of throwing.
      const resolved = expandedResolvedServer(ctx, def);
      expect(resolved.transport.kind).toBe("stdio");
      if (resolved.transport.kind === "stdio") {
        expect(resolved.transport.env.TOKEN).toBe("placeholder-secret");
      }
      // Fix 2 seam: the resolved def's fingerprint covers the live transport.
      expect(resolved.fingerprint).toBe(fingerprint(resolved.transport));

      const ioEcho = memIo();
      expect(
        await main(["node", "mcp2cli", "fixture", "echo_text", "--text", "hello"], ctx, ioEcho),
      ).toBe(0);
      expect(JSON.parse(ioEcho.outText())).toEqual({ text: "hello", upper: "HELLO" });
    },
    120_000,
  );

  it("P0-2: backup and manifest are 0600 inside a 0700 muted dir", async () => {
    const { ctx } = makeCtx();
    seedOpencodeFixture(ctx);
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);

    const dir = join(cacheDir(ctx), "muted", "fixture");
    const backupName = readdirSync(dir).find((name) => name.startsWith("original-"));
    expect(backupName).toBeDefined();
    // POSIX mode bits are not honored on Windows (files report 0666-ish).
    if (process.platform !== "win32") {
      expect(statSync(join(dir, backupName!)).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "manifest.json")).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("P0-3a: unmute restores from the manifest alone after the registry entry is removed", async () => {
    const { ctx } = makeCtx();
    const { cfgPath, original } = seedOpencodeFixture(ctx);
    expect(await main(["node", "mcp2cli", "mute", "fixture"], ctx, memIo())).toBe(0);

    saveRegistry(ctx, { version: 1, servers: [] });
    const io = memIo();
    expect(await main(["node", "mcp2cli", "unmute", "fixture"], ctx, io)).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(original);
  });
});
