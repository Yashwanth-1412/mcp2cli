import { createInterface } from "node:readline";

/**
 * Injectable I/O for the CLI so tests can capture output without touching
 * real stdio, HOME, or PATH. Production code uses {@link defaultIo}.
 */
export interface CliIo {
  /** Write text to stdout (no trailing newline added). */
  stdout: (text: string) => void;
  /** Write text to stderr (no trailing newline added). */
  stderr: (text: string) => void;
  /**
   * Injected stdin content (used for `--stdin` and interactive prompts).
   * When `undefined`, the real process stdin is read.
   */
  stdinText?: string;
  /**
   * TTY override. When `undefined`, the real `process.stdout.isTTY` /
   * `process.stdin.isTTY` values are used. Tests set this to `false` to
   * force compact (pipe-friendly) output.
   */
  isTTY?: boolean;
  /**
   * Read one line of interactive input. Tests inject a queue; production
   * uses the default implementation over process.stdin (TTY question, or
   * queued lines when stdin is piped). Absent entirely when there is no
   * line source.
   */
  readLine?: () => Promise<string>;
}

/**
 * Default line reader over process.stdin, for both interactive and piped use:
 * - TTY: one readline question per call (closed immediately after, so a
 *   finished command never hangs waiting on stdin).
 * - Piped: stdin is read to EOF once and its lines are queued, so
 *   `echo <redirect-url> | mcp2cli login <server> --manual` works headless.
 */
function makeDefaultReadLine(io: CliIo): () => Promise<string> {
  let pipedLines: string[] | null = null;
  let pipedIndex = 0;
  return async (): Promise<string> => {
    if (!stdinIsTTY(io)) {
      if (pipedLines === null) {
        const text = await readStdinText(io);
        pipedLines = text.split(/\r?\n/);
      }
      return pipedLines[pipedIndex++] ?? "";
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return await new Promise<string>((resolve) => {
        rl.question("", resolve);
      });
    } finally {
      rl.close();
    }
  };
}

export function defaultIo(): CliIo {
  const io: CliIo = {
    stdout: (text: string) => process.stdout.write(text),
    stderr: (text: string) => process.stderr.write(text),
  };
  io.readLine = makeDefaultReadLine(io);
  return io;
}

/** Write one line (plus `\n`) to stdout. */
export function out(io: CliIo, line = ""): void {
  io.stdout(`${line}\n`);
}

/** Write one line (plus `\n`) to stderr. */
export function err(io: CliIo, line = ""): void {
  io.stderr(`${line}\n`);
}

/** Effective stdout-TTY flag (injected override wins over the real one). */
export function stdoutIsTTY(io: CliIo): boolean {
  return io.isTTY ?? process.stdout.isTTY ?? false;
}

/** Effective stdin-TTY flag (injected override wins over the real one). */
export function stdinIsTTY(io: CliIo): boolean {
  return io.isTTY ?? process.stdin.isTTY ?? false;
}

/** Effective stderr-TTY flag (injected override wins over the real one). */
export function stderrIsTTY(io: CliIo): boolean {
  return io.isTTY ?? process.stderr.isTTY ?? false;
}

/**
 * Whether stdout should emit ANSI escape sequences (e.g. OSC 8 hyperlinks).
 * Respects `NO_COLOR` (any non-empty value, per https://no-color.org/) and
 * `TERM=dumb`, and requires stdout to be a TTY.
 */
export function supportsAnsi(
  io: CliIo,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!stdoutIsTTY(io)) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  return true;
}

/** Read all of stdin as text (injected `stdinText` wins, for tests). */
export async function readStdinText(io: CliIo): Promise<string> {
  if (io.stdinText !== undefined) return io.stdinText;
  // If stdin is a TTY there is nothing piped in; avoid blocking forever.
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  process.stdin.resume();
  for await (const chunk of process.stdin) {
    chunks.push(
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer),
    );
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Error thrown for usage failures; `main` converts it to stderr + exit code. */
export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}
