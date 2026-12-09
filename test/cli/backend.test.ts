import { describe, expect, it } from "vitest";
import { backendKind, createBackend, daemonEnabled, daemonMode } from "../../src/cli/backend.js";
import { DaemonBackend } from "../../src/client/daemonBackend.js";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";
import type { FsContext } from "../../src/core/types.js";

function ctx(env: Record<string, string>): FsContext {
  return { home: "/tmp/home", cwd: "/tmp/work", platform: process.platform, env };
}

describe("daemon mode resolution", () => {
  it("defaults to auto (enabled) when MCP2CLI_DAEMON is unset", () => {
    expect(daemonMode(ctx({}))).toBe("auto");
    expect(daemonEnabled(ctx({}))).toBe(true);
  });

  it("honors explicit off values", () => {
    for (const value of ["0", "false", "off", "never", "FALSE"]) {
      expect(daemonMode(ctx({ MCP2CLI_DAEMON: value }))).toBe("off");
      expect(daemonEnabled(ctx({ MCP2CLI_DAEMON: value }))).toBe(false);
    }
  });

  it("honors explicit on values", () => {
    for (const value of ["1", "true", "TRUE"]) {
      expect(daemonMode(ctx({ MCP2CLI_DAEMON: value }))).toBe("on");
    }
    expect(daemonMode(ctx({ MCP2CLI_DAEMON: "auto" }))).toBe("auto");
  });

  it("per-server daemon flag overrides the environment", () => {
    expect(daemonMode(ctx({ MCP2CLI_DAEMON: "1" }), { daemon: false })).toBe("off");
    expect(daemonMode(ctx({ MCP2CLI_DAEMON: "0" }), { daemon: true })).toBe("on");
    expect(daemonMode(ctx({}), { daemon: false })).toBe("off");
    expect(daemonMode(ctx({}), { daemon: true })).toBe("on");
  });
});

describe("createBackend", () => {
  it("auto falls back to direct spawn when the daemon entry is not built (source/tsx runs)", () => {
    // Under vitest the sibling entry is src/daemon/server.js, which does
    // not exist (only server.ts), so auto resolves to direct immediately.
    expect(backendKind(ctx({}))).toBe("direct");
    expect(createBackend(ctx({}))).toBeInstanceOf(DirectSpawnBackend);
    expect(createBackend(ctx({ MCP2CLI_DAEMON: "auto" }))).toBeInstanceOf(DirectSpawnBackend);
  });

  it("explicit on selects the daemon backend", () => {
    expect(backendKind(ctx({ MCP2CLI_DAEMON: "1" }))).toBe("daemon");
    expect(createBackend(ctx({ MCP2CLI_DAEMON: "1" }))).toBeInstanceOf(DaemonBackend);
    expect(createBackend(ctx({ MCP2CLI_DAEMON: "true" }))).toBeInstanceOf(DaemonBackend);
  });

  it("per-server flags override env selection", () => {
    expect(createBackend(ctx({ MCP2CLI_DAEMON: "1" }), { daemon: false })).toBeInstanceOf(
      DirectSpawnBackend,
    );
    expect(createBackend(ctx({ MCP2CLI_DAEMON: "0" }), { daemon: true })).toBeInstanceOf(
      DaemonBackend,
    );
    expect(backendKind(ctx({}), { daemon: true })).toBe("daemon");
    expect(backendKind(ctx({ MCP2CLI_DAEMON: "1" }), { daemon: false })).toBe("direct");
  });
});

describe("oauth header resolver", () => {
  it("is defined when env off; stdio and unflagged http resolve to no headers without network", async () => {
    const { createOAuthHeaderResolver, oauthEnabledFromEnv } = await import(
      "../../src/auth/oauth.js"
    );
    expect(oauthEnabledFromEnv({})).toBe(false);
    expect(oauthEnabledFromEnv({ MCP2CLI_DAEMON: "1" })).toBe(false);
    expect(oauthEnabledFromEnv({ MCP2CLI_OAUTH: "1" })).toBe(true);
    const resolver = createOAuthHeaderResolver(ctx({}));
    expect(resolver).toBeDefined();
    const headers = await resolver!({
      id: "local",
      name: "local",
      enabled: true,
      sourceRefs: [],
      fingerprint: "x",
      transport: { kind: "stdio", command: "srv", args: [], env: {} },
    });
    expect(headers).toEqual({});
    const httpHeaders = await resolver!({
      id: "remote",
      name: "remote",
      enabled: true,
      sourceRefs: [],
      fingerprint: "y",
      transport: { kind: "http", url: "https://127.0.0.1:9/mcp", headers: {} },
    });
    expect(httpHeaders).toEqual({});
  });
});
