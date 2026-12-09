# mcp2cli — Design & Roadmap

Convert MCP servers you already have configured into pipe-friendly CLIs and
agent skills. MCP stays the backend protocol; the CLI is the agent-facing
surface for hosts with a shell. Original harness configs are **never**
edited by default.

## Why

Direct MCP tool-calling has three costs for coding agents:

1. **Schema tax** — every tool definition is loaded into context at session
   start, whether used or not.
2. **Babysitting tax** — every intermediate result flows through the model,
   even when it is only being copied into the next call (Anthropic's
   "Code execution with MCP" measured a workflow dropping 150k → 2k tokens
   by filtering in the execution environment instead).
3. **Composition tax** — chaining tools needs one LLM round-trip per hop,
   instead of one shell pipeline (`tool … | jq … | tool … --stdin`).

A CLI + generated skill removes all three: nothing is loaded until invoked,
intermediates stay in the pipe, and one shell step replaces N round-trips.

## Decisions (confirmed)

- **Stack:** TypeScript on Node ≥ 20, bundled lean ESM. `npx` zero-install is
  the mass-adoption channel; Bun is never a runtime requirement. Flip to Go
  only if a daemon-first, non-Node distribution strategy wins.
- **Import:** auto-discover Claude Code, Cursor, Codex, OpenCode (global +
  project configs), import **by reference** — secrets are resolved in memory
  at execution time, never printed or duplicated into our store.
- **CLI:** runtime-generated from cached `tools/list` (schema-hash stamped),
  no per-tool codegen. `mcp2cli <server> <tool> …`, pipe-first JSON output,
  `--req-json`/`--stdin` escape hatch for nested params, local Ajv validation.
- **Skills:** static, deterministic per-server `SKILL.md` from `tools/list`
  (progressive disclosure: lean index + lazy per-tool references), enriched
  statically with annotations + `outputSchema` jq idioms. AI enrichment is
  opt-in and validated, post-v1.
- **Process model:** spawn-per-call in v0.1 behind an `ExecutionBackend`
  interface; auto-idle daemon is a **v1.0 gate** (stateful servers need it).
- **Auth:** header/env remotes in v0.1; OAuth 2.1 PKCE (ephemeral port) is a
  **v1.0 gate**.
- **Mutation:** strictly read-only through v1.0. Opt-in reversible
  `mute`/`unmute` (with backups) in v2.0.
- **Telemetry:** none. Zero upload, ever, by default.

## Local usage stats (`mcp2cli stats`)

Every tool call appends one `StatsEvent` (see `src/core/types.ts`) to
`usage.jsonl` in the cache dir: timestamp, server, tool, ok/error, duration,
request/response byte sizes, truncation flag. **Never** argument values or
response bodies. `mcp2cli stats` aggregates per server/tool: call counts,
error rate, p50 latency, bytes transferred, last-used — so users can see
which servers earn their place and which tools they actually use. Local-only;
`stats --reset` deletes everything.

## Architecture

```
src/
  core/      types.ts (contracts), paths.ts (platform dirs)
  adapters/  HarnessAdapter interface + claude/cursor/codex/opencode parsers
  registry/  normalized ServerDef store, fingerprint dedupe, conflict naming
  client/    MCP transports (stdio, streamable-http, sse) behind ExecutionBackend
  schema/    schema cache + drift, $ref/allOf/anyOf param compiler, Ajv validation
  skills/    static SKILL.md generator (sanitizes untrusted descriptions)
  output/    pipe-first result shaping (--fields/--head/--max-bytes, isError→exit≠0)
  stats/     append-only local usage log + aggregation for `stats`
  cli/       commander entrypoint; per-server/tool commands generated dynamically
test/        fixture MCP servers (stdio/http, slow, crashing, $ref schemas) + suites
```

Security rules: project-local stdio servers require explicit approval before
first execution (probing a cloned repo's `.mcp.json` runs its command);
secrets are never logged; generated skills fence untrusted descriptions.

## Roadmap

| Phase | Scope in | Scope out | Exit criteria |
|---|---|---|---|
| v0.1 thin core | 4 adapters, import-by-reference + dedupe, stdio + streamable-http, spawn backend, schema compiler + cache/drift, static skills, `init/list/doctor/remove/stats`, fixture CI (3 OS × Node 20/22) | Daemon impl, OAuth, SSE, AI gen, config mutation | <30s first call on 5 popular servers; CI green |
| v1.0 adoption | Auto-idle daemon, OAuth 2.1 PKCE, SSE fallback, output shaping flags, auto-refresh on stale schema, alias shims, Homebrew, public benchmark | AI rewriting, presets, OpenAPI/GraphQL | Playwright + ≥2 OAuth remotes work; zero plaintext secrets on disk |
| v2.0 ecosystem | Opt-in AI skill enrichment (validated), adapter plugin API, reversible mute/unmute | Non-MCP protocols without pull | Community adapters |

## Development model routing (cost discipline)

- Routine, well-specified modules: DeepSeek V4.1 Flash Free (`opencode/…-free`, $0).
- Contributor tier: Muse Spark 1.3 Contributor (cheap) for medium complexity.
- Frontier (e.g. Neon via GitHub Copilot) only for genuinely hard design/review
  moments — never bulk coding.
- Parallel work in git worktrees, one module per worktree; GitHub Actions CI
  plus the homelab (Linux x64) as an additional test environment.
