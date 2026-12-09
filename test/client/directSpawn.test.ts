import { describe, expect, it } from "vitest";
import { DirectSpawnBackend } from "../../src/client/directSpawn.js";
import type { ServerDef } from "../../src/core/types.js";

function stdioServer(command: string, env: Record<string, string> = {}): ServerDef {
  return {
    id: "missing-stdio-server",
    name: "missing stdio server",
    transport: { kind: "stdio", command, args: [], env },
    enabled: true,
    sourceRefs: [],
    fingerprint: "test",
  };
}

function httpServer(url: string, headers: Record<string, string> = {}): ServerDef {
  return {
    id: "unreachable-http-server",
    name: "unreachable http server",
    transport: { kind: "http", url, headers },
    enabled: true,
    sourceRefs: [],
    fingerprint: "test",
  };
}

describe("DirectSpawnBackend error paths", () => {
  it("listTools throws with server context for an unreachable http URL", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 5000 });
    const server = httpServer("http://127.0.0.1:9/", {
      Authorization: "Bearer header-secret-xyz",
    });
    await expect(backend.listTools(server)).rejects.toThrow(/unreachable-http-server/);
    await backend.dispose();
  });

  it("callTool throws with server + tool context for an unreachable http URL", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 5000 });
    const server = httpServer("http://127.0.0.1:9/");
    await expect(backend.callTool(server, "some-tool", {})).rejects.toThrow(
      /unreachable-http-server.*some-tool/,
    );
    await backend.dispose();
  });

  it("never leaks header values into http errors", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 5000 });
    const server = httpServer("http://127.0.0.1:9/", {
      Authorization: "Bearer header-secret-xyz",
    });
    const err = await backend
      .listTools(server)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("unreachable-http-server");
    expect((err as Error).message).not.toContain("header-secret-xyz");
    await backend.dispose();
  });

  it("listTools throws a spawn error for a nonexistent stdio command", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 5000 });
    const server = stdioServer("__mcp2cli_definitely_missing_cmd__");
    await expect(backend.listTools(server)).rejects.toThrow(
      /missing-stdio-server/,
    );
    await backend.dispose();
  });

  it("callTool throws with server + tool context for a nonexistent stdio command", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 5000 });
    const server = stdioServer("__mcp2cli_definitely_missing_cmd__");
    await expect(backend.callTool(server, "some-tool", {})).rejects.toThrow(
      /missing-stdio-server.*some-tool/,
    );
    await backend.dispose();
  });

  it("never leaks env values into stdio errors", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 5000 });
    const server = stdioServer("__mcp2cli_definitely_missing_cmd__", {
      SUPER_SECRET_TOKEN: "env-secret-xyz-123",
    });
    const err = await backend
      .listTools(server)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("missing-stdio-server");
    expect((err as Error).message).not.toContain("env-secret-xyz-123");
    await backend.dispose();
  });

  it("dispose() is safe to call on a fresh backend", async () => {
    const backend = new DirectSpawnBackend();
    await expect(backend.dispose()).resolves.toBeUndefined();
    await expect(backend.dispose()).resolves.toBeUndefined();
  });

  it("connect failure includes the server stderr tail", async () => {
    const backend = new DirectSpawnBackend({ timeoutMs: 3000 });
    const server: ServerDef = {
      ...stdioServer(process.execPath),
      id: "stderr-server",
      name: "stderr server",
      transport: {
        kind: "stdio",
        command: process.execPath,
        args: [
          "-e",
          "process.stderr.write('stderr-boom-marker\\n'); setInterval(() => {}, 10000);",
        ],
        env: {},
      },
    };
    const err = await backend
      .listTools(server)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("--- server stderr (tail) ---");
    expect((err as Error).message).toContain("stderr-boom-marker");
    await backend.dispose();
  });
});
