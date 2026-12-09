import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  sendDaemonRequest,
  startDaemon,
  type DaemonHandle,
} from "../../src/daemon/server.js";
import { DaemonBackend } from "../../src/client/daemonBackend.js";
import type { FsContext, ServerDef } from "../../src/core/types.js";

const TIMEOUT = 60_000;

const tempDirs: string[] = [];
const handles: DaemonHandle[] = [];

afterAll(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close().catch(() => {});
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempCtx(): Promise<FsContext> {
  const dir = await mkdtemp(join(tmpdir(), "mcp2cli-daemon-test-"));
  tempDirs.push(dir);
  return {
    home: dir,
    cwd: process.cwd(),
    platform: process.platform,
    env: { ...process.env, MCP2CLI_CACHE_DIR: join(dir, "cache") },
  };
}

/** The shared fixture server, spawned per daemon-client connection. */
function fixtureServer(fingerprint = "fixture-v1"): ServerDef {
  return {
    id: "fixture",
    name: "fixture",
    transport: {
      kind: "stdio",
      command: "npx",
      args: ["tsx", "test/fixtures/server.ts"],
      env: {},
      cwd: process.cwd(),
    },
    enabled: true,
    sourceRefs: [],
    fingerprint,
  };
}

function parseTextContent(result: { content: unknown[] }, index: number): unknown {
  const block = result.content[index] as { text?: string };
  return JSON.parse(block.text ?? "");
}

describe("daemon protocol over a shared in-process daemon", () => {
  let ctx: FsContext;
  let handle: DaemonHandle;
  let backend: DaemonBackend;

  beforeAll(async () => {
    ctx = await makeTempCtx();
    handle = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(handle);
    backend = new DaemonBackend({
      ctx,
      autoStart: false,
      requestTimeoutMs: TIMEOUT,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await backend.dispose();
  });

  it("lists the fixture tools", async () => {
    const tools = await backend.listTools(fixtureServer());
    expect(tools).toHaveLength(10);
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "add_numbers",
        "big_list",
        "echo_text",
        "failing_tool",
        "list_pages",
        "needs_page",
        "plain_text",
        "scripted",
        "set_priority",
        "slow_tool",
      ].sort(),
    );
  }, TIMEOUT);

  it("serves two echo_text calls over the reused connection", async () => {
    for (const text of ["hello", "world"]) {
      const result = await backend.callTool(fixtureServer(), "echo_text", { text });
      expect(result.isError).toBe(false);
      expect(parseTextContent(result, 0)).toEqual({ text, upper: text.toUpperCase() });
    }
    // Both calls (plus listTools above) went through one persistent client.
    expect(handle.clientCount()).toBe(1);
  }, TIMEOUT);

  it("reconnects when the server fingerprint changes", async () => {
    const tools = await backend.listTools(fixtureServer("fixture-v2"));
    expect(tools).toHaveLength(10);
    // Old client evicted, exactly one client for the new fingerprint.
    expect(handle.clientCount()).toBe(1);
  }, TIMEOUT);

  it("rejects requests presenting a wrong token", async () => {
    const bad = new DaemonBackend({
      ctx,
      autoStart: false,
      token: "wrong-token-xyz",
      requestTimeoutMs: 5000,
    });
    const err = await bad
      .listTools(fixtureServer())
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/unauthorized/);
    expect((err as Error).message).not.toContain("wrong-token-xyz");
    await bad.dispose();
  }, TIMEOUT);
});

describe("daemon shutdown", () => {
  it("closeDaemon() stops the daemon", async () => {
    const ctx = await makeTempCtx();
    const handle = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(handle);
    const backend = new DaemonBackend({
      ctx,
      autoStart: false,
      requestTimeoutMs: TIMEOUT,
    });
    expect(await backend.listTools(fixtureServer())).toHaveLength(10);
    await backend.closeDaemon();
    await handle.waitClosed();
    await expect(
      sendDaemonRequest(
        handle.socketPath,
        { id: "after-shutdown", token: handle.token, op: "ping" },
        2000,
      ),
    ).rejects.toThrow(/connect failed/);
    await backend.dispose();
  }, TIMEOUT);
});

describe("daemon idle TTL", () => {
  it("exits after the TTL elapses without requests", async () => {
    const ctx = await makeTempCtx();
    const handle = await startDaemon({ ctx, idleTtlMs: 200 });
    handles.push(handle);
    const pong = await sendDaemonRequest(
      handle.socketPath,
      { id: "ping-1", token: handle.token, op: "ping" },
      5000,
    );
    expect(pong).toMatchObject({
      id: "ping-1",
      ok: true,
      result: expect.objectContaining({ status: "pong", pid: expect.any(Number) }),
    });
    // No further requests: the idle timer fires and the daemon closes.
    await handle.waitClosed();
    await expect(
      sendDaemonRequest(
        handle.socketPath,
        { id: "ping-2", token: handle.token, op: "ping" },
        2000,
      ),
    ).rejects.toThrow(/connect failed/);
    if (process.platform !== "win32") {
      await expect(stat(handle.socketPath)).rejects.toThrow();
    }
  }, TIMEOUT);
});

describe("daemon single-instance", () => {
  it("refuses a second start while one is live, restarts after close", async () => {
    const ctx = await makeTempCtx();
    const first = await startDaemon({ ctx });
    handles.push(first);
    await expect(startDaemon({ ctx })).rejects.toThrow(/already running/);
    await first.close();
    const second = await startDaemon({ ctx });
    handles.push(second);
    await second.close();
  }, TIMEOUT);
});

describe("daemon resources/prompts", () => {
  it("lists, reads, and renders prompts over the in-process daemon", async () => {
    const ctx = await makeTempCtx();
    const handle = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(handle);
    const backend = new DaemonBackend({
      ctx,
      autoStart: false,
      requestTimeoutMs: TIMEOUT,
    });
    try {
      const resources = await backend.listResources(fixtureServer());
      expect(resources.map((r) => r.uri)).toContain("fixture://hello");

      const templates = await backend.listResourceTemplates(fixtureServer());
      expect(templates.map((t) => t.uriTemplate)).toContain("fixture://echo/{text}");

      const read = await backend.readResource(fixtureServer(), "fixture://hello");
      expect(read.contents).toHaveLength(1);
      expect(read.contents[0]).toMatchObject({
        uri: "fixture://hello",
        text: "hello from fixture",
      });

      const prompts = await backend.listPrompts(fixtureServer());
      expect(prompts.map((p) => p.name)).toContain("summarize");

      const prompt = await backend.getPrompt(fixtureServer(), "summarize", { text: "hi" });
      expect(JSON.stringify(prompt.messages)).toContain("Summarize: hi");
    } finally {
      await backend.dispose();
    }
  }, TIMEOUT);
});

describe("DaemonBackend fallback", () => {
  it("throws a daemon error without fallback when unreachable", async () => {
    const ctx = await makeTempCtx();
    const backend = new DaemonBackend({ ctx, autoStart: false });
    const err = await backend
      .listTools(fixtureServer())
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/mcp2cli: daemon:/);
    await backend.dispose();
  }, TIMEOUT);

  it("delegates to direct spawn when fallbackToDirectSpawn is set", async () => {
    const ctx = await makeTempCtx();
    const backend = new DaemonBackend({
      ctx,
      autoStart: false,
      fallbackToDirectSpawn: true,
      requestTimeoutMs: TIMEOUT,
    });
    const tools = await backend.listTools(fixtureServer());
    expect(tools).toHaveLength(10);
    const result = await backend.callTool(fixtureServer(), "echo_text", {
      text: "hi",
    });
    expect(result.isError).toBe(false);
    expect(parseTextContent(result, 0)).toEqual({ text: "hi", upper: "HI" });
    await backend.dispose();
  }, TIMEOUT);

  it("falls back when the daemon process fails to start", async () => {
    const ctx = await makeTempCtx();
    const backend = new DaemonBackend({
      ctx,
      daemonEntry: join(tmpdir(), "mcp2cli-no-such-daemon.js"),
      spawnTimeoutMs: 500,
      fallbackToDirectSpawn: true,
      requestTimeoutMs: TIMEOUT,
    });
    const tools = await backend.listTools(fixtureServer());
    expect(tools).toHaveLength(10);
    await backend.dispose();
  }, TIMEOUT);
});

describe("daemon restart race", () => {  it("old daemon cleanup does not unlink the new daemon socket/token", async () => {
    const ctx = await makeTempCtx();
    const first = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(first);
    // Connect a client so teardown has real async work (stdio child close)
    // during which a replacement daemon can start.
    const backend = new DaemonBackend({
      ctx,
      autoStart: false,
      requestTimeoutMs: TIMEOUT,
    });
    await backend.listTools(fixtureServer());

    const closing = first.close();
    // Wait until the old listener stops answering, then start its replacement.
    let refused = false;
    for (let i = 0; i < 50 && !refused; i++) {
      try {
        await sendDaemonRequest(
          first.socketPath,
          { id: "probe", token: first.token, op: "ping" },
          200,
        );
      } catch {
        refused = true;
      }
      if (!refused) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(refused).toBe(true);

    const second = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(second);
    await closing;

    // The first daemon's guarded cleanup must have left the second
    // daemon's socket/token files alone: it still answers ping.
    const res = await sendDaemonRequest(
      second.socketPath,
      { id: "after-race", token: second.token, op: "ping" },
      2000,
    );
    expect(res).toMatchObject({ id: "after-race", ok: true });
    await backend.dispose();
  }, TIMEOUT);
});

describe("daemon parallel start", () => {
  it("exactly one of two racing starters wins", async () => {
    const ctx = await makeTempCtx();
    const results = await Promise.allSettled([
      startDaemon({ ctx }),
      startDaemon({ ctx }),
    ]);
    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<DaemonHandle> => r.status === "fulfilled",
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]?.reason)).toMatch(/already running/);
    const winner = (fulfilled[0] as PromiseFulfilledResult<DaemonHandle>).value;
    handles.push(winner);
    try {
      // The published token file names the winner, and it answers pong.
      const tokenFromFile = (await readFile(winner.tokenPath, "utf8")).trim();
      expect(tokenFromFile).toBe(winner.token);
      const pong = await sendDaemonRequest(
        winner.socketPath,
        { id: "ping-race", token: tokenFromFile, op: "ping" },
        5000,
      );
      expect(pong).toMatchObject({
        id: "ping-race",
        ok: true,
        result: expect.objectContaining({ status: "pong" }),
      });
    } finally {
      await winner.close();
    }
  }, TIMEOUT);
});

describe("daemon client retention on app errors", () => {
  it("keeps the session after a JSON-RPC app error", async () => {
    const ctx = await makeTempCtx();
    const handle = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(handle);
    const backend = new DaemonBackend({
      ctx,
      autoStart: false,
      requestTimeoutMs: TIMEOUT,
    });
    try {
      const server = fixtureServer();
      expect(await backend.listTools(server)).toHaveLength(10);
      expect(handle.clientCount()).toBe(1);
      // Unknown tool: the server answers a JSON-RPC app error — the cached
      // client must survive it.
      const err = await backend
        .callTool(server, "no_such_tool_xyz", {})
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect(handle.clientCount()).toBe(1);
      const result = await backend.callTool(server, "echo_text", { text: "again" });
      expect(result.isError).toBe(false);
      expect(parseTextContent(result, 0)).toEqual({ text: "again", upper: "AGAIN" });
    } finally {
      await backend.dispose();
    }
  }, TIMEOUT);
});

describe("daemon stderr tail", () => {
  it("attaches the server stderr tail to connect errors", async () => {
    const ctx = await makeTempCtx();
    const handle = await startDaemon({ ctx, requestTimeoutMs: TIMEOUT });
    handles.push(handle);
    const backend = new DaemonBackend({
      ctx,
      autoStart: false,
      requestTimeoutMs: TIMEOUT,
    });
    try {
      const crashy: ServerDef = {
        id: "crashy",
        name: "crashy",
        transport: {
          kind: "stdio",
          command: "node",
          args: ["-e", "process.stderr.write('boom-diag-123\\n'); process.exit(1);"],
          env: {},
          cwd: process.cwd(),
        },
        enabled: true,
        sourceRefs: [],
        fingerprint: "crashy-v1",
      };
      const err = await backend
        .listTools(crashy)
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("boom-diag-123");
    } finally {
      await backend.dispose();
    }
  }, TIMEOUT);
});
