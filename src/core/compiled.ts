/**
 * Detection of a Bun `--compile` standalone binary.
 *
 * Bun bundles compiled executables into a virtual filesystem mounted at
 * `$bunfs`, so module URLs (and typically argv[1]) inside the binary contain
 * that marker. Normal `node dist/...` and `tsx src/...` runs never do.
 */

/** Internal argv flag: a compiled binary re-invokes itself as the daemon. */
export const DAEMON_SELF_ARG = "__daemon";

/** True when either candidate string carries the Bun `$bunfs` marker. */
export function looksCompiledBinary(
  argv1: string | undefined,
  moduleUrl: string,
): boolean {
  return (argv1?.includes("$bunfs") ?? false) || moduleUrl.includes("$bunfs");
}

/** True when this process is running from a Bun-compiled binary. */
export function isCompiledBinary(): boolean {
  return looksCompiledBinary(process.argv[1], import.meta.url);
}

// NOTE: Bun --compile bundles every module into a single $bunfs file, so
// all modules share one import.meta.url and argv[1]. Import-time
// "invoked as main" guards (daemon/server.ts) must therefore also check
// !isCompiledBinary() — the compiled entry dispatch lives in cli/main.ts,
// which also handles the __daemon self-invocation.
