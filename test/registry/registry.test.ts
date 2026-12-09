import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  fingerprint,
  getServer,
  loadRegistry,
  mergeDiscovered,
  removeServer,
  saveRegistry,
  upsertServer,
} from "../../src/registry/registry.js";
import { registryPath } from "../../src/core/paths.js";
import type { DiscoveredServer, FsContext, Transport } from "../../src/core/types.js";

function disc(
  name: string,
  transport: Transport,
  harness: string,
  path: string,
): DiscoveredServer {
  return {
    name,
    transport,
    enabled: true,
    source: { harness, path, key: name, scope: "global" },
    displaySummary: "stdio: x",
  };
}

function regCtx(): FsContext {
  const root = mkdtempSync(join(tmpdir(), "mcp2cli-registry-"));
  return {
    home: join(root, "home"),
    cwd: join(root, "work"),
    platform: process.platform,
    env: { MCP2CLI_CONFIG_DIR: join(root, "cfg") },
  };
}

const stdio = (env: Record<string, string>): Transport => ({
  kind: "stdio",
  command: "npx",
  args: ["srv"],
  env,
});

describe("fingerprint", () => {
  it("is insensitive to env key order, sensitive to values", () => {
    const a = fingerprint(stdio({ A: "1", B: "2" }));
    const b = fingerprint(stdio({ B: "2", A: "1" }));
    const c = fingerprint(stdio({ A: "1", B: "3" }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("mergeDiscovered", () => {
  it("dedupes the same transport across harnesses into one server", () => {
    const t = stdio({ K: "v" });
    const merged = mergeDiscovered([
      disc("github", t, "claude-code", "/h/.claude.json"),
      disc("github", { ...t, env: { K: "v" } }, "cursor", "/h/.cursor/mcp.json"),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.id).toBe("github");
    expect(merged[0]!.sourceRefs).toHaveLength(2);
  });

  it("namespaces ids when different transports share a name", () => {
    const merged = mergeDiscovered([
      disc("github", stdio({}), "claude-code", "/h/.claude.json"),
      disc("github", { kind: "http", url: "https://example.com/mcp", headers: {} }, "cursor", "/h/.cursor/mcp.json"),
    ]);
    expect(merged.map((s) => s.id).sort()).toEqual(["github-claude", "github-cursor"]);
  });
});

describe("registry persistence", () => {
  it("round-trips save/load and supports upsert/remove/get", () => {
    const c = regCtx();
    const merged = mergeDiscovered([disc("fs", stdio({}), "claude-code", "/h/.claude.json")]);
    const registry = { version: 1 as const, servers: merged };
    saveRegistry(c, registry);

    const loaded = loadRegistry(c);
    expect(loaded.servers).toHaveLength(1);
    expect(getServer(loaded, "fs")?.name).toBe("fs");

    upsertServer(loaded, { ...loaded.servers[0]!, enabled: false });
    expect(getServer(loaded, "fs")?.enabled).toBe(false);

    expect(removeServer(loaded, "fs")).toBe(true);
    expect(removeServer(loaded, "fs")).toBe(false);
    saveRegistry(c, loaded);
    expect(loadRegistry(c).servers).toEqual([]);
  });

  it("returns empty registry for missing or corrupt files", () => {
    const c = regCtx();
    expect(loadRegistry(c).servers).toEqual([]);
    const path = registryPath(c);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{corrupt", "utf8");
    expect(loadRegistry(c).servers).toEqual([]);
  });
});
