/**
 * OAuth 2.1 authorization-code + PKCE login for remote Streamable HTTP MCP servers.
 *
 * SDK findings (installed `@modelcontextprotocol/sdk@1.32.2`, satisfies `^1.26.0`):
 * - `client/auth.js` exports a full `OAuthClientProvider` interface plus helpers
 *   (`discoverOAuthProtectedResourceMetadata`, `discoverAuthorizationServerMetadata`,
 *   `startAuthorization`, `exchangeAuthorization`, `refreshAuthorization`,
 *   `registerClient`, `auth`). The helpers exist and are usable.
 * - `client/streamableHttp.js` `StreamableHTTPClientTransport` accepts
 *   `authProvider?: OAuthClientProvider`, but its flow is two-phase: `connect()`
 *   calls `redirectToAuthorization()` then throws `UnauthorizedError`, expecting
 *   the app to call `finishAuth(code)` later and reconnect.
 *
 * Chosen integration path: MANUAL `Authorization` header via
 * `DirectSpawnOptions.auth`, NOT the transport `authProvider`.
 * Rationale: mcp2cli's spawn-per-call backend creates one transport per
 * operation and cannot do the connect → Unauthorized → finishAuth → reconnect
 * dance (and it has no place to park a pending browser redirect between
 * one-shot calls). Resolving a Bearer token up front keeps the change minimal,
 * transport-agnostic, and headless-friendly. `McpOAuthProvider` still
 * structurally implements the SDK `OAuthClientProvider` interface (verified by
 * `implements`) so the future daemon transport can pass it as `authProvider`
 * without rework.
 *
 * Incumbent bugs this module deliberately avoids (learned from prior art):
 * - (a) The loopback redirect listener ALWAYS binds `127.0.0.1` port `0`
 *   (ephemeral). Never a fixed port — parallel agents would collide.
 * - (b) Authorization-server discovery (endpoints, incl. the token endpoint) is
 *   persisted to `discovery.json` ALONGSIDE the tokens, so a cold-start refresh
 *   after process restart targets the DISCOVERED token endpoint even when the
 *   AS origin differs from the MCP origin. Never derive the token endpoint via
 *   `urljoin(mcpOrigin, "/token")` (that 404s and forces a needless re-login).
 * - (c) Token/client/discovery files are written with mode `0600` under
 *   `cacheDir/oauth/<sha256(origin+resource)[:16]>/`.
 *
 * Storage layout (all JSON, `0600`):
 * - `tokens.json`    `{access_token, refresh_token?, token_type?, scope?, expires_at?}`
 * - `client.json`    `{client_id, client_secret?}`
 * - `discovery.json` `{resource, authorizationServerUrl, resourceMetadata?,
 *                      resourceMetadataUrl?, authorizationServerMetadata?}`
 *
 * Secrets are never logged; error messages carry error codes/descriptions only.
 */

import { randomBytes, createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { posix, win32 } from "node:path";
import { mkdir, writeFile, readFile, chmod, rm, stat } from "node:fs/promises";
import { cacheDir } from "../core/paths.js";
import type { FsContext, ServerDef } from "../core/types.js";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

/** Options for {@link McpOAuthProvider}. */
export interface McpOAuthOptions {
  /** Injectable filesystem context (keeps paths pure and testable). */
  ctx: FsContext;
  /** MCP server URL, e.g. `https://mcp.example.com/mcp`. */
  serverUrl: string;
  /** Pre-registered client id. When set, dynamic client registration is skipped. */
  clientId?: string;
  /** Pre-registered client secret (confidential client). */
  clientSecret?: string;
  /** Space-joined scopes, or list. Defaults to resource-metadata scopes, else omitted. */
  scopes?: string | string[];
  /** Opens the authorize URL in a browser. Defaults to a per-platform opener. */
  opener?: (url: string) => void | Promise<void>;
  /**
   * Headless/manual mode: called with the authorize URL, must resolve to the
   * full redirect/callback URL the user was sent to (pasted back by the user).
   * When set, no loopback listener is started. (CLI wiring is a follow-up.)
   */
  manualCallback?: (authorizeUrl: string) => Promise<string>;
  /**
   * Loopback mode only: called with the authorize URL and loopback redirect
   * URI after the URL is built and before the browser opener runs, so the
   * caller can print the URL (and a port-forward hint for SSH users).
   * Printer errors are ignored; manual mode never triggers this.
   */
  onAuthorizeUrl?: (authorizeUrl: string, redirectUri: string) => void;
  /** When false, never start an interactive login; return undefined instead. */
  allowInteractive?: boolean;
  /** Loopback wait timeout in ms. Defaults to 5 minutes. */
  loginTimeoutMs?: number;
  /** Fetch implementation (injectable for tests). Defaults to global fetch. */
  fetchFn?: typeof fetch;
}

/** Persisted token set (`expires_at` is seconds-since-epoch, incl. 30s skew). */
export interface StoredTokens {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_at?: number;
}

/** Persisted client registration. */
export interface StoredClient {
  client_id: string;
  client_secret?: string;
}

/** Persisted discovery: AS + protected-resource metadata WITH the tokens. */
export interface DiscoveryCache {
  /** RFC 8707 resource indicator (MCP origin + pathname). */
  resource: string;
  /** Authorization-server base URL (may differ in origin from the MCP server). */
  authorizationServerUrl: string;
  resourceMetadata?: {
    resource?: string;
    authorization_servers?: string[];
    scopes_supported?: string[];
  };
  resourceMetadataUrl?: string;
  authorizationServerMetadata?: {
    issuer?: string;
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint?: string;
    scopes_supported?: string[];
  };
}

const TOKEN_SKEW_SEC = 30;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const WELL_KNOWN_RESOURCE = "/.well-known/oauth-protected-resource";

/** RFC 8707 resource indicator for an MCP server: origin + pathname. */
export function resourceIndicator(serverUrl: string): string {
  const u = new URL(serverUrl);
  let path = u.pathname || "/";
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return u.origin + (path === "/" ? "" : path);
}

/**
 * OAuth storage dir: `cacheDir/oauth/<sha256(origin+resource)[:16]>/`.
 * The key binds the MCP origin AND the resource indicator so two paths on one
 * host (or one path across hosts) never share tokens.
 */
export function oauthDirFor(ctx: FsContext, serverUrl: string): string {
  const u = new URL(serverUrl);
  const resource = resourceIndicator(serverUrl);
  const key = createHash("sha256")
    .update(u.origin + resource)
    .digest("hex")
    .slice(0, 16);
  const join = ctx.platform === "win32" ? win32.join : posix.join;
  return join(cacheDir(ctx), "oauth", key);
}

function tokensPath(ctx: FsContext, serverUrl: string): string {
  const join = ctx.platform === "win32" ? win32.join : posix.join;
  return join(oauthDirFor(ctx, serverUrl), "tokens.json");
}

function clientPath(ctx: FsContext, serverUrl: string): string {
  const join = ctx.platform === "win32" ? win32.join : posix.join;
  return join(oauthDirFor(ctx, serverUrl), "client.json");
}

function discoveryPath(ctx: FsContext, serverUrl: string): string {
  const join = ctx.platform === "win32" ? win32.join : posix.join;
  return join(oauthDirFor(ctx, serverUrl), "discovery.json");
}

async function writePrivateFile(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { mode: 0o600 });
  // `mode` only applies on creation; enforce on pre-existing files too.
  await chmod(path, 0o600);
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** base64url without padding. */
function b64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Random base64url string (`bytes` of entropy; default 32). */
export function randomString(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

/** S256 PKCE code challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return b64url(createHash("sha256").update(verifier, "ascii").digest());
}

function scopeString(scopes: string | string[] | undefined): string | undefined {
  if (scopes === undefined) return undefined;
  const s = Array.isArray(scopes) ? scopes.join(" ") : scopes;
  return s.trim() === "" ? undefined : s;
}

/**
 * Discover authorization-server + protected-resource metadata for an MCP
 * server (RFC 9728 + RFC 8414 / OpenID Discovery), trying path-appended and
 * root well-known variants. Returns whatever was found (possibly without AS
 * metadata); callers decide whether that is sufficient.
 */
export async function discover(
  serverUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<DiscoveryCache> {
  const u = new URL(serverUrl);
  const resource = resourceIndicator(serverUrl);
  const path = u.pathname === "/" ? "" : u.pathname;

  const candidates = [
    `${u.origin}${WELL_KNOWN_RESOURCE}${path}`,
    `${u.origin}${WELL_KNOWN_RESOURCE}`,
  ].filter((v, i, a) => a.indexOf(v) === i);

  let resourceMetadata: DiscoveryCache["resourceMetadata"];
  let resourceMetadataUrl: string | undefined;
  for (const candidate of candidates) {
    try {
      const res = await fetchFn(candidate, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) continue;
      const body = (await res.json().catch(() => undefined)) as
        | Record<string, unknown>
        | undefined;
      if (!body || typeof body !== "object") continue;
      resourceMetadata = {
        ...(typeof body["resource"] === "string" ? { resource: body["resource"] } : {}),
        ...(Array.isArray(body["authorization_servers"])
          ? { authorization_servers: body["authorization_servers"].filter((s) => typeof s === "string") as string[] }
          : {}),
        ...(Array.isArray(body["scopes_supported"])
          ? { scopes_supported: body["scopes_supported"].filter((s) => typeof s === "string") as string[] }
          : {}),
      };
      resourceMetadataUrl = candidate;
      break;
    } catch {
      continue;
    }
  }

  const authorizationServerUrl =
    resourceMetadata?.authorization_servers?.[0] ?? u.origin;
  let asOrigin: string;
  try {
    asOrigin = new URL(authorizationServerUrl).origin;
  } catch {
    asOrigin = u.origin;
  }

  let authorizationServerMetadata: DiscoveryCache["authorizationServerMetadata"];
  for (const candidate of [
    `${asOrigin}/.well-known/openid-configuration`,
    `${asOrigin}/.well-known/oauth-authorization-server`,
  ]) {
    try {
      const res = await fetchFn(candidate, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) continue;
      const body = (await res.json().catch(() => undefined)) as
        | Record<string, unknown>
        | undefined;
      if (
        !body ||
        typeof body["authorization_endpoint"] !== "string" ||
        typeof body["token_endpoint"] !== "string"
      ) {
        continue;
      }
      authorizationServerMetadata = {
        ...(typeof body["issuer"] === "string" ? { issuer: body["issuer"] } : {}),
        authorization_endpoint: body["authorization_endpoint"] as string,
        token_endpoint: body["token_endpoint"] as string,
        ...(typeof body["registration_endpoint"] === "string"
          ? { registration_endpoint: body["registration_endpoint"] as string }
          : {}),
        ...(Array.isArray(body["scopes_supported"])
          ? {
              scopes_supported: (body["scopes_supported"] as unknown[]).filter(
                (s): s is string => typeof s === "string",
              ),
            }
          : {}),
      };
      break;
    } catch {
      continue;
    }
  }

  return {
    resource,
    authorizationServerUrl,
    ...(resourceMetadata ? { resourceMetadata } : {}),
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    ...(authorizationServerMetadata ? { authorizationServerMetadata } : {}),
  };
}

export interface AuthorizeUrlParams {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  scopes?: string;
}

/** Pure authorize-URL builder (RFC 8707 `resource` + PKCE S256). Testable without I/O. */
export function buildAuthorizeUrl(params: AuthorizeUrlParams): URL {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  if (params.scopes) url.searchParams.set("scope", params.scopes);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", params.resource);
  return url;
}

/**
 * Pure callback validator: extracts the authorization code, rejecting
 * provider errors, state mismatches, and missing codes. Never throws the
 * code itself into messages beyond what is needed.
 */
export function handleCallbackUrl(
  callbackUrl: string | URL,
  expectedState: string,
): string {
  const url = typeof callbackUrl === "string" ? new URL(callbackUrl) : callbackUrl;
  const params = url.searchParams;
  const error = params.get("error");
  if (error) {
    const desc = params.get("error_description");
    throw new Error(
      `mcp2cli: oauth: authorization failed: ${error}${desc ? `: ${desc}` : ""}`,
    );
  }
  const state = params.get("state");
  if (state !== expectedState) {
    throw new Error("mcp2cli: oauth: state mismatch in authorization callback");
  }
  const code = params.get("code");
  if (!code) {
    throw new Error("mcp2cli: oauth: authorization callback missing code");
  }
  return code;
}

/** Default browser opener: per-platform launcher, detached, failures ignored. */
export async function defaultOpener(url: string): Promise<void> {
  try {
    const platform = process.platform;
    // Windows: rundll32 arg-passing avoids a shell entirely. The authorize URL
    // is full of '&' query separators — via `cmd /c start` + shell:true those
    // would split the URL (and a crafted authorization_endpoint could inject
    // commands). rundll32 receives the URL as a single argv entry.
    const cmd =
      platform === "darwin" ? "open" : platform === "win32" ? "rundll32" : "xdg-open";
    const args =
      platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    // Headless environments have no browser; the user completes the flow manually.
  }
}

interface LoopbackListener {
  redirectUri: string;
  waitForCode: (expectedState: string) => Promise<string>;
}

/**
 * Start a one-shot `http://127.0.0.1:0/callback` listener. Ephemeral port 0
 * every login — parallel agents never collide on a fixed port. Resolves the
 * first callback query via {@link handleCallbackUrl}, answers with a minimal
 * HTML page, then closes. Rejects on timeout.
 */
function startLoopbackListener(timeoutMs: number): Promise<LoopbackListener> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let waiter:
      | { expectedState: string; resolve: (code: string) => void; reject: (e: Error) => void }
      | undefined;

    const server = createServer((req, res) => {
      const finish = (code: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // One-shot listener: close the connection so server.close() completes promptly.
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          Connection: "close",
        });
        res.end(
          "<html><body><h1>Login complete</h1><p>You can close this tab and return to your terminal.</p></body></html>",
        );
        server.close(() => waiter?.resolve(code));
      };
      const fail = (message: string, status: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.writeHead(status, {
          "Content-Type": "text/plain; charset=utf-8",
          Connection: "close",
        });
        res.end(`Login failed: ${message}\n`);
        const err = new Error(`mcp2cli: oauth: ${message}`);
        server.close(() => waiter?.reject(err));
      };
      try {
        const full = new URL(req.url ?? "/", "http://127.0.0.1");
        if (!waiter) {
          fail("unexpected request before login started", 400);
          return;
        }
        try {
          finish(handleCallbackUrl(full, waiter.expectedState));
        } catch (err) {
          fail(err instanceof Error ? err.message.replace(/^mcp2cli: oauth: /, "") : String(err), 400);
        }
      } catch {
        fail("invalid callback request", 400);
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.close(() => waiter?.reject(new Error("mcp2cli: oauth: login timed out waiting for browser callback")));
      // No waiter yet (authorize URL never opened far enough): reject waiters later.
      if (!waiter) {
        reject(new Error("mcp2cli: oauth: login timed out waiting for browser callback"));
      }
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    server.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        clearTimeout(timer);
        reject(new Error("mcp2cli: oauth: could not bind loopback listener"));
        return;
      }
      resolve({
        redirectUri: `http://127.0.0.1:${addr.port}/callback`,
        waitForCode: (expectedState: string) =>
          new Promise<string>((res, rej) => {
            if (settled) {
              rej(new Error("mcp2cli: oauth: loopback listener already settled"));
              return;
            }
            waiter = { expectedState, resolve: res, reject: rej };
          }),
      });
    });
  });
}

async function throwOAuthError(res: Response, context: string): Promise<never> {
  let detail = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as Record<string, unknown>;
    if (body && typeof body["error"] === "string") {
      detail = body["error"] as string;
      if (typeof body["error_description"] === "string") {
        detail += `: ${body["error_description"] as string}`;
      }
    }
  } catch {
    // Keep the status-based detail.
  }
  throw new Error(`mcp2cli: oauth: ${context} failed: ${detail}`);
}

/**
 * OAuth 2.1 client for one MCP server. Primary entry points are
 * {@link McpOAuthProvider.login}, {@link McpOAuthProvider.refresh}, and
 * {@link getAuthorizationHeader}. Also structurally implements the SDK
 * `OAuthClientProvider` so a future (daemon) transport can pass it as
 * `authProvider` — see the module docstring for why DirectSpawn does not.
 */
export class McpOAuthProvider implements OAuthClientProvider {
  private readonly opts: McpOAuthOptions;
  private readonly fetchFn: typeof fetch;
  private readonly opener: (url: string) => void | Promise<void>;
  private pendingCodeVerifier?: string;
  private redirectUri?: string;

  constructor(opts: McpOAuthOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.opener = opts.opener ?? defaultOpener;
  }

  get allowInteractive(): boolean {
    return this.opts.allowInteractive !== false;
  }

  // -- SDK OAuthClientProvider surface -------------------------------------

  get redirectUrl(): string | URL | undefined {
    return this.redirectUri ?? "http://127.0.0.1/callback";
  }

  get clientMetadata(): OAuthClientMetadata {
    const scopes = scopeString(this.opts.scopes);
    return {
      redirect_uris: [String(this.redirectUrl)],
      client_name: "mcp2cli",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.opts.clientSecret ? "client_secret_basic" : "none",
      ...(scopes ? { scope: scopes } : {}),
    };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const stored = await readJsonFile<StoredClient>(
      clientPath(this.opts.ctx, this.opts.serverUrl),
    );
    if (!stored) return undefined;
    const discovery = await readJsonFile<DiscoveryCache>(
      discoveryPath(this.opts.ctx, this.opts.serverUrl),
    );
    return {
      client_id: stored.client_id,
      ...(stored.client_secret ? { client_secret: stored.client_secret } : {}),
      ...(discovery ? { issuer: discovery.authorizationServerUrl } : {}),
    };
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await writePrivateFile(
      clientPath(this.opts.ctx, this.opts.serverUrl),
      JSON.stringify({
        client_id: clientInformation.client_id,
        ...(clientInformation.client_secret
          ? { client_secret: clientInformation.client_secret }
          : {}),
      }),
    );
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const stored = await this.loadTokens();
    if (!stored) return undefined;
    return {
      access_token: stored.access_token,
      token_type: stored.token_type ?? "Bearer",
      ...(stored.refresh_token ? { refresh_token: stored.refresh_token } : {}),
      ...(stored.scope ? { scope: stored.scope } : {}),
    };
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    await writePrivateFile(
      tokensPath(this.opts.ctx, this.opts.serverUrl),
      JSON.stringify({
        access_token: tokens.access_token,
        ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
        token_type: tokens.token_type,
        ...(tokens.scope ? { scope: tokens.scope } : {}),
        ...(tokens.expires_in !== undefined
          ? { expires_at: nowSec + Number(tokens.expires_in) - TOKEN_SKEW_SEC }
          : {}),
      } satisfies StoredTokens),
    );
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.opener(String(authorizationUrl));
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.pendingCodeVerifier = codeVerifier;
  }

  async codeVerifier(): Promise<string> {
    if (!this.pendingCodeVerifier) {
      throw new Error("mcp2cli: oauth: no code verifier for this session");
    }
    return this.pendingCodeVerifier;
  }

  async validateResourceURL(serverUrl: string | URL): Promise<URL | undefined> {
    return new URL(resourceIndicator(String(serverUrl)));
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const cached = await readJsonFile<DiscoveryCache>(
      discoveryPath(this.opts.ctx, this.opts.serverUrl),
    );
    if (!cached) return undefined;
    return {
      authorizationServerUrl: cached.authorizationServerUrl,
      ...(cached.authorizationServerMetadata
        ? {
            authorizationServerMetadata: cached.authorizationServerMetadata as unknown as OAuthDiscoveryState["authorizationServerMetadata"],
          }
        : {}),
      ...(cached.resourceMetadata
        ? {
            resourceMetadata: {
              resource: cached.resource,
              ...(cached.resourceMetadata.authorization_servers
                ? { authorization_servers: cached.resourceMetadata.authorization_servers as unknown as [string, ...string[]] }
                : {}),
              ...(cached.resourceMetadata.scopes_supported
                ? { scopes_supported: cached.resourceMetadata.scopes_supported }
                : {}),
            },
          }
        : {}),
      ...(cached.resourceMetadataUrl ? { resourceMetadataUrl: cached.resourceMetadataUrl } : {}),
    };
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    const resource = resourceIndicator(this.opts.serverUrl);
    const cached: DiscoveryCache = {
      resource,
      authorizationServerUrl: state.authorizationServerUrl,
      ...(state.resourceMetadata
        ? {
            resourceMetadata: {
              resource: state.resourceMetadata.resource,
              ...(state.resourceMetadata.authorization_servers
                ? { authorization_servers: [...state.resourceMetadata.authorization_servers] }
                : {}),
              ...(state.resourceMetadata.scopes_supported
                ? { scopes_supported: [...state.resourceMetadata.scopes_supported] }
                : {}),
            },
          }
        : {}),
      ...(state.resourceMetadataUrl ? { resourceMetadataUrl: state.resourceMetadataUrl } : {}),
      ...(state.authorizationServerMetadata
        ? {
            authorizationServerMetadata: {
              ...(state.authorizationServerMetadata.issuer
                ? { issuer: state.authorizationServerMetadata.issuer }
                : {}),
              authorization_endpoint: String(state.authorizationServerMetadata.authorization_endpoint),
              token_endpoint: String(state.authorizationServerMetadata.token_endpoint),
              ...(state.authorizationServerMetadata.registration_endpoint
                ? {
                    registration_endpoint: String(
                      state.authorizationServerMetadata.registration_endpoint,
                    ),
                  }
                : {}),
              ...(state.authorizationServerMetadata.scopes_supported
                ? { scopes_supported: [...state.authorizationServerMetadata.scopes_supported] }
                : {}),
            },
          }
        : {}),
    };
    await writePrivateFile(
      discoveryPath(this.opts.ctx, this.opts.serverUrl),
      JSON.stringify(cached),
    );
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    const { ctx, serverUrl } = this.opts;
    if (scope === "verifier" || scope === "all") this.pendingCodeVerifier = undefined;
    if (scope === "tokens" || scope === "all") {
      await rm(tokensPath(ctx, serverUrl), { force: true });
    }
    if (scope === "client" || scope === "all") {
      await rm(clientPath(ctx, serverUrl), { force: true });
    }
    if (scope === "discovery" || scope === "all") {
      await rm(discoveryPath(ctx, serverUrl), { force: true });
    }
  }

  // -- mcp2cli flow ----------------------------------------------------------

  /** Load persisted tokens, if any. */
  async loadTokens(): Promise<StoredTokens | undefined> {
    return readJsonFile<StoredTokens>(tokensPath(this.opts.ctx, this.opts.serverUrl));
  }

  /**
   * Stored login status: persisted tokens + cached discovery only. Never
   * touches the network and never starts a login. Used by
   * `mcp2cli login --status`.
   */
  async status(): Promise<StoredLoginStatus> {
    return storedStatus(this.opts.ctx, this.opts.serverUrl);
  }

  /** Load cached discovery, or run discovery and cache it. */
  async ensureDiscovery(): Promise<DiscoveryCache> {
    const cached = await readJsonFile<DiscoveryCache>(
      discoveryPath(this.opts.ctx, this.opts.serverUrl),
    );
    if (cached?.authorizationServerUrl) return cached;
    const found = await discover(this.opts.serverUrl, this.fetchFn);
    await writePrivateFile(
      discoveryPath(this.opts.ctx, this.opts.serverUrl),
      JSON.stringify(found),
    );
    return found;
  }

  /**
   * Load the registered client, or register one (DCR) and persist it.
   * Registrations are reused across runs — the ephemeral loopback port changes
   * every login, which loopback clients must accept (RFC 8252 §7.3).
   */
  async ensureClient(
    discovery: DiscoveryCache,
    redirectUri: string,
  ): Promise<StoredClient> {
    const stored = await readJsonFile<StoredClient>(
      clientPath(this.opts.ctx, this.opts.serverUrl),
    );
    if (stored && this.opts.clientId && stored.client_id !== this.opts.clientId) {
      // Explicit client id changed; drop the stale registration.
    } else if (stored) {
      return stored;
    }
    if (this.opts.clientId) {
      const client: StoredClient = {
        client_id: this.opts.clientId,
        ...(this.opts.clientSecret ? { client_secret: this.opts.clientSecret } : {}),
      };
      await writePrivateFile(
        clientPath(this.opts.ctx, this.opts.serverUrl),
        JSON.stringify(client),
      );
      return client;
    }
    const registrationEndpoint = discovery.authorizationServerMetadata?.registration_endpoint;
    if (!registrationEndpoint) {
      throw new Error(
        "mcp2cli: oauth: server does not support dynamic client registration; provide clientId",
      );
    }
    const scopes =
      scopeString(this.opts.scopes) ??
      discovery.resourceMetadata?.scopes_supported?.join(" ") ??
      discovery.authorizationServerMetadata?.scopes_supported?.join(" ");
    const res = await this.fetchFn(registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "mcp2cli",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scopes ? { scope: scopes } : {}),
      }),
    });
    if (!res.ok) await throwOAuthError(res, "client registration");
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body["client_id"] !== "string") {
      throw new Error("mcp2cli: oauth: client registration failed: missing client_id");
    }
    const client: StoredClient = {
      client_id: body["client_id"] as string,
      ...(typeof body["client_secret"] === "string"
        ? { client_secret: body["client_secret"] as string }
        : {}),
    };
    await writePrivateFile(
      clientPath(this.opts.ctx, this.opts.serverUrl),
      JSON.stringify(client),
    );
    return client;
  }

  private tokenAuthHeaders(client: StoredClient): Record<string, string> {
    const secret = this.opts.clientSecret ?? client.client_secret;
    if (!secret) return {};
    return {
      Authorization: `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString("base64")}`,
    };
  }

  /**
   * Full interactive login: discover → register → PKCE authorize via
   * loopback listener (or `manualCallback`) → code exchange → persist tokens.
   */
  async login(): Promise<StoredTokens> {
    const discovery = await this.ensureDiscovery();
    const metadata = discovery.authorizationServerMetadata;
    if (!metadata?.authorization_endpoint || !metadata?.token_endpoint) {
      throw new Error(
        "mcp2cli: oauth: authorization server metadata missing authorization/token endpoints",
      );
    }

    const verifier = randomString();
    const state = randomString(16);
    const scopes =
      scopeString(this.opts.scopes) ??
      discovery.resourceMetadata?.scopes_supported?.join(" ") ??
      metadata.scopes_supported?.join(" ");

    let redirectUri: string;
    let code: string;
    if (this.opts.manualCallback) {
      redirectUri = "http://127.0.0.1/callback";
      this.redirectUri = redirectUri;
      const authorizeUrl = buildAuthorizeUrl({
        authorizationEndpoint: metadata.authorization_endpoint,
        clientId: (await this.ensureClient(discovery, redirectUri)).client_id,
        redirectUri,
        state,
        codeChallenge: pkceChallenge(verifier),
        resource: discovery.resource,
        ...(scopes ? { scopes } : {}),
      });
      const callbackUrl = await this.opts.manualCallback(String(authorizeUrl));
      code = handleCallbackUrl(callbackUrl, state);
    } else {
      const listener = await startLoopbackListener(
        this.opts.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
      );
      redirectUri = listener.redirectUri;
      this.redirectUri = redirectUri;
      const client = await this.ensureClient(discovery, redirectUri);
      const authorizeUrl = buildAuthorizeUrl({
        authorizationEndpoint: metadata.authorization_endpoint,
        clientId: client.client_id,
        redirectUri,
        state,
        codeChallenge: pkceChallenge(verifier),
        resource: discovery.resource,
        ...(scopes ? { scopes } : {}),
      });
      await this.codeVerifierSave(verifier);
      try {
        this.opts.onAuthorizeUrl?.(String(authorizeUrl), redirectUri);
      } catch {
        // A printer failure must never break login.
      }
      await this.opener(String(authorizeUrl));
      code = await listener.waitForCode(state);
    }

    const client =
      (await readJsonFile<StoredClient>(clientPath(this.opts.ctx, this.opts.serverUrl))) ??
      (await this.ensureClient(discovery, redirectUri));
    const exchanged = await this.exchangeCode(discovery, client, {
      code,
      verifier,
      redirectUri,
    });
    await this.persistTokens(exchanged);
    return exchanged;
  }

  private async codeVerifierSave(verifier: string): Promise<void> {
    await this.saveCodeVerifier(verifier);
  }

  private async exchangeCode(
    discovery: DiscoveryCache,
    client: StoredClient,
    args: { code: string; verifier: string; redirectUri: string },
  ): Promise<StoredTokens> {
    const tokenEndpoint = discovery.authorizationServerMetadata?.token_endpoint;
    if (!tokenEndpoint) {
      throw new Error("mcp2cli: oauth: no discovered token endpoint");
    }
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      code: args.code,
      redirect_uri: args.redirectUri,
      client_id: client.client_id,
      code_verifier: args.verifier,
      resource: discovery.resource,
    });
    const res = await this.fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...this.tokenAuthHeaders(client),
      },
      body: params.toString(),
    });
    if (!res.ok) await throwOAuthError(res, "token exchange");
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body["access_token"] !== "string") {
      throw new Error("mcp2cli: oauth: token exchange failed: missing access_token");
    }
    return this.toStoredTokens(body, undefined);
  }

  private toStoredTokens(
    body: Record<string, unknown>,
    previousRefreshToken: string | undefined,
  ): StoredTokens {
    const nowSec = Math.floor(Date.now() / 1000);
    const refresh =
      typeof body["refresh_token"] === "string"
        ? (body["refresh_token"] as string)
        : previousRefreshToken;
    return {
      access_token: body["access_token"] as string,
      ...(refresh ? { refresh_token: refresh } : {}),
      ...(typeof body["token_type"] === "string" ? { token_type: body["token_type"] as string } : {}),
      ...(typeof body["scope"] === "string" ? { scope: body["scope"] as string } : {}),
      ...(typeof body["expires_in"] === "number" || typeof body["expires_in"] === "string"
        ? { expires_at: nowSec + Number(body["expires_in"]) - TOKEN_SKEW_SEC }
        : {}),
    };
  }

  private async persistTokens(tokens: StoredTokens): Promise<void> {
    await writePrivateFile(
      tokensPath(this.opts.ctx, this.opts.serverUrl),
      JSON.stringify(tokens),
    );
  }

  /** True when a refresh token is available to try. */
  async canRefresh(): Promise<boolean> {
    const stored = await this.loadTokens();
    return !!stored?.refresh_token;
  }

  /**
   * Refresh the access token using the DISCOVERED token endpoint from persisted
   * discovery — never derived from the MCP origin, so it works after a cold
   * start even when the AS lives on a different origin. Returns the new access
   * token, or undefined when refresh is impossible (no refresh token, no
   * discovery, or the server rejected the grant — in which case stale tokens
   * are cleared so the next call falls through to interactive login).
   */
  async refresh(): Promise<string | undefined> {
    const stored = await this.loadTokens();
    if (!stored?.refresh_token) return undefined;
    const discovery = await readJsonFile<DiscoveryCache>(
      discoveryPath(this.opts.ctx, this.opts.serverUrl),
    );
    const tokenEndpoint = discovery?.authorizationServerMetadata?.token_endpoint;
    if (!tokenEndpoint || !discovery) return undefined;
    const client = await readJsonFile<StoredClient>(
      clientPath(this.opts.ctx, this.opts.serverUrl),
    );
    if (!client) return undefined;

    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: stored.refresh_token,
      client_id: client.client_id,
      resource: discovery.resource,
    });
    if (stored.scope) params.set("scope", stored.scope);

    let res: Response;
    try {
      res = await this.fetchFn(tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...this.tokenAuthHeaders(client),
        },
        body: params.toString(),
      });
    } catch (err) {
      throw new Error(
        `mcp2cli: oauth: token refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      let code: string | undefined;
      try {
        const body = (await res.json()) as Record<string, unknown>;
        if (typeof body["error"] === "string") code = body["error"] as string;
      } catch {
        // Ignore parse failures; treat as a generic refresh failure.
      }
      if (code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client") {
        await rm(tokensPath(this.opts.ctx, this.opts.serverUrl), { force: true });
      }
      return undefined;
    }
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body["access_token"] !== "string") return undefined;
    const next = this.toStoredTokens(body, stored.refresh_token);
    await this.persistTokens(next);
    return next.access_token;
  }
}

/** True when there is no usable (unexpired) access token. */
export function isExpired(stored: StoredTokens | undefined, nowSec?: number): boolean {
  if (!stored?.access_token) return true;
  if (stored.expires_at === undefined) return false;
  return (nowSec ?? Math.floor(Date.now() / 1000)) >= stored.expires_at;
}

/**
 * Stored login status for one MCP server, derived from persisted tokens +
 * cached discovery WITHOUT any network access and WITHOUT starting a login.
 * `loggedIn` is true only when a non-expired access token is stored.
 */
export interface StoredLoginStatus {
  loggedIn: boolean;
  /** ISO timestamp of token expiry, when the stored token carries one. */
  expiresAt?: string;
  /** True when no usable token exists (none stored, or stored but expired). */
  expired?: boolean;
  /** Scopes from the stored token, else from cached discovery metadata. */
  scopes?: string[];
  /** Cached authorization-server base URL, when discovery has run. */
  authorizationServer?: string;
}

/**
 * Read the stored login status for a server URL. Purely local: reads the
 * persisted `tokens.json` + `discovery.json` for the server's oauth dir.
 */
export async function storedStatus(
  ctx: FsContext,
  serverUrl: string,
): Promise<StoredLoginStatus> {
  const [tokens, discovery] = await Promise.all([
    readJsonFile<StoredTokens>(tokensPath(ctx, serverUrl)),
    readJsonFile<DiscoveryCache>(discoveryPath(ctx, serverUrl)),
  ]);
  const status: StoredLoginStatus = { loggedIn: false };
  if (discovery?.authorizationServerUrl) {
    status.authorizationServer = discovery.authorizationServerUrl;
  }
  const scopesRaw =
    tokens?.scope ??
    discovery?.resourceMetadata?.scopes_supported?.join(" ") ??
    discovery?.authorizationServerMetadata?.scopes_supported?.join(" ");
  if (scopesRaw) {
    const list = scopesRaw.split(/\s+/).filter((s) => s.length > 0);
    if (list.length > 0) status.scopes = list;
  }
  if (!tokens?.access_token) {
    status.expired = true;
    return status;
  }
  if (tokens.expires_at !== undefined) {
    status.expiresAt = new Date(tokens.expires_at * 1000).toISOString();
  }
  const expired = isExpired(tokens);
  status.expired = expired;
  status.loggedIn = !expired;
  return status;
}

/**
 * Delete all stored OAuth state (tokens, client registration, discovery)
 * for a server URL. Returns true when anything was stored.
 */
export async function clearStoredCredentials(
  ctx: FsContext,
  serverUrl: string,
): Promise<boolean> {
  const dir = oauthDirFor(ctx, serverUrl);
  try {
    await stat(dir);
  } catch {
    return false;
  }
  await rm(dir, { recursive: true, force: true });
  return true;
}

/**
 * Resolve a `Bearer` authorization header for the provider:
 * valid cached token → refreshed token → interactive login (unless
 * `allowInteractive === false`, in which case undefined). Returns undefined
 * when no token could be obtained non-interactively.
 */
export async function getAuthorizationHeader(
  provider: McpOAuthProvider,
): Promise<string | undefined> {
  const existing = await provider.loadTokens();
  if (existing && !isExpired(existing)) {
    return `Bearer ${existing.access_token}`;
  }
  if (existing?.refresh_token) {
    try {
      const refreshed = await provider.refresh();
      if (refreshed) return `Bearer ${refreshed}`;
    } catch {
      return undefined;
    }
    const after = await provider.loadTokens();
    if (after && !isExpired(after)) return `Bearer ${after.access_token}`;
  }
  if (!provider.allowInteractive) return undefined;
  const logged = await provider.login();
  if (!logged?.access_token) return undefined;
  return `Bearer ${logged.access_token}`;
}

/** OAuth is opt-in per environment: MCP2CLI_OAUTH=1|true|auto. */
export function oauthEnabledFromEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.MCP2CLI_OAUTH?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "auto";
}

/**
 * Shared header resolver used by both backends (DirectSpawn `auth` hook and
 * the daemon's http transport): one provider per server URL, tokens resolved
 * fresh per operation (cached -> refresh only, see
 * {@link getAuthorizationHeader}). The resolver-built providers are
 * deliberately NON-interactive (`allowInteractive: false`): a tool call must
 * never open a browser or block on a login prompt — a missing/unrefreshable
 * token resolves to no header and the server answers 401 instead. The one
 * interactive entry point is the explicit `mcp2cli login` command, which
 * constructs its provider directly (not via this factory) and calls
 * `login()`. Always returns a resolver; the resolver self-gates per server:
 * stdio servers never trigger discovery/login, and http servers only resolve
 * a Bearer token when OAuth is enabled globally in ctx.env or opted in per
 * server (`server.oauth === true`). Otherwise it returns {} without any
 * network or login attempt.
 */
export function createOAuthHeaderResolver(
  ctx: FsContext,
): (server: ServerDef) => Promise<Record<string, string>> {
  const envEnabled = oauthEnabledFromEnv(ctx.env);
  const providers = new Map<string, McpOAuthProvider>();
  return async (server: ServerDef): Promise<Record<string, string>> => {
    if (server.transport.kind !== "http") return {};
    if (!envEnabled && server.oauth !== true) return {};
    const url = server.transport.url;
    let provider = providers.get(url);
    if (!provider) {
      provider = new McpOAuthProvider({ ctx, serverUrl: url, allowInteractive: false });
      providers.set(url, provider);
    }
    const header = await getAuthorizationHeader(provider);
    return header ? { Authorization: header } : {};
  };
}
