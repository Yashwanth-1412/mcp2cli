import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createOAuthHeaderResolver } from "../auth/oauth.js";
import { DaemonBackend } from "../client/daemonBackend.js";
import { isCompiledBinary } from "../core/compiled.js";
import { DirectSpawnBackend, resolveTimeoutMs } from "../client/directSpawn.js";
import type { ExecutionBackend, FsContext } from "../core/types.js";

/**
 * Backend selection for all CLI operations (probe, doctor, update, calls).
 *
 * Precedence:
 * 1. Per-server registry flag (`daemon: false|true` on the ServerDef from
 *    `mcp2cli add --daemon/--no-daemon` or a hand-edited registry).
 * 2. `MCP2CLI_DAEMON` env: `1|true` = daemon, `0|false|off|never` = direct,
 *    `auto`/unset = auto.
 * 3. Auto = daemon when the built daemon entry (`dist/daemon/server.js`)
 *    is runnable next to this module; direct spawn otherwise (e.g. tsx
 *    source runs in development/tests, where the entry is a .ts file).
 *
 * The daemon is the default for a reason: one-shot direct spawn boots a
 * fresh MCP client per call, which loses stateful session history
 * (browser console/network buffers, page state) and re-triggers host
 * "allow" prompts on every call for browser servers. Daemon transport
 * failures fall back to direct spawn automatically; daemon *application*
 * errors (e.g. a failing tool) are never masked by fallback.
 */
export type DaemonMode = "auto" | "on" | "off";
export type BackendKind = "daemon" | "direct";

type ServerLike = { daemon?: boolean } | undefined;

export function daemonMode(ctx: FsContext, server?: ServerLike): DaemonMode {
  if (server?.daemon === false) return "off";
  if (server?.daemon === true) return "on";
  const raw = ctx.env.MCP2CLI_DAEMON?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "never") return "off";
  if (raw === "1" || raw === "true") return "on";
  return "auto";
}

export function daemonEnabled(ctx: FsContext, server?: ServerLike): boolean {
  return daemonMode(ctx, server) !== "off";
}

/**
 * Path of the spawnable daemon entry (built JS next to this module).
 *
 * The `MCP2CLI_DAEMON_ENTRY` env override wins when set. In a Bun-compiled
 * standalone binary there is no entry file, so this returns `''` — the
 * self-spawn sentinel (DaemonBackend re-invokes the binary itself).
 */
export function daemonEntryPath(ctx: FsContext): string {
  if (ctx.env.MCP2CLI_DAEMON_ENTRY !== undefined) {
    return ctx.env.MCP2CLI_DAEMON_ENTRY;
  }
  if (isCompiledBinary()) return "";
  return fileURLToPath(new URL("../daemon/server.js", import.meta.url));
}

/** The backend kind that would actually serve a call for this server. */
export function backendKind(ctx: FsContext, server?: ServerLike): BackendKind {
  const mode = daemonMode(ctx, server);
  if (mode === "off") return "direct";
  if (mode === "on") return "daemon";
  // auto: daemon only when its entry file exists (built install). Under
  // tsx source runs the entry is server.ts, so we fall back to direct
  // spawn immediately instead of paying a spawn-timeout per operation.
  // A compiled binary has no entry file but self-spawns as the daemon.
  const entry = daemonEntryPath(ctx);
  if (entry === "" && isCompiledBinary()) return "daemon";
  return existsSync(entry) ? "daemon" : "direct";
}

export function createBackend(ctx: FsContext, server?: ServerLike): ExecutionBackend {
  const timeoutMs = resolveTimeoutMs(ctx.env);
  if (backendKind(ctx, server) === "daemon") {
    // The daemon process resolves OAuth itself from the propagated env
    // (MCP2CLI_OAUTH) in runDaemonMain; fallback stays direct-spawn here.
    return new DaemonBackend({
      ctx,
      fallbackToDirectSpawn: true,
      daemonEntry: daemonEntryPath(ctx),
      requestTimeoutMs: timeoutMs,
    });
  }
  const auth = createOAuthHeaderResolver(ctx);
  return new DirectSpawnBackend({ auth, timeoutMs });
}
