# Examples

Five patterns that cover most day-to-day use. Server names (`gitlab`,
`filesystem`, `github`, `notion`) are generic examples; tool names, flags and
field names come from each server's own `tools/list` schema. Run
`mcp2cli <server> --help` and `mcp2cli <server> <tool> --help` to see the exact
surface for your servers.

Output shapes below are **schematic and illustrative** — they show structure,
not real data. Commands assume a POSIX shell with `jq`. On Windows, use WSL,
Git Bash, or translate the pipes to PowerShell.

- [1. Triage GitLab merge requests](#1-triage-gitlab-merge-requests)
- [2. Read a file and grep it in the pipe](#2-read-a-file-and-grep-it-in-the-pipe)
- [3. Search GitHub with `--fields` and `--head`](#3-search-github-with---fields-and---head)
- [4. Send nested JSON with `--req-json` or `--stdin`](#4-send-nested-json-with---req-json-or---stdin)
- [5. Read local usage stats](#5-read-local-usage-stats)
- [Before and after: what crosses the context](#before-and-after-what-crosses-the-context)

## 1. Triage GitLab merge requests

**Goal:** get a compact, up-to-date list of open merge requests, then pull the
details of one candidate without another model round-trip.

```bash
mcp2cli gitlab list_merge_requests --project-id 123 --state opened \
  --fields iid,title,author.username,updated_at --head 20 \
  | jq -r '.[] | "\(.iid)\t\(.updated_at)\t\(.author.username)\t\(.title)"' \
  > mr-digest.tsv
```

Illustrative shape (`mr-digest.tsv`, tab-separated):

```text
412	2026-12-08T10:14:00Z	alice	Fix retry backoff in webhook delivery
409	2026-12-08T09:02:00Z	bob	Bump Node baseline to 20
401	2026-12-07T16:40:00Z	carol	Cache schema probes per server
```

Fetch the one merge request that matters:

```bash
mcp2cli gitlab get_merge_request --project-id 123 --merge-request-iid 412 \
  | jq '{title, author: .author.username, source: .source_branch, target: .target_branch}'
```

Illustrative shape:

```json
{
  "title": "Fix retry backoff in webhook delivery",
  "author": "alice",
  "source": "fix/webhook-backoff",
  "target": "main"
}
```

**Tip:** apply `--fields` and `--head` before `jq` so the shell, not the model,
does the trimming. Keep a digest on disk (`> mr-digest.tsv`) and re-run only the
detail call you need.

## 2. Read a file and grep it in the pipe

**Goal:** find TODO/FIXME markers with line numbers, without sending the whole
file through a model.

```bash
mcp2cli filesystem read_file --path src/http.ts \
  | jq -r '.content' \
  | grep -nE 'TODO|FIXME'
```

Illustrative shape:

```text
38:  // TODO: stream request bodies instead of buffering them
91:  // FIXME: honor Retry-After on 429 responses
```

Sweep a directory by composing two tool calls:

```bash
mcp2cli filesystem search_files --path src --pattern TODO --fields path \
  | jq -r '.[].path' \
  | while IFS= read -r file; do
      printf '== %s\n' "$file"
      mcp2cli filesystem read_file --path "$file" | jq -r '.content' | grep -n TODO
    done
```

Illustrative shape:

```text
== src/http.ts
38:  // TODO: stream request bodies instead of buffering them
== src/cache.ts
12:  // TODO: bound the schema cache by entry count
```

**Tip:** `read_file` returns a JSON object, so `jq -r '.content'` is what turns
it back into text for `grep`. Add `--max-bytes 50000` when you only need a
bounded look at a huge file: the output is cut with a `…[truncated]` marker, so
treat that result as text for inspection rather than as valid JSON for `jq`.

## 3. Search GitHub with `--fields` and `--head`

**Goal:** rank repositories or issues without pulling full payloads into
context.

```bash
mcp2cli github search_repositories --query 'mcp server language:typescript' \
  --fields full_name,stargazers_count,updated_at --head 5 \
  | jq -r '.[] | "\(.stargazers_count)\t\(.full_name)"'
```

Illustrative shape:

```text
18422	modelcontextprotocol/servers
7321	example-org/mcp-gateway
5120	example-org/tool-search
```

`--fields` accepts dotted paths and projects every element of an array:

```bash
mcp2cli github search_issues --query 'repo:acme/platform is:open label:bug' \
  --fields number,title,user.login --head 10 --pretty
```

Illustrative shape:

```json
[
  {
    "number": 481,
    "title": "Webhook deliveries stall when the queue is full",
    "user": { "login": "carol" }
  },
  {
    "number": 476,
    "title": "Schema cache is not invalidated after upgrade",
    "user": { "login": "dave" }
  }
]
```

**Tip:** `--fields` and `--head` shape the payload before serialization, so
they reduce bytes on the pipe; `jq` is still the right place for computed
values, sorting and text formatting. Use `--pretty` only for human eyes.

## 4. Send nested JSON with `--req-json` or `--stdin`

**Goal:** call a tool whose arguments are nested objects, and build those
arguments from another tool's output instead of hand-escaping JSON.

Inline form with `--req-json`:

```bash
mcp2cli notion query_database --req-json '{
  "database_id": "8a2f9c41d7",
  "filter": {
    "and": [
      { "property": "Status", "select": { "equals": "In progress" } },
      { "property": "Due", "date": { "on_or_before": "2026-12-31" } }
    ]
  },
  "sorts": [{ "property": "Due", "direction": "ascending" }],
  "page_size": 25
}'
```

Chained form with `--stdin`, where the previous call supplies the database id:

```bash
mcp2cli notion retrieve_database --database-id 8a2f9c41d7 \
  | jq '{
      database_id: .id,
      filter: { and: [
        { property: "Status", select: { equals: "In progress" } },
        { property: "Due", date: { on_or_before: "2026-12-31" } }
      ]},
      sorts: [{ property: "Due", direction: "ascending" }],
      page_size: 25
    }' \
  | mcp2cli notion query_database --stdin
```

Illustrative shape:

```json
{
  "results": [
    {
      "id": "page_17",
      "properties": {
        "Name": { "title": [{ "plain_text": "Rotate staging credentials" }] },
        "Status": { "select": { "name": "In progress" } }
      }
    }
  ],
  "has_more": false
}
```

**Tip:** `--stdin` reads one complete argument object — exactly what the tool
would receive over MCP. Build it with `jq` rather than quoting JSON by hand,
and test the shape with `jq .` before piping it in. `--req-json` is the same
object inline; use whichever keeps the command readable.

## 5. Read local usage stats

**Goal:** see which servers earn their place and which tools you actually use.

```bash
mcp2cli stats
mcp2cli stats --server gitlab
mcp2cli stats --json \
  | jq '.servers.gitlab | {calls, errorRate, p50DurationMs, totalResponseBytes, lastUsed}'
```

Illustrative default table (a per-server summary followed by the top tools,
sorted by call count):

```text
server  calls  ok   errors  err-rate  p50-ms  trunc  last-used
gitlab  169    165  4       0.0237    401     0      2026-12-09T10:14:00.000Z
github  37     37   0       0       611     0      2026-12-08T09:20:00.000Z

tool                    calls  ok   errors  p50-ms
gitlab/list_merge_requests  128    128  0       412
gitlab/get_merge_request     41    39   2       388
github/search_issues         37    37   0       611
```

The tools table shows at most 25 rows; when more exist it ends with
`… and N more (stats --json for all)`. Use `--json` for the complete
aggregate.

Illustrative `--json` shape (field names match the aggregate):

```json
{
  "generatedFrom": 169,
  "servers": {
    "gitlab": {
      "calls": 169,
      "okCalls": 165,
      "errorCalls": 4,
      "errorRate": 0.0237,
      "p50DurationMs": 401,
      "totalRequestBytes": 91234,
      "totalResponseBytes": 1876543,
      "truncated": 0,
      "lastUsed": "2026-12-09T10:14:00.000Z"
    }
  },
  "tools": {
    "gitlab/list_merge_requests": { "calls": 128, "...": "same fields" }
  }
}
```

**Tip:** stats record outcome, latency, byte sizes and truncation only — never
argument values or response bodies. `mcp2cli stats --reset` deletes the log.
Use `--server` and `--json` together with `jq` to compare two servers before
removing one.

## Before and after: what crosses the context

The fixture server in `test/fixtures/server.ts` advertises six tools. The
numbers below are **illustrative**: byte sizes are measured from that fixture,
and token figures are a rough `bytes / 4` estimate, not a real tokenizer.

| What crosses the context | Direct MCP | Through mcp2cli |
| --- | --- | --- |
| Tool discovery | `tools/list`: 1,376 B, about 344 tokens | Lean `SKILL.md` index: 1,475 B, about 369 tokens (loaded only when the skill is used) |
| Tool detail | Full schema for every tool, loaded up front | One reference file, about 211 B (about 53 tokens) on average, loaded when that tool is used |
| `big_list --count 100` result | 891 B JSON (about 223 tokens) as a tool result | 891 B stays in the pipe; `jq 'length'` sends back 3 characters |
| Chaining two tools | Another model turn per hop | Another process in the same pipeline |

At six tools the index and the raw `tools/list` payload are roughly the same
size, so this fixture does **not** demonstrate a schema saving. That is the
honest break-even point: the lean index wins as tool catalogs grow, because it
keeps one routing row per tool while the full parameter schemas stay in the
local cache and load per tool on demand.

What the fixture does show is the flow difference. Direct MCP sends the whole
891-byte array back through the model, then asks the model to call the next
tool. The CLI keeps the array in the process boundary:

```bash
mcp2cli fixture big_list --count 100 | jq 'length'
# 100
```

Only `100` reaches the agent's context, and the next command can consume the
full array without a round-trip:

```bash
mcp2cli fixture big_list --count 100 \
  | jq -r '.[] | select(.i % 25 == 0) | .i' \
  | xargs -I{} mcp2cli fixture slow_tool --ms 10
```

That is the composition mechanic in one line. It does not depend on a
benchmark multiplier; it depends on where the data is allowed to flow.
