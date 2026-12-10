import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError, supportsAnsi } from "../../src/cli/io.js";
import type { CliIo } from "../../src/cli/io.js";
import { main } from "../../src/cli/main.js";
import { parseToolArgs } from "../../src/cli/toolargs.js";
import type { FsContext, ServerDef, ToolDef } from "../../src/core/types.js";
import { saveRegistry } from "../../src/registry/registry.js";
import { saveSchemaCache } from "../../src/schema/cache.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(extraEnv: Record<string, string> = {}): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-ux-test-"));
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

function tool(
  name: string,
  description?: string,
  inputSchema: Record<string, unknown> = { type: "object", properties: {}, required: [] },
): ToolDef {
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    inputSchema,
  };
}

/** Seeded registry + schema cache, so server-level commands never spawn/probe. */
function seedCachedFixture(ctx: FsContext): void {
  seedRegistry(ctx);
  saveSchemaCache(ctx, "fixture", [
    tool("echo_text", "Echo text back.", {
      type: "object",
      properties: { text: { type: "string", description: "Text to echo." } },
      required: ["text"],
      additionalProperties: false,
    }),
    tool("plain_text", "Return plain text.", {
      type: "object",
      properties: { message: { type: "string", description: "Text to return verbatim." } },
      required: ["message"],
      additionalProperties: false,
    }),
  ]);
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(stdinText?: string): MemIo {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    stdinText,
    isTTY: false,
    outText: () => output,
    errText: () => errorOutput,
  };
}

interface JsonErrorEnvelope {
  error: { code: string; message: string; exitCode: number };
}

/** Parse stderr as the single-line `--json` error envelope; stdout must be empty. */
function parseJsonError(io: MemIo): JsonErrorEnvelope {
  expect(io.outText()).toBe("");
  const text = io.errText().trim();
  expect(text.split("\n")).toHaveLength(1);
  return JSON.parse(text) as JsonErrorEnvelope;
}

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

describe("root --help and bare invocation", () => {
  it("root --help groups commands by workflow and exits 0", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "--help"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("Setup & discovery:");
    expect(io.outText()).toContain("Server & auth:");
    expect(io.outText()).toContain("Diagnostics & runtime:");
    expect(io.outText()).toContain("Utilities:");
    expect(io.outText()).toContain("Examples:");
  });

  it("bare mcp2cli writes root help to stdout (stderr empty) and exits 0", async () => {
    const { ctx } = makeCtx();
    const ioBare = memIo();
    expect(await main(["node", "mcp2cli"], ctx, ioBare)).toBe(0);
    expect(ioBare.errText()).toBe("");
    expect(ioBare.outText()).toContain("Usage: mcp2cli");
    expect(ioBare.outText()).toContain("Setup & discovery:");
    expect(ioBare.outText()).toContain("Utilities:");

    const ioHelp = memIo();
    expect(await main(["node", "mcp2cli", "--help"], ctx, ioHelp)).toBe(0);
    expect(ioBare.outText()).toBe(ioHelp.outText());
  });
});

describe("help <target>", () => {
  it("help <unknown> exits 2 with a fuzzy suggestion", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "help", "lst"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain('unknown help topic "lst"');
    expect(io.errText()).toContain("Did you mean: list?");
  });

  it("help <registered-server> prints server help to stdout and exits 0", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "help", "fixture"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("Usage: mcp2cli fixture <tool> [options]");
    expect(io.outText()).toContain('Server "fixture" exposes 2 tools:');
    expect(io.outText()).toContain("echo_text");
    expect(io.outText()).toContain("plain_text");
  });
});

describe("commander error reporting", () => {
  it("stats --server (option missing argument) prints error: once plus a concise hint, exit 2", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "stats", "--server"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain("option '--server <id>' argument missing");
    expect(io.errText().match(/error:/g) ?? []).toHaveLength(1);
    expect(io.errText()).toContain("hint:");
    expect(nonEmptyLines(io.errText()).length).toBeLessThanOrEqual(3);
    expect(io.errText()).not.toContain("Usage:");
  });

  it("list --frobnicate (unknown option) prints error: once plus a concise hint, exit 2", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "list", "--frobnicate"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain("unknown option '--frobnicate'");
    expect(io.errText().match(/error:/g) ?? []).toHaveLength(1);
    expect(io.errText()).toContain("hint:");
    expect(nonEmptyLines(io.errText()).length).toBeLessThanOrEqual(3);
    expect(io.errText()).not.toContain("Usage:");
  });

  it("search (missing required arg) prints error: once plus a concise hint, exit 2", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "search"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain("missing required argument 'query'");
    expect(io.errText().match(/error:/g) ?? []).toHaveLength(1);
    expect(io.errText()).toContain("hint:");
    expect(nonEmptyLines(io.errText()).length).toBeLessThanOrEqual(3);
    expect(io.errText()).not.toContain("Usage:");
  });
});

describe("--json error envelope", () => {
  it("search --json emits a usage_error envelope on stderr, stdout empty, exit 2", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "search", "--json"], ctx, io)).toBe(2);
    const parsed = parseJsonError(io);
    expect(parsed.error.code).toBe("usage_error");
    expect(parsed.error.exitCode).toBe(2);
    expect(parsed.error.message).toContain("missing required argument 'query'");
  });

  it("list --frobnicate --json emits a usage_error envelope, exit 2", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "list", "--frobnicate", "--json"], ctx, io)).toBe(2);
    const parsed = parseJsonError(io);
    expect(parsed.error.code).toBe("usage_error");
    expect(parsed.error.exitCode).toBe(2);
    expect(parsed.error.message).toContain("unknown option '--frobnicate'");
  });

  it("mute --json emits a usage_error envelope naming the missing server id, exit 2", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "mute", "--json"], ctx, io)).toBe(2);
    const parsed = parseJsonError(io);
    expect(parsed.error.code).toBe("usage_error");
    expect(parsed.error.exitCode).toBe(2);
    expect(parsed.error.message).toContain("requires a server id");
  });

  it("lst --json emits a runtime_error envelope with a suggestion, exit 1", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "lst", "--json"], ctx, io)).toBe(1);
    const parsed = parseJsonError(io);
    expect(parsed.error.code).toBe("runtime_error");
    expect(parsed.error.exitCode).toBe(1);
    expect(parsed.error.message).toContain("Did you mean: list?");
  });
});

describe("unknown first token suggestions", () => {
  it("mcp2cli lst suggests the static list command and exits 1", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "lst"], ctx, io)).toBe(1);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain('unknown server "lst"');
    expect(io.errText()).toContain("Did you mean: list?");
  });
});

describe("parseToolArgs unknown flag suggestions", () => {
  it("suggests the closest valid flag for an unknown tool flag", () => {
    const plainText = tool("plain_text", "Return plain text.", {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false,
    });
    expect(parseToolArgs(["--message", "hi"], plainText).values).toEqual({ message: "hi" });

    let caught: unknown;
    try {
      parseToolArgs(["--mesage", "hi"], plainText);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CliError);
    expect((caught as CliError).exitCode).toBe(2);
    expect((caught as CliError).message).toContain("unknown flag --mesage");
    expect((caught as CliError).message).toContain("Did you mean: --message?");
  });

  it("adds no suggestion when no valid flag is close", () => {
    const plainText = tool("plain_text", "Return plain text.", {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false,
    });
    let caught: unknown;
    try {
      parseToolArgs(["--frobnicate"], plainText);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CliError);
    expect((caught as CliError).message).toContain("unknown flag --frobnicate");
    expect((caught as CliError).message).not.toContain("Did you mean");
  });
});

describe("unknown daemon/slash action suggestions", () => {
  it("daemon stpo exits 2 suggesting stop", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "daemon", "stpo"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain('unknown daemon action "stpo"');
    expect(io.errText()).toContain("Did you mean: stop?");
  });

  it("slash instal exits 2 suggesting install", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "slash", "instal"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain('unknown slash action "instal"');
    expect(io.errText()).toContain("Did you mean: install");
    expect(io.errText()).toMatch(/Did you mean: install(?:, uninstall)?\?/);
  });
});

describe("server-level --list/--search from the schema cache", () => {
  it("<server> --list --json lists cached tools as JSON without spawning", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "fixture", "--list", "--json"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(JSON.parse(io.outText())).toEqual([
      { server: "fixture", name: "echo_text", description: "Echo text back." },
      { server: "fixture", name: "plain_text", description: "Return plain text." },
    ]);
  });

  it("<server> --search <q> --json returns only matching cached tools", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "fixture", "--search", "echo", "--json"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(JSON.parse(io.outText())).toEqual([
      { server: "fixture", name: "echo_text", description: "Echo text back." },
    ]);
  });

  it("<server> --list --help prints server help to stdout and exits 0", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "fixture", "--list", "--help"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("Usage: mcp2cli fixture <tool> [options]");
    expect(io.outText()).toContain('Server "fixture" exposes 2 tools:');
    expect(io.outText()).toContain("echo_text");
  });

  it("<server> --search --help prints server help to stdout and exits 0", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "fixture", "--search", "--help"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("Usage: mcp2cli fixture <tool> [options]");
    expect(io.outText()).toContain('Server "fixture" exposes 2 tools:');
    expect(io.outText()).toContain("plain_text");
  });
});

describe("list -v", () => {
  it("list -v works identically to list --verbose", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx, [
      {
        id: "demo",
        name: "Demo Server",
        transport: { kind: "stdio", command: "npx", args: [], env: {} },
        enabled: true,
        sourceRefs: [],
        fingerprint: "demo",
      },
    ]);
    const names = Array.from({ length: 12 }, (_, i) => `tool-${String(i).padStart(2, "0")}`);
    saveSchemaCache(ctx, "demo", names.map((name) => tool(name)));

    const ioVerbose = memIo();
    expect(await main(["node", "mcp2cli", "list", "--verbose"], ctx, ioVerbose)).toBe(0);
    expect(ioVerbose.errText()).toBe("");
    expect(ioVerbose.outText()).toContain("tool-11");
    expect(ioVerbose.outText()).not.toContain("more");

    const ioShort = memIo();
    expect(await main(["node", "mcp2cli", "list", "-v"], ctx, ioShort)).toBe(0);
    expect(ioShort.errText()).toBe("");
    expect(ioShort.outText()).toBe(ioVerbose.outText());
  });
});

describe("daemon stop / stats reset JSON", () => {
  it("daemon stop --json reports not-running unchanged when no daemon is up", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "daemon", "stop", "--json"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(JSON.parse(io.outText())).toEqual({ action: "stop", running: false, changed: false });
  });

  it("stats --reset --json reports { reset: true }", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "stats", "--reset", "--json"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(JSON.parse(io.outText())).toEqual({ reset: true });
  });
});

describe("defaults conflicting flags", () => {
  it("defaults <server> --clear --unset foo exits 2", async () => {
    const { ctx } = makeCtx();
    seedRegistry(ctx);
    const io = memIo();
    expect(
      await main(["node", "mcp2cli", "defaults", "fixture", "--clear", "--unset", "foo"], ctx, io),
    ).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain("--clear");
    expect(io.errText()).toContain("--unset");
    expect(io.errText()).toContain("cannot be combined");
  });
});

describe("supportsAnsi", () => {
  function ioWithTty(isTTY: boolean): CliIo {
    return {
      stdout: () => undefined,
      stderr: () => undefined,
      isTTY,
    };
  }

  it("returns true on a TTY without NO_COLOR / TERM=dumb", () => {
    expect(supportsAnsi(ioWithTty(true), {})).toBe(true);
    expect(supportsAnsi(ioWithTty(true), { TERM: "xterm-256color" })).toBe(true);
    // An empty NO_COLOR is not a set NO_COLOR (per https://no-color.org/).
    expect(supportsAnsi(ioWithTty(true), { NO_COLOR: "" })).toBe(true);
  });

  it("returns false with NO_COLOR=1", () => {
    expect(supportsAnsi(ioWithTty(true), { NO_COLOR: "1" })).toBe(false);
  });

  it("returns false with TERM=dumb", () => {
    expect(supportsAnsi(ioWithTty(true), { TERM: "dumb" })).toBe(false);
  });

  it("returns false on a non-TTY", () => {
    expect(supportsAnsi(ioWithTty(false), {})).toBe(false);
    expect(supportsAnsi(ioWithTty(false), { TERM: "xterm-256color" })).toBe(false);
  });
});

describe("completion scripts", () => {
  it("completion bash exits 0 with the bash snippet", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "completion", "bash"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("# bash completion for mcp2cli");
    expect(io.outText()).toContain("_mcp2cli_completions");
    expect(io.outText()).toContain("complete -F _mcp2cli_completions mcp2cli");
    expect(io.outText()).toContain("__complete");
  });

  it("completion zsh exits 0 with the zsh snippet", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "completion", "zsh"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("#compdef mcp2cli");
    expect(io.outText()).toContain("# zsh completion for mcp2cli");
    expect(io.outText()).toContain("compdef _mcp2cli mcp2cli");
    expect(io.outText()).toContain("__complete");
  });

  it("completion fish exits 0 with the fish snippet", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "completion", "fish"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(io.outText()).toContain("# fish completion for mcp2cli");
    expect(io.outText()).toContain("__mcp2cli_complete");
    expect(io.outText()).toContain("complete -c mcp2cli");
    expect(io.outText()).toContain("__complete");
  });

  it("completion zshh exits 2 suggesting zsh", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(await main(["node", "mcp2cli", "completion", "zshh"], ctx, io)).toBe(2);
    expect(io.outText()).toBe("");
    expect(io.errText()).toContain('unknown shell "zshh"');
    expect(io.errText()).toContain("Did you mean: zsh?");
  });
});

describe("__complete dynamic completion", () => {
  it("completes top-level commands (and filters by prefix)", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "__complete"], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    const lines = nonEmptyLines(io.outText());
    expect(lines).toContain("list");
    expect(lines).toContain("search");
    expect(lines).toContain("help");
    expect(lines).toContain("fixture");

    const ioPrefix = memIo();
    expect(await main(["node", "mcp2cli", "__complete", "li"], ctx, ioPrefix)).toBe(0);
    expect(nonEmptyLines(ioPrefix.outText())).toEqual(["list"]);
  });

  it("completes server IDs after a server-arg command", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "__complete", "mute", ""], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    expect(nonEmptyLines(io.outText())).toEqual(["fixture"]);
  });

  it("completes cached tool names after a server id", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "__complete", "fixture", ""], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    const lines = nonEmptyLines(io.outText());
    expect(lines).toContain("echo_text");
    expect(lines).toContain("plain_text");
    expect(lines).toContain("resources");
    expect(lines).toContain("prompts");
    expect(lines).toContain("--list");
    expect(lines).toContain("--search");
  });

  it("completes tool flags after a cached tool (and filters by prefix)", async () => {
    const { ctx } = makeCtx();
    seedCachedFixture(ctx);
    const io = memIo();
    expect(await main(["node", "mcp2cli", "__complete", "fixture", "echo_text", ""], ctx, io)).toBe(0);
    expect(io.errText()).toBe("");
    const lines = nonEmptyLines(io.outText());
    expect(lines).toContain("--text");
    expect(lines).toContain("--pretty");
    expect(lines).toContain("--req-json");

    const ioPrefix = memIo();
    expect(
      await main(["node", "mcp2cli", "__complete", "fixture", "echo_text", "--te"], ctx, ioPrefix),
    ).toBe(0);
    expect(nonEmptyLines(ioPrefix.outText())).toEqual(["--text"]);
  });
});
