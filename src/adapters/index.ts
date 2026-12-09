import type { HarnessAdapter } from "./adapter.js";
import { claudeAdapter, CLAUDE_ADAPTER_ID } from "./claude.js";
import { codexAdapter, CODEX_ADAPTER_ID } from "./codex.js";
import { cursorAdapter, CURSOR_ADAPTER_ID } from "./cursor.js";
import { opencodeAdapter, OPENCODE_ADAPTER_ID } from "./opencode.js";

export type { HarnessAdapter } from "./adapter.js";
export {
  CLAUDE_ADAPTER_ID,
  claudeAdapter,
  claudeGlobalPaths,
  claudeProjectPaths,
  parseClaudeConfig,
} from "./claude.js";
export {
  CODEX_ADAPTER_ID,
  codexAdapter,
  codexGlobalPaths,
  codexProjectPaths,
  parseCodexConfig,
} from "./codex.js";
export {
  CURSOR_ADAPTER_ID,
  cursorAdapter,
  cursorGlobalPaths,
  cursorProjectPaths,
  parseCursorConfig,
} from "./cursor.js";
export {
  OPENCODE_ADAPTER_ID,
  opencodeAdapter,
  opencodeGlobalPaths,
  opencodeProjectPaths,
  parseOpencodeConfig,
} from "./opencode.js";

/** All bundled harness adapters, in display order. */
export const adapters: readonly HarnessAdapter[] = [
  claudeAdapter,
  cursorAdapter,
  codexAdapter,
  opencodeAdapter,
];

export function allAdapters(): HarnessAdapter[] {
  return [...adapters];
}

export function getAdapter(id: string): HarnessAdapter | undefined {
  return adapters.find((adapter) => adapter.id === id);
}
