<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="mcp2cli">
</p>

# mcp2cli

**Every MCP server you already configured, as a CLI your agent can compose.**

`mcp2cli` scans Claude Code, Cursor, Codex and OpenCode configs, imports the
servers it finds, and exposes each one as `mcp2cli <server> <tool>`. Results are
JSON on stdout, so they pipe into `jq` and into the next command. A generated
skill teaches an agent the command surface without loading every tool schema
into every prompt.

MCP stays the backend protocol. The CLI is the agent-facing surface.

> **Status:** pre-1.0. Latest release: 0.1.0; newer features below are on
> `main` and land in the next release. See [docs/PLAN.md](docs/PLAN.md) for
> design decisions and [CHANGELOG.md](CHANGELOG.md) for what has landed.

## Installation

**Standalone binary (no Node.js required):**

```bash
curl -fsSL https://raw.githubusercontent.com/Yashwanth-1412/mcp2cli/main/install.sh | sh
```

The script detects your OS/architecture (macOS/Linux, arm64/x64), downloads
the matching binary from [GitHub Releases](https://github.com/Yashwanth-1412/mcp2cli/releases)
with checksum verification, and installs it to `~/.local/bin/mcp2cli`
(override with `MCP2CLI_INSTALL_DIR` or `--install-dir`; pin a version with
`MCP2CLI_VERSION` or `--version`). Windows: download `mcp2cli-windows-x64.exe`
from the release page, or use the npm path below.

**Via npm (needs Node.js ≥ 20):**

```bash
npm install -g @yashwanth-1412/mcp2cli
```

**No install (one-off):**

```bash
npx @yashwanth-1412/mcp2cli init
```

## Quickstart

```bash
mcp2cli init
mcp2cli gitlab list_merge_requests --project-id 123 | jq -r '.[].title'
mcp2cli stats
```

1. `init` scans your harness configs and converts every MCP server it finds.
2. Any converted server becomes a command. Output is JSON on stdout, so
   filtering happens in the shell instead of in the model.
3. `stats` shows which servers and tools you actually use, from a log stored
   only on this machine.

No account, no API key, no AI call. The binary needs no runtime; npm/npx
paths need Node.js ≥ 20.

[Examples](docs/examples.md) · [Shell scripting](docs/shell-scripting.md) · [Design and roadmap](docs/PLAN.md) · [Development](docs/DEVELOPMENT.md)

## Why mcp2cli

Direct MCP tool-calling charges three taxes to a coding agent.

### 1. Schema tax

Most MCP clients load every tool definition — name, description and full JSON
`inputSchema` — into context at session start, whether the agent uses those
tools or not. The larger the server catalog, the more context is spent before
the model reads the request.

### 2. Babysitting tax

Every intermediate result flows through the model, even when it is only being
copied into the next call. Anthropic's
[Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)
walks through one Drive-to-Salesforce example where filtering in an execution
environment changed the flow from 150,000 to 2,000 tokens. That is a single
vendor example, not a general benchmark — but it shows the mechanic: data that
does not need model attention should not cross the model.

### 3. Composition tax

Chaining tools directly takes one model round-trip per hop. A shell pipeline
takes one process per hop:

```bash
mcp2cli gitlab list_merge_requests --project-id 123 \
  | jq -r '.[] | select(.draft == false) | .iid' \
  | head -n 5 \
  | xargs -I{} mcp2cli gitlab get_merge_request --project-id 123 --merge-request-iid {}
```

### Where this fits

[Scale Labs compared MCP, CLI, both and hybrid interfaces](https://labs.scale.com/blog/mcp-vs-cli)
on the same backend operations. Their main finding is conditional: the interface
can affect agent performance, but the gap narrows as model capability improves.
Their recommended setup is a deliberate split — bulk search and listing on the
CLI, targeted reads and writes on MCP — rather than exposing both interfaces and
asking the model to choose.

`mcp2cli` is built for that split. Keep the MCP servers you have, keep targeted
operations on MCP where that is the better fit, and use the CLI for discovery,
bulk reads and pipeline composition. We make no benchmark claim beyond these
published findings.

## How it works

```text
Claude Code        Cursor             Codex              OpenCode
~/.claude.json     ~/.cursor/mcp.json ~/.codex/config.toml ~/.config/opencode/
.mcp.json          .cursor/mcp.json   .codex/config.toml   opencode.json(c)
      \                 |                  |                   /
       +----------------+------------------+------------------+
                                  |
                             mcp2cli scan          read-only discovery
                                  |
                     dedupe by transport fingerprint
                                  |
             registry.json + cached tools/list schema
                       |                        |
          skills/<server>/SKILL.md     mcp2cli <server> <tool>
          lean index + lazy refs       flags from the cached schema
```

1. **Scan** the global and project configs of the four supported harnesses.
   Discovery reads files only; it does not execute servers or print secrets.
2. **Import by reference** into a local registry. Servers reachable through
   several harnesses collapse into one entry by transport fingerprint; name
   collisions between different servers are namespaced (for example
   `github-claude`).
3. **Probe once and cache** the server's `tools/list` response, stamped with a
   schema hash. Parameter flags for each tool are generated from that cached
   schema at startup — there is no per-tool code generation.
4. **Generate a static skill** per server: a lean `SKILL.md` index plus one
   reference file per tool, loaded on demand.
5. **Run on demand.** Arguments are validated locally against the schema, the
   server is spawned or connected for the call, and the result is shaped for a
   pipe. Nothing is preloaded just because it exists.

## Commands

| Command | What it does |
| --- | --- |
| `mcp2cli init [--yes] [--no-link-skills] [--no-install-bin] [--mute] [--no-slash]` | Scan all supported harness configs, import every server found, cache schemas and generate skills. Generated skills are automatically linked into detected harness skill dirs (`~/.agents/skills`, plus OpenCode/Claude/Cursor/Codex when present) so agents discover them with no extra setup, a `~/.local/bin/mcp2cli` shim is installed, and `/mcp2cli-mute` slash-command files are installed for detected harnesses (`--no-slash` skips). On a TTY, `init` multi-selects which project-scope stdio servers to probe (Enter = none) and which converted servers to mute (Enter = none; `--yes` never implies mute) — pass `--mute` to mute all converted servers non-interactively, or mute later per server. `--no-link-skills`/`--no-install-bin` skip those steps. |
| `mcp2cli scan [--json]` | List MCP servers found in existing harness configs. Read-only; secrets redacted. `--json` emits `{name,harness,scope,status,summary}` records. |
| `mcp2cli add <name> (--stdio <cmdline> \| --command <exe> [--arg …] [--env K=V …] \| --url <url> [--header K:V …] [--oauth\|--daemon\|--no-daemon]) [--cwd <dir>] [--no-probe] [--force] [--no-link-skills]` | Manually add a server that is in no harness config. Probes it, then caches its schema and generates its skill like `init` does (including auto-linking). `--oauth` opts a remote server into Bearer-token login; with no stored login, `add` saves first, then on a TTY logs in and re-probes in the same invocation, while off-TTY (or with `--no-probe`) it saves without probing and prints the `mcp2cli login <id>` + `mcp2cli update <id>` follow-ups (the tool list stays empty until `update`). `--daemon`/`--no-daemon` pin the per-server backend. |
| `mcp2cli list [--json] [--verbose]` | List converted servers and their tools. `--verbose` prints every tool name; `--json` emits `{id,name,tools,names}` records. |
| `mcp2cli search <query> [--json]` | Search cached tool names and descriptions across converted servers (case-insensitive substring). `--json` emits full descriptions. |
| `mcp2cli doctor [--offline] [--json]` | Check the registry, server reachability and schema drift, plus backend mode, daemon status, skill links, CDP reachability, duplicate-client risks, and which `MCP2CLI_*` env vars are set (names only). `--offline` uses the cache without probing servers; `--json` stays valid JSON even on an empty registry. |
| `mcp2cli defaults <server> [key=value …] [--unset <key>\|--clear]` | Show or set registry-level default tool arguments for a server (for example `pageId=selected` for browser servers). |
| `mcp2cli daemon status\|stop\|restart [--json]` | Inspect or control the persistent MCP daemon (pid, socket, idle TTL remaining, connected servers). `status` supports `--json`. TTL is configurable via `MCP2CLI_DAEMON_TTL_MS`. |
| `mcp2cli mute [<server>] [--json]` / `unmute [<server>] [--json]` / `muted [--json]` | Disable a server's raw MCP entry in its harness config(s) so the harness no longer loads its schemas into context, while the mcp2cli CLI + skill keep working. Acts on every config the server was discovered in, global or project scope. Originals are backed up; `unmute` restores them byte-identical (or merges the entry back if you edited meanwhile). Takes effect next harness session. Two ways to drive it: explicit `mute <server>` (never prompts; `--json` emits a structured result for agents/scripts), or bare `mute` on a TTY for an interactive multi-select picker (grouped by harness + scope with tool-count hints; numbers, ranges, names, or `all`) + confirm — already-muted servers are excluded. Bare + non-TTY is a usage error. Interactive prompts are disabled by `--json`/`--yes`, `CI`, `MCP2CLI_NO_INTERACTIVE=1`, or `TERM=dumb`, and all prompt chrome goes to stderr so stdout stays parseable. |
| `mcp2cli slash install\|uninstall [--project]` | Generate `/mcp2cli-mute` and `/mcp2cli-unmute` slash-command files for Claude Code/OpenCode (plus Cursor commands and a rule) that drive `mute`/`unmute` from inside the harness. Default is user (global) harness dirs; `--project` installs into the current project (`.claude/skills/`, `.opencode/commands/`, `.cursor/…`) for repo-shared setup. `init` installs the global set by default (`--no-slash` opts out); files not generated by mcp2cli are never overwritten or removed. |
| `mcp2cli login [<server>] [--manual] [--status]` | Log in to a remote HTTP server with OAuth (explicit opt-in). `--manual` prints the authorize URL and reads the redirect URL from stdin; `--status` shows stored state without touching the network. Bare on a TTY picks from remote servers (with login status); explicit ids never prompt. On headless/SSH hosts (SSH session, CI, `TERM=dumb`, or Linux without `DISPLAY`) login auto-switches to print-and-paste: open the printed URL on any device and paste the redirect URL back — no browser is opened on the server. Loopback mode also prints the authorize URL with an `ssh -L` forwarding hint for remote browsers. `--manual` forces paste mode anywhere. |
| `mcp2cli logout [<server>]` | Delete stored OAuth credentials for a server. Bare on a TTY multi-selects logged-in remote servers with a confirm. |
| `mcp2cli stats [--server ID] [--json] [--reset] [--yes]` | Show local usage statistics. `--json` emits the aggregate; `--reset` deletes the log (confirmed on a TTY unless `--yes`; non-TTY proceeds). |
| `mcp2cli remove [<server>]` | Remove a converted server: registry entry, cached schema and generated skill. Harness configs are not touched (a muted server is unmuted first, so removing mcp2cli never strands a disabled harness entry). Bare on a TTY opens a multi-select picker (numbers, ranges, names, or `all`) with a mandatory confirm; explicit ids and non-TTY use never prompt. |
| `mcp2cli update [server] [--no-link-skills]` | Re-probe a server (or all servers), refresh the cached schema and regenerate its skill if the tools changed; also repairs skill links. |
| `mcp2cli alias [<server>] [short]` | Create a short per-server shim, for example `gitlab <tool>` in place of `mcp2cli gitlab <tool>`. Bare on a TTY picks the server and prompts for the alias name. |

### Dynamic commands

For every converted server:

```text
mcp2cli <server> <tool> [flags] [--req-json JSON or --stdin] [output options]
```

Tool names and parameter flags come from the server's own `tools/list` schema.
Run `mcp2cli <server> --help` to list tools, or `mcp2cli <server> <tool> --help`
for the exact flags of one tool.

```bash
mcp2cli github search_issues --query 'repo:acme/platform is:open' --head 5
mcp2cli filesystem read_file --path package.json | jq -r '.content' | jq '.scripts'
mcp2cli notion query_database --req-json '{"database_id":"…","page_size":25}'
```

Use `--req-json` or `--stdin` when a tool takes nested objects or arrays that
are awkward to express as flags. `--stdin` reads one JSON object — the complete
argument object for the tool — from standard input, which makes chained calls
possible without hand-escaping JSON.

### Output options

Results are compact JSON on stdout by default. String results print verbatim with `--text`; `--format json` parses known text shapes (`list_pages`, network requests) and fenced JSON so `--fields`/`--head` apply. Stdio servers auto-use the persistent daemon in built installs (`MCP2CLI_DAEMON=off` opts out globally; `--daemon`/`--no-daemon` pin it per server). Tool errors (`isError`) exit
non-zero so pipelines fail fast; diagnostics go to stderr so stdout stays
parseable.

| Option | Effect |
| --- | --- |
| `--pretty` | Indent JSON with 2 spaces. For humans; omit it in pipelines. |
| `--text` | Print string results verbatim instead of JSON-quoted. |
| `--format json\|text` | `json` parses known text shapes (`list_pages`, network requests) and fenced JSON so `--fields`/`--head` apply; `text` prints strings verbatim. Alias: `--output-format`. |
| `--raw` | Print the full CallToolResult envelope as JSON. |
| `--fields a,b.c` | Project objects down to the listed dotted paths. Arrays are projected element-wise; missing paths are omitted. |
| `--head N` | Keep the first `N` elements of a top-level array. |
| `--max-bytes N` | Cap output at `N` UTF-8 bytes and append `…[truncated]`. This applies to the serialized output, so a truncated payload is for inspection, not for `jq`. |
| `--timeout <ms>` | Per-call timeout in milliseconds (non-negative integer; `0` disables the timeout). Defaults to `MCP2CLI_TIMEOUT_MS` or 30s. |

## Migrating from your current setup

`mcp2cli` reads the configs your harnesses already use:

| Harness | Global | Project |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `.mcp.json` |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` |
| Codex | `~/.codex/config.toml` | `.codex/config.toml` |
| OpenCode | `~/.config/opencode/opencode.json(c)` | `opencode.json(c)` |

Paths above are the macOS/Linux forms; the adapters use the platform
equivalent elsewhere. `MCP2CLI_CONFIG_DIR` and `MCP2CLI_CACHE_DIR` override
where mcp2cli keeps its own state.

**Read-only by default; mute is explicit opt-in.** Scanning, importing, and
tool calls never modify your harness configs. The one exception is
`mcp2cli mute <server>`, which disables a server's raw MCP entry in place
(`enabled=false` or entry removal) so the harness stops loading its schemas
into context — always with a byte-identical backup, restored by
`mcp2cli unmute <server>`.

**Rollback is lossless.** Everything mcp2cli creates lives in its own config
and cache directories (including mute backups). `mcp2cli remove <server>`
deletes one converted server (unmuting it first); deleting those two
directories removes all mcp2cli state — unmute first if you want muted
entries restored.

**Project configs need approval.** A project-scoped stdio server is a command
in a cloned repository. The first execution of such a server requires explicit
approval, because probing it runs that command. Global servers were already
approved by you in your harness; remote HTTP servers do not execute a local
command.

## Privacy and security

**Local usage stats, no telemetry.** Every tool call appends one record to
`usage.jsonl` in the cache directory: timestamp, server, tool, success/error,
duration, request/response byte sizes, and whether output was truncated. It
never records argument values or response bodies. Nothing is uploaded and
mcp2cli contains no telemetry path. `mcp2cli stats --reset` deletes the log.

**Secret values stay out of output.** `scan` and `list` print transport
summaries with credentials, query strings and secret-looking arguments
redacted. Secret values are never written into generated skills, printed in
help text, or recorded in stats. The registry stores source references for
harness-imported servers — env and header values are resolved from the source
config at execution time, never copied into the registry; manually added
servers (`mcp2cli add`) store their transport in the registry file, so treat
that file with the same care as the source config.

**Registry permissions, honestly.** The registry is plain JSON, not an
encrypted vault. On POSIX it is written atomically with mode `0600` inside a
`0700` directory. Harness-imported entries hold only source references, but a
manually added server stores the transport you gave it — including any
literal token. If a harness config references a secret manager or
environment variable, that reference is preserved end to end. Prefer
secret-manager references over inline secrets where your harness supports
them.

**Generated skills sanitize untrusted text.** Tool names and descriptions are
server-controlled. The skill generator strips code fences, headings and links,
collapses whitespace, and caps descriptions at 400 characters so server text
cannot shape the skill's structure. That is not a security boundary: generated
skills label descriptions as untrusted, and agents should treat them as data,
not instructions.

## Examples

Five end-to-end scenarios — GitLab merge-request triage, filesystem search with
`grep`, GitHub search with `--fields`/`--head`, nested JSON through
`--req-json` and `--stdin`, and reading local stats — live in
[docs/examples.md](docs/examples.md). Each includes commands, an illustrative
output shape, and the tip that matters for that pattern.

## Roadmap

| Phase | Focus |
| --- | --- |
| **v0.1** thin core (shipped) | Four adapters; import-by-reference and dedupe; stdio and streamable HTTP; schema compiler and cache with drift detection; static skills; `init/scan/list/doctor/stats/remove`; fixture CI on three OSes and Node 20/22. |
| **Post-0.1** (on `main`, unreleased) | Auto-idle daemon; OAuth 2.1 PKCE incl. headless/SSH login; full output shaping; alias shims; reversible `mute`/`unmute` with backups + generated slash commands; TTY pickers with agent-safe explicit paths; standalone binaries + `install.sh`; shell-scripting recipes. |
| **Next** | Homebrew formula; guided `add` wizard; progress streaming/NDJSON; per-server tool hiding; ad-hoc one-off calls; public benchmark results. |
| **v2.0** ecosystem | Opt-in, validated AI skill enrichment; adapter plugin API. |

Scope exclusions and exit criteria are in [docs/PLAN.md](docs/PLAN.md).

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
```

A deterministic stdio fixture server and manual smoke-test instructions are in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Parallel work happens on git
worktrees, one module per worktree; the module map is in
[docs/PLAN.md](docs/PLAN.md).

## Contributing

Issues and pull requests are welcome. Before starting a module, read
[docs/PLAN.md](docs/PLAN.md) for the confirmed decisions — they are constraints,
not suggestions. Keep changes scoped to one module, add tests for new behavior,
and run `npm test` plus `npm run typecheck` before opening a pull request.

## License

MIT.
