import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { main } from "../../src/cli/main.js";
import { runAdd, type LoginOptions } from "../../src/cli/commands.js";
import { createFixtureServer } from "../fixtures/server.js";
import { oauthDirFor, type McpOAuthProvider } from "../../src/auth/oauth.js";
import { loadSchemaCache } from "../../src/schema/cache.js";
import type { CliIo } from "../../src/cli/io.js";
import {
  registryPath,
  schemaCachePath,
  skillsStoreDir,
  statsPath,
} from "../../src/core/paths.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import { loadRegistry } from "../../src/registry/registry.js";
import { readEvents } from "../../src/stats/stats.js";

const FIXTURE_SCRIPT = join(process.cwd(), "test", "fixtures", "server.ts");

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-add-test-"));
  const home = join(tmp, "home");
  const cwd = join(tmp, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // Hermetic OAuth/daemon switches: never inherit them from the dev machine.
  const { MCP2CLI_OAUTH: _o, MCP2CLI_DAEMON: _d, ...rest } = process.env;
  const ctx: FsContext = {
    home,
    cwd,
    platform: process.platform,
    env: {
      ...rest,
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
  return { ctx, tmp };
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(stdinText?: string): MemIo {
  let output = "";
  let errorOutput = "";
  return {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    stdinText,
    isTTY: false,
    outText: () => output,
    errText: () => errorOutput,
  };
}

const AUTH_TOKEN = "test-oauth-token";

/** Scrub CI/SSH/TERM/DISPLAY signals so TTY + headless detection is deterministic. */
function scrubbedCtx(ctx: FsContext): FsContext {
  return {
    ...ctx,
    env: {
      ...ctx.env,
      CI: undefined,
      MCP2CLI_NO_INTERACTIVE: undefined,
      SSH_CONNECTION: undefined,
      SSH_TTY: undefined,
      TERM: "xterm-256color",
      DISPLAY: ":0",
    },
  };
}

/** Persist a valid stored token set for `url` (the shape `loadTokens` reads). */
function writeTokens(ctx: FsContext, url: string): void {
  const dir = oauthDirFor(ctx, url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "tokens.json"),
    `${JSON.stringify({
      access_token: AUTH_TOKEN,
      token_type: "Bearer",
      scope: "read",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    })}\n`,
  );
}

/**
 * In-process Streamable-HTTP MCP fixture (stateless) that 401s unless the
 * request carries `Authorization: Bearer <AUTH_TOKEN>`; serves the stdio
 * fixture's tools once authenticated.
 */
async function startAuthedHttpFixture(): Promise<{
  url: string;
  authedRequests(): number;
  close(): Promise<void>;
}> {
  const app = express();
  app.use(express.json());
  let authed = 0;
  app.post("/mcp", async (req, res) => {
    if (req.headers.authorization !== `Bearer ${AUTH_TOKEN}`) {
      res
        .status(401)
        .set(
          "WWW-Authenticate",
          'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource/mcp"',
        )
        .json({ error: "unauthorized" });
      return;
    }
    authed += 1;
    const server = createFixtureServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("authed HTTP fixture has no port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    authedRequests: () => authed,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      }),
  };
}

/** Fake OAuth provider whose login persists a valid token (or throws). */
function fakeLoginProvider(
  ctx: FsContext,
  url: string,
  opts: { fail?: boolean } = {},
): McpOAuthProvider {
  return {
    login: async () => {
      if (opts.fail) throw new Error("user cancelled the login");
      writeTokens(ctx, url);
      return { access_token: AUTH_TOKEN };
    },
    status: async () => ({
      loggedIn: true,
      scopes: ["read"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
  } as unknown as McpOAuthProvider;
}

describe("mcp2cli add (manual servers)", () => {
  it(
    "add via --stdio with quoted arg path, then echo_text works and stats are recorded",
    async () => {
      const { ctx } = makeCtx();
      const io = memIo();
      const code = await main(
        ["node", "mcp2cli", "add", "demo", "--stdio", `npx tsx "${FIXTURE_SCRIPT}"`],
        ctx,
        io,
      );
      expect(code).toBe(0);
      const def = loadRegistry(ctx).servers.find((server) => server.id === "demo");
      expect(def).toBeDefined();
      expect(def!.transport).toMatchObject({
        kind: "stdio",
        command: "npx",
        args: ["tsx", FIXTURE_SCRIPT],
      });
      expect(def!.sourceRefs).toMatchObject([
        { harness: "manual", scope: "global", key: "demo" },
      ]);
      expect(existsSync(schemaCachePath(ctx, "demo"))).toBe(true);
      expect(existsSync(join(skillsStoreDir(ctx), "demo", "SKILL.md"))).toBe(true);
      expect(io.outText()).toContain("mcp2cli demo --list");
      expect(io.outText()).toContain("echo_text");

      // Dynamic tool call works against the added server.
      const ioCall = memIo();
      expect(
        await main(["node", "mcp2cli", "demo", "echo_text", "--text", "hi"], ctx, ioCall),
      ).toBe(0);
      expect(JSON.parse(ioCall.outText())).toEqual({ text: "hi", upper: "HI" });
      const events = await readEvents(statsPath(ctx));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ serverId: "demo", tool: "echo_text", ok: true });

      // Duplicate add with the same fingerprint reports already-added (exit 0),
      // even under a different name.
      const ioDup = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "add", "demo", "--stdio", `npx tsx "${FIXTURE_SCRIPT}"`],
          ctx,
          ioDup,
        ),
      ).toBe(0);
      expect(ioDup.outText()).toMatch(/already added as "demo"/);
      const ioClone = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "add", "clone", "--stdio", `npx tsx "${FIXTURE_SCRIPT}"`],
          ctx,
          ioClone,
        ),
      ).toBe(0);
      expect(ioClone.outText()).toMatch(/already added as "demo"/);
      expect(loadRegistry(ctx).servers).toHaveLength(1);
    },
    90_000,
  );

  it(
    "add via --command with repeatable --arg; conflict needs --force to replace",
    async () => {
      const { ctx } = makeCtx();
      const io = memIo();
      expect(
        await main(
          [
            "node",
            "mcp2cli",
            "add",
            "via-cmd",
            "--command",
            "npx",
            "--arg",
            "tsx",
            "--arg",
            FIXTURE_SCRIPT,
          ],
          ctx,
          io,
        ),
      ).toBe(0);
      expect(loadRegistry(ctx).servers[0]!.transport).toMatchObject({
        kind: "stdio",
        command: "npx",
        args: ["tsx", FIXTURE_SCRIPT],
      });

      // Same id, different fingerprint without --force: exit 2, nothing changes.
      const ioConflict = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "add", "via-cmd", "--command", "other-cmd", "--no-probe"],
          ctx,
          ioConflict,
        ),
      ).toBe(2);
      expect(ioConflict.errText()).toMatch(/--force/);
      expect(loadRegistry(ctx).servers[0]!.transport).toMatchObject({ command: "npx" });

      // With --force the entry is replaced and cache + skills rewritten.
      const ioForce = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "add", "via-cmd", "--command", "other-cmd", "--no-probe", "--force"],
          ctx,
          ioForce,
        ),
      ).toBe(0);
      expect(loadRegistry(ctx).servers).toHaveLength(1);
      expect(loadRegistry(ctx).servers[0]!.transport).toMatchObject({ command: "other-cmd" });
      expect(existsSync(schemaCachePath(ctx, "via-cmd"))).toBe(true);
      expect(existsSync(join(skillsStoreDir(ctx), "via-cmd", "SKILL.md"))).toBe(true);
    },
    60_000,
  );

  it("usage errors exit 2: reserved/empty names, transport choice, --oauth/--cwd misuse", async () => {
    const { ctx } = makeCtx();
    for (const reserved of ["scan", "add", "List"]) {
      const io = memIo();
      expect(
        await main(
          ["node", "mcp2cli", "add", reserved, "--command", "x", "--no-probe"],
          ctx,
          io,
        ),
      ).toBe(2);
      expect(io.errText()).toMatch(/pick another name/);
    }
    const ioEmpty = memIo();
    expect(
      await main(["node", "mcp2cli", "add", "!!!", "--command", "x", "--no-probe"], ctx, ioEmpty),
    ).toBe(2);
    expect(ioEmpty.errText()).toMatch(/pick another name/);

    const ioMissing = memIo();
    expect(await main(["node", "mcp2cli", "add", "lonely"], ctx, ioMissing)).toBe(2);
    expect(ioMissing.errText()).toMatch(/exactly one of --url, --stdio or --command/);

    const ioBoth = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "add", "both", "--url", "http://x/mcp", "--command", "y"],
        ctx,
        ioBoth,
      ),
    ).toBe(2);

    const ioOauth = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "add", "local-oauth", "--command", "y", "--oauth", "--no-probe"],
        ctx,
        ioOauth,
      ),
    ).toBe(2);
    expect(ioOauth.errText()).toMatch(/--oauth requires --url/);

    const ioCwd = memIo();
    expect(
      await main(
        ["node", "mcp2cli", "add", "web", "--url", "http://x/mcp", "--cwd", "/tmp"],
        ctx,
        ioCwd,
      ),
    ).toBe(2);
    expect(ioCwd.errText()).toMatch(/--cwd only applies to stdio/);

    expect(loadRegistry(ctx).servers).toHaveLength(0);
  });

  it("stdio env prefixes + --env merge; --url headers split on first colon; --oauth persisted", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(
      await main(
        [
          "node",
          "mcp2cli",
          "add",
          "envdemo",
          "--no-probe",
          "--stdio",
          "TOKEN=abc npx tsx server.ts",
          "--env",
          "EXTRA=1",
          "--cwd",
          "/tmp",
        ],
        ctx,
        io,
      ),
    ).toBe(0);
    const stdioDef = loadRegistry(ctx).servers.find((server) => server.id === "envdemo")!;
    expect(stdioDef.transport).toMatchObject({
      kind: "stdio",
      command: "npx",
      args: ["tsx", "server.ts"],
      env: { TOKEN: "abc", EXTRA: "1" },
      cwd: "/tmp",
    });

    const ioWeb = memIo();
    expect(
      await main(
        [
          "node",
          "mcp2cli",
          "add",
          "web",
          "--url",
          "http://127.0.0.1:1/mcp",
          "--header",
          "X-Token: a:b:c",
          "--header",
          "Authorization: Bearer ${TOKEN:-abc}",
          "--no-probe",
          "--oauth",
        ],
        ctx,
        ioWeb,
      ),
    ).toBe(0);
    const webDef = loadRegistry(ctx).servers.find((server) => server.id === "web")!;
    expect(webDef.oauth).toBe(true);
    expect(webDef.transport).toMatchObject({
      kind: "http",
      url: "http://127.0.0.1:1/mcp",
      headers: { "X-Token": "a:b:c", Authorization: "Bearer ${TOKEN:-abc}" },
    });
    // Registry reload preserves oauth:true (raw JSON round-trip).
    const raw = JSON.parse(readFileSync(registryPath(ctx), "utf8") as string) as {
      servers: Array<{ id: string; oauth?: boolean }>;
    };
    expect(raw.servers.find((server) => server.id === "web")?.oauth).toBe(true);
    const reloaded = loadRegistry(ctx).servers.find((server) => server.id === "web")!;
    expect(reloaded.oauth).toBe(true);
  });

  it("failed probe saves NOTHING and exits 1", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    const code = await main(
      ["node", "mcp2cli", "add", "dead", "--url", "http://127.0.0.1:1/mcp"],
      ctx,
      io,
    );
    expect(code).toBe(1);
    expect(io.errText()).toMatch(/cannot reach server "dead"/);
    expect(loadRegistry(ctx).servers).toHaveLength(0);
    expect(existsSync(schemaCachePath(ctx, "dead"))).toBe(false);
    expect(existsSync(join(skillsStoreDir(ctx), "dead"))).toBe(false);
  });

  it("--oauth add off-TTY with no stored token saves without probing and prints login+update follow-ups", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    // Port 1 is unreachable, but off-TTY --oauth must not dead-end on the
    // pre-save probe: it saves the entry and names the follow-up commands.
    const code = await main(
      ["node", "mcp2cli", "add", "web", "--url", "http://127.0.0.1:1/mcp", "--oauth"],
      ctx,
      io,
    );
    expect(code).toBe(0);
    const def = loadRegistry(ctx).servers.find((server) => server.id === "web")!;
    expect(def.oauth).toBe(true);
    expect(loadSchemaCache(ctx, "web")?.tools).toEqual([]);
    expect(io.outText()).toContain("mcp2cli login web");
    expect(io.outText()).toContain("mcp2cli update web");
    expect(io.errText()).toMatch(/hint:/);
    expect(`${io.outText()}${io.errText()}`).toMatch(/stays empty until/);
  });

  it("--no-probe --oauth add next steps include login and update", async () => {
    const { ctx } = makeCtx();
    const io = memIo();
    expect(
      await main(
        [
          "node",
          "mcp2cli",
          "add",
          "web",
          "--url",
          "http://127.0.0.1:1/mcp",
          "--oauth",
          "--no-probe",
        ],
        ctx,
        io,
      ),
    ).toBe(0);
    expect(io.outText()).toContain("mcp2cli login web");
    expect(io.outText()).toContain("mcp2cli update web");
    expect(`${io.outText()}${io.errText()}`).toMatch(/stays empty until/);
    expect(loadSchemaCache(ctx, "web")?.tools).toEqual([]);
  });

  it(
    "TTY --oauth add with no stored token logs in, re-probes with the token, and caches tools in one invocation",
    async () => {
      const fixture = await startAuthedHttpFixture();
      try {
        const { ctx } = makeCtx();
        const tctx = scrubbedCtx(ctx);
        let loginCalls = 0;
        const io = memIo();
        io.isTTY = true;
        const loginOptions: LoginOptions = {
          providerFactory: () => {
            loginCalls += 1;
            return fakeLoginProvider(tctx, fixture.url);
          },
        };
        const code = await runAdd(tctx, io, "web", {
          url: fixture.url,
          oauth: true,
          loginOptions,
        });
        expect(code).toBe(0);
        expect(loginCalls).toBe(1);
        expect(fixture.authedRequests()).toBeGreaterThan(0);
        expect(loadRegistry(tctx).servers.find((server) => server.id === "web")?.oauth).toBe(true);
        const toolNames = (loadSchemaCache(tctx, "web")?.tools ?? []).map((tool) => tool.name);
        expect(toolNames).toContain("echo_text");
        expect(io.outText()).toContain('Logged in to "web"');
        expect(io.outText()).toContain("mcp2cli web --list");
        expect(io.outText()).not.toContain("mcp2cli login web");
      } finally {
        await fixture.close();
      }
    },
    60_000,
  );

  it("TTY --oauth add keeps the saved entry and prints the login+update retry when login fails", async () => {
    const { ctx } = makeCtx();
    const tctx = scrubbedCtx(ctx);
    const io = memIo();
    io.isTTY = true;
    const url = "http://127.0.0.1:1/mcp";
    const code = await runAdd(tctx, io, "web", {
      url,
      oauth: true,
      loginOptions: {
        providerFactory: () => fakeLoginProvider(tctx, url, { fail: true }),
      },
    });
    expect(code).toBe(1);
    expect(loadRegistry(tctx).servers.find((server) => server.id === "web")?.oauth).toBe(true);
    const combined = `${io.outText()}${io.errText()}`;
    expect(combined).toContain("mcp2cli login web");
    expect(combined).toContain("mcp2cli update web");
  });

  it(
    "--oauth add with a valid stored token probes directly without logging in",
    async () => {
      const fixture = await startAuthedHttpFixture();
      try {
        const { ctx } = makeCtx();
        const tctx = scrubbedCtx(ctx);
        writeTokens(tctx, fixture.url);
        let loginCalls = 0;
        const io = memIo();
        const code = await runAdd(tctx, io, "web", {
          url: fixture.url,
          oauth: true,
          loginOptions: {
            providerFactory: () => {
              loginCalls += 1;
              throw new Error("login must not run when a valid token is stored");
            },
          },
        });
        expect(code).toBe(0);
        expect(loginCalls).toBe(0);
        expect(fixture.authedRequests()).toBeGreaterThan(0);
        const toolNames = (loadSchemaCache(tctx, "web")?.tools ?? []).map((tool) => tool.name);
        expect(toolNames).toContain("echo_text");
      } finally {
        await fixture.close();
      }
    },
    60_000,
  );

  it("resolver returns {} for http without oauth flag/env — no network", async () => {
    const { ctx } = makeCtx();
    const { createOAuthHeaderResolver } = await import("../../src/auth/oauth.js");
    const resolver = createOAuthHeaderResolver(ctx);
    expect(resolver).toBeDefined();
    const unreachable: ServerDef = {
      id: "remote",
      name: "remote",
      enabled: true,
      sourceRefs: [],
      fingerprint: "y",
      transport: { kind: "http", url: "http://127.0.0.1:1/mcp", headers: {} },
      oauth: false,
    };
    await expect(resolver(unreachable)).resolves.toEqual({});
  });
});
