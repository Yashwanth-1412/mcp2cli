# Benchmark summary — native MCP vs mcp2cli (microsoft/vscode)

Generated 2026-12-09T19:20:31.601Z by `benchmark/run.mjs`. Raw per-run artifacts in `benchmark/results/<run-id>/`; one machine-readable line per run in `benchmark/results/summary.jsonl`.

## Versions pinned

- mcp2cli SHA: `62b51cc838a4fec0b8a92d2919aabbd996840bda`
- GitHub MCP server: `ghcr.io/github/github-mcp-server:v2.3.0`
- GitHub MCP digest: `ghcr.io/github/github-mcp-server@sha256:f8ee4dedc7d5c8cb32854ab91cc92a31c55a8a5510708cf8742e9f9427588ca6`
- OpenCode: opencode v2.5.0 · Node v26.14.0 · Docker Docker version 28.5.1, build e180ab8
- Model under test: `openrouter/meta/muse-ember-1.1:free#medium`
- Platform: linux/x64 · Date: 2026-12-09

## Schema overhead

- Condition A (native MCP tools/list, 27 read-only tools): 70967 bytes compact JSON ≈ 17742 tokens (chars/4). Without embedded icons: 30532 bytes ≈ 7633 tokens (icons alone: 40435 bytes). Initialize instructions: 1802 bytes. Captured to `benchmark/schema/tools-list.json`.
- Condition B (generated skill): SKILL.md 5302 bytes; per-tool references 15138 bytes in 27 files; total 20440 bytes ≈ 5110 tokens (chars/4). The index is the always-loaded part; references are lazy-loaded on demand.

## Results (median over reps; even-count median = mean of the two middle values)

| Task | Condition | Runs | Success | Median tokens in* | Median tokens out | Median cache-read tokens | Median wall (s) | Median tool calls |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | A | 2 | 2/2 | 15805.5 | 621 | 51670 | 12.21 | 3.5 |
| T1 | B | 2 | 2/2 | 10779 | 674.5 | 46514 | 21.38 | 5.5 |
| T2 | A | 2 | 2/2 | 18040.5 | 774 | 80004 | 23.08 | 5 |
| T2 | B | 2 | 2/2 | 16426 | 1628.5 | 138096 | 50.42 | 11.5 |
| T3 | A | 2 | 0/2 | 34314 | 1100 | 172762 | 38.53 | 7.5 |
| T3 | B | 2 | 2/2 | 12801.5 | 1498.5 | 81306 | 48.78 | 8.5 |

\* `tokens_in` sums each step's `tokens.input` from `opencode run --format json` step_finish events. OpenCode reports the cache-read portion of each step's context separately (`tokens_cache_read`, summed in metrics.json/summary.jsonl and shown above); it is NOT included in `tokens_in`. Reasoning tokens are likewise separate (`tokens_reasoning`). Tool calls are OpenCode-level tool invocations (builtin + MCP + bash); `backend_tool_calls` in summary.jsonl additionally estimates GitHub-level calls (native `github_*` tools in A; `mcp2cli github <tool>` textual invocations in B — loop iterations inside agent scripts are counted once per textual invocation, so B script loops undercount).


## Per-run detail

| Run | Task | Cond | Rep | Success | Tokens in | Tokens out | Cache-read | Wall (s) | Tool calls | GitHub calls | Timed out | Rate-limited? |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 20261209T191221Z-T1-A-r1 | T1 | A | 1 | pass | 15976 | 633 | 59472 | 13.946 | 4 | 1 | no | no |
| 20261209T191240Z-T1-B-r1 | T1 | B | 1 | pass | 10807 | 745 | 41912 | 21.314 | 5 | 3 | no | no |
| 20261209T191303Z-T1-B-r2 | T1 | B | 2 | pass | 10751 | 604 | 51116 | 21.441 | 6 | 4 | no | no |
| 20261209T191326Z-T1-A-r2 | T1 | A | 2 | pass | 15635 | 609 | 43868 | 10.482 | 3 | 1 | no | no |
| 20261209T191342Z-T2-A-r1 | T2 | A | 1 | pass | 18139 | 837 | 80068 | 21.807 | 5 | 3 | no | no |
| 20261209T191408Z-T2-B-r1 | T2 | B | 1 | pass | 16484 | 1465 | 131580 | 49.589 | 11 | 9 | no | yes |
| 20261209T191502Z-T2-B-r2 | T2 | B | 2 | pass | 16368 | 1792 | 144612 | 51.259 | 12 | 10 | no | yes |
| 20261209T191556Z-T2-A-r2 | T2 | A | 2 | pass | 17942 | 711 | 79940 | 24.346 | 5 | 3 | no | no |
| 20261209T191632Z-T3-A-r1 | T3 | A | 1 | fail | 32402 | 1065 | 174228 | 36.208 | 8 | 3 | no | no |
| 20261209T191718Z-T3-B-r1 | T3 | B | 1 | pass | 12561 | 1327 | 75040 | 45.675 | 8 | 2 | no | yes |
| 20261209T191813Z-T3-B-r2 | T3 | B | 2 | pass | 13042 | 1670 | 87572 | 51.883 | 9 | 3 | no | yes |
| 20261209T191913Z-T3-A-r2 | T3 | A | 2 | fail | 36226 | 1135 | 171296 | 40.85 | 7 | 3 | no | yes |

> Caveats: ground truth is GitHub's live data for microsoft/vscode, recomputed at grading time immediately after each run (see benchmark/grade.mjs). Ranking drift between an agent's fetch and grading (new issues, activity reordering `updated`) can flip borderline runs; grade.json records the expected payload used for every run. Some runs hit transient upstream provider 429s (`meta/muse-ember-1.1:free is temporarily rate-limited upstream`) that OpenCode retried automatically — those runs still completed and are flagged in the table; their wall times include retry backoff. Condition B spawns a fresh Docker MCP container per `mcp2cli github` call (one-shot, `--no-daemon`), so its wall time includes repeated container startups that condition A's persistent MCP connection avoids.
