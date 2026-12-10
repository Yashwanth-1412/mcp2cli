/**
 * Hermetic CLI tests for `mcp2cli login` / `mcp2cli logout`.
 *
 * Injection-choice note: provider-level `manualCallback` mechanics (PKCE
 * binding, state validation) are covered in `test/auth/oauth.test.ts`. At
 * the CLI level this file exercises BOTH paste styles against a minimal
 * loopback mock AS (resource metadata + AS metadata + DCR + token
 * endpoints; the token endpoint accepts any verifier and only allow-listed
 * codes): once with an injected `manualCallback` that synthesizes the
 * callback URL from the authorize URL's `state`, and once through the
 * default paste path with an injected `io.readLine` queue (which derives
 * the `state` from the printed authorize URL, since the state is only
 * known after the login flow starts).
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { mkdtempSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli/main.js";
import { isHeadlessEnv, runLogin, runLogout } from "../../src/cli/commands.js";
import { CliError } from "../../src/cli/io.js";
import type { CliIo } from "../../src/cli/io.js";
import { oauthDirFor } from "../../src/auth/oauth.js";
import type { McpOAuthProvider } from "../../src/auth/oauth.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";
import { fingerprint, saveRegistry } from "../../src/registry/registry.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

let asServer: Server;
let asPort = 0;

function asOrigin(): string {
  return `http://127.0.0.1:${asPort}`;
}

function mcpUrl(): string {
  return `${asOrigin()}/mcp`;
}

const VALID_CODES: Record<string, string> = {
  "cli-code": "access-cli",
  "readline-code": "access-readline",
};

beforeAll(async () => {
  asServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      send(200, {
        resource: mcpUrl(),
        authorization_servers: [asOrigin()],
        scopes_supported: ["read", "write"],
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      send(200, {
        issuer: asOrigin(),
        authorization_endpoint: `${asOrigin()}/authorize`,
        token_endpoint: `${asOrigin()}/token`,
        registration_endpoint: `${asOrigin()}/register`,
        scopes_supported: ["read", "write"],
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      send(201, { client_id: "cli-client" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      if (form.get("grant_type") !== "authorization_code") {
        send(400, { error: "unsupported_grant_type" });
        return;
      }
      const access = VALID_CODES[form.get("code") ?? ""];
      if (!access) {
        send(400, { error: "invalid_grant", error_description: "bad code" });
        return;
      }
      // Any PKCE verifier is accepted at this level; S256 binding is
      // covered at the provider level in test/auth/oauth.test.ts.
      send(200, {
        access_token: access,
        refresh_token: "refresh-cli",
        token_type: "Bearer",
        scope: "read write",
        expires_in: 3600,
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => asServer.listen(0, "127.0.0.1", resolve));
  asPort = (asServer.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => asServer.close(() => resolve()));
});

function makeCtx(): FsContext {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-login-"));
  const { MCP2CLI_OAUTH: _o, MCP2CLI_DAEMON: _d, ...rest } = process.env;
  return {
    home: join(tmp, "home"),
    cwd: join(tmp, "work"),
    platform: process.platform,
    env: {
      ...rest,
      MCP2CLI_CONFIG_DIR: join(tmp, "config"),
      MCP2CLI_CACHE_DIR: join(tmp, "cache"),
    },
  };
}

function httpServer(url: string, id = "remote"): ServerDef {
  const transport = { kind: "http", url, headers: {} } as const;
  return {
    id,
    name: id,
    transport,
    enabled: true,
    sourceRefs: [{ harness: "manual", path: "registry", key: id, scope: "global" }],
    fingerprint: fingerprint(transport),
  };
}

function stdioServer(id = "local"): ServerDef {
  const transport = { kind: "stdio", command: "echo", args: [] as string[], env: {} } as const;
  return {
    id,
    name: id,
    transport,
    enabled: true,
    sourceRefs: [{ harness: "manual", path: "registry", key: id, scope: "global" }],
    fingerprint: fingerprint(transport),
  };
}

function seed(ctx: FsContext, servers: ServerDef[]): void {
  saveRegistry(ctx, { version: 1, servers });
}

interface MemIo extends CliIo {
  outText(): string;
  errText(): string;
}

function memIo(opts: { stdinText?: string; readLine?: () => Promise<string> } = {}): MemIo {
  let output = "";
  let errorOutput = "";
  const io: MemIo = {
    stdout: (text: string) => {
      output += text;
    },
    stderr: (text: string) => {
      errorOutput += text;
    },
    isTTY: false,
    outText: () => output,
    errText: () => errorOutput,
  };
  if (opts.stdinText !== undefined) io.stdinText = opts.stdinText;
  if (opts.readLine !== undefined) io.readLine = opts.readLine;
  return io;
}

/**
 * Deterministic ctx for headless-detection tests: scrub the host runner's
 * CI/SSH/TERM/DISPLAY signals (makeCtx spreads process.env), then apply the
 * caller's overrides on a chosen platform.
 */
function cleanCtx(
  envOverrides: Record<string, string | undefined> = {},
  platform: FsContext["platform"] = "darwin",
): FsContext {
  const ctx = makeCtx();
  return {
    ...ctx,
    platform,
    env: {
      ...ctx.env,
      SSH_CONNECTION: undefined,
      SSH_TTY: undefined,
      CI: undefined,
      TERM: "xterm-256color",
      DISPLAY: undefined,
      WAYLAND_DISPLAY: undefined,
      ...envOverrides,
    },
  };
}

/** Minimal fake provider for runLogin factory tests (login/status only). */
function fakeProvider(loginImpl: () => Promise<unknown>): McpOAuthProvider {
  return {
    login: loginImpl,
    status: async () => ({ loggedIn: true, scopes: ["read", "write"] }),
  } as unknown as McpOAuthProvider;
}

/** Callback URL synthesizer for the injected-manualCallback test. */
function callbackWithCode(authorizeUrl: string, code: string): string {
  const u = new URL(authorizeUrl);
  return `http://127.0.0.1/callback?code=${code}&state=${u.searchParams.get("state")}`;
}

describe("mcp2cli login/logout", () => {
  it("status with nothing stored reports logged-out without network", async () => {
    const ctx = makeCtx();
    // Unreachable port: storedStatus must not attempt any network access.
    seed(ctx, [httpServer("http://127.0.0.1:9/mcp")]);
    const io = memIo();
    expect(await runLogin(ctx, io, "remote", { status: true })).toBe(0);
    expect(io.outText()).toContain("Logged in: no");
    expect(io.outText()).toContain("URL: http://127.0.0.1:9/mcp");
  });

  it("logout with nothing stored succeeds; unknown server exits 1; stdio login exits 2", async () => {
    const ctx = makeCtx();
    seed(ctx, [httpServer(mcpUrl()), stdioServer()]);
    const ioLogout = memIo();
    expect(await runLogout(ctx, ioLogout, "remote")).toBe(0);
    expect(ioLogout.outText()).toMatch(/No stored credentials/);

    await expect(runLogout(ctx, memIo(), "missing")).rejects.toMatchObject({
      exitCode: 1,
    });
    await expect(runLogin(ctx, memIo(), "missing", { status: true })).rejects.toMatchObject(
      { exitCode: 1 },
    );
    await expect(runLogin(ctx, memIo(), "local", {})).rejects.toMatchObject({
      exitCode: 2,
    });
  });

  it("--manual and --status together exit 2", async () => {
    const ctx = makeCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    await expect(
      runLogin(ctx, memIo(), "remote", { manual: true, status: true }),
    ).rejects.toMatchObject({ exitCode: 2 });
  });

  it("manual login via injected manualCallback persists tokens; --status shows logged in", async () => {
    const ctx = makeCtx();
    const url = mcpUrl();
    seed(ctx, [httpServer(url)]);
    const io = memIo();
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      manualCallback: async (authorizeUrl: string) =>
        callbackWithCode(authorizeUrl, "cli-code"),
    });
    expect(code).toBe(0);
    expect(io.outText()).toContain('Logged in to "remote"');

    const tokensFile = join(oauthDirFor(ctx, url), "tokens.json");
    expect(existsSync(tokensFile)).toBe(true);
    const raw = JSON.parse(readFileSync(tokensFile, "utf8")) as Record<string, unknown>;
    expect(raw["access_token"]).toBe("access-cli");
    expect(typeof raw["expires_at"]).toBe("number");
    if (process.platform !== "win32") {
      expect(statSync(tokensFile).mode & 0o777).toBe(0o600);
    }

    const ioStatus = memIo();
    expect(await runLogin(ctx, ioStatus, "remote", { status: true })).toBe(0);
    expect(ioStatus.outText()).toContain("Logged in: yes");
    expect(ioStatus.outText()).toContain(`URL: ${url}`);
    expect(ioStatus.outText()).toContain("Expires: 2");
    expect(ioStatus.outText()).toContain("Scopes: read write");
    expect(ioStatus.outText()).toContain(`Authorization server: ${asOrigin()}`);
  });

  it("manual paste flow via io.readLine queue succeeds", async () => {
    const ctx = makeCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const printed: string[] = [];
    const io = memIo();
    const rawStdout = io.stdout;
    io.stdout = (text: string) => {
      printed.push(text);
      rawStdout(text);
    };
    io.readLine = async () => {
      const match = printed.join("\n").match(/[?&]state=([^&\s]+)/);
      expect(match).not.toBeNull();
      return `http://127.0.0.1/callback?code=readline-code&state=${match![1]}`;
    };
    expect(await runLogin(ctx, io, "remote", { manual: true })).toBe(0);
    expect(io.outText()).toContain('Logged in to "remote"');
    const tokensFile = join(oauthDirFor(ctx, mcpUrl()), "tokens.json");
    const raw = JSON.parse(readFileSync(tokensFile, "utf8")) as Record<string, unknown>;
    expect(raw["access_token"]).toBe("access-readline");
  });

  it("failed login exits 1 without leaking secrets", async () => {
    const ctx = makeCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      manualCallback: async (authorizeUrl: string) =>
        callbackWithCode(authorizeUrl, "bad-code"),
    });
    expect(code).toBe(1);
    expect(io.errText()).toMatch(/login failed/);
    expect(`${io.outText()}${io.errText()}`).not.toContain("access-cli");
  });

  it("logout after login clears state; status shows logged out", async () => {
    const ctx = makeCtx();
    const url = mcpUrl();
    seed(ctx, [httpServer(url)]);
    const ioLogin = memIo();
    expect(
      await runLogin(ctx, ioLogin, "remote", {
        manual: true,
        manualCallback: async (authorizeUrl: string) =>
          callbackWithCode(authorizeUrl, "cli-code"),
      }),
    ).toBe(0);

    const ioLogout = memIo();
    expect(await runLogout(ctx, ioLogout, "remote")).toBe(0);
    expect(ioLogout.outText()).toMatch(/stored credentials cleared/);
    expect(existsSync(oauthDirFor(ctx, url))).toBe(false);

    const ioStatus = memIo();
    expect(await runLogin(ctx, ioStatus, "remote", { status: true })).toBe(0);
    expect(ioStatus.outText()).toContain("Logged in: no");
  });

  it("login --status and logout are reachable through main()", async () => {
    const ctx = makeCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const ioStatus = memIo();
    expect(await main(["node", "mcp2cli", "login", "remote", "--status"], ctx, ioStatus)).toBe(
      0,
    );
    expect(ioStatus.outText()).toContain("Logged in: no");

    const ioBoth = memIo();
    expect(
      await main(["node", "mcp2cli", "login", "remote", "--manual", "--status"], ctx, ioBoth),
    ).toBe(2);

    const ioLogout = memIo();
    expect(await main(["node", "mcp2cli", "logout", "remote"], ctx, ioLogout)).toBe(0);
  });

  it("explicit login works regardless of MCP2CLI_OAUTH (opt-in by command)", async () => {
    const ctx = makeCtx();
    // No MCP2CLI_OAUTH in env and no server.oauth flag: the command is
    // still opt-in and must log in.
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      manualCallback: async (authorizeUrl: string) =>
        callbackWithCode(authorizeUrl, "cli-code"),
      opener: () => {
        throw new Error("browser must not open in manual mode");
      },
    });
    expect(code).toBe(0);
  });

  it("isHeadlessEnv matrix: SSH / CI / TERM=dumb / linux-display signals", () => {
    const io = memIo();
    // SSH wins even with a display present (any platform).
    expect(
      isHeadlessEnv(cleanCtx({ SSH_CONNECTION: "a 1 b 22", DISPLAY: ":0" }, "linux"), io),
    ).toBe(true);
    expect(isHeadlessEnv(cleanCtx({ SSH_TTY: "/dev/pts/0" }, "darwin"), io)).toBe(true);
    // Linux with neither DISPLAY nor WAYLAND_DISPLAY.
    expect(isHeadlessEnv(cleanCtx({}, "linux"), io)).toBe(true);
    // Linux with a display surface.
    expect(isHeadlessEnv(cleanCtx({ DISPLAY: ":0" }, "linux"), io)).toBe(false);
    expect(isHeadlessEnv(cleanCtx({ WAYLAND_DISPLAY: "wayland-1" }, "linux"), io)).toBe(false);
    // TERM=dumb and CI truthy.
    expect(isHeadlessEnv(cleanCtx({ TERM: "dumb" }, "darwin"), io)).toBe(true);
    expect(isHeadlessEnv(cleanCtx({ CI: "1" }, "darwin"), io)).toBe(true);
    // Plain env, CI=false, and empty SSH_CONNECTION are not headless.
    expect(isHeadlessEnv(cleanCtx({}, "darwin"), io)).toBe(false);
    expect(isHeadlessEnv(cleanCtx({ CI: "false" }, "darwin"), io)).toBe(false);
    expect(isHeadlessEnv(cleanCtx({ SSH_CONNECTION: "" }, "darwin"), io)).toBe(false);
  });

  it("headless SSH env auto-uses the manual paste flow and never opens a browser", async () => {
    const ctx = cleanCtx({ SSH_CONNECTION: "192.0.2.1 51000 192.0.2.2 22" });
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    io.readLine = async () => "http://127.0.0.1/callback?code=readline-code&state=xyz";
    let factoryCallback: ((authorizeUrl: string) => Promise<string>) | undefined;
    let receivedByProvider = "";
    const openerCalls: string[] = [];
    const code = await runLogin(ctx, io, "remote", {
      providerFactory: (_serverUrl, manualCallback) => {
        factoryCallback = manualCallback;
        return fakeProvider(async () => {
          if (manualCallback) {
            // Real provider manual path: resolve via the callback, never the opener.
            receivedByProvider = await manualCallback(
              "https://as.example/authorize?state=xyz",
            );
            return { access_token: "access-x" };
          }
          openerCalls.push("https://as.example/authorize?state=xyz");
          return { access_token: "access-x" };
        });
      },
    });
    expect(code).toBe(0);
    expect(factoryCallback).toBeDefined();
    expect(receivedByProvider).toBe(
      "http://127.0.0.1/callback?code=readline-code&state=xyz",
    );
    expect(io.outText()).toContain("https://as.example/authorize?state=xyz");
    expect(io.errText()).toContain(
      "Headless/SSH environment detected — no browser will be opened here.",
    );
    expect(io.errText()).toContain(
      "Open the URL printed next on any device, then paste the redirect URL back here.",
    );
    expect(io.errText()).toContain(
      "Open the URL above in a browser on any device and approve access.",
    );
    expect(io.errText()).toContain(
      "Your browser will land on a http://127.0.0.1/callback... address that fails to load — that is expected. Copy the FULL address-bar URL and paste it here:",
    );
    expect(io.outText()).not.toContain("\x1b]8;;");
    expect(openerCalls).toEqual([]);
    expect(io.errText()).not.toContain("Opening browser");
  });

  it("non-headless login passes an onAuthorizeUrl printer with an ssh -L hint", async () => {
    const ctx = cleanCtx({}, "darwin");
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    let factoryCallback: unknown = "unset";
    let capturedPrinter: ((authorizeUrl: string, redirectUri: string) => void) | undefined;
    const code = await runLogin(ctx, io, "remote", {
      providerFactory: (_serverUrl, manualCallback, onAuthorizeUrl) => {
        factoryCallback = manualCallback;
        capturedPrinter = onAuthorizeUrl;
        return fakeProvider(async () => {
          onAuthorizeUrl?.(
            "https://as.example/authorize?state=xyz",
            "http://127.0.0.1:54321/callback",
          );
          return { access_token: "access-x" };
        });
      },
    });
    expect(code).toBe(0);
    expect(factoryCallback).toBeUndefined();
    expect(capturedPrinter).toBeDefined();
    expect(io.errText()).toContain("Opening browser");
    expect(io.errText()).toContain("Authorize URL: https://as.example/authorize?state=xyz");
    expect(io.errText()).toContain(
      "If this browser is on another machine, forward the loopback port first: ssh -L 54321:127.0.0.1:54321 <this-host>",
    );
  });

  it("onAuthorizeUrl printer omits the ssh -L hint without an explicit port", async () => {
    const ctx = cleanCtx({}, "darwin");
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    const code = await runLogin(ctx, io, "remote", {
      providerFactory: (_serverUrl, _manualCallback, onAuthorizeUrl) =>
        fakeProvider(async () => {
          onAuthorizeUrl?.(
            "https://as.example/authorize?state=xyz",
            "http://127.0.0.1/callback",
          );
          return { access_token: "access-x" };
        }),
    });
    expect(code).toBe(0);
    expect(io.errText()).toContain("Authorize URL: https://as.example/authorize?state=xyz");
    expect(io.errText()).not.toContain("ssh -L");
  });

  it("manual paste of a bare query wraps onto the loopback callback (readLine)", async () => {
    const ctx = cleanCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    io.readLine = async () => "code=abc&state=xyz";
    let received = "";
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      providerFactory: (_serverUrl, manualCallback) =>
        fakeProvider(async () => {
          received = await manualCallback!("https://as.example/authorize?state=xyz");
          return { access_token: "access-x" };
        }),
    });
    expect(code).toBe(0);
    expect(received).toBe("http://127.0.0.1/callback?code=abc&state=xyz");
  });

  it("manual paste of a bare query wraps onto the loopback callback (stdinText)", async () => {
    const ctx = cleanCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo({ stdinText: "code=abc&state=xyz\n" });
    let received = "";
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      providerFactory: (_serverUrl, manualCallback) =>
        fakeProvider(async () => {
          received = await manualCallback!("https://as.example/authorize?state=xyz");
          return { access_token: "access-x" };
        }),
    });
    expect(code).toBe(0);
    expect(received).toBe("http://127.0.0.1/callback?code=abc&state=xyz");
  });

  it("manual paste of a bare code without code= fails login", async () => {
    const ctx = cleanCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    io.readLine = async () => "abc123";
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      providerFactory: (_serverUrl, manualCallback) =>
        fakeProvider(async () => {
          await manualCallback!("https://as.example/authorize?state=xyz");
          return { access_token: "access-x" };
        }),
    });
    expect(code).toBe(1);
    expect(io.errText()).toContain("no redirect URL pasted");
  });

  it("manual authorize URL is an OSC8 hyperlink when stdout is a TTY", async () => {
    const ctx = cleanCtx();
    seed(ctx, [httpServer(mcpUrl())]);
    const io = memIo();
    io.isTTY = true;
    io.readLine = async () => "http://127.0.0.1/callback?code=readline-code&state=xyz";
    const code = await runLogin(ctx, io, "remote", {
      manual: true,
      providerFactory: (_serverUrl, manualCallback) =>
        fakeProvider(async () => {
          await manualCallback!("https://as.example/authorize?state=xyz");
          return { access_token: "access-x" };
        }),
    });
    expect(code).toBe(0);
    expect(io.outText()).toContain(
      "\x1b]8;;https://as.example/authorize?state=xyz\x07" +
        "https://as.example/authorize?state=xyz\x1b]8;;\x07",
    );
  });
});
