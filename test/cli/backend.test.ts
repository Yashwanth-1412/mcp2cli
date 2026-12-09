import { describe, expect, it } from "vitest";
import { createBackend, daemonEnabled } from "../../src/cli/backend.js";
import { DaemonBackend } from "../../src/client/daemonBackend.js";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";
import type { FsContext } from "../../src/core/types.js";

function ctx(env: Record<string, string>): FsContext {
  return { home: "/tmp/home", cwd: "/tmp/work", platform: process.platform, env };
}

describe("oauth header resolver", () => {
  it("is always defined and self-gates: {} for stdio, and for http without flag/env", async () => {
    const { createOAuthHeaderResolver, oauthEnabledFromEnv } = await import(
      "../../src/auth/oauth.js"
    );
    expect(oauthEnabledFromEnv({})).toBe(false);
    expect(oauthEnabledFromEnv({ MCP2CLI_OAUTH: "1" })).toBe(true);
    // Defined even when OAuth is off globally; the resolver gates per server.
    const off = createOAuthHeaderResolver(ctx({}));
    expect(off).toBeDefined();
    const stdioHeaders = await off!({
      id: "local",
      name: "local",
      enabled: true,
      sourceRefs: [],
      fingerprint: "x",
      transport: { kind: "stdio", command: "srv", args: [], env: {} },
    });
    expect(stdioHeaders).toEqual({});
    // No network: an unreachable http URL with oauth:false resolves to {}
    // without any discovery/login attempt.
    const httpHeaders = await off!({
      id: "remote",
      name: "remote",
      enabled: true,
      sourceRefs: [],
      fingerprint: "y",
      transport: { kind: "http", url: "http://127.0.0.1:1/mcp", headers: {} },
      oauth: false,
    });
    expect(httpHeaders).toEqual({});
    const on = createOAuthHeaderResolver(ctx({ MCP2CLI_OAUTH: "auto" }));
    expect(on).toBeDefined();
    const onStdio = await on!({
      id: "local",
      name: "local",
      enabled: true,
      sourceRefs: [],
      fingerprint: "x",
      transport: { kind: "stdio", command: "srv", args: [], env: {} },
    });
    expect(onStdio).toEqual({});
  });
});

describe("createBackend", () => {
  it("defaults to direct spawn", () => {
    expect(daemonEnabled(ctx({}))).toBe(false);
    expect(createBackend(ctx({}))).toBeInstanceOf(DirectSpawnBackend);
    expect(createBackend(ctx({ MCP2CLI_DAEMON: "0" }))).toBeInstanceOf(DirectSpawnBackend);
  });

  it("selects the daemon backend for 1/true/auto", () => {
    for (const value of ["1", "true", "auto", "TRUE"]) {
      expect(daemonEnabled(ctx({ MCP2CLI_DAEMON: value }))).toBe(true);
      expect(createBackend(ctx({ MCP2CLI_DAEMON: value }))).toBeInstanceOf(DaemonBackend);
    }
  });
});
