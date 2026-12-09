import { createInterface } from "node:readline";
import { err, stdinIsTTY, stderrIsTTY } from "./io.js";
import type { CliIo } from "./io.js";
import type { FsContext } from "../core/types.js";

/**
 * Shared interactive-prompt infrastructure: TTY gating plus line-based
 * questions and numbered multi-select pickers. All display goes to stderr
 * (stdout stays pipe-friendly); the only dependency is node:readline.
 */

export interface InteractiveOptions {
  json?: boolean;
  yes?: boolean;
}

export interface PickCandidate {
  id: string;
  label: string;
  hint?: string;
}

export interface PickGroup {
  title: string;
  candidates: PickCandidate[];
}

export interface Prompt {
  ask(question: string): Promise<string>;
  askYesNo(question: string): Promise<boolean>;
  pick(candidates: PickCandidate[], verb: string): Promise<string[]>;
  pickGrouped(groups: PickGroup[], verb: string): Promise<string[]>;
}

/** Env truthiness: defined and trimmed-lowercase not in ['', '0', 'false', 'no']. */
function envTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

/**
 * Whether interactive prompts may run: false when `json`/`yes` is set, when
 * CI or MCP2CLI_NO_INTERACTIVE is truthy in `ctx.env`, when TERM is "dumb",
 * or when stdin/stderr is not a TTY.
 */
export function isInteractive(
  io: CliIo,
  ctx: FsContext,
  opts?: InteractiveOptions,
): boolean {
  if (opts?.json || opts?.yes) return false;
  if (envTruthy(ctx.env.CI)) return false;
  if (envTruthy(ctx.env.MCP2CLI_NO_INTERACTIVE)) return false;
  if ((ctx.env.TERM ?? "").trim() === "dumb") return false;
  if (!stdinIsTTY(io)) return false;
  if (!stderrIsTTY(io)) return false;
  return true;
}

const CANCEL_WORDS = new Set(["q", "quit", "cancel"]);

/**
 * Create a Prompt over `io`. Line source order per question:
 * 1. `io.readLine` when present (question written to stderr first);
 * 2. queued `io.stdinText` lines (shared cursor across calls on this
 *    instance; exhausted yields "");
 * 3. a fresh TTY readline question over process.stdin on process.stderr;
 * 4. "" (no blocking when there is no line source).
 */
export function createPrompt(io: CliIo): Prompt {
  let stdinLines: string[] | null = null;
  let stdinIndex = 0;

  async function readAnswer(question: string): Promise<string> {
    if (io.readLine) {
      io.stderr(question);
      try {
        return await io.readLine();
      } catch {
        return "";
      }
    }
    if (io.stdinText !== undefined) {
      io.stderr(question);
      if (stdinLines === null) stdinLines = io.stdinText.split(/\r?\n/);
      const line = stdinLines[stdinIndex] ?? "";
      stdinIndex += 1;
      return line;
    }
    if (!stdinIsTTY(io)) {
      io.stderr(question);
      return "";
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return await new Promise<string>((resolve) => {
        let settled = false;
        const done = (value: string): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        // Stdin EOF before an answer (e.g. a closed pipe in tests): cancel
        // instead of hanging on a question that can never be answered.
        rl.once("close", () => done(""));
        rl.question(question, (answer) => done(answer));
      });
    } finally {
      rl.close();
    }
  }

  async function ask(question: string): Promise<string> {
    return readAnswer(question);
  }

  async function askYesNo(question: string): Promise<boolean> {
    const answer = (await readAnswer(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  }

  async function pickFromGroups(groups: PickGroup[], verb: string): Promise<string[]> {
    const candidates = groups.flatMap((group) => group.candidates);
    if (candidates.length === 0) return [];

    let n = 0;
    for (const group of groups) {
      if (group.title) err(io, group.title);
      for (const candidate of group.candidates) {
        n += 1;
        err(io, `  ${n}) ${candidate.label}${candidate.hint ? ` — ${candidate.hint}` : ""}`);
      }
    }

    // Verbs may be a short prefix ("Remove" -> "Remove which? ...") or a
    // full prompt phrase already containing "which" ("Mute which servers"
    // -> "Mute which servers? ..."); never repeat "which" in the latter.
    const pickPrompt = /\bwhich\b/i.test(verb)
      ? `${verb}? (numbers, ranges like 1-3, names, all; Enter to cancel): `
      : `${verb} which? (numbers, ranges like 1-3, names, all; Enter to cancel): `;
    for (;;) {
      const raw = await readAnswer(pickPrompt);
      const answer = raw.trim();
      if (answer === "" || CANCEL_WORDS.has(answer.toLowerCase())) return [];
      const tokens = answer.split(/[\s,]+/).filter(Boolean);
      if (tokens.length === 0) return [];

      const picked = new Set<number>();
      let invalidToken: string | undefined;
      for (const token of tokens) {
        if (token.toLowerCase() === "all" || token === "*") {
          candidates.forEach((_candidate, index) => picked.add(index));
          continue;
        }
        if (/^\d+$/.test(token)) {
          const index = Number(token) - 1;
          if (index < 0 || index >= candidates.length) {
            invalidToken = token;
            break;
          }
          picked.add(index);
          continue;
        }
        const range = /^(\d+)-(\d+)$/.exec(token);
        if (range) {
          const start = Number(range[1]!);
          const end = Number(range[2]!);
          if (start < 1 || start > end || end > candidates.length) {
            invalidToken = token;
            break;
          }
          for (let index = start; index <= end; index += 1) picked.add(index - 1);
          continue;
        }
        const byId = candidates.findIndex((candidate) => candidate.id === token);
        if (byId >= 0) {
          picked.add(byId);
          continue;
        }
        invalidToken = token;
        break;
      }

      if (invalidToken !== undefined) {
        err(
          io,
          `  invalid token ${JSON.stringify(invalidToken)} — try numbers, ranges like 1-3, names, or all.`,
        );
        continue;
      }
      return candidates
        .filter((_candidate, index) => picked.has(index))
        .map((candidate) => candidate.id);
    }
  }

  return {
    ask,
    askYesNo,
    pick: (candidates, verb) => pickFromGroups([{ title: "", candidates }], verb),
    pickGrouped: (groups, verb) => pickFromGroups(groups, verb),
  };
}
