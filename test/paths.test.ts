import { describe, expect, it } from "vitest";
import { configDir, cacheDir, registryPath, schemaCachePath, statsPath } from "../src/core/paths.js";
import type { FsContext } from "../src/core/types.js";

const base: FsContext = {
  home: "/home/tester",
  cwd: "/work",
  platform: "linux",
  env: {},
};

describe("paths", () => {
  it("uses XDG config/cache on linux", () => {
    expect(configDir(base)).toBe("/home/tester/.config/mcp2cli");
    expect(cacheDir(base)).toBe("/home/tester/.cache/mcp2cli");
    expect(registryPath(base)).toBe("/home/tester/.config/mcp2cli/registry.json");
    expect(schemaCachePath(base, "github")).toBe(
      "/home/tester/.cache/mcp2cli/schemas/github.json",
    );
    expect(statsPath(base)).toBe("/home/tester/.cache/mcp2cli/usage.jsonl");
  });

  it("honors XDG overrides", () => {
    const ctx = { ...base, env: { XDG_CONFIG_HOME: "/xdg/config", XDG_CACHE_HOME: "/xdg/cache" } };
    expect(configDir(ctx)).toBe("/xdg/config/mcp2cli");
    expect(cacheDir(ctx)).toBe("/xdg/cache/mcp2cli");
  });

  it("honors MCP2CLI_* overrides on every platform", () => {
    const ctx: FsContext = {
      ...base,
      platform: "win32",
      env: { MCP2CLI_CONFIG_DIR: "/c", MCP2CLI_CACHE_DIR: "/k" },
    };
    expect(configDir(ctx)).toBe("/c");
    expect(cacheDir(ctx)).toBe("/k");
  });

  it("uses AppData with backslashes on windows, on any host", () => {
    const ctx: FsContext = {
      ...base,
      platform: "win32",
      home: "C:\\Users\\tester",
      env: { APPDATA: "C:\\Users\\tester\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
    };
    expect(configDir(ctx)).toBe("C:\\Users\\tester\\AppData\\Roaming\\mcp2cli");
    expect(cacheDir(ctx)).toBe("C:\\Users\\tester\\AppData\\Local\\mcp2cli\\cache");
    expect(registryPath(ctx)).toBe("C:\\Users\\tester\\AppData\\Roaming\\mcp2cli\\registry.json");
  });
});
