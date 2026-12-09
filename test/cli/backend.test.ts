import { describe, expect, it } from "vitest";
import { createBackend, daemonEnabled } from "../../src/cli/backend.js";
import { DaemonBackend } from "../../src/client/daemonBackend.js";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";
import type { FsContext } from "../../src/core/types.js";

function ctx(env: Record<string, string>): FsContext {
  return { home: "/tmp/home", cwd: "/tmp/work", platform: process.platform, env };
}

describe("oauth header resolver", () => {
  it("is undefined unless MCP2CLI_OAUTH enables it, and never fires for stdio", async () => {
    const { createOAuthHeaderResolver, oauthEnabledFromEnv } = await import(
      "../../src/auth/oauth.js"
    );
    expect(oauthEnabledFromEnv({})).toBe(false);
    expect(oauthEnabledFromEnv({ MCP2CLI_OAUTH: "1" })).toBe(true);
    expect(createOAuthHeaderResolver(ctx({}))).toBeUndefined();
    const resolver = createOAuthHeaderResolver(ctx({ MCP2CLI_OAUTH: "auto" }));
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
