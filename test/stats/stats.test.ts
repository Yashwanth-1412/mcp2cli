import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  aggregate,
  appendEvent,
  readEvents,
  resetStats,
} from "../../src/stats/stats.js";
import type { StatsEvent } from "../../src/core/types.js";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mcp2cli-stats-"));
  file = join(dir, "nested", "usage.jsonl");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function event(overrides: Partial<StatsEvent> = {}): StatsEvent {
  return {
    ts: "2026-01-01T00:00:00.000Z",
    serverId: "github",
    tool: "search_repos",
    ok: true,
    durationMs: 10,
    requestBytes: 100,
    responseBytes: 1000,
    truncated: false,
    ...overrides,
  };
}

describe("appendEvent / readEvents", () => {
  it("round-trips events through JSONL and creates parent directories", async () => {
    const events = [
      event(),
      event({ tool: "get_issue", ok: false, error: "boom", durationMs: 40 }),
    ];
    for (const item of events) await appendEvent(file, item);

    const raw = await readFile(file, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.trim().split("\n")).toHaveLength(2);

    await expect(readEvents(file)).resolves.toEqual(events);
  });

  it("rejects events with fields outside StatsEvent and writes nothing", async () => {
    const dirty = { ...event(), args: { secret: "value" } } as StatsEvent;

    await expect(appendEvent(file, dirty)).rejects.toThrow(/fields outside StatsEvent/);
    await expect(readEvents(file)).resolves.toEqual([]);
  });

  it("rejects malformed events without echoing values", async () => {
    const bad = { ...event(), durationMs: Number.NaN };

    await expect(appendEvent(file, bad)).rejects.toThrow(/invalid durationMs/);
    await expect(readEvents(file)).resolves.toEqual([]);
  });

  it("returns [] when the file does not exist", async () => {
    await expect(readEvents(file)).resolves.toEqual([]);
  });

  it("skips blank and corrupt lines", async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      [
        JSON.stringify(event()),
        "",
        "not json at all",
        '{"ts":"2026-01-01T00:00:01.000Z"',
        JSON.stringify({ ...event(), tool: "get_issue", extra: "nope" }),
        JSON.stringify(event({ tool: "list_issues" })),
      ].join("\n"),
      "utf8",
    );

    const events = await readEvents(file);
    expect(events.map((item) => item.tool)).toEqual(["search_repos", "list_issues"]);
  });
});

describe("aggregate", () => {
  it("computes per-server and per-tool counts, error rate, p50, bytes and last used", () => {
    const events: StatsEvent[] = [
      event({ ts: "2026-01-01T00:00:00.000Z", durationMs: 30, requestBytes: 10, responseBytes: 100 }),
      event({ ts: "2026-01-02T00:00:00.000Z", durationMs: 10, requestBytes: 20, responseBytes: 200, truncated: true }),
      event({ ts: "2026-01-03T00:00:00.000Z", durationMs: 20, ok: false, error: "x", requestBytes: 30, responseBytes: 300 }),
      event({ ts: "2026-01-01T00:00:00.000Z", serverId: "github", tool: "get_issue", durationMs: 50 }),
      event({ ts: "2026-01-04T00:00:00.000Z", serverId: "slack", tool: "search_repos", durationMs: 5, ok: false }),
    ];

    const stats = aggregate(events);

    expect(stats.generatedFrom).toBe(5);

    expect(stats.servers.github).toEqual({
      calls: 4,
      okCalls: 3,
      errorCalls: 1,
      errorRate: 0.25,
      p50DurationMs: 20,
      totalRequestBytes: 160,
      totalResponseBytes: 1600,
      truncated: 1,
      lastUsed: "2026-01-03T00:00:00.000Z",
      daemonCalls: 0,
      directCalls: 0,
    });
    expect(stats.servers.slack?.calls).toBe(1);
    expect(stats.servers.slack?.errorRate).toBe(1);

    // p50 over [30, 10, 20] is the lower median, 20.
    expect(stats.tools["github/search_repos"]?.p50DurationMs).toBe(20);
    expect(stats.tools["github/search_repos"]?.errorRate).toBe(0.3333);
    expect(stats.tools["github/get_issue"]?.calls).toBe(1);
    expect(stats.tools["slack/search_repos"]?.calls).toBe(1);
    expect(Object.keys(stats.tools)).toEqual([
      "github/get_issue",
      "github/search_repos",
      "slack/search_repos",
    ]);
  });

  it("uses the lower median for even sample sizes", () => {
    const stats = aggregate([
      event({ durationMs: 40 }),
      event({ durationMs: 10 }),
    ]);
    expect(stats.tools["github/search_repos"]?.p50DurationMs).toBe(10);
  });

  it("returns an empty, JSON-serializable summary", () => {
    const stats = aggregate([]);
    expect(stats).toEqual({ generatedFrom: 0, servers: {}, tools: {} });
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });

  it("round-trips through JSON serialization", () => {
    const stats = aggregate([event(), event({ ok: false, truncated: true })]);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });
});

describe("resetStats", () => {
  it("deletes the stats file", async () => {
    await appendEvent(file, event());
    await resetStats(file);
    await expect(readEvents(file)).resolves.toEqual([]);
  });

  it("is a no-op when the file is missing", async () => {
    await expect(resetStats(file)).resolves.toBeUndefined();
  });
});
