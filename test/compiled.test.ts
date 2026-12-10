import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DaemonBackend } from "../src/client/daemonBackend.js";
import { DAEMON_SELF_ARG, isCompiledBinary, looksCompiledBinary } from "../src/core/compiled.js";
import type { FsContext, ServerDef } from "../src/core/types.js";

// The compiled spawn args (`process.execPath __daemon`) are not unit-testable
// through a clean seam without exporting DaemonBackend internals solely for
// tests, so they are covered by running the real Bun-compiled binary
// (init + a tool call proving daemon self-spawn); the same run covers
// compiled.ts's argv[1] neutralization, which keeps daemon/server.ts's
// import-time guard from firing under Bun's single-file bundle. The
// public-API test below pins the preserved non-compiled contract: ''
// entry + not compiled is the "no daemon entry configured" error.

const fixtureServer: ServerDef = {
  id: "fixture",
  name: "fixture",
  transport: {
    kind: "stdio",
    command: "npx",
    args: ["tsx", "test/fixtures/server.ts"],
    env: {},
    cwd: process.cwd(),
  },
  enabled: true,
  sourceRefs: [],
  fingerprint: "fixture-v1",
};

describe("looksCompiledBinary", () => {
  it("is true when argv[1] carries the $bunfs marker", () => {
    expect(looksCompiledBinary("/$bunfs/root/mcp2cli", "file:///src/cli/main.ts")).toBe(true);
  });

  it("is true when the module URL carries the $bunfs marker", () => {
    expect(
      looksCompiledBinary("/usr/local/bin/mcp2cli", "file:///$bunfs/root/src/cli/main.ts"),
    ).toBe(true);
  });

  it("is false for normal dist paths and undefined argv[1]", () => {
    expect(
      looksCompiledBinary("/home/tester/.local/share/mise/bin/mcp2cli", "file:///proj/dist/cli/main.js"),
    ).toBe(false);
    expect(looksCompiledBinary("/proj/dist/cli/main.js", "file:///proj/dist/cli/main.js")).toBe(
      false,
    );
    expect(looksCompiledBinary(undefined, "file:///proj/dist/cli/main.js")).toBe(false);
    expect(looksCompiledBinary(undefined, "file:///proj/src/cli/main.ts")).toBe(false);
  });
});

describe("DAEMON_SELF_ARG", () => {
  it("is the internal __daemon flag shared by spawn site and entrypoint", () => {
    expect(DAEMON_SELF_ARG).toBe("__daemon");
  });
});

describe("compiled daemon contract (non-compiled behavior preserved)", () => {
  it("is not compiled under vitest/tsx source runs", () => {
    expect(isCompiledBinary()).toBe(false);
  });

  it("an empty daemon entry outside a compiled binary errors instead of self-spawning", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp2cli-compiled-test-"));
    const ctx: FsContext = {
      home: dir,
      cwd: process.cwd(),
      platform: process.platform,
      env: { ...process.env, MCP2CLI_CACHE_DIR: join(dir, "cache") },
    };
    const backend = new DaemonBackend({
      ctx,
      daemonEntry: "",
      fallbackToDirectSpawn: false,
      spawnTimeoutMs: 500,
    });
    await expect(backend.listTools(fixtureServer)).rejects.toThrow(
      /no daemon entry configured/,
    );
    await backend.dispose();
  });
});
