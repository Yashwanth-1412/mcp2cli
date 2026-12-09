<img src="assets/icon.svg" width="64" height="64" alt="">

# mcp2cli

**MCP servers you already have, as CLIs your agents can actually compose.**

Direct MCP tool-calling loads every tool schema into context up front, routes
every intermediate result through the model, and needs one LLM round-trip per
chained call. `mcp2cli` converts each already-configured MCP server (Claude
Code, Cursor, Codex, OpenCode) into short pipe-friendly commands plus a
generated agent skill — nothing loaded until invoked, intermediates stay in
the pipe, one shell step replaces N model round-trips.

```bash
npx mcp2cli init                                   # scan + convert everything found
mcp2cli gitlab list-merge-requests --project-id 123 | jq '.[].title'
mcp2cli stats                                      # local usage stats, on your machine only
```

- **Zero migration:** your existing harness configs are read, never rewritten.
- **Zero install:** `npx`, Node ≥ 20. No Python, no API keys, no AI required.
- **Zero config tax in context:** skills load on demand; tool schemas live in
  a local cache, not your prompt.
- **Private by default:** secrets are referenced, never copied or printed;
  usage stats are local-only, with no telemetry.

> Status: v0.1 in active development. See [docs/PLAN.md](docs/PLAN.md) for
> the design, architecture and roadmap.

Created in [T3 Code](https://t3.codes).
