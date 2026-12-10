import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVER_NAME, SERVER_VERSION } from "./fixtures/server.js";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

let child: ChildProcess;
let nextId = 1;
let buffer = "";
const pending = new Map<number | string, (res: JsonRpcResponse) => void>();

function onData(chunk: Buffer): void {
  buffer += chunk.toString("utf8");
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line.length === 0) continue;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      continue;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const resolve = pending.get(msg.id)!;
      pending.delete(msg.id);
      resolve(msg);
    }
  }
}

function sendRequest(method: string, params?: unknown): Promise<any> {
  const id = nextId++;
  const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
  return new Promise((resolve, reject) => {
    pending.set(id, (res) => {
      if (res.error) {
        reject(new Error(`JSON-RPC error: ${JSON.stringify(res.error)}`));
      } else {
        resolve(res.result);
      }
    });
    child.stdin!.write(payload, (err) => {
      if (err) {
        pending.delete(id);
        reject(err);
      }
    });
  });
}

function sendNotification(method: string, params?: unknown): void {
  child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

function callTool(name: string, args: Record<string, unknown>): Promise<any> {
  return sendRequest("tools/call", { name, arguments: args });
}

beforeAll(async () => {
  child = spawn("node_modules/.bin/tsx", ["test/fixtures/server.ts"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  child.stdout!.on("data", onData);

  const result = await sendRequest("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mcp2cli-test", version: "0.0.0" },
  });
  expect(result.serverInfo.name).toBe(SERVER_NAME);
  expect(result.serverInfo.version).toBe(SERVER_VERSION);

  sendNotification("notifications/initialized", {});
}, 10000);

afterAll(async () => {
  pending.clear();
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
});

describe("fixture MCP server", () => {
  it("lists 10 tools with a $defs Priority enum on set_priority", async () => {
    const result = await sendRequest("tools/list", {});
    expect(result.tools).toHaveLength(10);
    const names = result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(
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

    const setPriority = result.tools.find((t: { name: string }) => t.name === "set_priority");
    expect(setPriority).toBeDefined();
    const schema = setPriority.inputSchema;
    expect(schema.$defs?.Priority?.enum).toEqual([1, 2, 3]);
    expect(schema.properties?.priority).toEqual({ $ref: "#/$defs/Priority" });
    expect(schema.required).toEqual(["priority"]);
  }, 10000);

  it("echo_text returns text and upper", async () => {
    const result = await callTool("echo_text", { text: "hello" });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual({ text: "hello", upper: "HELLO" });
  }, 10000);

  it("add_numbers returns structuredContent.sum", async () => {
    const result = await callTool("add_numbers", { a: 2, b: 3 });
    expect(result.structuredContent?.sum).toBe(5);
  }, 10000);

  it("failing_tool returns isError=true", async () => {
    const result = await callTool("failing_tool", {});
    expect(result.isError).toBe(true);
  }, 10000);

  it("set_priority round-trips priority 2", async () => {
    const result = await callTool("set_priority", { priority: 2 });
    expect(JSON.parse(result.content[0].text)).toEqual({ priority: 2 });
  }, 10000);
});
