# Benchmark: native MCP tool-calling vs mcp2cli CLI (GitHub MCP, microsoft/vscode)

Reproducible comparison of two ways for an OpenCode agent to use the official
GitHub MCP server (`ghcr.io/github/github-mcp-server`), pinned at **v2.3.0**
(digest in `schema/versions.json` / `SUMMARY.md`):

- **Condition A — native MCP.** OpenCode config (per-run `XDG_CONFIG_HOME`)
  registers the server under `mcp.servers.github` (`type: "local"`,
  `codemode: false` so tools are exposed directly to the provider — the
  classic native tool-calling shape; OpenCode V2's default Code Mode would
  hide them behind a single `execute` wrapper), Docker stdio command with
  `--read-only` (supported by v2.3.0; falls back to toolset restriction in
  general), token passed by env name only (`-e GITHUB_PERSONAL_ACCESS_TOKEN`
  + `{env:GITHUB_PERSONAL_ACCESS_TOKEN}` in config — no secret values in files).
- **Condition B — mcp2cli CLI + skill.** No MCP server in OpenCode config.
  `mcp2cli add github` probes+caches the same Docker server and generates a
  skill (`SKILL.md` index + per-tool references). The skill is copied into
  each run workspace at `.opencode/skills/mcp2cli-github/` (the workspace
  skill location OpenCode discovers) with `--no-link-skills` so nothing leaks
  into user-global skill dirs (which would contaminate condition A), and
  `benchmark/.bin/mcp2cli` (symlink to the built CLI) is put on `PATH` for
  the agent's bash tool only in condition B. A manual `mcp2cli github --help`
  smoke runs before any agent run (`schema/mcp2cli-github-help.txt`).

Note on v2.3.0: bare `docker run <image>` prints help — the server now needs
the `stdio` subcommand, hence args `... <image> --read-only stdio` in both
conditions (the setup instructions' `docker run -i --rm -e ... <image>` shape
plus those two additions).

## Tasks (target repo microsoft/vscode, all read-only)

| ID | Prompt essence | answer.json shape |
| --- | --- | --- |
| T1 | 10 most recently CREATED open issues | `{"issues":[{"number":N,"title":"..."}]}` in that order |
| T2 | Most recently updated OPEN PR whose title contains "test"; stats from PR details | `{"pr":N,"title":"...","author":"...","changed_files":F,"additions":A,"deletions":D}` |
| T3 | Label counts over the 300 most recently UPDATED open issues (3 pages × 100), top 5, ties alphabetical | `{"total":300,"top_labels":[["label",count],...]}` |

Exact prompt texts are in `run.mjs` (`TASKS`) and saved per run as `prompt.txt`.
Condition B prompts add one sentence telling the agent the `mcp2cli-github`
skill exists and to load it first; condition A prompts add "Use the GitHub MCP
tools available to you." (documented asymmetry: the skill is triggerable by
name, native tools are visible in the tool list.)

### Grader semantics (`grade.mjs`, no hardcoded answers)

Ground truth is recomputed live from GitHub REST at grading time, immediately
after each agent run:

- T1/T3 use the issues endpoint (`sort=created|updated`, `direction=desc`,
  `per_page=100`, paginated), **filtering out PRs** — the REST endpoint
  includes pull requests, while `list_issues` in github-mcp-server v2.x is
  GraphQL-backed and returns issues only, which is what agents actually see.
  T1 collects 10, T3 collects 300 issues. T1 compares exact ordered numbers
  and titles. T3 compares total and top-5 `[label,count]` pairs (count desc,
  label asc; raw-order differences tolerated only when the canonical forms
  match, i.e. swaps among equal counts).
- T2 scans open PRs by `sort=updated&direction=desc` for the first title
  containing `test` (case-insensitive), then reads detail fields
  (author login, changed_files, additions, deletions) from the PR endpoint.

## Metrics

Per run (`results/<run-id>/metrics.json`, aggregated in
`results/summary.jsonl` and `SUMMARY.md`): wall seconds (agent process,
600 s timeout, process-group kill), `tokens_in`/`tokens_out` summed from
`opencode run --format json` `step_finish` events (cache-read and reasoning
reported separately as `tokens_cache_read`/`tokens_reasoning` — OpenCode
reports the cache-read portion of each step separately and it is *not* folded
into `tokens_in`), OpenCode-level `tool_calls`, and an estimated
`backend_tool_calls` (native `github_*` calls in A; textual
`mcp2cli github <tool>` invocations in B — loop iterations inside an agent
script count once per textual invocation). Token accounting was verified in
the smoke run; no estimation fallback was needed.

Schema overhead (`schema/schema-overhead.json`, captured live):
condition A = the server's `tools/list` result serialized compactly
(`schema/tools-list.json`, incl. a bytes-without-icons variant — embedded
icon data URIs are most of the raw size); condition B = generated `SKILL.md`
bytes + all per-tool reference bytes on disk (only the index loads up front;
references are lazy). Token estimates are the rough chars/4 heuristic.

## Reproduce from scratch

Prerequisites: Node ≥ 20, Docker, OpenCode V2 (`opencode --version`),
`gh` CLI (or a GitHub token), and OpenCode provider auth for the model
(below). The runner resolves the GitHub token from, in order:
`GITHUB_PERSONAL_ACCESS_TOKEN`, `GITHUB_TOKEN`, then `gh auth token`.
It is held in memory, passed to children via env, redacted from every saved
output, and never written to a file. See `.env.example` for env *names*.

```sh
# 1. Clone at the pinned commit and build mcp2cli
git clone https://github.com/Yashwanth-1412/mcp2cli.git
cd mcp2cli && git checkout 62b51cc838a4fec0b8a92d2919aabbd996840bda
npm ci && npm run build

# 2. Pull the pinned GitHub MCP image (digest recorded in schema/versions.json)
docker pull ghcr.io/github/github-mcp-server:v2.3.0

# 3. (Auth for the model) — openrouter/meta/muse-ember-1.1:free was used:
opencode models | grep muse-ember   # pick the route available to you
#    default: openrouter/meta/muse-ember-1.1:free#medium
#    override with --model <provider/model#variant> or BENCH_MODEL

# 4. Setup only: capture tools/list, mcp2cli add (probe+cache+skill), --help smoke
node benchmark/run.mjs --setup-only

# 5. Smoke run (T1, condition A) — verifies token accounting
node benchmark/run.mjs --task T1 --condition A --rep 1

# 6. Full matrix: 3 tasks × 2 conditions × 2 reps, ABBA-interleaved per task
node benchmark/run.mjs            # resumable: completed runs are skipped
#    options: --task T1|T2|T3 --condition A|B --rep N --reps 1|2
#             --model ... --timeout 600 --force (supersede completed runs)

# Standalone grading of any answer.json:
node benchmark/grade.mjs --task T1 --answer path/to/answer.json
```

Each run gets a fresh empty workspace (`results/<utc>-<task>-<cond>-r<rep>/workspace`,
plus skill/config plumbing), a per-run OpenCode config dir, and
`--standalone --format json --auto`. Per-run artifacts: `condition.txt`,
`task.txt`, `model.txt`, `prompt.txt`, `opencode-config.json` (placeholder
env only), `raw-output.jsonl`, `stderr.txt`, `answer.json` (when produced),
`grade.json` (pass/fail + diffs + expected payload), `metrics.json`.
`results/summary.jsonl` is regenerated canonically from `metrics.json` files
(latest run per task|condition|rep); `SUMMARY.md` is regenerated each run.

If the free model hard rate-limits, drop to `--reps 1` and say so. Transient
upstream 429s are auto-retried by OpenCode and flagged as `rate_limited_detected`.

## Known caveats

- microsoft/vscode is live: rankings (especially `updated` order for T3)
  drift between an agent's fetch and grading seconds later. `grade.json`
  records the expected payload per run so borderline diffs are auditable.
- Condition B spawns a fresh Docker MCP container per `mcp2cli github` call
  (one-shot `--no-daemon`); wall time includes repeated container startups
  that condition A's persistent connection avoids.
- Condition B agents can aggregate with scripts (jq/python) in bash; condition
  A agents must reason over tool results in context. That asymmetry is the
  treatment being measured, not a bug.
