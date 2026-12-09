#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "node:fs";

/**
 * CLI entrypoint.
 *
 * Top-level commands (init/list/doctor/stats/remove/update/alias) are
 * wired by the integration step once the adapter, schema, runtime,
 * skills and stats modules land. Per-server tool commands are generated
 * dynamically from the cached schema at startup (see integration notes
 * in docs/PLAN.md) — they are intentionally NOT hard-coded here yet.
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

function notWired(name: string): void {
  process.stderr.write(
    `mcp2cli: '${name}' is not wired yet (foundation scaffold). ` +
      `Run with --help to see planned commands.\n`,
  );
  process.exitCode = 2;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("mcp2cli")
    .description(
      "Convert MCP servers you already have configured into pipe-friendly " +
        "CLIs and agent skills — zero context tax, zero config rewrites.",
    )
    .version(VERSION);

  program
    .command("init")
    .description("Scan Claude/Cursor/Codex/OpenCode configs and convert every MCP server found")
    .action(() => notWired("init"));

  program
    .command("scan")
    .description("List MCP servers found in existing harness configs (read-only, secrets redacted)")
    .action(() => notWired("scan"));

  program
    .command("list")
    .description("List converted servers and their tools")
    .action(() => notWired("list"));

  program
    .command("doctor")
    .description("Check registry, server reachability and schema drift")
    .action(() => notWired("doctor"));

  program
    .command("stats")
    .description("Show local usage statistics (calls, errors, latency, bytes) — stored only on this machine")
    .option("--server <id>", "Only show stats for one server")
    .option("--json", "Emit aggregated stats as JSON")
    .option("--reset", "Delete all recorded stats")
    .action(() => notWired("stats"));

  program
    .command("remove")
    .description("Remove a converted server (registry entry, cache, generated skills). Original harness configs are never touched")
    .argument("<server>", "Server id")
    .action(() => notWired("remove"));

  program
    .command("update")
    .description("Re-probe a server, refresh its cached schema and regenerate its skill if tools changed")
    .argument("[server]", "Server id (omit for all)")
    .action(() => notWired("update"));

  program
    .command("alias")
    .description("Create a short per-server wrapper shim, e.g. `gitlab <tool>`")
    .argument("<server>", "Server id")
    .argument("[shortName]", "Short name (defaults to <server>)")
    .action(() => notWired("alias"));

  return program;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  buildProgram().parseAsync(process.argv).catch((err: unknown) => {
    process.stderr.write(`mcp2cli: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
