import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeAdapter, claudeGlobalPaths, claudeProjectPaths } from "../../src/adapters/claude.js";
import { codexAdapter, codexGlobalPaths } from "../../src/adapters/codex.js";
import { cursorAdapter, cursorProjectPaths } from "../../src/adapters/cursor.js";
import { opencodeAdapter, opencodeGlobalPaths } from "../../src/adapters/opencode.js";
import { sanitizeJsonc } from "../../src/adapters/common.js";
import type { FsContext } from "../../src/core/types.js";

function ctx(): FsContext {
  const root = mkdtempSync(join(tmpdir(), "mcp2cli-adapters-"));
  return {
    home: join(root, "home"),
    cwd: join(root, "project"),
    platform: process.platform,
    env: {},
  };
}

describe("claude adapter", () => {
  it("candidate paths cover global and project config", () => {
    const c = ctx();
    expect(claudeGlobalPaths(c)).toEqual([join(c.home, ".claude.json")]);
    expect(claudeProjectPaths(c)).toEqual([join(c.cwd, ".mcp.json")]);
  });

  it("parses stdio + http entries, disabled flag, scope, and redacts summaries", () => {
    const c = ctx();
    claudeAdapter.candidatePaths(c);
    const file = join(c.home, ".claude.json");
    const content = JSON.stringify({
      mcpServers: {
        fs: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          env: { SECRET_TOKEN: "super-secret-value" },
        },
        remote: {
          url: "https://example.com/mcp?token=abc123",
          headers: { Authorization: "Bearer secret-header" },
        },
        keyed: { command: "srv", args: ["--api-key", "sk-live-123", "--verbose"] },
        off: { command: "npx", args: ["srv"], disabled: true },
      },
    });
    const servers = claudeAdapter.parse(file, content);
    expect(servers.map((s) => s.name)).toEqual(["fs", "remote", "keyed", "off"]);

    const fs = servers[0]!;
    expect(fs.transport).toMatchObject({ kind: "stdio", command: "npx" });
    expect(fs.enabled).toBe(true);
    expect(fs.source.scope).toBe("global");
    expect(fs.displaySummary).not.toContain("super-secret-value");

    const remote = servers[1]!;
    expect(remote.transport).toMatchObject({ kind: "http", url: "https://example.com/mcp?token=abc123" });
    expect(remote.displaySummary).toBe("http: https://example.com/mcp");
    expect(remote.displaySummary).not.toContain("secret-header");

    expect(servers[2]!.displaySummary).toContain("--api-key ***");
    expect(servers[2]!.displaySummary).not.toContain("sk-live-123");
    expect(servers[3]!.enabled).toBe(false);
  });

  it("tags project .mcp.json as project scope rooted at cwd", () => {
    const c = ctx();
    claudeAdapter.candidatePaths(c);
    const servers = claudeAdapter.parse(
      join(c.cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { local: { command: "srv" } } }),
    );
    expect(servers[0]!.source.scope).toBe("project");
    expect(servers[0]!.source.projectRoot).toBe(c.cwd);
  });

  it("returns [] for invalid content", () => {
    const c = ctx();
    claudeAdapter.candidatePaths(c);
    expect(claudeAdapter.parse(join(c.home, ".claude.json"), "not json")).toEqual([]);
    expect(claudeAdapter.parse(join(c.home, ".claude.json"), "{}")).toEqual([]);
  });
});

describe("cursor adapter", () => {
  it("parses project .cursor/mcp.json with project scope", () => {
    const c = ctx();
    cursorAdapter.candidatePaths(c);
    expect(cursorProjectPaths(c)).toEqual([join(c.cwd, ".cursor", "mcp.json")]);
    const servers = cursorAdapter.parse(
      join(c.cwd, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { gh: { command: "npx", args: ["gh-mcp"] } } }),
    );
    expect(servers).toHaveLength(1);
    expect(servers[0]!.source.scope).toBe("project");
    expect(servers[0]!.source.projectRoot).toBe(c.cwd);
  });
});

describe("codex adapter", () => {
  it("parses TOML stdio + http with bearer_token_env_var", () => {
    const c = ctx();
    codexAdapter.candidatePaths(c);
    expect(codexGlobalPaths(c)).toEqual([join(c.home, ".codex", "config.toml")]);
    const toml = [
      "[mcp_servers.local]",
      'command = "npx"',
      'args = ["-y", "srv-pkg"]',
      "",
      "[mcp_servers.local.env]",
      'MODE = "test"',
      "",
      "[mcp_servers.remote]",
      'url = "https://example.com/mcp"',
      'bearer_token_env_var = "MY_TOKEN"',
      "",
      "[mcp_servers.off]",
      'command = "srv"',
      "enabled = false",
      "",
    ].join("\n");
    const servers = codexAdapter.parse(join(c.home, ".codex", "config.toml"), toml);
    expect(servers.map((s) => s.name)).toEqual(["local", "remote", "off"]);
    expect(servers[0]!.transport).toMatchObject({
      kind: "stdio",
      command: "npx",
      env: { MODE: "test" },
    });
    expect(servers[0]!.source.scope).toBe("global");
    expect(servers[1]!.transport).toMatchObject({
      kind: "http",
      headers: { Authorization: "Bearer ${MY_TOKEN}" },
    });
    expect(servers[2]!.enabled).toBe(false);
  });

  it("returns [] for malformed TOML", () => {
    const c = ctx();
    codexAdapter.candidatePaths(c);
    expect(codexAdapter.parse(join(c.home, ".codex", "config.toml"), "[mcp_servers")).toEqual([]);
  });
});

describe("opencode adapter", () => {
  it("parses global config incl. JSONC, command arrays, remote, disabled", () => {
    const c = ctx();
    opencodeAdapter.candidatePaths(c);
    // Global base is %APPDATA% on win32, $XDG_CONFIG_HOME/~/.config elsewhere
    // (ctx env is empty here, so the fallbacks apply).
    const globalConfig =
      c.platform === "win32"
        ? join(c.home, "AppData", "Roaming", "opencode", "opencode.json")
        : join(c.home, ".config", "opencode", "opencode.json");
    expect(opencodeGlobalPaths(c)[0]).toBe(globalConfig);
    const content = `{
      // comment
      "mcp": {
        "local1": {
          "type": "local",
          "command": ["npx", "-y", "srv-pkg"],
          "environment": { "KEY": "val" },
        },
        "remote1": { "type": "remote", "url": "https://example.com/mcp", "enabled": false },
      },
    }`;
    const servers = opencodeAdapter.parse(globalConfig, content);
    expect(servers.map((s) => s.name)).toEqual(["local1", "remote1"]);
    expect(servers[0]!.transport).toMatchObject({
      kind: "stdio",
      command: "npx",
      args: ["-y", "srv-pkg"],
      env: { KEY: "val" },
    });
    expect(servers[0]!.source.scope).toBe("global");
    expect(servers[1]!.transport).toMatchObject({ kind: "http" });
    expect(servers[1]!.enabled).toBe(false);
  });
});

describe("jsonc sanitizer", () => {
  it("keeps // inside strings and strips real comments + trailing commas", () => {
    const out = sanitizeJsonc('{"url": "https://example.com//x", /* c */ "a": 1,}');
    expect(JSON.parse(out)).toEqual({ url: "https://example.com//x", a: 1 });
  });
});
