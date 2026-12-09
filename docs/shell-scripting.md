# Shell scripting with mcp2cli

Patterns for driving converted MCP servers from bash/zsh scripts, CI jobs and
cron. Examples assume a POSIX shell, `jq`, and a POSIX `xargs` (`-P` for
parallel fan-out). Server and tool names (`gitlab`, `github`, `notion`,
`list_merge_requests`, …) are illustrative — discover the real ones with
`mcp2cli list --json` and `mcp2cli <server> --list` (see
[Discovery](#discovery--json-shapes) below).

Everything here matches the implemented CLI surface: there is no NDJSON
streaming mode and no background/async job mode. Each call is one foreground
process that runs to completion and prints its result; long-running work is
composed with shell retries, timeouts and `xargs -P`, not with mcp2cli
job control.

## The contracts scripts rely on

### Stdout is bare JSON — no envelope

A successful tool call prints the unwrapped result value on stdout:

- `structuredContent` when the server returns it;
- otherwise a single text block, parsed as JSON when it is JSON (so an
  array result stays an array — `jq -r '.[].title'` works directly, with no
  `.content[0].text` unwrapping);
- otherwise the raw string, JSON-quoted (`"hello"`) unless `--text` is passed;
- anything else (multiple content blocks) prints the content array as-is.

Output is compact JSON when stdout is not a TTY (pipes, redirects, scripts)
and pretty-printed on a TTY; `--pretty` forces pretty output anywhere.
Use `--raw` only when you genuinely need the full CallToolResult envelope
(`{content, structuredContent?, isError}`).

Diagnostics and errors go to **stderr**, so stdout stays parseable by `jq`
on success. Two shaping caveats:

- `--max-bytes` truncates the serialized output and appends a
  `…[truncated]` marker — a truncated payload is for human inspection, not
  for `jq`.
- `--fields`/`--head` only apply to structured/fenced-JSON results;
  `--format json` parses the known text shapes (`list_pages`, network
  requests) so projection works there too.

### Exit codes: 0 success, 1 runtime, 2 usage

| Code | Meaning | Script response |
| --- | --- | --- |
| `0` | Success. Tool results, including `isError` handling below. | Parse stdout. |
| `1` | Runtime failure: server unreachable, connect/probe failure, daemon failure, a tool returning `isError=true`, `doctor` finding a non-ok server. | Worth retrying only if stderr suggests a transient cause (see [Retry loop](#retry-loop-retry-exit-1-not-exit-2)). |
| `2` | Usage error: unknown server/tool/flag, invalid arguments, missing required flag value, conflicting `--req-json`/`--stdin`, `--timeout -1`. | Do not retry — fix the command (run `mcp2cli <server> <tool> --help`, `mcp2cli search <query>`, or `mcp2cli <server> --list`). |

A tool that returns `isError=true` is a **runtime failure from the shell's
point of view**: its result text goes to stderr and the process exits `1`.
Successful output goes to stdout and exits `0`. So stdout is empty on any
non-zero tool call — safe to gate `jq` on the exit code.

Commands used as *filters* in a pipeline (`jq`, `xargs`) mask the producer's
exit code: `$?` after a pipeline is the last command's status. In
bash/zsh, `set -o pipefail` at the top of a script makes a failing
`mcp2cli` call fail the pipeline.

## Discovery: `--json` shapes

Discovery commands have machine-readable forms with stable record shapes.
All three print a top-level JSON **array** on stdout (pretty-printed,
2-space indent), and exit `0` even when the array is empty — check the
contents, not just the code.

```bash
# Converted servers: [{id, name, tools, names}]
#   tools = cached tool count, names = full cached tool names
mcp2cli list --json | jq -r '.[].id'
mcp2cli list --json | jq -r '.[] | select(.id == "github") | .names[]'

# Servers found in harness configs (not yet converted):
# [{name, harness, scope, status, summary}] — secrets redacted
mcp2cli scan --json | jq -r '.[] | select(.status == "enabled") | .name'

# Cached tool search across servers: [{server, name, description}]
#   description may be "" ; substring match is case-insensitive
mcp2cli search merge --json | jq -r '.[] | "\(.server) \(.name)"'
```

Related structured output: `mcp2cli doctor --json` emits
`{servers, daemon, skills, cdp, duplicates}` (each server entry has
`{id, status, backend, detail}`) and exits `1` when any server is not `ok`;
`mcp2cli stats --json` emits the usage aggregate. Note that human
`search` with no matches prints `No tools matched "…".` on stdout and
exits `0` — in scripts, prefer `--json` and test array length with
`jq -e 'length > 0'`.

### Looping over discovered servers and tools

Because `list --json` carries every tool name, a script can enumerate a
server's surface without hardcoding it:

```bash
# Every tool of one server, --help-checked (no server contact)
mcp2cli list --json \
  | jq -r '.[] | select(.id == "github") | .names[]' \
  | while IFS= read -r tool; do
      mcp2cli github "$tool" --help >/dev/null 2>&1 \
        && echo "ok       $tool" || echo "BROKEN   $tool"
    done

# A cheap read on every converted server
for id in $(mcp2cli list --json | jq -r '.[].id'); do
  mcp2cli "$id" --list >/dev/null 2>&1 \
    && echo "up:   $id" || echo "down: $id"
done
```

## Branching on the exit code

Capture the code immediately, and only parse stdout on success. Writing to
files (instead of a pipe) keeps `$?` unambiguous:

```bash
out=$(mktemp); err=$(mktemp); trap 'rm -f "$out" "$err"' EXIT

mcp2cli gitlab list_merge_requests --project-id 123 >"$out" 2>"$err"
code=$?
case $code in
  0) jq -r '.[].title' "$out" ;;
  2) echo "usage error — fix the command:" >&2; cat "$err" >&2; exit 2 ;;
  1) echo "runtime/tool error:" >&2; cat "$err" >&2; exit 1 ;;
esac
```

### Retry loop: retry exit 1, not exit 2

Usage errors (exit `2`) will fail identically on every retry, so stop at
once. Runtime errors (exit `1`) are worth a bounded retry **only when the
stderr suggests something transient** — a deterministic tool failure
(`isError`) also exits `1`, and retrying it just wastes time:

```bash
attempt=1
while :; do
  mcp2cli github search_issues --query 'repo:acme/platform is:open' >"$out" 2>"$err"
  code=$?
  [ "$code" -eq 0 ] && break
  [ "$code" -eq 2 ] && { echo "usage error, not retrying:" >&2; cat "$err" >&2; exit 2; }
  # exit 1: retry only transient-looking failures
  if [ "$attempt" -ge 3 ] || ! grep -qiE 'timed? ?out|timeout|econn|connect|temporar|503|429' "$err"; then
    echo "giving up after $attempt attempt(s):" >&2; cat "$err" >&2; exit 1
  fi
  delay=$((attempt * 2)); attempt=$((attempt + 1))
  echo "attempt $attempt failed transiently; retrying in ${delay}s" >&2
  sleep "$delay"
done
jq -r '.[].title' "$out"
```

## Health probes

There is no dedicated per-server `ping` command; a health probe is a cheap,
read-only tool call with a **bounded** timeout. Pick the cheapest safe tool
for the server (a list/get with no required arguments), send output to
`/dev/null`, and interpret the code:

```bash
probe() { # probe <server> <cheap-tool> [flags...]
  local server=$1 tool=$2; shift 2
  mcp2cli "$server" "$tool" "$@" --timeout 5000 >/dev/null 2>"$err"
  code=$?
  case $code in
    0) echo "healthy:   $server" ;;
    2) echo "misconfigured probe (tool/flags): $server" >&2; cat "$err" >&2 ;;
    *) echo "unhealthy: $server" >&2; cat "$err" >&2 ;;
  esac
}

probe github list_notifications --timeout 5000
probe gitlab list_merge_requests --project-id 123 --timeout 5000
```

Exit `2` from a probe means the probe itself is wrong (unknown tool or bad
flags), not that the server is down — treat it as a script bug. Use
`mcp2cli doctor --offline` for a no-network registry/cache check, and
`doctor` (online) when you want reachability plus drift reporting for
every server at once; both are heavier than a single-tool probe.

> **Timeout note:** `--timeout 0` (or `MCP2CLI_TIMEOUT_MS=0`) disables the
> timeout entirely — deliberately, for known long-running calls. That makes
> it unsuitable for health probes and loops: a hung server hangs the script
> forever. Always keep a finite `--timeout` (per call, or via
> `MCP2CLI_TIMEOUT_MS`) in unattended scripts; reserve `0` for interactive
> use or calls wrapped in your own `timeout(1)` watchdog.

## Parallel fan-out with `xargs -P`

IDs extracted from one call feed the next, in parallel:

```bash
mcp2cli gitlab list_merge_requests --project-id 123 --state opened \
  | jq -r '.[].iid' \
  | xargs -P 8 -I{} sh -c \
      'mcp2cli gitlab get_merge_request --project-id 123 --merge-request-iid "$1" \
         --fields iid,title,author.username' _ {}
```

Notes:

- Child exit codes collapse: if any invocation exits `1`–`125`, `xargs`
  exits `123`. Redirect per-item output to files
  (`sh -c '… > "$1.json"' _ {}`) when you need to know *which* item failed.
- Completion order is not input order — sort or key outputs by id if order
  matters.
- Cap `-P` for rate limits and for stateful servers: direct spawn boots a
  fresh server process per call (state such as console/network history is
  lost between calls), so parallel direct-spawn calls against one stateful
  server are parallel *sessions*, not shared ones. Built installs route
  stdio servers through the persistent daemon by default; `MCP2CLI_DAEMON=off`
  forces per-call direct spawn.

## Feeding arguments: `--req-json` and `--stdin`

For nested arguments, `--req-json '<json>'` takes the argument object
inline and `--stdin` reads the same object from stdin:

```bash
# Inline:
mcp2cli notion query_database --req-json '{
  "database_id": "8a2f9c41d7", "page_size": 25,
  "filter": {"and": [{"property": "Status", "select": {"equals": "In progress"}}]}
}'

# Chained: build the argument object with jq, pipe it in
mcp2cli notion retrieve_database --database-id 8a2f9c41d7 \
  | jq '{database_id: .id, page_size: 25}' \
  | mcp2cli notion query_database --stdin

# Or from a variable / file:
args_json=$(jq -n --arg id "$DB_ID" '{database_id: $id, page_size: 25}')
mcp2cli notion query_database --req-json "$args_json"
```

Precedence rules (all verified behavior): explicit flags win over values
from `--req-json`/`--stdin`; if `--req-json` and `--stdin` both set the
same key to different values, the call fails with exit `2` (conflict).
`--stdin` input must be a single JSON object — build and validate it with
`jq .` before piping.

## Isolating state per environment

`MCP2CLI_CONFIG_DIR` (registry + generated skills) and
`MCP2CLI_CACHE_DIR` (schema cache, usage stats, tips) point mcp2cli at a
self-contained state directory. Scripts that run against several
environments (prod/staging, per-tenant CI) should give each its own pair,
then `init`/`add` once per environment:

```bash
export MCP2CLI_CONFIG_DIR="$HOME/.config/mcp2cli-staging"
export MCP2CLI_CACHE_DIR="$HOME/.cache/mcp2cli-staging"

mcp2cli init            # or: mcp2cli add … (per env)
mcp2cli list --json | jq -r '.[].id'
```

The same two variables in a CI step give each job a clean registry — no
state leaks between runs, and deleting the directories removes all of it.

## Injecting secrets: vault → env → `--env`/`--header`

Never put a literal secret in a script, a command line you log, or tool
arguments. The supported flow is: fetch the secret from your vault into an
environment variable, then let mcp2cli expand a `${VAR}` reference at
execution time.

```bash
# 1. Vault → env (any secret manager works: op, pass, vault, aws, …)
export MYAPI_TOKEN="$(op read 'op://vault/myapi/token')"   # or: pass show myapi/token
: "${MYAPI_TOKEN:?MYAPI_TOKEN is not set — refusing to continue}"

# 2a. Manual HTTP server: store the REFERENCE, not the secret.
#     Single quotes keep ${MYAPI_TOKEN} intact for mcp2cli to expand.
mcp2cli add myapi --url https://mcp.example.com/mcp \
  --header 'Authorization: Bearer ${MYAPI_TOKEN}'

# 2b. Manual stdio server:
mcp2cli add myserver --command npx --arg -y some-mcp-server \
  --env 'MYAPI_KEY=${MYAPI_KEY}'
```

Mechanics and cautions:

- Transport env and header values undergo `${VAR}` / `${VAR:-default}` /
  `$VAR` expansion against mcp2cli's own process environment, on a copy —
  the registry file is never mutated, and unresolved variables expand to
  the empty string. That silent-empty behavior is why the `: "${VAR:?}"`
  guard above matters.
- For **harness-imported** servers, put the `${VAR}` reference (not the
  literal) in the harness config's `env`/`headers`, and export the variable
  before each `mcp2cli` invocation.
- Double-quoting at `add` time (`--env "MYAPI_KEY=$MYAPI_TOKEN"`) expands in
  the shell first and stores the **literal** secret in `registry.json`.
  The file is written `0600` inside a `0700` directory, but it is still
  plaintext — prefer the single-quoted reference form.
- Don't `set -x` around secret handling, don't echo the variable, and
  don't pass transport secrets as tool arguments (`--req-json`): tool
  arguments go to the server and may be logged there. mcp2cli itself never
  records argument values or secrets in stats or output.
