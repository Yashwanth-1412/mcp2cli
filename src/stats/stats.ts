/**
 * Local-only usage statistics (append-only JSONL).
 *
 * Every record is a {@link StatsEvent} from the core contract: server, tool,
 * outcome, latency, byte sizes and truncation. Argument values, env values and
 * response bodies are never stored, and nothing is ever uploaded. This module
 * performs no network I/O.
 *
 * `appendEvent` and `resetStats` throw on real filesystem errors; callers
 * (the CLI) are expected to decide whether stats failures are fatal (they
 * should not fail the tool call that is being recorded).
 */

import { appendFile, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import type { StatsEvent } from "../core/types.js";

/** Exactly the keys allowed in a stored event. Enforced to keep payloads out. */
export const STATS_EVENT_KEYS = [
  "ts",
  "serverId",
  "tool",
  "ok",
  "durationMs",
  "requestBytes",
  "responseBytes",
  "truncated",
  "backend",
  "error",
] as const;

const ALLOWED_KEYS: ReadonlySet<string> = new Set(STATS_EVENT_KEYS);

export interface UsageBucket {
  calls: number;
  okCalls: number;
  errorCalls: number;
  /** errorCalls / calls, rounded to 4 decimal places; 0 when calls === 0. */
  errorRate: number;
  /** Lower-median duration (nearest-rank percentile), milliseconds. */
  p50DurationMs: number;
  totalRequestBytes: number;
  totalResponseBytes: number;
  /** Number of calls whose response was truncated by output shaping. */
  truncated: number;
  /** Latest event timestamp (ISO 8601), or null when no events. */
  lastUsed: string | null;
  /** Calls served by the persistent daemon (events lacking `backend` count here as neither). */
  daemonCalls: number;
  /** Calls served by one-shot direct spawn. */
  directCalls: number;
}

export interface AggregatedStats {
  /** Number of events aggregated. */
  generatedFrom: number;
  /** Per-server bucket, keyed by server id. */
  servers: Record<string, UsageBucket>;
  /** Per-tool bucket, keyed by `<serverId>/<tool>`. */
  tools: Record<string, UsageBucket>;
}

interface Accumulator {
  calls: number;
  okCalls: number;
  errorCalls: number;
  durations: number[];
  totalRequestBytes: number;
  totalResponseBytes: number;
  truncated: number;
  lastUsed: string | null;
  daemonCalls: number;
  directCalls: number;
}

/**
 * Append one event as a JSON line, creating parent directories as needed.
 * Validates that the event carries no fields beyond {@link StatsEvent}
 * before touching the filesystem. Throws on validation or IO errors.
 */
export async function appendEvent(filePath: string, event: StatsEvent): Promise<void> {
  assertNoExtraFields(event);
  assertEventShape(event);

  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(event)}\n`, "utf8");
}

/**
 * Read all valid events from a JSONL file. Missing file yields `[]`.
 * Blank lines and unparsable/corrupt lines are skipped rather than failing
 * the whole read (a crash mid-append must not lose earlier history).
 */
export async function readEvents(filePath: string): Promise<StatsEvent[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }

  const events: StatsEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const event = asStatsEvent(parsed);
    if (event) events.push(event);
  }
  return events;
}

/**
 * Aggregate events per server and per tool. Pure and deterministic:
 * buckets are emitted in codepoint order of their keys.
 */
export function aggregate(events: StatsEvent[]): AggregatedStats {
  const servers = new Map<string, Accumulator>();
  const tools = new Map<string, Accumulator>();

  for (const event of events) {
    accumulate(servers, event.serverId, event);
    accumulate(tools, `${event.serverId}/${event.tool}`, event);
  }

  return {
    generatedFrom: events.length,
    servers: finalize(servers),
    tools: finalize(tools),
  };
}

/** Delete the stats file. Missing file is a no-op; other IO errors throw. */
export async function resetStats(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
}

function accumulate(
  buckets: Map<string, Accumulator>,
  key: string,
  event: StatsEvent,
): void {
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {
      calls: 0,
      okCalls: 0,
      errorCalls: 0,
      durations: [],
      totalRequestBytes: 0,
      totalResponseBytes: 0,
      truncated: 0,
      lastUsed: null,
      daemonCalls: 0,
      directCalls: 0,
    };
    buckets.set(key, bucket);
  }

  bucket.calls += 1;
  if (event.ok) bucket.okCalls += 1;
  else bucket.errorCalls += 1;
  bucket.durations.push(event.durationMs);
  bucket.totalRequestBytes += event.requestBytes;
  bucket.totalResponseBytes += event.responseBytes;
  if (event.truncated) bucket.truncated += 1;
  if (event.backend === "daemon") bucket.daemonCalls += 1;
  else if (event.backend === "direct") bucket.directCalls += 1;
  if (!bucket.lastUsed || event.ts > bucket.lastUsed) bucket.lastUsed = event.ts;
}

function finalize(buckets: Map<string, Accumulator>): Record<string, UsageBucket> {
  const out: Record<string, UsageBucket> = {};
  const entries = [...buckets.entries()].sort(([a], [b]) => codepointCompare(a, b));
  for (const [key, bucket] of entries) {
    out[key] = {
      calls: bucket.calls,
      okCalls: bucket.okCalls,
      errorCalls: bucket.errorCalls,
      errorRate:
        bucket.calls === 0
          ? 0
          : Math.round((bucket.errorCalls / bucket.calls) * 10000) / 10000,
      p50DurationMs: percentile50(bucket.durations),
      totalRequestBytes: bucket.totalRequestBytes,
      totalResponseBytes: bucket.totalResponseBytes,
      truncated: bucket.truncated,
      lastUsed: bucket.lastUsed,
      daemonCalls: bucket.daemonCalls,
      directCalls: bucket.directCalls,
    };
  }
  return out;
}

/** Nearest-rank p50 (lower median for even counts); 0 for an empty set. */
function percentile50(durations: number[]): number {
  if (durations.length === 0) return 0;
  const sorted = [...durations].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(0.5 * sorted.length) - 1);
  return sorted[index]!;
}

function assertNoExtraFields(event: StatsEvent): void {
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    throw new TypeError("stats event must be a plain object");
  }
  const extra = Object.keys(event).filter((key) => !ALLOWED_KEYS.has(key));
  if (extra.length > 0) {
    // Field names only — never values, which could be payload/secrets.
    throw new TypeError(
      `stats event has fields outside StatsEvent: ${extra.join(", ")}`,
    );
  }
}

function assertEventShape(event: StatsEvent): void {
  const fail = (field: string): never => {
    throw new TypeError(`stats event has invalid ${field}`);
  };

  if (typeof event.ts !== "string" || event.ts.length === 0) fail("ts");
  if (typeof event.serverId !== "string" || event.serverId.length === 0) fail("serverId");
  if (typeof event.tool !== "string" || event.tool.length === 0) fail("tool");
  if (typeof event.ok !== "boolean") fail("ok");
  if (!isNonNegativeNumber(event.durationMs)) fail("durationMs");
  if (!isNonNegativeNumber(event.requestBytes)) fail("requestBytes");
  if (!isNonNegativeNumber(event.responseBytes)) fail("responseBytes");
  if (typeof event.truncated !== "boolean") fail("truncated");
  if (event.error !== undefined && typeof event.error !== "string") fail("error");
  if (
    event.backend !== undefined &&
    event.backend !== "daemon" &&
    event.backend !== "direct"
  ) {
    fail("backend");
  }
}

/** Parse one already-decoded JSON value into a StatsEvent, or null if invalid. */
function asStatsEvent(value: unknown): StatsEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) return null;

  const event: StatsEvent = {
    ts: record.ts as string,
    serverId: record.serverId as string,
    tool: record.tool as string,
    ok: record.ok as boolean,
    durationMs: record.durationMs as number,
    requestBytes: record.requestBytes as number,
    responseBytes: record.responseBytes as number,
    truncated: record.truncated as boolean,
  };
  if (record.error !== undefined) event.error = record.error as string;
  if (record.backend === "daemon" || record.backend === "direct") {
    event.backend = record.backend;
  }

  try {
    assertEventShape(event);
  } catch {
    return null;
  }
  return event;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
