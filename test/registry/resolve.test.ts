import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SOURCE_REF_SENTINEL } from "../../src/registry/registry.js";
import {
  expandedResolvedServer,
  resolveServerForExecution,
  resolveServerTransport,
} from "../../src/registry/resolve.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-resolve-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const ctx: FsContext = {
    home,
    cwd,
    platform: process.platform,
    env: {},
  };
  return { ctx, tmp };
}

function globalClaude(ctx: FsContext): string {
  return join(ctx.home, ".claude.json");
}

function projectClaude(ctx: FsContext): string {
  return join(ctx.cwd, ".mcp.json");
}

function writeSource(path: string, key: string, env: Record<string, string>): void {
  writeFileSync(
    path,
    JSON.stringify({ mcpServers: { [key]: { command: "npx", args: ["srv"], env } } }),
    "utf8",
  );
}

function sentinelServer(
  ctx: FsContext,
  overrides: Partial<ServerDef> = {},
): ServerDef {
  return {
    id: "myserver",
    name: "myserver",
    transport: { kind: "stdio", command: "npx", args: ["srv"], env: { SECRET: SOURCE_REF_SENTINEL } },
    enabled: true,
    sourceRefs: [
      { harness: "claude-code", path: globalClaude(ctx), key: "myserver", scope: "global" },
    ],
    fingerprint: "stored-fingerprint",
    ...overrides,
  };
}

describe("resolveServerTransport", () => {
  it("restores live values from the source config", () => {
    const { ctx } = makeCtx();
    writeSource(globalClaude(ctx), "myserver", { SECRET: "from-source" });
    const transport = resolveServerTransport(ctx, sentinelServer(ctx));
    expect(transport).toEqual({
      kind: "stdio",
      command: "npx",
      args: ["srv"],
      env: { SECRET: "from-source" },
    });
  });

  it("reflects rotated source values (freshness)", () => {
    const { ctx } = makeCtx();
    writeSource(globalClaude(ctx), "myserver", { SECRET: "v1" });
    const server = sentinelServer(ctx);
    expect(resolveServerTransport(ctx, server)).toMatchObject({ env: { SECRET: "v1" } });
    writeSource(globalClaude(ctx), "myserver", { SECRET: "v2" });
    expect(resolveServerTransport(ctx, server)).toMatchObject({ env: { SECRET: "v2" } });
  });

  it("prefers project scope over global", () => {
    const { ctx } = makeCtx();
    writeSource(globalClaude(ctx), "myserver", { SECRET: "global-val" });
    writeSource(projectClaude(ctx), "myserver", { SECRET: "project-val" });
    const server = sentinelServer(ctx, {
      sourceRefs: [
        { harness: "claude-code", path: globalClaude(ctx), key: "myserver", scope: "global" },
        {
          harness: "claude-code",
          path: projectClaude(ctx),
          key: "myserver",
          scope: "project",
          projectRoot: ctx.cwd,
        },
      ],
    });
    expect(resolveServerTransport(ctx, server)).toMatchObject({ env: { SECRET: "project-val" } });
  });

  it("throws a no-values error naming update when the source is gone", () => {
    const { ctx } = makeCtx();
    writeSource(globalClaude(ctx), "other", { SECRET: "x" });
    // Key removed from the source config.
    expect(() => resolveServerTransport(ctx, sentinelServer(ctx))).toThrow(
      /myserver.*mcp2cli update myserver/,
    );
    const missing = sentinelServer(ctx, {
      sourceRefs: [
        { harness: "claude-code", path: join(ctx.home, "nope.json"), key: "myserver", scope: "global" },
      ],
    });
    let message = "";
    try {
      resolveServerTransport(ctx, missing);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/mcp2cli update myserver/);
    expect(message).not.toContain("from-source");
    expect(message).not.toContain(SOURCE_REF_SENTINEL);
  });

  it("returns non-sentinel transports unchanged without reading sources", () => {
    const { ctx } = makeCtx();
    const stdioServer: ServerDef = {
      id: "plain",
      name: "plain",
      transport: { kind: "stdio", command: "npx", args: ["srv"], env: { K: "v" } },
      enabled: true,
      sourceRefs: [
        { harness: "claude-code", path: join(ctx.home, "missing.json"), key: "plain", scope: "global" },
      ],
      fingerprint: "fp",
    };
    expect(resolveServerTransport(ctx, stdioServer)).toBe(stdioServer.transport);

    const httpServer: ServerDef = {
      ...stdioServer,
      id: "web",
      transport: { kind: "http", url: "https://example.com/mcp", headers: { A: "b" } },
    };
    expect(resolveServerTransport(ctx, httpServer)).toBe(httpServer.transport);
  });

  it("skips manual refs when resolving", () => {
    const { ctx } = makeCtx();
    writeSource(globalClaude(ctx), "myserver", { SECRET: "live" });
    const server = sentinelServer(ctx, {
      sourceRefs: [
        { harness: "manual", path: "/nowhere", key: "myserver", scope: "global" },
        { harness: "claude-code", path: globalClaude(ctx), key: "myserver", scope: "global" },
      ],
    });
    expect(resolveServerTransport(ctx, server)).toMatchObject({ env: { SECRET: "live" } });
  });
});

describe("resolveServerForExecution / expandedResolvedServer", () => {
  it("resolves then expands env refs", () => {
    const { ctx } = makeCtx();
    ctx.env.EXTRA = "expanded";
    writeSource(globalClaude(ctx), "myserver", { SECRET: "live-${EXTRA}" });
    const resolved = resolveServerForExecution(ctx, sentinelServer(ctx));
    // Expansion is left to the caller: resolved form keeps the raw ref.
    expect(resolved.transport).toMatchObject({ env: { SECRET: "live-${EXTRA}" } });
    const expanded = expandedResolvedServer(ctx, sentinelServer(ctx));
    expect(expanded.transport).toMatchObject({ env: { SECRET: "live-expanded" } });
    expect(expanded.id).toBe("myserver");
  });
});
