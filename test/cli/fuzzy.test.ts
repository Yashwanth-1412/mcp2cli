import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveTimeoutMs } from "../../src/client/directSpawn.js";
import { fuzzySuggestions, levenshteinDistance } from "../../src/cli/toolcall.js";
import { main } from "../../src/cli/main.js";
import type { CliIo } from "../../src/cli/io.js";
import { saveRegistry } from "../../src/registry/registry.js";
import { saveSchemaCache } from "../../src/schema/cache.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(extraEnv: Record<string, string> = {}): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-fuzzy-test-"));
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
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
      ...extraEnv,
    },
  };
  return { ctx, tmp };
}

function fixtureServer(id = "fixture"): ServerDef {
  return {
    id,
    name: id,
    transport: { kind: "stdio", command: "npx", args: ["tsx", FIXTURE_SCRIPT], env: {} },
    enabled: true,
    sourceRefs: [],
    fingerprint: "test-seed",
  };
}

function seedRegistry(ctx: FsContext, servers: ServerDef[] = [fixtureServer()]): void {
  saveRegistry(ctx, { version: 1, servers });
}

function memIo(): CliIo & { outText(): string; errText(): string } {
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
    outText: () => output,
    errText: () => errorOutput,
  };
}

describe("fuzzySuggestions helper", () => {
  it("applies the distance threshold by candidate length, sorts, and caps at 3", () => {
    expect(levenshteinDistance("kitten", "sitting")).toBe(3);
    expect(levenshteinDistance("fixture", "fixture")).toBe(0);
    // Candidate length <= 6: distance <= 2 only.
    expect(fuzzySuggestions("abc", ["abcde", "abcdef", "abxyz"])).toEqual(["abcde"]);
    // Longer candidates: distance <= 3.
    expect(fuzzySuggestions("abcd", ["abcdefg"])).toEqual(["abcdefg"]);
    // Sorted by distance, then alphabetically; capped at 3.
    expect(
      fuzzySuggestions("tool_a", ["tool_b", "tool_c", "tool_d", "tool_e", "zzzzzz"]),
    ).toEqual(["tool_b", "tool_c", "tool_d"]);
    // Case-insensitive matching keeps the candidate's original spelling.
    expect(fuzzySuggestions("FIXTURE", ["fixture"])).toEqual(["fixture"]);
    expect(fuzzySuggestions("zzzzqq", ["fixture", "echo_text"])).toEqual([]);
  });
});

describe("unknown server suggestions", () => {
  it("suggests the closest registry id and keeps exit code 1", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "fixtur"], ctx, io)).toBe(1);
    expect(io.errText()).toContain('unknown server "fixtur"');
    expect(io.errText()).toContain("Did you mean: fixture?");
    expect(io.errText()).toContain('"mcp2cli list"');
  });

  it("adds no suggestion when nothing is close", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "zzzzqq"], ctx, io)).toBe(1);
    expect(io.errText()).toContain('unknown server "zzzzqq"');
    expect(io.errText()).not.toContain("Did you mean");
  });
});

describe("unknown tool suggestions", () => {
  it(
    "suggests the closest cached tool name and keeps exit code 2",
    async () => {
      const { ctx } = makeCtx({ MCP2CLI_DAEMON: "off" });
      seedRegistry(ctx);
      const io = memIo();
      expect(await main(["node", "mcp2cli", "fixture", "echo_txt"], ctx, io)).toBe(2);
      expect(io.errText()).toContain('unknown tool "echo_txt" for server "fixture"');
      expect(io.errText()).toContain("Did you mean: echo_text?");
      expect(io.errText()).toContain("mcp2cli search echo_txt");
      expect(io.errText()).toContain("mcp2cli fixture --list");
      // The existing available-tools dump is preserved.
      expect(io.errText()).toContain("Available:");
      expect(io.errText()).toContain("echo_text");
    },
    120_000,
  );

  it(
    "adds no suggestion when no tool name is close",
    async () => {
      const { ctx } = makeCtx({ MCP2CLI_DAEMON: "off" });
      seedRegistry(ctx);
      const io = memIo();
      expect(await main(["node", "mcp2cli", "fixture", "zzzzqq"], ctx, io)).toBe(2);
      expect(io.errText()).toContain('unknown tool "zzzzqq" for server "fixture"');
      expect(io.errText()).toContain("Available:");
      expect(io.errText()).not.toContain("Did you mean");
    },
    120_000,
  );
});

describe("root --help dynamic routing", () => {
  it("documents <server> <tool>, resources/prompts, and bare TTY pickers", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "--help"], ctx, io)).toBe(0);
    expect(io.outText()).toContain("mcp2cli <server> <tool> [flags]");
    expect(io.outText()).toContain("mcp2cli <server> resources|prompts");
    expect(io.outText()).toContain("interactive pickers");
    expect(io.outText()).toContain("mcp2cli mute");
    expect(io.outText()).toContain("mcp2cli remove");
  });
});

describe("--timeout 0", () => {
  it("resolveTimeoutMs passes 0 through from env and explicit values", () => {
    expect(resolveTimeoutMs({ MCP2CLI_TIMEOUT_MS: "0" })).toBe(0);
    expect(resolveTimeoutMs({}, 0)).toBe(0);
    expect(resolveTimeoutMs({ MCP2CLI_TIMEOUT_MS: "5000" })).toBe(5000);
    expect(resolveTimeoutMs({ MCP2CLI_TIMEOUT_MS: "-1" })).toBe(30_000);
    expect(resolveTimeoutMs({ MCP2CLI_TIMEOUT_MS: "abc" })).toBe(30_000);
    expect(resolveTimeoutMs({ MCP2CLI_TIMEOUT_MS: "" })).toBe(30_000);
    expect(resolveTimeoutMs({})).toBe(30_000);
  });

  it(
    "main call with --timeout 0 on a seeded fixture succeeds; -1 is exit 2",
    async () => {
      const { ctx } = makeCtx({ MCP2CLI_DAEMON: "off" });
      seedRegistry(ctx);
      saveSchemaCache(ctx, "fixture", [
        {
          name: "plain_text",
          description: "Return plain (non-JSON) text.",
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
        },
      ]);

      const ioZero = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "fixture", "plain_text", "--message", "hello", "--timeout", "0", "--text"],
          ctx,
          ioZero,
        ),
      ).toBe(0);
      expect(ioZero.outText().trim()).toBe("hello");

      const ioNegative = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "fixture", "plain_text", "--message", "hello", "--timeout", "-1"],
          ctx,
          ioNegative,
        ),
      ).toBe(2);
      expect(ioNegative.errText()).toContain("--timeout");
    },
    120_000,
  );
});
