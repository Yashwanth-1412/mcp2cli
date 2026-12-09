import { createOAuthHeaderResolver } from "../auth/oauth.js";
import { DaemonBackend } from "../client/daemonBackend.js";
import { DirectSpawnBackend } from "../client/directSpawn.js";
import type { ExecutionBackend, FsContext } from "../core/types.js";

/**
 * Backend selection for all CLI operations (probe, doctor, update, calls).
 *
 * Default: one-shot DirectSpawnBackend (stateless, predictable).
 * Set MCP2CLI_DAEMON=1 (or "true"/"auto") to route through the persistent
 * local daemon instead — repeated calls reuse server connections, and
 * transport failures fall back to direct spawn automatically. Daemon
 * *application* errors (e.g. a failing tool) are never masked by fallback.
 */
export function daemonEnabled(ctx: FsContext): boolean {
  const raw = ctx.env.MCP2CLI_DAEMON?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "auto";
}

export function createBackend(ctx: FsContext): ExecutionBackend {
  if (daemonEnabled(ctx)) {
    // The daemon process resolves OAuth itself from the propagated env
    // (MCP2CLI_OAUTH) in runDaemonMain; fallback stays direct-spawn here.
    return new DaemonBackend({
      ctx,
      fallbackToDirectSpawn: true,
      ...(ctx.env.MCP2CLI_DAEMON_ENTRY
        ? { daemonEntry: ctx.env.MCP2CLI_DAEMON_ENTRY }
        : {}),
    });
  }
  const auth = createOAuthHeaderResolver(ctx);
  return new DirectSpawnBackend(auth ? { auth } : {});
}
