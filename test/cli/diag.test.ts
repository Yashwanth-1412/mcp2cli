import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commandBasename,
  findDevToolsActivePort,
  parseProcessList,
  probeTcpPort,
} from "../../src/cli/diag.js";
import type { FsContext } from "../../src/core/types.js";

function ctxWithHome(home: string): FsContext {
  return { home, cwd: home, platform: process.platform, env: {} };
}

describe("parseProcessList", () => {
  it("extracts pids whose command contains the needle", () => {
    const ps = [
      "  111 /Users/x/scripts/helium-cdp-mcp.sh --port 9222",
      "2902 /opt/homebrew/bin/node server.js",
      "  222 /Users/x/scripts/helium-cdp-mcp.sh --port 9223",
    ].join("\n");
    expect(parseProcessList(ps, "helium-cdp-mcp.sh")).toEqual([111, 222]);
    expect(parseProcessList(ps, "no-such-needle")).toEqual([]);
  });
});

describe("commandBasename", () => {
  it("handles posix and windows paths", () => {
    expect(commandBasename("/Users/x/scripts/helium-cdp-mcp.sh")).toBe("helium-cdp-mcp.sh");
    expect(commandBasename("C:\\tools\\chrome-devtools-mcp.exe")).toBe("chrome-devtools-mcp.exe");
    expect(commandBasename("npx")).toBe("npx");
  });
});

describe("findDevToolsActivePort", () => {
  it("finds and parses a DevToolsActivePort file", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp2cli-diag-"));
    const dir = join(home, ".config", "google-chrome");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "DevToolsActivePort"), "9222\n/devtools/browser/abc\n", "utf8");
    const info = findDevToolsActivePort(ctxWithHome(home));
    expect(info?.port).toBe(9222);
    expect(info?.path).toContain("DevToolsActivePort");
    expect(info!.ageMs).toBeGreaterThanOrEqual(0);
  });

  it("finds the port file one profile level down (Default/)", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp2cli-diag-nested-"));
    const dir = join(home, ".config", "google-chrome", "Default");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "DevToolsActivePort"), "9223\n/devtools/browser/x\n", "utf8");
    expect(findDevToolsActivePort(ctxWithHome(home))?.port).toBe(9223);
  });

  it("returns null when no profile file exists", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp2cli-diag-none-"));
    expect(findDevToolsActivePort(ctxWithHome(home))).toBeNull();
  });
});

describe("probeTcpPort", () => {
  it("is true for a listening port and false for a closed one", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    expect(port).toBeGreaterThan(0);
    await expect(probeTcpPort(port, 1000)).resolves.toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(probeTcpPort(port, 300)).resolves.toBe(false);
  });
});
