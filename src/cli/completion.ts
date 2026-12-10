import type { FsContext } from "../core/types.js";
import { getServer, listServers, loadRegistry } from "../registry/registry.js";
import { loadSchemaCache } from "../schema/cache.js";
import { compileToolParams } from "../schema/schema.js";
import { CliError, out } from "./io.js";
import type { CliIo } from "./io.js";
import { fuzzySuggestions } from "./toolcall.js";

export const SUPPORTED_SHELLS = ["bash", "zsh", "fish"] as const;
export type SupportedShell = (typeof SUPPORTED_SHELLS)[number];

const SERVER_ARG_COMMANDS = new Set([
  "remove",
  "update",
  "alias",
  "login",
  "logout",
  "defaults",
  "mute",
  "unmute",
]);

const TOOL_COMMON_FLAGS = [
  "--req-json",
  "--stdin",
  "--pretty",
  "--text",
  "--format",
  "--raw",
  "--fields",
  "--head",
  "--max-bytes",
  "--timeout",
  "--help",
];

/** Generate a shell completion script for bash, zsh, or fish. */
export function generateCompletionScript(shell: SupportedShell): string {
  if (shell === "bash") {
    return `# bash completion for mcp2cli
# Add to ~/.bashrc: eval "$(mcp2cli completion bash)"
_mcp2cli_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local args=()
  local i
  for ((i = 1; i < COMP_CWORD; i++)); do
    args+=("\${COMP_WORDS[i]}")
  done
  local candidates
  candidates="$(mcp2cli __complete "\${args[@]}" "$cur" 2>/dev/null)" || return 0
  COMPREPLY=( $(compgen -W "$candidates" -- "$cur") )
}
complete -F _mcp2cli_completions mcp2cli
`;
  }
  if (shell === "zsh") {
    return `#compdef mcp2cli
# zsh completion for mcp2cli
# Add to ~/.zshrc: eval "$(mcp2cli completion zsh)"
_mcp2cli() {
  local -a args candidates
  local i
  for ((i = 2; i < CURRENT; i++)); do
    args+=("\${words[i]}")
  done
  candidates=("\${(@f)$(mcp2cli __complete "\${args[@]}" "\${words[CURRENT]}" 2>/dev/null)}")
  compadd -a candidates
}
compdef _mcp2cli mcp2cli
`;
  }
  return `# fish completion for mcp2cli
# Add to ~/.config/fish/completions/mcp2cli.fish: mcp2cli completion fish > ~/.config/fish/completions/mcp2cli.fish
function __mcp2cli_complete
  set -l tokens (commandline -opc)
  set -l cur (commandline -ct)
  set -e tokens[1]
  mcp2cli __complete $tokens $cur 2>/dev/null
end
complete -c mcp2cli -f -a '(__mcp2cli_complete)'
`;
}

/** `mcp2cli completion <bash|zsh|fish>` */
export function runCompletion(io: CliIo, shell: string): number {
  const normalized = shell.toLowerCase();
  if ((SUPPORTED_SHELLS as readonly string[]).includes(normalized)) {
    io.stdout(generateCompletionScript(normalized as SupportedShell));
    return 0;
  }
  const suggestions = fuzzySuggestions(normalized, SUPPORTED_SHELLS);
  const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  throw new CliError(
    `unknown shell ${JSON.stringify(shell)}: expected ${SUPPORTED_SHELLS.join(" | ")}.${hint}`,
    2,
  );
}

/**
 * Hidden fast local completer: `mcp2cli __complete [words...]`.
 * Reads only the local registry and schema cache (no network) and prints
 * matching candidates one per line.
 */
export function runDynamicComplete(
  ctx: FsContext,
  io: CliIo,
  words: string[],
  topCommands: readonly string[],
): number {
  const cur = words.length > 0 ? words[words.length - 1]! : "";
  const prev = words.slice(0, -1);

  const emit = (items: readonly string[]): number => {
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item)) continue;
      if (!cur || item.startsWith(cur)) {
        seen.add(item);
        out(io, item);
      }
    }
    return 0;
  };

  let registry;
  try {
    registry = loadRegistry(ctx);
  } catch {
    registry = { version: 1 as const, servers: [] };
  }
  const serverIds = listServers(registry).map((s) => s.id);

  if (prev.length === 0) {
    return emit([...topCommands, "help", ...serverIds]);
  }

  const first = prev[0]!;
  if (prev.length === 1) {
    if (first === "help") return emit([...topCommands, ...serverIds]);
    if (first === "daemon") return emit(["status", "stop", "restart"]);
    if (first === "slash") return emit(["install", "uninstall"]);
    if (first === "completion") return emit(SUPPORTED_SHELLS);
    if (SERVER_ARG_COMMANDS.has(first)) return emit(serverIds);
    const server = getServer(registry, first);
    if (server) {
      const cache = loadSchemaCache(ctx, server.id);
      const toolNames = cache ? cache.tools.map((t) => t.name) : [];
      return emit([...toolNames, "resources", "prompts", "--list", "--search", "--help"]);
    }
    return 0;
  }

  const server = getServer(registry, first);
  if (server) {
    const second = prev[1]!;
    if (second === "resources") return emit(["templates", "--help"]);
    if (second === "prompts") return emit(["--arg", "--help"]);
    const cache = loadSchemaCache(ctx, server.id);
    const tool = cache?.tools.find((t) => t.name === second);
    if (tool) {
      const flags = compileToolParams(tool).map((p) => p.flag);
      return emit([...flags, ...TOOL_COMMON_FLAGS]);
    }
  }
  return 0;
}
