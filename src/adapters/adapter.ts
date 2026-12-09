import type { DiscoveredServer, FsContext } from "../core/types.js";

/**
 * A harness adapter discovers MCP servers already configured in one
 * coding-agent harness (Claude Code, Cursor, Codex, OpenCode, ...).
 *
 * Contract:
 * - `candidatePaths` returns global + project config locations that may
 *   exist for this harness. Parsers must tolerate missing files.
 * - `parse` is pure (path + file content in, servers out) and must NEVER
 *   execute anything, resolve secrets into logs, or mutate the file.
 * - New harnesses implement this interface without touching other code.
 */
export interface HarnessAdapter {
  /** Stable id, e.g. "claude-code". */
  id: string;
  displayName: string;
  candidatePaths(ctx: FsContext): string[];
  parse(filePath: string, content: string): DiscoveredServer[];
}
