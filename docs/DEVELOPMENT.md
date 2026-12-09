# Development

## Commands

```sh
npm install
npm test
npm run typecheck
npm run build
```

## Fixture MCP server

Manual smoke test against the stdio fixture (raw JSON-RPC lines over stdin):

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"manual","version":"0.0.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | npx tsx test/fixtures/server.ts
```

Automated coverage lives in `test/fixtures.test.ts`, which spawns
`test/fixtures/server.ts` via tsx and speaks JSON-RPC over stdio.

## Worktrees

Parallel work happens on git worktrees, one module per worktree.
See `docs/PLAN.md` for the module map, roadmap, and conventions.
