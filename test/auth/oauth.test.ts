/**
 * Hermetic OAuth tests: in-process mock authorization server + mock MCP
 * resource server, both on 127.0.0.1 ephemeral ports. No real browser, no
 * network beyond loopback.
 *
 * The mock AS deliberately lives on a DIFFERENT origin (port) than the mock
 * MCP server, so the cold-start refresh test proves the token endpoint comes
 * from persisted discovery — not from guessing on the MCP origin (incumbent
 * bug: refresh fell back to urljoin(mcp-origin, "/token") → 404).
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, mkdir, readFile, writeFile, stat, chmod } from "node:fs/promises";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import {
  McpOAuthProvider,
  buildAuthorizeUrl,
  createOAuthHeaderResolver,
  discover,
  getAuthorizationHeader,
  handleCallbackUrl,
  isExpired,
  oauthDirFor,
  pkceChallenge,
  resourceIndicator,
} from "../../src/auth/oauth.js";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

interface TokenRequest {
  grant_type: string;
  code?: string;
  code_verifier?: string;
  refresh_token?: string;
  resource?: string;
  redirect_uri?: string;
  client_id?: string;
}

const state = {
  asOrigin: "",
  openidHits: 0,
  oauthAsHits: 0,
  registerBodies: [] as Record<string, unknown>[],
  tokenRequests: [] as TokenRequest[],
  resourcePathHits: 0,
  resourceRootHits: 0,
  mcpTokenHits: 0,
};

let asServer: Server;
let mcpServer: Server;
let mcpPort = 0;

function mcpUrl(): string {
  return `http://127.0.0.1:${mcpPort}/mcp`;
}

beforeAll(async () => {
  asServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      state.openidHits += 1;
      send(200, {
        issuer: state.asOrigin,
        authorization_endpoint: `${state.asOrigin}/authorize`,
        token_endpoint: `${state.asOrigin}/token`,
        registration_endpoint: `${state.asOrigin}/register`,
        scopes_supported: ["read", "write"],
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      state.oauthAsHits += 1;
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      state.registerBodies.push(body);
      send(201, { client_id: "test-client" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      const grant = form.get("grant_type") ?? "";
      const entry: TokenRequest = { grant_type: grant };
      for (const key of ["code", "code_verifier", "refresh_token", "resource", "redirect_uri", "client_id"] as const) {
        const value = form.get(key);
        if (value) entry[key] = value;
      }
      state.tokenRequests.push(entry);
      if (grant === "authorization_code") {
        if (form.get("code") !== "authcode123") {
          send(400, { error: "invalid_grant", error_description: "bad code" });
          return;
        }
        send(200, {
          access_token: "access-1",
          refresh_token: "refresh-1",
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (grant === "refresh_token") {
        if (form.get("refresh_token") !== "refresh-1") {
          send(400, { error: "invalid_grant", error_description: "bad refresh token" });
          return;
        }
        send(200, {
          access_token: "access-2",
          refresh_token: "refresh-2",
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      send(400, { error: "unsupported_grant_type" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      send(200, { ok: true });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => asServer.listen(0, "127.0.0.1", resolve));
  const asPort = (asServer.address() as { port: number }).port;
  state.asOrigin = `http://127.0.0.1:${asPort}`;

  mcpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      state.resourcePathHits += 1;
      send(200, {
        resource: mcpUrl(),
        authorization_servers: [state.asOrigin],
        scopes_supported: ["read", "write"],
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
      state.resourceRootHits += 1;
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (url.pathname === "/token") {
      // Tripwire for the incumbent bug: refresh must NEVER hit the MCP origin.
      state.mcpTokenHits += 1;
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  mcpPort = (mcpServer.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => asServer.close(() => resolve()));
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
});

async function freshCtx(): Promise<{ ctx: FsContext; cache: string }> {
  const dir = await mkdtemp(join(tmpdir(), "mcp2cli-oauth-"));
  const cache = join(dir, "cache");
  const ctx: FsContext = {
    home: dir,
    cwd: dir,
    platform: process.platform,
    env: { MCP2CLI_CACHE_DIR: cache },
  };
  return { ctx, cache };
}

/** Provider whose browser step throws if reached (proves non-interactive paths). */
function quietProvider(
  ctx: FsContext,
  extra: Partial<ConstructorParameters<typeof McpOAuthProvider>[0]> = {},
): McpOAuthProvider {
  return new McpOAuthProvider({
    ctx,
    serverUrl: mcpUrl(),
    manualCallback: async () => {
      throw new Error("browser must not open in this test");
    },
    ...extra,
  });
}

function callbackWithCode(authorizeUrl: string): string {
  const u = new URL(authorizeUrl);
  return `http://127.0.0.1/callback?code=authcode123&state=${u.searchParams.get("state")}`;
}

describe("oauth discovery", () => {
  it("finds path-appended protected-resource metadata, then AS metadata on a different origin", async () => {
    const before = state.openidHits;
    const found = await discover(mcpUrl());
    expect(found.resource).toBe(mcpUrl());
    expect(found.authorizationServerUrl).toBe(state.asOrigin);
    expect(found.resourceMetadata?.authorization_servers).toEqual([state.asOrigin]);
    expect(found.authorizationServerMetadata?.token_endpoint).toBe(`${state.asOrigin}/token`);
    expect(found.authorizationServerMetadata?.registration_endpoint).toBe(
      `${state.asOrigin}/register`,
    );
    expect(state.openidHits).toBeGreaterThan(before);
    // Path-appended variant wins; the root variant is never consulted.
    expect(state.resourcePathHits).toBeGreaterThan(0);
    expect(state.resourceRootHits).toBe(0);
  });

  it("resourceIndicator is origin + pathname", () => {
    expect(resourceIndicator("https://mcp.example.com/mcp")).toBe("https://mcp.example.com/mcp");
    expect(resourceIndicator("https://mcp.example.com/mcp/")).toBe("https://mcp.example.com/mcp");
    expect(resourceIndicator(mcpUrl())).toBe(mcpUrl());
  });
});

describe("authorize URL + callback helpers (pure)", () => {
  it("buildAuthorizeUrl sets S256 challenge, state, and resource", () => {
    const url = buildAuthorizeUrl({
      authorizationEndpoint: `${state.asOrigin}/authorize`,
      clientId: "test-client",
      redirectUri: "http://127.0.0.1:1234/callback",
      state: "s1",
      codeChallenge: "ch1",
      resource: mcpUrl(),
      scopes: "read write",
    });
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("test-client");
    expect(url.searchParams.get("code_challenge")).toBe("ch1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("s1");
    expect(url.searchParams.get("resource")).toBe(mcpUrl());
    expect(url.searchParams.get("scope")).toBe("read write");
  });

  it("handleCallbackUrl extracts code and rejects wrong state, errors, missing code", () => {
    expect(handleCallbackUrl("http://x/cb?code=abc&state=s", "s")).toBe("abc");
    expect(() => handleCallbackUrl("http://x/cb?code=abc&state=wrong", "s")).toThrow(
      /state mismatch/,
    );
    expect(() =>
      handleCallbackUrl("http://x/cb?error=access_denied&state=s", "s"),
    ).toThrow(/access_denied/);
    expect(() => handleCallbackUrl("http://x/cb?state=s", "s")).toThrow(/missing code/);
  });

  it("pkceChallenge is S256 of the verifier (RFC 7636 appendix B vector)", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("login + persistence", () => {
  it("DCR body is correct and authorize URL carries S256 challenge + state + resource", async () => {
    const { ctx } = await freshCtx();
    const seen: string[] = [];
    const provider = quietProvider(ctx, {
      manualCallback: async (authorizeUrl: string) => {
        seen.push(authorizeUrl);
        const u = new URL(authorizeUrl);
        expect(u.searchParams.get("response_type")).toBe("code");
        expect(u.searchParams.get("client_id")).toBe("test-client");
        expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1/callback");
        expect(u.searchParams.get("code_challenge_method")).toBe("S256");
        expect(u.searchParams.get("resource")).toBe(mcpUrl());
        expect(u.searchParams.get("state")!.length).toBeGreaterThan(8);
        return callbackWithCode(authorizeUrl);
      },
    });
    const tokens = await provider.login();
    expect(tokens.access_token).toBe("access-1");

    const reg = state.registerBodies[state.registerBodies.length - 1];
    expect(reg["client_name"]).toBe("mcp2cli");
    expect(reg["redirect_uris"]).toEqual(["http://127.0.0.1/callback"]);
    expect(reg["grant_types"]).toEqual(["authorization_code", "refresh_token"]);
    expect(reg["response_types"]).toEqual(["code"]);
    expect(reg["token_endpoint_auth_method"]).toBe("none");

    // S256 binding: challenge committed in the authorize URL matches the verifier sent.
    const authUrl = new URL(seen[0]);
    const exchange = state.tokenRequests[state.tokenRequests.length - 1];
    expect(exchange.grant_type).toBe("authorization_code");
    expect(exchange.resource).toBe(mcpUrl());
    expect(pkceChallenge(exchange.code_verifier!)).toBe(
      authUrl.searchParams.get("code_challenge"),
    );

    const clientRaw = JSON.parse(
      await readFile(join(oauthDirFor(ctx, mcpUrl()), "client.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(clientRaw["client_id"]).toBe("test-client");
  });

  it("persists tokens with 0600 mode", async () => {
    const { ctx } = await freshCtx();
    const provider = quietProvider(ctx, { manualCallback: async (u) => callbackWithCode(u) });
    await provider.login();
    const tokensFile = join(oauthDirFor(ctx, mcpUrl()), "tokens.json");
    const raw = JSON.parse(await readFile(tokensFile, "utf8")) as Record<string, unknown>;
    expect(raw["access_token"]).toBe("access-1");
    expect(raw["refresh_token"]).toBe("refresh-1");
    expect(typeof raw["expires_at"]).toBe("number");
    if (process.platform !== "win32") {
      expect((await stat(tokensFile)).mode & 0o777).toBe(0o600);
    }
  });

  it("real loopback listener round-trip via actual GET (no manual mode)", async () => {
    const { ctx } = await freshCtx();
    let release!: (url: string) => void;
    const saw = new Promise<string>((r) => {
      release = r;
    });
    const provider = new McpOAuthProvider({
      ctx,
      serverUrl: mcpUrl(),
      opener: (url: string) => {
        release(url);
      },
    });
    const loginP = provider.login();
    const authorizeUrl = new URL(await saw);
    const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
    const redirect = new URL(redirectUri);
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(Number(redirect.port)).toBeGreaterThan(0); // ephemeral, never fixed
    const st = authorizeUrl.searchParams.get("state")!;
    const cb = await fetch(`${redirectUri}?code=authcode123&state=${st}`);
    expect(cb.status).toBe(200);
    const tokens = await loginP;
    expect(tokens.access_token).toBe("access-1");
    // Listener is one-shot: the port is closed after the callback.
    await expect(fetch(`${redirectUri}?code=x&state=${st}`)).rejects.toThrow();
  });

  it("loopback login invokes onAuthorizeUrl before the opener and ignores printer errors", async () => {
    const { ctx } = await freshCtx();
    const order: string[] = [];
    const seen: { authorizeUrl: string; redirectUri: string }[] = [];
    let release!: (url: string) => void;
    const saw = new Promise<string>((r) => {
      release = r;
    });
    const provider = new McpOAuthProvider({
      ctx,
      serverUrl: mcpUrl(),
      onAuthorizeUrl: (authorizeUrl: string, redirectUri: string) => {
        order.push("onAuthorizeUrl");
        seen.push({ authorizeUrl, redirectUri });
        throw new Error("printer must not break login");
      },
      opener: (url: string) => {
        order.push("opener");
        release(url);
      },
    });
    const loginP = provider.login();
    const authorizeUrl = new URL(await saw);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorizeUrl).toBe(authorizeUrl.toString());
    expect(seen[0]!.redirectUri).toBe(authorizeUrl.searchParams.get("redirect_uri"));
    expect(seen[0]!.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(order).toEqual(["onAuthorizeUrl", "opener"]);
    const st = authorizeUrl.searchParams.get("state")!;
    const cb = await fetch(`${seen[0]!.redirectUri}?code=authcode123&state=${st}`);
    expect(cb.status).toBe(200);
    const tokens = await loginP;
    expect(tokens.access_token).toBe("access-1");
  });

  it("login rejects a callback with the wrong state", async () => {
    const { ctx } = await freshCtx();
    const provider = quietProvider(ctx, {
      manualCallback: async (authorizeUrl: string) => {
        const u = new URL(authorizeUrl);
        void u;
        return `http://127.0.0.1/callback?code=authcode123&state=tampered`;
      },
    });
    await expect(provider.login()).rejects.toThrow(/state mismatch/);
  });
});

describe("getAuthorizationHeader", () => {
  async function loggedInCtx(): Promise<{ ctx: FsContext; cache: string }> {
    const { ctx, cache } = await freshCtx();
    const provider = quietProvider(ctx, { manualCallback: async (u) => callbackWithCode(u) });
    await provider.login();
    return { ctx, cache };
  }

  it("returns cached Bearer without browser when the token is valid", async () => {
    const { ctx } = await loggedInCtx();
    const provider = quietProvider(ctx); // manualCallback throws if called
    await expect(getAuthorizationHeader(provider)).resolves.toBe("Bearer access-1");
  });

  it("cold-start refresh hits the DISCOVERED token endpoint on the other origin", async () => {
    const { ctx } = await loggedInCtx();
    // Simulate a restart: same files, brand-new instance, expired access token.
    const tokensFile = join(oauthDirFor(ctx, mcpUrl()), "tokens.json");
    const stored = JSON.parse(await readFile(tokensFile, "utf8")) as Record<string, unknown>;
    stored["expires_at"] = Math.floor(Date.now() / 1000) - 10;
    await writeFile(tokensFile, JSON.stringify(stored));
    await chmod(tokensFile, 0o600);

    const mcpHitsBefore = state.mcpTokenHits;
    const tokenReqsBefore = state.tokenRequests.length;
    const provider = quietProvider(ctx); // throws if a browser login is attempted
    await expect(getAuthorizationHeader(provider)).resolves.toBe("Bearer access-2");

    const fresh = state.tokenRequests.slice(tokenReqsBefore);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].grant_type).toBe("refresh_token");
    expect(fresh[0].refresh_token).toBe("refresh-1");
    expect(fresh[0].resource).toBe(mcpUrl());
    // Incumbent-bug tripwire: the MCP origin's /token was never touched.
    expect(state.mcpTokenHits).toBe(mcpHitsBefore);
    expect(isExpired({ access_token: "x", expires_at: Math.floor(Date.now() / 1000) - 1 })).toBe(
      true,
    );
  });

  it("returns undefined without login when allowInteractive is false", async () => {
    const { ctx } = await freshCtx();
    const provider = quietProvider(ctx, { allowInteractive: false });
    await expect(getAuthorizationHeader(provider)).resolves.toBeUndefined();
  });

  it("resolver-built provider is non-interactive: missing token resolves {} fast, no discovery", async () => {
    const { ctx } = await freshCtx();
    const resolver = createOAuthHeaderResolver(ctx);
    const server: ServerDef = {
      id: "remote",
      name: "remote",
      transport: { kind: "http", url: mcpUrl(), headers: {} },
      enabled: true,
      sourceRefs: [],
      fingerprint: "test",
      oauth: true,
    };
    const hitsBefore =
      state.resourcePathHits + state.resourceRootHits + state.openidHits + state.oauthAsHits;
    const started = Date.now();
    // Regression: the tool-call/daemon resolver must never fall through to an
    // interactive browser login (which would block for minutes). With no
    // stored token it resolves {} immediately and touches no network.
    await expect(resolver(server)).resolves.toEqual({});
    expect(Date.now() - started).toBeLessThan(2000);
    expect(
      state.resourcePathHits + state.resourceRootHits + state.openidHits + state.oauthAsHits,
    ).toBe(hitsBefore);
  });

  it("returns undefined for expired unrefreshable tokens when allowInteractive is false", async () => {
    const { ctx } = await freshCtx();
    const dir = oauthDirFor(ctx, mcpUrl());
    await mkdir(dir, { recursive: true });
    const f = join(dir, "tokens.json");
    await writeFile(
      f,
      JSON.stringify({ access_token: "dead", expires_at: Math.floor(Date.now() / 1000) - 5 }),
    );
    await chmod(f, 0o600).catch(() => undefined);
    const provider = quietProvider(ctx, { allowInteractive: false });
    await expect(getAuthorizationHeader(provider)).resolves.toBeUndefined();
  });
});

describe("directSpawn auth hook", () => {
  it("merges auth headers LAST and never leaks secrets into errors", async () => {
    const seen: Record<string, string | undefined> = {};
    const probe = createServer((req, res) => {
      seen["authorization"] = req.headers["authorization"];
      seen["x-static"] = req.headers["x-static"] as string | undefined;
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "need auth" }));
    });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    try {
      const backend = new DirectSpawnBackend({
        timeoutMs: 8000,
        auth: async () => ({ Authorization: "Bearer fresh-token-abc" }),
      });
      const server: ServerDef = {
        id: "probe-server",
        name: "probe",
        transport: {
          kind: "http",
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { Authorization: "Bearer stale-secret-xyz", "X-Static": "1" },
        },
        enabled: true,
        sourceRefs: [],
        fingerprint: "test",
      };
      const err = await backend.listTools(server).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect(seen["authorization"]).toBe("Bearer fresh-token-abc");
      expect(seen["x-static"]).toBe("1");
      expect((err as Error).message).toContain("probe-server");
      expect((err as Error).message).not.toContain("fresh-token-abc");
      expect((err as Error).message).not.toContain("stale-secret-xyz");
      await backend.dispose();
    } finally {
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
  });
});
