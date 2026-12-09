import { mkdtempSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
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
