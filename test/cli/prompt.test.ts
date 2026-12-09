import { describe, expect, it } from "vitest";
import { createPrompt, isInteractive } from "../../src/cli/prompt.js";
import type { PickCandidate, PickGroup } from "../../src/cli/prompt.js";
import type { CliIo } from "../../src/cli/io.js";
import type { FsContext } from "../../src/core/types.js";

/**
 * Gate tests scrub CI / MCP2CLI_NO_INTERACTIVE / TERM from the fake ctx env
 * (explicit `undefined` / a real TERM), because CI runners set CI=true,
 * which would otherwise disable every picker.
 */
function makeCtx(env: Record<string, string | undefined> = {}): FsContext {
  return {
    home: "/home/tester",
    cwd: "/work",
    platform: "linux",
    env: {
      CI: undefined,
      MCP2CLI_NO_INTERACTIVE: undefined,
      TERM: "xterm-256color",
      ...env,
    },
  };
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(overrides: Partial<CliIo> = {}): MemIo {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    isTTY: true,
    ...overrides,
    outText: () => output,
    errText: () => errorOutput,
  };
}

function lineReader(lines: string[]): () => Promise<string> {
  const queue = [...lines];
  return async () => queue.shift() ?? "";
}

const GROUPED: PickGroup[] = [
  {
    title: "Claude Code (global)",
    candidates: [
      { id: "alpha", label: "alpha", hint: "3 tools" },
      { id: "beta", label: "beta" },
    ],
  },
  {
    title: "Manual (global)",
    candidates: [{ id: "gamma", label: "gamma", hint: "muted" }],
  },
];

const FLAT: PickCandidate[] = [
  { id: "alpha", label: "alpha", hint: "3 tools" },
  { id: "beta", label: "beta" },
  { id: "gamma", label: "gamma" },
];

describe("isInteractive gate matrix", () => {
  it("TTY with clean env is interactive", () => {
    expect(isInteractive(memIo({ isTTY: true }), makeCtx())).toBe(true);
  });

  it("non-TTY is not interactive", () => {
    expect(isInteractive(memIo({ isTTY: false }), makeCtx())).toBe(false);
  });

  it("CI set disables", () => {
    expect(isInteractive(memIo(), makeCtx({ CI: "true" }))).toBe(false);
    expect(isInteractive(memIo(), makeCtx({ CI: "1" }))).toBe(false);
  });

  it("MCP2CLI_NO_INTERACTIVE disables", () => {
    expect(isInteractive(memIo(), makeCtx({ MCP2CLI_NO_INTERACTIVE: "1" }))).toBe(false);
  });

  it("TERM=dumb disables", () => {
    expect(isInteractive(memIo(), makeCtx({ TERM: "dumb" }))).toBe(false);
  });

  it("json opt disables", () => {
    expect(isInteractive(memIo(), makeCtx(), { json: true })).toBe(false);
  });

  it("yes opt disables", () => {
    expect(isInteractive(memIo(), makeCtx(), { yes: true })).toBe(false);
  });

  it("falsy env values (0/false/no/empty) do not disable", () => {
    for (const value of ["0", "false", "no", "", "  FALSE  "]) {
      expect(isInteractive(memIo(), makeCtx({ CI: value })), value).toBe(true);
      expect(
        isInteractive(memIo(), makeCtx({ MCP2CLI_NO_INTERACTIVE: value })),
        value,
      ).toBe(true);
    }
  });
});

describe("pickGrouped display and grammar", () => {
  it("displays groups, continuous numbering and hints on stderr only; parses a range", async () => {
    const io = memIo({ readLine: lineReader(["2-3"]) });
    const prompt = createPrompt(io);
    expect(await prompt.pickGrouped(GROUPED, "Remove")).toEqual(["beta", "gamma"]);

    const errText = io.errText();
    expect(errText).toContain("Claude Code (global)\n");
    expect(errText).toContain("Manual (global)\n");
    expect(errText).toContain("  1) alpha — 3 tools\n");
    expect(errText).toContain("  2) beta\n");
    expect(errText).toContain("  3) gamma — muted\n");
    expect(errText).toContain(
      "Remove which? (numbers, ranges like 1-3, names, all; Enter to cancel): ",
    );
    // Display must never touch stdout.
    expect(io.outText()).toBe("");
    expect(io.outText()).not.toContain("alpha");
  });

  it("a verb already containing 'which' is not repeated in the prompt", async () => {
    const io = memIo({ readLine: lineReader(["1"]) });
    expect(await createPrompt(io).pick(FLAT, "Mute which servers")).toEqual(["alpha"]);
    expect(io.errText()).toContain(
      "Mute which servers? (numbers, ranges like 1-3, names, all; Enter to cancel): ",
    );
    expect(io.errText()).not.toContain("which servers which?");
  });

  it("parses a comma/space list of numbers and names, deduped in candidate order", async () => {
    const io = memIo({ readLine: lineReader(["gamma, 1 gamma"]) });
    const prompt = createPrompt(io);
    expect(await prompt.pickGrouped(GROUPED, "Remove")).toEqual(["alpha", "gamma"]);
  });

  it("'all' selects every candidate", async () => {
    const io = memIo({ readLine: lineReader(["all"]) });
    expect(await createPrompt(io).pick(FLAT, "Remove")).toEqual(["alpha", "beta", "gamma"]);
    expect(io.outText()).toBe("");
  });

  it("'*' selects every candidate", async () => {
    const io = memIo({ readLine: lineReader(["*"]) });
    expect(await createPrompt(io).pick(FLAT, "Remove")).toEqual(["alpha", "beta", "gamma"]);
  });

  it("flat pick shows rows with no group header line", async () => {
    const io = memIo({ readLine: lineReader(["2"]) });
    expect(await createPrompt(io).pick(FLAT, "Remove")).toEqual(["beta"]);
    expect(io.errText()).toContain("  1) alpha — 3 tools\n");
    expect(io.errText()).not.toContain("Claude Code");
    expect(io.errText().startsWith("\n")).toBe(false);
  });

  it("invalid token errors on stderr naming the token, then re-prompts", async () => {
    const io = memIo({ readLine: lineReader(["bogus", "2"]) });
    const prompt = createPrompt(io);
    expect(await prompt.pick(FLAT, "Remove")).toEqual(["beta"]);
    expect(io.errText()).toContain("bogus");
    expect(io.errText()).toMatch(/invalid token/);
    // Re-prompted: the pick question appears twice.
    expect(io.errText().split("Remove which?").length - 1).toBe(2);
  });

  it("out-of-range and reversed ranges are invalid tokens", async () => {
    const io = memIo({ readLine: lineReader(["9", "3-1", "1"]) });
    expect(await createPrompt(io).pick(FLAT, "Remove")).toEqual(["alpha"]);
    expect(io.errText()).toContain('"9"');
    expect(io.errText()).toContain('"3-1"');
  });

  it("empty answer cancels", async () => {
    const io = memIo({ readLine: lineReader([""]) });
    expect(await createPrompt(io).pick(FLAT, "Remove")).toEqual([]);
  });

  it("q / quit / cancel (case-insensitive) cancel", async () => {
    for (const word of ["q", "QUIT", "Cancel"]) {
      const io = memIo({ readLine: lineReader([word]) });
      expect(await createPrompt(io).pick(FLAT, "Remove"), word).toEqual([]);
    }
  });

  it("EOF (exhausted readLine queue) cancels", async () => {
    const io = memIo({ readLine: lineReader([]) });
    expect(await createPrompt(io).pickGrouped(GROUPED, "Remove")).toEqual([]);
  });

  it("EOF on stdinText cancels", async () => {
    const io = memIo({ stdinText: "" });
    expect(await createPrompt(io).pick(FLAT, "Remove")).toEqual([]);
  });
});

describe("ask / askYesNo", () => {
  it("ask returns the raw line and writes the question to stderr first", async () => {
    const io = memIo({ readLine: lineReader(["  hello  "]) });
    expect(await createPrompt(io).ask("Name? ")).toBe("  hello  ");
    expect(io.errText()).toContain("Name? ");
    expect(io.outText()).toBe("");
  });

  it("askYesNo appends [y/N] and accepts only y/yes", async () => {
    for (const [answer, expected] of [
      ["y", true],
      ["YES", true],
      ["n", false],
      ["", false],
      ["yeah", false],
    ] as const) {
      const io = memIo({ readLine: lineReader([answer]) });
      expect(await createPrompt(io).askYesNo("Proceed?"), answer).toBe(expected);
      expect(io.errText()).toContain("Proceed? [y/N] ");
    }
  });

  it("stdinText lines share one cursor across calls on the same Prompt", async () => {
    const io = memIo({ stdinText: "one\ntwo\n" });
    const prompt = createPrompt(io);
    expect(await prompt.ask("A? ")).toBe("one");
    expect(await prompt.ask("B? ")).toBe("two");
    expect(await prompt.ask("C? ")).toBe("");
    expect(io.errText()).toContain("A? ");
    expect(io.errText()).toContain("B? ");
  });

  it("a pick followed by askYesNo on the same Prompt consumes lines in order (stdinText)", async () => {
    const io = memIo({ stdinText: "1\ny\n" });
    const prompt = createPrompt(io);
    expect(await prompt.pick(FLAT, "Remove")).toEqual(["alpha"]);
    expect(await prompt.askYesNo("Remove alpha?")).toBe(true);
  });
});
