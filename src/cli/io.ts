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
   * uses the default readline implementation over process.stdin when
   * attached to a TTY. Absent entirely when there is no line source.
   */
  readLine?: () => Promise<string>;
}

/** Default line reader: readline over process.stdin (TTY only, else ""). */
async function defaultReadLine(): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise<string>((resolve) => {
      rl.question("", resolve);
    });
  } finally {
    rl.close();
  }
}

export function defaultIo(): CliIo {
  return {
    stdout: (text: string) => process.stdout.write(text),
    stderr: (text: string) => process.stderr.write(text),
    readLine: defaultReadLine,
  };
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
