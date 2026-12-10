import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { connect, createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";
import type { ServerDef } from "../../src/core/types.js";

/**
 * Legacy SSE fallback: an http server that only speaks SSE (`GET /sse` +
 * `POST /messages`, no Streamable endpoint) must still work because both
 * backends try Streamable first and retry once over SSE.
 *
 * The fixture's `/sse` route is GET-only, so the Streamable POST fails and
 * the test proves the fallback ran: without it, `listTools` would reject.
 *
 * NOTE: a streamable-still-works regression is covered by the existing suite
 * in the sense that no behavior changed for streamable servers — there is no
 * Streamable-HTTP fixture in this repo (all fixtures are stdio/SSE), so no
 * dedicated regression test exists here.
 */

const HOOK_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_FOR_PORT_MS = 10_000;

function sseServer(port: number): ServerDef {
  return {
    id: "sse-fixture",
    name: "sse fixture",
    transport: {
      kind: "http",
      url: `http://127.0.0.1:${port}/sse`,
      headers: {},
    },
    enabled: true,
    sourceRefs: [],
    fingerprint: "sse-fixture-v1",
  };
}

/** Bind port 0, read back the ephemeral port, then release it. */
async function getFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  await new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
  if (!port) throw new Error("could not allocate a free port for the SSE fixture");
  return port;
}

let child: ChildProcess | undefined;
let fixtureStderr = "";
let port = 0;

async function waitForPort(target: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    const reachable = await new Promise<boolean>((resolve) => {
      const sock = connect(target, "127.0.0.1");
      sock.on("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.on("error", () => resolve(false));
    });
    if (reachable) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `timed out waiting for the SSE fixture on port ${target}. stderr: ${fixtureStderr}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  port = await getFreePort();
  child = spawn("npx", ["tsx", "test/fixtures/server-sse.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, FIXTURE_PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    fixtureStderr += String(chunk);
  });
  await waitForPort(port, WAIT_FOR_PORT_MS);
}, HOOK_TIMEOUT_MS);

afterAll(async () => {
  const proc = child;
  child = undefined;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, 5000);
    if (typeof timer.unref === "function") timer.unref();
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
});

describe("legacy SSE fallback over DirectSpawnBackend", () => {
  it("listTools reaches echo_text via the SSE retry", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 15_000 });
    try {
      const tools = await backend.listTools(sseServer(port));
      expect(tools.map((tool) => tool.name)).toContain("echo_text");
    } finally {
      await backend.dispose();
    }
  }, TEST_TIMEOUT_MS);

  it("callTool echo_text round-trips over SSE", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 15_000 });
    try {
      const result = await backend.callTool(sseServer(port), "echo_text", {
        text: "hello sse",
      });
      expect(result.isError).toBe(false);
      const block = result.content[0] as { text?: string };
      expect(JSON.parse(block.text ?? "")).toEqual({
        text: "hello sse",
        upper: "HELLO SSE",
      });
    } finally {
      await backend.dispose();
    }
  }, TEST_TIMEOUT_MS);
});
