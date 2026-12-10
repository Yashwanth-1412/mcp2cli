#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { defaultFsContext } from "../core/paths.js";
import type { FsContext } from "../core/types.js";
import { getServer, loadRegistry } from "../registry/registry.js";
import { loadSchemaCache } from "../schema/cache.js";
import {
  TOP_COMMANDS,
  runAdd,
  runAlias,
  runAliasInteractive,
  runDaemon,
  runDefaults,
  runDoctor,
  runInit,
  runList,
  runLogin,
  runLoginInteractive,
  runLogout,
  runLogoutInteractive,
  runRemove,
  runRemoveInteractive,
  runScan,
  runSearch,
  runStats,
  runUpdate,
} from "./commands.js";
import {
  runMute,
  runMuteInteractive,
  runMuted,
  runSlash,
  runUnmute,
  runUnmuteInteractive,
} from "./mute.js";
import { CliError, defaultIo, err } from "./io.js";
import type { CliIo } from "./io.js";
import { isInteractive } from "./prompt.js";
import { fuzzySuggestions, runServerLevel, runToolCall } from "./toolcall.js";

/**
 * CLI entrypoint.
 *
 * `main()` is the testable entry: it takes an explicit argv / FsContext /
 * CliIo and returns a process exit code without calling `process.exit`.
 * Dynamic `<server> <tool>` routing runs BEFORE commander so registry ids
 * win over static command names; when the first positional is not a server
 * id, static top-level commands (commander) handle it.
 */
const VERSION = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

const RESERVED_AND_BUILTIN = new Set<string>([
  ...TOP_COMMANDS,
  "help",
  "--help",
  "-h",
  "--version",
  "-V",
]);

/** Accumulator for repeatable commander options (`--header`, `--arg`, `--env`). */
function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function buildProgram(ctx: FsContext, io: CliIo): Command {
  const program = new Command();
  program
    .name("mcp2cli")
    .description(
      "Convert MCP servers you already have configured into pipe-friendly " +
        "CLIs and agent skills — zero context tax, zero config rewrites.",
    )
    .version(VERSION)
    .configureOutput({
      writeOut: (text: string) => io.stdout(text),
      writeErr: (text: string) => io.stderr(text),
    })
    .exitOverride()
    .showHelpAfterError();

  program.addHelpText(
    "after",
    `
Dynamic server commands (per converted server, flags generated from its schema):
  mcp2cli <server> <tool> [flags]             Call a tool, e.g. mcp2cli gitlab list_merge_requests --project-id 123
  mcp2cli <server> resources|prompts [...]    List/read resources or prompts
  mcp2cli <server> --list | --search <query>  Discover a server's tools

On a TTY, bare \`mcp2cli mute\`, \`mcp2cli unmute\`, \`mcp2cli remove\`,
\`mcp2cli login\`, \`mcp2cli logout\`, and \`mcp2cli alias\` open interactive
pickers; in scripts pass the server id explicitly
(e.g. \`mcp2cli mute <server>\`, \`mcp2cli remove <server>\`).
`,
  );

  program
    .command("init")
    .description("Scan Claude/Cursor/Codex/OpenCode configs and convert every MCP server found")
    .option("--yes", "Probe project-scope stdio servers without prompting")
    .option("--no-link-skills", "Do not link generated skills into harness skill dirs (~/.agents/skills etc)")
    .option("--no-install-bin", "Do not install the ~/.local/bin/mcp2cli shim")
    .option("--mute", "Also mute raw MCP for converted servers (disable entries in harness configs; reversible)")
    .option("--no-slash", "Do not install /mcp2cli-mute and /mcp2cli-unmute slash-command files")
    .action(async (options: { yes?: boolean; linkSkills?: boolean; installBin?: boolean; mute?: boolean; slash?: boolean }) => {
      programExitCode = await runInit(ctx, io, {
        yes: options.yes,
        linkSkills: options.linkSkills,
        installBin: options.installBin,
        mute: options.mute,
        slash: options.slash,
      });
    });

  program
    .command("scan")
    .description("List MCP servers found in existing harness configs (read-only, secrets redacted)")
    .option("--json", "Emit discovered servers as JSON")
    .action(async (options: { json?: boolean }) => {
      programExitCode = await runScan(ctx, io, { json: options.json });
    });

  program
    .command("list")
    .description("List converted servers and their tools")
    .option("--json", "Emit converted servers and full tool names as JSON")
    .option("--verbose", "Show every tool name (default: first 10)")
    .action(async (options: { json?: boolean; verbose?: boolean }) => {
      programExitCode = await runList(ctx, io, {
        json: options.json,
        verbose: options.verbose,
      });
    });

  program
    .command("search")
    .description("Search tool names and descriptions across converted servers")
    .argument("<query>", "Case-insensitive substring to match")
    .option("--json", "Emit full match details as JSON")
    .action(async (query: string, options: { json?: boolean }) => {
      programExitCode = await runSearch(ctx, io, query, { json: options.json });
    });

  program
    .command("doctor")
    .description("Check registry, server reachability and schema drift")
    .option("--offline", "Skip live probes; only compare registry against schema cache")
    .option("--json", "Emit structured results as JSON instead of human-readable lines")
    .action(async (options: { offline?: boolean; json?: boolean }) => {
      programExitCode = await runDoctor(ctx, io, { offline: options.offline, json: options.json });
    });

  program
    .command("stats")
    .description("Show local usage statistics (calls, errors, latency, bytes) — stored only on this machine")
    .option("--server <id>", "Only show stats for one server")
    .option("--json", "Emit aggregated stats as JSON")
    .option("--reset", "Delete all recorded stats")
    .option("--yes", "Skip confirmations (e.g. stats --reset)")
    .action(async (options: { server?: string; json?: boolean; reset?: boolean; yes?: boolean }) => {
      programExitCode = await runStats(ctx, io, options);
    });

  program
    .command("remove")
    .description("Remove converted server(s) (registry entry, cache, generated skills). Original harness configs are never touched. Without a server on a TTY, pick interactively")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .action(async (server: string | undefined) => {
      if (server) {
        programExitCode = await runRemove(ctx, io, server);
      } else if (isInteractive(io, ctx)) {
        programExitCode = await runRemoveInteractive(ctx, io);
      } else {
        throw new CliError(
          'remove requires a server id (non-interactive). Usage: mcp2cli remove <server> — run "mcp2cli list" to see converted servers.',
          2,
        );
      }
    });

  program
    .command("update")
    .description("Re-probe a server, refresh its cached schema and regenerate its skill if tools changed")
    .argument("[server]", "Server id (omit for all)")
    .option("--no-link-skills", "Do not link generated skills into harness skill dirs (~/.agents/skills etc)")
    .option("--force", "Rewrite skill files and cache even when the schema is unchanged")
    .action(async (server: string | undefined, options: { linkSkills?: boolean; force?: boolean }) => {
      programExitCode = await runUpdate(ctx, io, server, {
        linkSkills: options.linkSkills,
        force: options.force,
      });
    });

  program
    .command("alias")
    .description("Create a short per-server wrapper shim, e.g. `gitlab <tool>`")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .argument("[shortName]", "Short name (defaults to <server>)")
    .action(async (server: string | undefined, shortName?: string) => {
      if (server) {
        programExitCode = await runAlias(ctx, io, server, shortName);
      } else if (isInteractive(io, ctx)) {
        programExitCode = await runAliasInteractive(ctx, io);
      } else {
        throw new CliError(
          'alias requires a server id (non-interactive). Usage: mcp2cli alias <server> [shortName] — run "mcp2cli list" to see converted servers.',
          2,
        );
      }
    });

  program
    .command("login")
    .description(
      "Log in to a remote HTTP server with OAuth (explicit opt-in; " +
        "prints stored status with --status without touching the network)",
    )
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .option("--manual", "Headless mode: print the authorize URL and paste back the redirect URL (auto-detected on SSH/headless hosts)")
    .option("--status", "Show stored login status only (no network, no login)")
    .action(async (server: string | undefined, options: { manual?: boolean; status?: boolean }) => {
      if (server) {
        programExitCode = await runLogin(ctx, io, server, {
          ...(options.manual !== undefined ? { manual: options.manual } : {}),
          ...(options.status !== undefined ? { status: options.status } : {}),
        });
      } else if (isInteractive(io, ctx)) {
        programExitCode = await runLoginInteractive(ctx, io);
      } else {
        throw new CliError(
          'login requires a server id (non-interactive). Usage: mcp2cli login <server> — run "mcp2cli list" to see converted servers.',
          2,
        );
      }
    });

  program
    .command("logout")
    .description("Delete stored OAuth credentials for a server")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .action(async (server: string | undefined) => {
      if (server) {
        programExitCode = await runLogout(ctx, io, server);
      } else if (isInteractive(io, ctx)) {
        programExitCode = await runLogoutInteractive(ctx, io);
      } else {
        throw new CliError(
          'logout requires a server id (non-interactive). Usage: mcp2cli logout <server> — run "mcp2cli list" to see converted servers.',
          2,
        );
      }
    });

  program
    .command("add")
    .description(
      "Manually add a server that exists in no harness config. " +
        "Manual add is explicit user intent: the server is probed and converted " +
        "without the project-approval gate used by init.",
    )
    .argument("<name>", "Server name (slugified to the registry id)")
    .option("--url <url>", "Remote Streamable HTTP server URL")
    .option(
      "--header <kv>",
      'HTTP header as K:V (repeatable; split on the first colon, e.g. --header "Authorization: Bearer TOKEN")',
      collect,
      [] as string[],
    )
    .option("--oauth", "Opt this server into OAuth Bearer auth (only with --url); with no stored login, add saves first, then on a TTY logs in and re-probes in one shot (off-TTY it saves without probing and prints the login + update follow-ups)")
    .option("--command <exe>", "Local executable to spawn")
    .option("--arg <value>", "Argument for --command (repeatable)", collect, [] as string[])
    .option("--env <kv>", "Environment variable as K=V (repeatable)", collect, [] as string[])
    .option(
      "--stdio <cmdline>",
      'Shell-like command line (quotes/backslashes supported; leading KEY=VALUE tokens become env)',
    )
    .option("--cwd <dir>", "Working directory for stdio servers")
    .option("--no-probe", "Save without verifying reachability")
    .option("--force", "Replace an existing entry with the same id")
    .option("--no-link-skills", "Do not link the generated skill into harness skill dirs (~/.agents/skills etc)")
    .option("--daemon", "Force this server through the persistent daemon")
    .option("--no-daemon", "Force this server through one-shot direct spawn")
    .action(
      async (
        name: string,
        options: {
          url?: string;
          header?: string[];
          oauth?: boolean;
          command?: string;
          arg?: string[];
          env?: string[];
          stdio?: string;
          cwd?: string;
          probe?: boolean;
          force?: boolean;
          linkSkills?: boolean;
          daemon?: boolean;
        },
      ) => {
        programExitCode = await runAdd(ctx, io, name, {
          ...(options.url !== undefined ? { url: options.url } : {}),
          ...(options.header !== undefined ? { header: options.header } : {}),
          ...(options.oauth !== undefined ? { oauth: options.oauth } : {}),
          ...(options.command !== undefined ? { command: options.command } : {}),
          ...(options.arg !== undefined ? { arg: options.arg } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.stdio !== undefined ? { stdio: options.stdio } : {}),
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options.probe === false ? { noProbe: true } : {}),
          ...(options.force !== undefined ? { force: options.force } : {}),
          ...(options.linkSkills !== undefined ? { linkSkills: options.linkSkills } : {}),
          ...(options.daemon !== undefined ? { daemon: options.daemon } : {}),
        });
      },
    );

  program
    .command("defaults")
    .description("Show or set registry-level default tool arguments for a server (e.g. pageId=selected)")
    .argument("<server>", "Server id")
    .argument("[pairs...]", "key=value pairs to set")
    .option("--unset <key>", "Remove one default")
    .option("--clear", "Remove all defaults for this server")
    .action(
      async (
        server: string,
        pairs: string[],
        options: { unset?: string; clear?: boolean },
      ) => {
        programExitCode = await runDefaults(ctx, io, server, pairs ?? [], {
          unset: options.unset,
          clear: options.clear,
        });
      },
    );

  program
    .command("daemon")
    .description("Inspect or control the persistent MCP daemon: status | stop | restart (default: status)")
    .argument("[action]", "status | stop | restart")
    .option("--json", "Emit daemon status as JSON (status action)")
    .action(async (action: string | undefined, options: { json?: boolean }) => {
      programExitCode = await runDaemon(ctx, io, action ?? "status", { json: options.json });
    });

  program
    .command("mute")
    .description("Disable a server's raw MCP entry in harness configs (reversible, originals backed up). The mcp2cli CLI + skill keep working. Without a server on a TTY, pick interactively.")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .option("--json", "Emit a structured result instead of prose (for agents/scripts)")
    .action(async (server: string | undefined, options: { json?: boolean }) => {
      if (server) {
        programExitCode = await runMute(ctx, io, server, { json: options.json });
      } else if (options.json) {
        throw new CliError("mute --json requires a server id. Usage: mcp2cli mute <server> --json", 2);
      } else if (isInteractive(io, ctx, { json: options.json })) {
        programExitCode = await runMuteInteractive(ctx, io);
      } else {
        throw new CliError(
          'mute requires a server id (non-interactive). Usage: mcp2cli mute <server> — run "mcp2cli list" to see servers.',
          2,
        );
      }
    });

  program
    .command("unmute")
    .description("Restore a muted server's raw MCP entry in harness configs. Without a server on a TTY, pick interactively.")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .option("--json", "Emit a structured result instead of prose (for agents/scripts)")
    .action(async (server: string | undefined, options: { json?: boolean }) => {
      if (server) {
        programExitCode = await runUnmute(ctx, io, server, { json: options.json });
      } else if (options.json) {
        throw new CliError("unmute --json requires a server id. Usage: mcp2cli unmute <server> --json", 2);
      } else if (isInteractive(io, ctx, { json: options.json })) {
        programExitCode = await runUnmuteInteractive(ctx, io);
      } else {
        throw new CliError(
          'unmute requires a server id (non-interactive). Usage: mcp2cli unmute <server> — run "mcp2cli muted" to see muted servers.',
          2,
        );
      }
    });

  program
    .command("muted")
    .description("List servers whose raw MCP entry is currently muted")
    .option("--json", "Emit a structured result instead of prose (for agents/scripts)")
    .action(async (options: { json?: boolean }) => {
      programExitCode = await runMuted(ctx, io, { json: options.json });
    });

  program
    .command("slash")
    .description("Install/uninstall harness slash commands (/mcp2cli-mute, /mcp2cli-unmute) that drive mute/unmute")
    .argument("[action]", "install | uninstall (default: install)")
    .option("--project", "Install into the current project (.claude/skills, .opencode/commands, .cursor/) instead of user (global) harness dirs")
    .action(async (action: string | undefined, options: { project?: boolean }) => {
      programExitCode = await runSlash(ctx, io, action ?? "install", { project: options.project });
    });

  return program;
}

// Set by commander action handlers; read by main() after parseAsync.
let programExitCode = 0;

/**
 * Run the CLI. Returns the process exit code (never calls `process.exit`;
 * the bin guard at the bottom applies it).
 */
export async function main(
  argv: string[] = process.argv,
  ctx: FsContext = defaultFsContext(),
  io: CliIo = defaultIo(),
): Promise<number> {
  programExitCode = 0;
  const positionals = argv.slice(2);

  // --- dynamic `<server> <tool>` routing (runs before commander) ------------
  const [first, second, ...rest] = positionals;
  if (first !== undefined && !first.startsWith("-")) {
    const registry = loadRegistry(ctx);
    const server = getServer(registry, first);
    if (server) {
      const isReserved = RESERVED_AND_BUILTIN.has(first);
      if (!isReserved) {
        try {
          if (second === undefined || second.startsWith("-") || isServerFlag(second)) {
            return await runServerLevel(ctx, io, server, second === undefined ? [] : [second, ...rest]);
          }
          // resources/prompts subcommands take precedence over a cached tool
          // with the same name (documented in runServerLevel).
          if (second === "resources" || second === "prompts") {
            return await runServerLevel(ctx, io, server, [second, ...rest]);
          }
          return await runToolCall(ctx, io, server, second, rest);
        } catch (error) {
          return cliErrorToExit(io, error);
        }
      }
      // Reserved-name collision: the tool namespace still works when the
      // second positional names a known tool of that server.
      if (second !== undefined && !second.startsWith("-")) {
        const cache = loadSchemaCache(ctx, server.id);
        if (cache?.tools.some((tool) => tool.name === second)) {
          try {
            return await runToolCall(ctx, io, server, second, rest);
          } catch (error) {
            return cliErrorToExit(io, error);
          }
        }
      }
    } else if (!RESERVED_AND_BUILTIN.has(first)) {
      const suggestions = fuzzySuggestions(
        first,
        registry.servers.map((server) => server.id),
      );
      const suggestionText =
        suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      err(
        io,
        `mcp2cli: unknown server "${first}". Run "mcp2cli list" to see converted servers, or "mcp2cli scan" to discover harness configs.${suggestionText}`,
      );
      return 1;
    }
  }

  // --- static commands (commander) ------------------------------------------
  const program = buildProgram(ctx, io);
  try {
    await program.parseAsync(argv);
    return programExitCode;
  } catch (error) {
    return commanderErrorToExit(io, error);
  }
}

function isServerFlag(token: string): boolean {
  return token === "--list" || token === "--search" || token === "--help" || token === "-h";
}

function cliErrorToExit(io: CliIo, error: unknown): number {
  if (error instanceof CliError) {
    err(io, error.message.startsWith("mcp2cli:") ? error.message : `mcp2cli: ${error.message}`);
    return error.exitCode;
  }
  err(io, `mcp2cli: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

function commanderErrorToExit(io: CliIo, error: unknown): number {
  // commander with exitOverride() throws CommanderError instead of exiting.
  const code = (error as { code?: string }).code;
  const exitCode = (error as { exitCode?: number }).exitCode;
  if (
    code === "commander.helpDisplayed" ||
    code === "commander.version" ||
    code === "commander.help"
  ) {
    return 0;
  }
  if (code === "commander.missingArgument" || code === "commander.unknownOption") {
    if (error instanceof Error && error.message) err(io, error.message);
    return 2;
  }
  if (error instanceof CliError) return cliErrorToExit(io, error);
  if (
    code?.startsWith("commander.") &&
    error instanceof Error &&
    error.message
  ) {
    err(io, error.message);
    return typeof exitCode === "number" ? exitCode : 1;
  }
  err(io, `mcp2cli: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

// Compare realpaths: when invoked through the npm bin symlink
// (~/.local/share/mise/.../bin/mcp2cli -> .../dist/cli/main.js) or the
// ~/.local/bin shim, argv[1] is the symlink path while import.meta.url is
// the resolved target — a plain string compare silently never runs main.
const invokedAsMain = ((): boolean => {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry === "") return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
})();

if (invokedAsMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `mcp2cli: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
