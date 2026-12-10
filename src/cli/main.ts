#!/usr/bin/env node
import { Command, Help } from "commander";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DAEMON_SELF_ARG, isCompiledBinary } from "../core/compiled.js";
import { defaultFsContext } from "../core/paths.js";
import { runDaemonMain } from "../daemon/server.js";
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
import { runCompletion, runDynamicComplete } from "./completion.js";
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
  // Bun --compile embeds the release version at build time (see
  // scripts/build-binary.mjs); a standalone binary has no package.json
  // next to its bundled modules to read at runtime.
  const embedded = process.env.MCP2CLI_EMBEDDED_VERSION;
  if (typeof embedded === "string" && embedded !== "") return embedded;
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

const COMMANDER_USAGE_CODES = new Set<string>([
  "commander.missingArgument",
  "commander.unknownOption",
  "commander.optionMissingArgument",
  "commander.invalidArgument",
  "commander.excessArguments",
  "commander.missingMandatoryOptionValue",
  "commander.unknownCommand",
]);

interface CommandGroup {
  readonly title: string;
  readonly commands: readonly string[];
}

const ROOT_COMMAND_GROUPS: readonly CommandGroup[] = [
  {
    title: "Setup & discovery:",
    commands: ["init", "scan", "list", "search", "add", "update", "remove"],
  },
  {
    title: "Server & auth:",
    commands: ["login", "logout", "defaults", "alias", "mute", "unmute", "muted", "slash"],
  },
  {
    title: "Diagnostics & runtime:",
    commands: ["doctor", "stats", "daemon"],
  },
  {
    title: "Utilities:",
    commands: ["completion", "help"],
  },
];

/** Accumulator for repeatable commander options (`--header`, `--arg`, `--env`). */
function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Format root `--help` with workflow-grouped commands (gh/git style). */
function formatRootHelp(cmd: Command, helper: Help): string {
  const termWidth = helper.padWidth(cmd, helper);
  const helpWidth = helper.helpWidth ?? 80;

  const formatItem = (term: string, description: string): string =>
    helper.formatItem(term, termWidth, description, helper);

  const formatList = (items: string[]): string => items.join("\n");

  const sections: string[] = [
    `Usage: ${helper.commandUsage(cmd)}`,
    "",
    helper.boxWrap(helper.commandDescription(cmd), helpWidth),
    "",
  ];

  const optionList = helper
    .visibleOptions(cmd)
    .map((option) => formatItem(helper.optionTerm(option), helper.optionDescription(option)));
  if (optionList.length > 0) {
    sections.push("Options:", formatList(optionList), "");
  }

  const byName = new Map<string, Command>();
  for (const sub of helper.visibleCommands(cmd)) {
    byName.set(sub.name(), sub);
  }
  const placed = new Set<string>();

  for (const group of ROOT_COMMAND_GROUPS) {
    const entries: string[] = [];
    for (const name of group.commands) {
      const sub = byName.get(name);
      if (!sub) continue;
      placed.add(name);
      entries.push(formatItem(helper.subcommandTerm(sub), helper.subcommandDescription(sub)));
    }
    if (entries.length > 0) {
      sections.push(group.title, formatList(entries), "");
    }
  }

  const ungrouped: string[] = [];
  for (const [name, sub] of byName) {
    if (placed.has(name)) continue;
    ungrouped.push(formatItem(helper.subcommandTerm(sub), helper.subcommandDescription(sub)));
  }
  if (ungrouped.length > 0) {
    sections.push("Other commands:", formatList(ungrouped), "");
  }

  return `${sections.join("\n")}`;
}

export function buildProgram(
  ctx: FsContext,
  io: CliIo,
  opts: { jsonErrors?: boolean; onCommanderErr?: (text: string) => void } = {},
): Command {
  const program = new Command();
  program
    .name("mcp2cli")
    .description(
      "Convert MCP servers you already have configured into pipe-friendly " +
        "CLIs and agent skills — zero context tax; harness configs stay read-only unless you mute.",
    )
    .version(VERSION)
    .configureOutput({
      writeOut: (text: string) => io.stdout(text),
      writeErr: (text: string) => {
        if (opts.onCommanderErr) {
          opts.onCommanderErr(text);
        } else {
          io.stderr(text);
        }
      },
    })
    .configureHelp({
      formatHelp: (cmd, helper) =>
        cmd === program ? formatRootHelp(cmd, helper) : Help.prototype.formatHelp.call(helper, cmd, helper),
    })
    .exitOverride()
    .showSuggestionAfterError(true)
    .showHelpAfterError(
      opts.jsonErrors ? false : '\nhint: run "mcp2cli <command> --help" for usage',
    );

  program.addHelpText(
    "after",
    `
Dynamic server commands (per converted server, flags generated from its schema):
  mcp2cli <server> <tool> [flags]             Call a tool, e.g. mcp2cli gitlab list_merge_requests --project-id 123
  mcp2cli <server> resources|prompts [...]    List/read resources or prompts
  mcp2cli <server> --list | --search <query>  Discover a server's tools (supports --json)

Examples:
  mcp2cli init                                Discover and convert configured MCP servers
  mcp2cli list --json                         List converted servers and tools as JSON
  mcp2cli search "pull request"               Search tools across all converted servers
  mcp2cli doctor                              Check reachability, daemon, and schema drift

Interactive pickers:
  On a TTY, bare \`mcp2cli mute\`, \`mcp2cli unmute\`, \`mcp2cli remove\`,
  \`mcp2cli login\`, \`mcp2cli logout\`, and \`mcp2cli alias\` open interactive
  pickers; in scripts pass the server id explicitly
  (e.g. \`mcp2cli mute <server>\`, \`mcp2cli remove <server>\`).
`,
  );

  program
    .command("init")
    .description("Scan harness configs and convert every MCP server found")
    .option("--yes", "Probe project-scope stdio servers without prompting")
    .option("--no-link-skills", "Do not link generated skills into harness skill dirs (~/.agents/skills etc)")
    .option("--no-install-bin", "Do not install the ~/.local/bin/mcp2cli shim")
    .option("--mute", "Also mute raw MCP for converted servers (disable entries in harness configs; reversible)")
    .option("--no-slash", "Do not install /mcp2cli-mute and /mcp2cli-unmute slash-command files")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli init
  mcp2cli init --yes --mute
`,
    )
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
    .description("List MCP servers found in harness configs (read-only)")
    .option("--json", "Emit discovered servers as JSON")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli scan
  mcp2cli scan --json
`,
    )
    .action(async (options: { json?: boolean }) => {
      programExitCode = await runScan(ctx, io, { json: options.json });
    });

  program
    .command("list")
    .description("List converted servers and their tools")
    .option("--json", "Emit converted servers and full tool names as JSON")
    .option("-v, --verbose", "Show every tool name (default: first 10)")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli list
  mcp2cli list --verbose
  mcp2cli list --json
`,
    )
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
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli search issue
  mcp2cli search "merge request" --json
`,
    )
    .action(async (query: string, options: { json?: boolean }) => {
      programExitCode = await runSearch(ctx, io, query, { json: options.json });
    });

  program
    .command("doctor")
    .description("Check registry, server reachability, and schema drift")
    .option("--offline", "Skip live probes; only compare registry against schema cache")
    .option("--json", "Emit structured results as JSON instead of human-readable lines")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli doctor
  mcp2cli doctor --offline --json
`,
    )
    .action(async (options: { offline?: boolean; json?: boolean }) => {
      programExitCode = await runDoctor(ctx, io, { offline: options.offline, json: options.json });
    });

  program
    .command("stats")
    .description("Show local usage statistics (calls, errors, latency, bytes)")
    .option("--server <id>", "Only show stats for one server")
    .option("--json", "Emit aggregated stats as JSON")
    .option("--reset", "Delete all recorded stats")
    .option("--yes", "Skip confirmations (e.g. stats --reset)")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli stats
  mcp2cli stats --server github --json
  mcp2cli stats --reset --yes
`,
    )
    .action(async (options: { server?: string; json?: boolean; reset?: boolean; yes?: boolean }) => {
      programExitCode = await runStats(ctx, io, options);
    });

  program
    .command("remove")
    .description("Remove converted server(s) without touching harness configs")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli remove                # interactive picker on a TTY
  mcp2cli remove github
`,
    )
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
    .description("Re-probe server(s), refresh cached schema, and update skills")
    .argument("[server]", "Server id (omit for all)")
    .option("--no-link-skills", "Do not link generated skills into harness skill dirs (~/.agents/skills etc)")
    .option("--force", "Rewrite skill files and cache even when the schema is unchanged")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli update
  mcp2cli update github --force
`,
    )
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
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli alias                 # interactive picker on a TTY
  mcp2cli alias github gh-mcp
`,
    )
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
    .description("Log in to a remote HTTP server with OAuth (or check --status)")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .option("--manual", "Headless mode: print the authorize URL and paste back the redirect URL (auto-detected on SSH/headless hosts)")
    .option("--status", "Show stored login status only (no network, no login)")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli login                 # interactive picker on a TTY
  mcp2cli login linear
  mcp2cli login linear --manual
  mcp2cli login linear --status
`,
    )
    .action(async (server: string | undefined, options: { manual?: boolean; status?: boolean }) => {
      if (server) {
        programExitCode = await runLogin(ctx, io, server, {
          ...(options.manual !== undefined ? { manual: options.manual } : {}),
          ...(options.status !== undefined ? { status: options.status } : {}),
        });
      } else if (isInteractive(io, ctx)) {
        programExitCode = await runLoginInteractive(
          ctx,
          io,
          options.manual !== undefined ? { manual: options.manual } : {},
        );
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
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli logout                # interactive picker on a TTY
  mcp2cli logout linear
`,
    )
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
    .description("Manually add an HTTP or stdio MCP server")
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
      "Shell-like command line (quotes/backslashes supported; leading KEY=VALUE tokens become env)",
    )
    .option("--cwd <dir>", "Working directory for stdio servers")
    .option("--no-probe", "Save without verifying reachability")
    .option("--force", "Replace an existing entry with the same id")
    .option("--no-link-skills", "Do not link the generated skill into harness skill dirs (~/.agents/skills etc)")
    .option("--daemon", "Force this server through the persistent daemon")
    .option("--no-daemon", "Force this server through one-shot direct spawn")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli add linear --url https://mcp.linear.app/mcp --oauth
  mcp2cli add fs --stdio "npx -y @modelcontextprotocol/server-filesystem /tmp"
  mcp2cli add myapi --url https://api.example.com/mcp --header "Authorization: Bearer $TOKEN"
`,
    )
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
    .description("Show or set default tool arguments for a server")
    .argument("<server>", "Server id")
    .argument("[pairs...]", "key=value pairs to set")
    .option("--unset <key>", "Remove one default")
    .option("--clear", "Remove all defaults for this server")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli defaults chrome
  mcp2cli defaults chrome pageId=selected
  mcp2cli defaults chrome --unset pageId
  mcp2cli defaults chrome --clear
`,
    )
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
    .description("Inspect or control the persistent MCP daemon")
    .argument("[action]", "status | stop | restart (default: status)")
    .option("--json", "Emit daemon status/result as JSON")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli daemon status --json
  mcp2cli daemon restart
  mcp2cli daemon stop
`,
    )
    .action(async (action: string | undefined, options: { json?: boolean }) => {
      programExitCode = await runDaemon(ctx, io, action ?? "status", { json: options.json });
    });

  program
    .command("mute")
    .description("Disable a server's raw MCP entry in harness configs (reversible)")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .option("--json", "Emit a structured result instead of prose (for agents/scripts)")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli mute                  # interactive picker on a TTY
  mcp2cli mute github --json
`,
    )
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
    .description("Restore a muted server's raw MCP entry in harness configs")
    .argument("[server]", "Server id (omit on a TTY for an interactive picker)")
    .option("--json", "Emit a structured result instead of prose (for agents/scripts)")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli unmute                # interactive picker on a TTY
  mcp2cli unmute github --json
`,
    )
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
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli muted
  mcp2cli muted --json
`,
    )
    .action(async (options: { json?: boolean }) => {
      programExitCode = await runMuted(ctx, io, { json: options.json });
    });

  program
    .command("slash")
    .description("Install or uninstall /mcp2cli-mute & /mcp2cli-unmute slash commands")
    .argument("[action]", "install | uninstall (default: install)")
    .option("--project", "Install into the current project (.claude/skills, .opencode/commands, .cursor/) instead of user (global) harness dirs")
    .addHelpText(
      "after",
      `\nExamples:
  mcp2cli slash install
  mcp2cli slash uninstall --project
`,
    )
    .action(async (action: string | undefined, options: { project?: boolean }) => {
      programExitCode = await runSlash(ctx, io, action ?? "install", { project: options.project });
    });

  program
    .command("completion")
    .description("Generate shell completion script (bash, zsh, fish)")
    .argument("<shell>", "Target shell: bash | zsh | fish")
    .addHelpText(
      "after",
      `\nExamples:
  eval "$(mcp2cli completion zsh)"
  eval "$(mcp2cli completion bash)"
  mcp2cli completion fish > ~/.config/fish/completions/mcp2cli.fish
`,
    )
    .action((shell: string) => {
      programExitCode = runCompletion(io, shell);
    });

  return program;
}

// Set by commander action handlers; read by main() after parseAsync.
let programExitCode = 0;

/**
 * Emit an error message to stderr: single-line structured JSON envelope when
 * `--json` is active (clispec v0.2 Principle 1), or clean `mcp2cli: ...` prose
 * otherwise. Never writes to stdout.
 */
function emitCliError(
  io: CliIo,
  message: string,
  exitCode: number,
  jsonMode: boolean,
): number {
  const clean = message.replace(/^mcp2cli:\s*/, "").trim();
  if (jsonMode) {
    const code = exitCode === 2 ? "usage_error" : "runtime_error";
    err(io, JSON.stringify({ error: { code, message: clean, exitCode } }));
  } else {
    err(io, message.startsWith("mcp2cli:") ? message : `mcp2cli: ${clean}`);
  }
  return exitCode;
}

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
  const [first, second, ...rest] = positionals;
  const jsonMode = positionals.includes("--json");

  // --- hidden fast local shell completion (`mcp2cli __complete ...`) --------
  if (first === "__complete") {
    return runDynamicComplete(ctx, io, positionals.slice(1), TOP_COMMANDS);
  }

  // --- bare `mcp2cli` (no args): print root help to stdout and exit 0 -------
  if (first === undefined) {
    const program = buildProgram(ctx, io);
    program.outputHelp();
    return 0;
  }

  // --- `mcp2cli help <target>`: support servers and error on unknown --------
  if (first === "help" && second !== undefined && !second.startsWith("-")) {
    const isStatic = (TOP_COMMANDS as readonly string[]).includes(second) || second === "help";
    if (!isStatic) {
      const registry = loadRegistry(ctx);
      const server = getServer(registry, second);
      if (server) {
        try {
          return await runServerLevel(ctx, io, server, ["--help"]);
        } catch (error) {
          return cliErrorToExit(io, error, jsonMode);
        }
      }
      const candidates = [...TOP_COMMANDS, ...registry.servers.map((s) => s.id)];
      const suggestions = fuzzySuggestions(second, candidates);
      const suggestionText =
        suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      return emitCliError(
        io,
        `unknown help topic "${second}". Run "mcp2cli --help" to see available commands.${suggestionText}`,
        2,
        jsonMode,
      );
    }
  }

  // --- dynamic `<server> <tool>` routing (runs before commander) ------------
  if (!first.startsWith("-")) {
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
          return cliErrorToExit(io, error, jsonMode);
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
            return cliErrorToExit(io, error, jsonMode);
          }
        }
      }
    } else if (!RESERVED_AND_BUILTIN.has(first)) {
      const suggestions = fuzzySuggestions(first, [
        ...registry.servers.map((s) => s.id),
        ...TOP_COMMANDS,
      ]);
      const suggestionText =
        suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      return emitCliError(
        io,
        `unknown server "${first}". Run "mcp2cli list" to see converted servers, or "mcp2cli scan" to discover harness configs.${suggestionText}`,
        1,
        jsonMode,
      );
    }
  }

  // --- static commands (commander) ------------------------------------------
  let commanderWroteErr = false;
  let capturedCommanderErr = "";
  const program = buildProgram(ctx, io, {
    jsonErrors: jsonMode,
    onCommanderErr: (text) => {
      commanderWroteErr = true;
      if (jsonMode) {
        capturedCommanderErr += text;
      } else {
        io.stderr(text);
      }
    },
  });
  try {
    await program.parseAsync(argv);
    return programExitCode;
  } catch (error) {
    return commanderErrorToExit(io, error, {
      jsonMode,
      commanderWroteErr,
      capturedCommanderErr,
    });
  }
}

function isServerFlag(token: string): boolean {
  return token === "--list" || token === "--search" || token === "--help" || token === "-h";
}

function cliErrorToExit(io: CliIo, error: unknown, jsonMode = false): number {
  if (error instanceof CliError) {
    return emitCliError(io, error.message, error.exitCode, jsonMode);
  }
  return emitCliError(
    io,
    error instanceof Error ? error.message : String(error),
    1,
    jsonMode,
  );
}

function commanderErrorToExit(
  io: CliIo,
  error: unknown,
  state: { jsonMode: boolean; commanderWroteErr: boolean; capturedCommanderErr: string },
): number {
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
  if (error instanceof CliError) return cliErrorToExit(io, error, state.jsonMode);
  const isUsageError = typeof code === "string" && COMMANDER_USAGE_CODES.has(code);
  const resolvedExit = isUsageError ? 2 : typeof exitCode === "number" ? exitCode : 1;
  const rawMessage =
    error instanceof Error && error.message
      ? error.message
      : state.capturedCommanderErr.trim() || String(error);

  if (state.jsonMode) {
    const clean = rawMessage.replace(/^error:\s*/i, "").trim();
    return emitCliError(io, clean, resolvedExit, true);
  }
  // Commander already wrote the error (plus suggestion/hint) via writeErr;
  // only print here when it did not write anything.
  if (!state.commanderWroteErr) {
    err(io, rawMessage.startsWith("mcp2cli:") ? rawMessage : `mcp2cli: ${rawMessage}`);
  }
  return resolvedExit;
}

// Compare realpaths: when invoked through the npm bin symlink
// (~/.local/share/mise/.../bin/mcp2cli -> .../dist/cli/main.js) or the
// ~/.local/bin shim, argv[1] is the symlink path while import.meta.url is
// the resolved target — a plain string compare silently never runs main.
const invokedAsMain =
  isCompiledBinary() ||
  ((): boolean => {
    const entry = process.argv[1];
    if (typeof entry !== "string" || entry === "") return false;
    try {
      return import.meta.url === pathToFileURL(realpathSync(entry)).href;
    } catch {
      return import.meta.url === pathToFileURL(entry).href;
    }
  })();

if (invokedAsMain) {
  if (isCompiledBinary() && process.argv[2] === DAEMON_SELF_ARG) {
    // Self-daemon: DaemonBackend spawns `process.execPath __daemon` when
    // running from the compiled binary (there is no daemon entry file).
    runDaemonMain().catch((error: unknown) => {
      process.stderr.write(
        `mcp2cli: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
  } else {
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
}
