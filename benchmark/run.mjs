#!/usr/bin/env node
/**
 * Benchmark runner: native MCP (condition A) vs mcp2cli CLI+skill (condition B)
 * on microsoft/vscode read-only tasks T1/T2/T3. See benchmark/README.md.
 *
 * Usage:
 *   node benchmark/run.mjs [--task T1] [--condition A|B] [--rep 1] [--reps 2]
 *                          [--model provider/model#variant] [--timeout 600]
 *                          [--setup-only] [--force]
 *
 * Matrix order (per task, ABBA to reduce time bias): A1 B1 B2 A2.
 * Already-completed runs (present in benchmark/results/summary.jsonl) are
 * skipped unless --force is given, so interrupted runs can resume.
 *
 * The GitHub token is resolved from GITHUB_PERSONAL_ACCESS_TOKEN /
 * GITHUB_TOKEN / `gh auth token` in memory only. It is passed to child
 * processes via env, never written to any file, and redacted from every
 * captured output before saving.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const BENCH = dirname(fileURLToPath(import.meta.url)); // benchmark/
const ROOT = dirname(BENCH); // mcp2cli repo root
const RESULTS = join(BENCH, "results");
const SCHEMA_DIR = join(BENCH, "schema");
const MCP2CLI_CONFIG = join(BENCH, ".mcp2cli-config");
const MCP2CLI_CACHE = join(BENCH, ".mcp2cli-cache");
const MCP2CLI_WORK = join(BENCH, ".mcp2cli-work");
const BIN_DIR = join(BENCH, ".bin");
const IMAGE = "ghcr.io/github/github-mcp-server:v2.3.0"; // digest recorded in schema-overhead.json
const DOCKER_ARGS = ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", IMAGE, "--read-only", "stdio"];

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(name);
const MODEL = opt("--model", process.env.BENCH_MODEL || "openrouter/meta/muse-ember-1.1:free#medium");
const TIMEOUT_S = Number(opt("--timeout", "600"));
const REPS = Number(opt("--reps", "2"));

const TASKS = {
  T1: 'List the 10 most recently CREATED open issues in microsoft/vscode. Write answer.json as {"issues":[{"number":N,"title":"..."}]} in that order.',
  T2: 'Find the most recently updated OPEN pull request in microsoft/vscode whose title contains "test". Write answer.json as {"pr":N,"title":"...","author":"...","changed_files":F,"additions":A,"deletions":D} (get changed_files/additions/deletions from the PR details).',
  T3: 'Among the 300 most recently UPDATED open issues in microsoft/vscode (fetch up to 300, i.e. 3 pages of 100), count issues per label. Write answer.json as {"total":300,"top_labels":[["label",count],...]} with the top 5 labels by count, ties broken alphabetically.',
};
const COMMON_SUFFIX = "\n\nWork in the current directory. Write the file answer.json in the current directory. Do not print environment variables or secrets.";
const SUFFIX_A = "\nUse the GitHub MCP tools available to you.";
const SUFFIX_B = "\nA skill named mcp2cli-github is available: load it with the skill tool first, then use `mcp2cli github <tool> ...` via the bash tool (run `mcp2cli github --help` or `mcp2cli github <tool> --help` if unsure).";

let TOKEN = "";
function resolveToken() {
  if (process.env.GITHUB_PERSONAL_ACCESS_TOKEN) return process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const t = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
    if (t) return t;
  } catch { /* keep empty; Docker entry will fail loudly */ }
  return "";
}
function redact(s) {
  return TOKEN ? s.split(TOKEN).join("[REDACTED]") : s;
}
const nowStamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const ceilDiv4 = (n) => Math.ceil(n / 4);

function sync(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
}

function captureVersions() {
  const vpath = join(SCHEMA_DIR, "versions.json");
  if (existsSync(vpath)) return JSON.parse(readFileSync(vpath, "utf8"));
  const git = (a) => { try { return execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } };
  const ver = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8" }).trim().split("\n")[0]; } catch { return "unknown"; } };
  const digest = (() => {
    try {
      const out = execFileSync("docker", ["inspect", IMAGE, "--format", "{{join .RepoDigests \"\\n\"}}"], { encoding: "utf8" }).trim();
      return out.split("\n").find((l) => l.includes("@")) || out;
    } catch { return "unknown"; }
  })();
  const versions = {
    mcp2cli_sha: git(["rev-parse", "HEAD"]),
    mcp2cli_branch_at_first_setup: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    github_mcp_server_image: IMAGE,
    github_mcp_server_digest: digest,
    opencode_version: ver("opencode", ["--version"]),
    node_version: process.version,
    docker_version: ver("docker", ["--version"]),
    platform: `${process.platform}/${process.arch}`,
    model: MODEL,
    recorded_at: new Date().toISOString(),
  };
  mkdirSync(SCHEMA_DIR, { recursive: true });
  writeFileSync(vpath, JSON.stringify(versions, null, 2) + "\n");
  return versions;
}

/** Capture tools/list from the GitHub MCP server over stdio (condition A schema). */
async function captureToolsList() {
  const errPath = join(SCHEMA_DIR, "github-mcp-server-stderr.log");
  const errFd = openSync(errPath, "w");
  const child = spawn("docker", DOCKER_ARGS, {
    env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: TOKEN },
    stdio: ["pipe", "pipe", errFd],
  });
  const responses = new Map();
  let buf = "";
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("tools/list capture timed out after 120s")), 120000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) responses.set(msg.id, msg);
        } catch { /* skip log lines */ }
      }
      if (responses.has(1) && responses.has(2)) { clearTimeout(timer); resolve(); }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mcp2cli-bench", version: "0.1" } } }) + "\n");
  // initialized notification must follow the initialize response; send on a tick after write
  setTimeout(() => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  }, 500);
  try { await done; } finally { child.kill("SIGKILL"); }
  const init = responses.get(1);
  const toolsResp = responses.get(2);
  if (!toolsResp?.result?.tools) throw new Error("tools/list returned no tools: " + JSON.stringify(toolsResp).slice(0, 500));
  const tools = toolsResp.result.tools;
  writeFileSync(join(SCHEMA_DIR, "tools-list.json"), JSON.stringify(toolsResp, null, 2) + "\n");
  const compact = JSON.stringify(tools);
  const noIcons = JSON.stringify(tools.map((t) => { const { icons, ...rest } = t; return rest; }));
  return {
    tools_count: tools.length,
    tools_list_bytes_compact: Buffer.byteLength(compact),
    tokens_est_chars_div4: ceilDiv4(Buffer.byteLength(compact)),
    tools_list_bytes_without_icons: Buffer.byteLength(noIcons),
    tokens_est_without_icons: ceilDiv4(Buffer.byteLength(noIcons)),
    icons_bytes: Buffer.byteLength(compact) - Buffer.byteLength(noIcons),
    initialize_instructions_bytes: Buffer.byteLength(init?.result?.instructions ?? ""),
    tool_names: tools.map((t) => t.name),
  };
}
function dirBytes(dir) {
  let total = 0; let files = 0;
  if (!existsSync(dir)) return { bytes: 0, files: 0 };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) { const s = dirBytes(p); total += s.bytes; files += s.files; }
    else { total += statSync(p).size; files += 1; }
  }
  return { bytes: total, files };
}

function setupMcp2cli() {
  mkdirSync(MCP2CLI_WORK, { recursive: true });
  mkdirSync(BIN_DIR, { recursive: true });
  const shim = join(BIN_DIR, "mcp2cli");
  const target = join(ROOT, "dist", "cli", "main.js");
  if (!existsSync(shim)) symlinkSync(relative(BIN_DIR, target), shim);
  const skillDir = join(MCP2CLI_CONFIG, "skills", "github");
  const registry = join(MCP2CLI_CONFIG, "registry.json");
  const env = {
    ...process.env,
    GITHUB_PERSONAL_ACCESS_TOKEN: TOKEN,
    MCP2CLI_CONFIG_DIR: MCP2CLI_CONFIG,
    MCP2CLI_CACHE_DIR: MCP2CLI_CACHE,
  };
  if (!existsSync(registry) || !existsSync(join(skillDir, "SKILL.md"))) {
    rmSync(MCP2CLI_CONFIG, { recursive: true, force: true });
    const args = ["add", "github", "--command", "docker",
      ...DOCKER_ARGS.flatMap((a) => ["--arg", a]),
      "--no-daemon", "--no-link-skills"]; // runner copies the skill per-workspace; never link globally (would leak into condition A)
    const r = sync("node", [target, ...args], { cwd: MCP2CLI_WORK, env, timeout: 300000 });
    writeFileSync(join(SCHEMA_DIR, "mcp2cli-add-stdout.txt"), redact(r.stdout ?? ""));
    writeFileSync(join(SCHEMA_DIR, "mcp2cli-add-stderr.txt"), redact(r.stderr ?? ""));
    if (r.status !== 0) throw new Error(`mcp2cli add failed (${r.status}): ${redact(r.stderr ?? "")} ${redact(r.stdout ?? "")}`);
  }
  // Manual smoke before any agent run: generated CLI must answer --help.
  const help = sync("node", [target, "github", "--help"], { cwd: MCP2CLI_WORK, env, timeout: 180000 });
  writeFileSync(join(SCHEMA_DIR, "mcp2cli-github-help.txt"), redact(help.stdout ?? "") + redact(help.stderr ?? ""));
  if (help.status !== 0) throw new Error(`mcp2cli github --help smoke failed (${help.status})`);
  const skillMd = join(skillDir, "SKILL.md");
  const refs = dirBytes(join(skillDir, "references"));
  const skillBytes = statSync(skillMd).size;
  return {
    generated_skill_dir: "benchmark/.mcp2cli-config/skills/github (gitignored; regenerated by `node benchmark/run.mjs --setup-only`)",
    skill_md_bytes: skillBytes,
    skill_md_tokens_est: ceilDiv4(skillBytes),
    references_total_bytes: refs.bytes,
    references_file_count: refs.files,
    references_tokens_est: ceilDiv4(refs.bytes),
    total_bytes: skillBytes + refs.bytes,
    total_tokens_est: ceilDiv4(skillBytes + refs.bytes),
  };
}

function opencodeConfig(condition) {
  if (condition === "A") {
    return {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          github: {
            type: "local",
            command: ["docker", ...DOCKER_ARGS],
            codemode: false, // native MCP tool-calling: expose tools directly to the provider
            environment: { GITHUB_PERSONAL_ACCESS_TOKEN: "{env:GITHUB_PERSONAL_ACCESS_TOKEN}" },
          },
        },
      },
    };
  }
  return { $schema: "https://opencode.ai/config.json" }; // condition B: NO mcp server
}

function buildSequence() {
  const onlyTask = opt("--task");
  const onlyCond = opt("--condition");
  const onlyRep = opt("--rep");
  const tasks = onlyTask ? [onlyTask] : Object.keys(TASKS);
  const seq = [];
  for (const task of tasks) {
    const abba = REPS >= 2
      ? [["A", 1], ["B", 1], ["B", 2], ["A", 2]]
      : [["A", 1], ["B", 1]];
    for (const [condition, rep] of abba) {
      if (rep > REPS) continue;
      if (onlyCond && condition !== onlyCond) continue;
      if (onlyRep && Number(onlyRep) !== rep) continue;
      seq.push({ task, condition, rep });
    }
  }
  return seq;
}

function completedKeys() {
  const p = join(RESULTS, "summary.jsonl");
  const keys = new Set();
  if (existsSync(p)) {
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); keys.add(`${r.task}|${r.condition}|${r.rep}`); } catch { /* ignore */ }
    }
  }
  return keys;
}

function parseMetrics(rawText) {
  let tokensIn = 0, tokensOut = 0, tokensReasoning = 0, cacheRead = 0, cacheWrite = 0;
  let sessionID = null;
  const toolIds = new Set();
  let backendToolCalls = 0;
  const seenToolParts = new Set();
  for (const line of rawText.split("\n")) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.sessionID && !sessionID) sessionID = ev.sessionID;
    const part = ev.part ?? {};
    if (ev.type === "step_finish" && part.type === "step-finish" && part.tokens) {
      tokensIn += part.tokens.input ?? 0;
      tokensOut += part.tokens.output ?? 0;
      tokensReasoning += part.tokens.reasoning ?? 0;
      cacheRead += part.tokens.cache?.read ?? 0;
      cacheWrite += part.tokens.cache?.write ?? 0;
    }
    if (part.type === "tool" && part.id) toolIds.add(part.id);
    else if (ev.type === "tool_use" && part.id) toolIds.add(part.id);
    // Backend (GitHub) calls: native github_* MCP tools in A; `mcp2cli github <tool>`
    // invocations inside bash commands (incl. python subprocess lists) in B.
    if (part.type === "tool" && part.id && !seenToolParts.has(part.id)) {
      seenToolParts.add(part.id);
      const toolName = String(part.tool ?? "");
      const input = part.state?.input ?? {};
      const cmdText = typeof input.command === "string" ? input.command : JSON.stringify(input);
      if (toolName.startsWith("github_")) backendToolCalls += 1;
      else if (toolName === "bash" || toolName === "shell") {
        backendToolCalls += [...cmdText.matchAll(/mcp2cli\s+github\s+([a-z_][a-z0-9_]*)/gi)].length;
        backendToolCalls += [...cmdText.matchAll(/["']mcp2cli["']\s*,\s*["']github["']\s*,\s*["'][a-z_][a-z0-9_]*["']/gi)].length;
      }
    }
  }
  return { tokensIn, tokensOut, tokensReasoning, cacheRead, cacheWrite, sessionID, toolCalls: toolIds.size, backendToolCalls };
}

async function runOnce({ task, condition, rep }) {
  const stamp = nowStamp();
  const runId = `${stamp}-${task}-${condition}-r${rep}`;
  const runDir = join(RESULTS, runId);
  const workspace = join(runDir, "workspace");
  const xdg = join(runDir, "xdg-config");
  mkdirSync(join(xdg, "opencode"), { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const config = opencodeConfig(condition);
  writeFileSync(join(xdg, "opencode", "opencode.json"), JSON.stringify(config, null, 2) + "\n");
  writeFileSync(join(runDir, "opencode-config.json"), JSON.stringify(config, null, 2) + "\n"); // placeholder env only, no secrets

  if (condition === "B") {
    const src = join(MCP2CLI_CONFIG, "skills", "github");
    const dest = join(workspace, ".opencode", "skills", "mcp2cli-github");
    cpSync(src, dest, { recursive: true });
  }
  const prompt = TASKS[task] + COMMON_SUFFIX + (condition === "A" ? SUFFIX_A : SUFFIX_B);
  writeFileSync(join(runDir, "prompt.txt"), prompt + "\n");
  writeFileSync(join(runDir, "task.txt"), `${task}\n`);
  writeFileSync(join(runDir, "model.txt"), MODEL + "\n");
  writeFileSync(join(runDir, "condition.txt"),
    condition === "A"
      ? "A: native MCP (opencode mcp.servers.github, codemode:false, docker stdio GitHub MCP server, --read-only)\n"
      : "B: mcp2cli CLI + generated skill (no MCP server in opencode config; skill at workspace/.opencode/skills/mcp2cli-github; mcp2cli on PATH via benchmark/.bin)\n");

  const env = { ...process.env };
  delete env.OPENCODE_CONFIG_CONTENT;
  delete env.OPENCODE_CLI_CONFIG_CONTENT;
  env.XDG_CONFIG_HOME = xdg;
  env.GITHUB_PERSONAL_ACCESS_TOKEN = TOKEN;
  const pathParts = (env.PATH ?? "").split(":").filter((p) => p !== BIN_DIR);
  if (condition === "B") {
    env.PATH = [BIN_DIR, ...pathParts].join(":");
    env.MCP2CLI_CONFIG_DIR = MCP2CLI_CONFIG;
    env.MCP2CLI_CACHE_DIR = MCP2CLI_CACHE;
  } else {
    env.PATH = pathParts.join(":");
    delete env.MCP2CLI_CONFIG_DIR;
    delete env.MCP2CLI_CACHE_DIR;
  }

  const started = Date.now();
  const args = ["run", "--standalone", "--format", "json", "--auto", "--model", MODEL, prompt];
  const { stdout, stderr, code, timedOut } = await new Promise((resolve) => {
    const child = spawn("opencode", args, { cwd: workspace, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", done = false;
    const timer = setTimeout(() => {
      timedOutFlag = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }, TIMEOUT_S * 1000);
    let timedOutFlag = false;
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ stdout: out, stderr: err + String(e), code: -1, timedOut: timedOutFlag }); } });
    child.on("close", (c) => { if (!done) { done = true; clearTimeout(timer); resolve({ stdout: out, stderr: err, code: c ?? -1, timedOut: timedOutFlag }); } });
  });
  const wallS = (Date.now() - started) / 1000;

  const rawClean = redact(stdout);
  const errClean = redact(stderr);
  writeFileSync(join(runDir, "raw-output.jsonl"), rawClean);
  writeFileSync(join(runDir, "stderr.txt"), errClean);

  const parsed = parseMetrics(rawClean);
  const answerSrc = join(workspace, "answer.json");
  const hasAnswer = existsSync(answerSrc);
  if (hasAnswer) writeFileSync(join(runDir, "answer.json"), redact(readFileSync(answerSrc, "utf8")));

  // Grade immediately after the run to minimise live-data drift.
  const gradePath = join(runDir, "grade.json");
  const g = sync("node", [join(BENCH, "grade.mjs"), "--task", task, "--answer", answerSrc, "--out", gradePath], {
    env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: TOKEN },
    timeout: 300000,
  });
  let grade = { pass: false, diff: [`grader exited ${g.status}: ${redact(g.stderr ?? "").slice(0, 500)}`] };
  if (existsSync(gradePath)) { try { grade = JSON.parse(readFileSync(gradePath, "utf8")); } catch { /* keep fallback */ } }
  else writeFileSync(gradePath, JSON.stringify(grade, null, 2) + "\n");

  const rateLimited = /rate.?limit|too many requests|\b429\b/i.test(rawClean + errClean);
  const metrics = {
    run_id: runId,
    task,
    condition,
    rep,
    model: MODEL,
    started_at: new Date(started).toISOString(),
    wall_s: Math.round(wallS * 1000) / 1000,
    tokens_in: parsed.tokensIn,
    tokens_out: parsed.tokensOut,
    tokens_reasoning: parsed.tokensReasoning,
    tokens_cache_read: parsed.cacheRead,
    tokens_cache_write: parsed.cacheWrite,
    token_source: "opencode --format json step_finish events (summed)",
    tool_calls: parsed.toolCalls,
    backend_tool_calls: parsed.backendToolCalls,
    success: Boolean(grade.pass) && !timedOut,
    grade_pass: Boolean(grade.pass),
    timed_out: timedOut,
    exit_code: code,
    session_id: parsed.sessionID,
    has_answer: hasAnswer,
    rate_limited_detected: rateLimited,
  };
  writeFileSync(join(runDir, "metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
  mkdirSync(RESULTS, { recursive: true });
  appendFileSync(join(RESULTS, "summary.jsonl"), JSON.stringify({ ...metrics, grade_diff: grade.diff ?? [] }) + "\n");
  console.log(`[${runId}] pass=${metrics.success} wall=${metrics.wall_s}s tok_in=${metrics.tokens_in} tok_out=${metrics.tokens_out} tools=${metrics.tool_calls} timed_out=${timedOut}${rateLimited ? " RATE_LIMITED?" : ""}`);
  return metrics;
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 100) / 100;
}

function regenerateSummary() {
  const dirs = existsSync(RESULTS) ? readdirSync(RESULTS).filter((d) => existsSync(join(RESULTS, d, "metrics.json"))).sort() : [];
  const allRows = dirs.map((d) => ({ dir: d, ...JSON.parse(readFileSync(join(RESULTS, d, "metrics.json"), "utf8")) }));
  // Dedupe by task|condition|rep keeping the latest run (--force supersedes older dirs).
  const byKey = new Map();
  for (const r of allRows) {
    const k = `${r.task}|${r.condition}|${r.rep}`;
    const prev = byKey.get(k);
    if (!prev || String(r.started_at) > String(prev.started_at) || String(r.run_id) > String(prev.run_id)) byKey.set(k, r);
  }
  const rows = [...byKey.values()].sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  // Rewrite summary.jsonl canonically from the deduped rows (grade diffs re-attached from grade.json).
  const summaryLines = rows.map((r) => {
    let grade_diff = [];
    try { grade_diff = JSON.parse(readFileSync(join(RESULTS, r.dir, "grade.json"), "utf8")).diff ?? []; } catch { /* ignore */ }
    const { dir, ...metrics } = r;
    return JSON.stringify({ ...metrics, grade_diff });
  });
  writeFileSync(join(RESULTS, "summary.jsonl"), summaryLines.length ? summaryLines.join("\n") + "\n" : "");
  const versions = existsSync(join(SCHEMA_DIR, "versions.json")) ? JSON.parse(readFileSync(join(SCHEMA_DIR, "versions.json"), "utf8")) : {};
  const overhead = existsSync(join(SCHEMA_DIR, "schema-overhead.json")) ? JSON.parse(readFileSync(join(SCHEMA_DIR, "schema-overhead.json"), "utf8")) : null;
  const lines = [];
  lines.push("# Benchmark summary — native MCP vs mcp2cli (microsoft/vscode)", "");
  lines.push(`Generated ${new Date().toISOString()} by \`benchmark/run.mjs\`. Raw per-run artifacts in \`benchmark/results/<run-id>/\`; one machine-readable line per run in \`benchmark/results/summary.jsonl\`.`, "");
  lines.push("## Versions pinned", "");
  lines.push(`- mcp2cli SHA: \`${versions.mcp2cli_sha ?? "unknown"}\``);
  lines.push(`- GitHub MCP server: \`${versions.github_mcp_server_image ?? IMAGE}\``);
  lines.push(`- GitHub MCP digest: \`${versions.github_mcp_server_digest ?? "unknown"}\``);
  lines.push(`- OpenCode: ${versions.opencode_version ?? "unknown"} · Node ${versions.node_version ?? "unknown"} · Docker ${versions.docker_version ?? "unknown"}`);
  lines.push(`- Model under test: \`${versions.model ?? MODEL}\``);
  lines.push(`- Platform: ${versions.platform ?? `${process.platform}/${process.arch}`} · Date: ${(versions.recorded_at ?? new Date().toISOString()).slice(0, 10)}`, "");
  if (overhead) {
    const a = overhead.condition_a_tools_list;
    const b = overhead.condition_b_skill;
    lines.push("## Schema overhead", "");
    lines.push(`- Condition A (native MCP tools/list, ${a.tools_count} read-only tools): ${a.tools_list_bytes_compact} bytes compact JSON ≈ ${a.tokens_est_chars_div4} tokens (chars/4). Without embedded icons: ${a.tools_list_bytes_without_icons} bytes ≈ ${a.tokens_est_without_icons} tokens (icons alone: ${a.icons_bytes} bytes). Initialize instructions: ${a.initialize_instructions_bytes} bytes. Captured to \`benchmark/schema/tools-list.json\`.`);
    lines.push(`- Condition B (generated skill): SKILL.md ${b.skill_md_bytes} bytes; per-tool references ${b.references_total_bytes} bytes in ${b.references_file_count} files; total ${b.total_bytes} bytes ≈ ${b.total_tokens_est} tokens (chars/4). The index is the always-loaded part; references are lazy-loaded on demand.`, "");
  }
  lines.push("## Results (median over reps; even-count median = mean of the two middle values)", "");
  lines.push("| Task | Condition | Runs | Success | Median tokens in* | Median tokens out | Median cache-read tokens | Median wall (s) | Median tool calls |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const task of Object.keys(TASKS)) {
    for (const cond of ["A", "B"]) {
      const rs = rows.filter((r) => r.task === task && r.condition === cond).sort((x, y) => x.rep - y.rep);
      if (!rs.length) { lines.push(`| ${task} | ${cond} | 0 | — | — | — | — | — | — |`); continue; }
      const succ = rs.filter((r) => r.success).length;
      lines.push(`| ${task} | ${cond} | ${rs.length} | ${succ}/${rs.length} | ${median(rs.map((r) => r.tokens_in))} | ${median(rs.map((r) => r.tokens_out))} | ${median(rs.map((r) => r.tokens_cache_read ?? 0))} | ${median(rs.map((r) => r.wall_s))} | ${median(rs.map((r) => r.tool_calls))} |`);
    }
  }
  lines.push("");
  lines.push("\\* `tokens_in` sums each step's `tokens.input` from `opencode run --format json` step_finish events. OpenCode reports the cache-read portion of each step's context separately (`tokens_cache_read`, summed in metrics.json/summary.jsonl and shown above); it is NOT included in `tokens_in`. Reasoning tokens are likewise separate (`tokens_reasoning`). Tool calls are OpenCode-level tool invocations (builtin + MCP + bash); `backend_tool_calls` in summary.jsonl additionally estimates GitHub-level calls (native `github_*` tools in A; `mcp2cli github <tool>` textual invocations in B — loop iterations inside agent scripts are counted once per textual invocation, so B script loops undercount).", "");
  lines.push("", "## Per-run detail", "");
  lines.push("| Run | Task | Cond | Rep | Success | Tokens in | Tokens out | Cache-read | Wall (s) | Tool calls | GitHub calls | Timed out | Rate-limited? |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    lines.push(`| ${r.run_id} | ${r.task} | ${r.condition} | ${r.rep} | ${r.success ? "pass" : "fail"} | ${r.tokens_in} | ${r.tokens_out} | ${r.tokens_cache_read ?? 0} | ${r.wall_s} | ${r.tool_calls} | ${r.backend_tool_calls ?? "—"} | ${r.timed_out ? "yes" : "no"} | ${r.rate_limited_detected ? "yes" : "no"} |`);
  }
  lines.push("", "> Caveats: ground truth is GitHub's live data for microsoft/vscode, recomputed at grading time immediately after each run (see benchmark/grade.mjs). Ranking drift between an agent's fetch and grading (new issues, activity reordering `updated`) can flip borderline runs; grade.json records the expected payload used for every run. Some runs hit transient upstream provider 429s (`meta/muse-ember-1.1:free is temporarily rate-limited upstream`) that OpenCode retried automatically — those runs still completed and are flagged in the table; their wall times include retry backoff. Condition B spawns a fresh Docker MCP container per `mcp2cli github` call (one-shot, `--no-daemon`), so its wall time includes repeated container startups that condition A's persistent MCP connection avoids.", "");
  writeFileSync(join(BENCH, "SUMMARY.md"), lines.join("\n"));
}

async function main() {
  TOKEN = resolveToken();
  if (!TOKEN) console.warn("WARNING: no GitHub token found (env or gh); GitHub MCP calls will likely fail.");
  mkdirSync(RESULTS, { recursive: true });
  mkdirSync(SCHEMA_DIR, { recursive: true });
  const versions = captureVersions();
  console.log(`setup: versions ${JSON.stringify(versions)}`);
  console.log("setup: capturing GitHub MCP tools/list (condition A schema)…");
  const aOverhead = await captureToolsList();
  console.log("setup: mcp2cli add github (probe + cache + skill) + --help smoke…");
  const bOverhead = setupMcp2cli();
  const overhead = {
    captured_at: new Date().toISOString(),
    github_mcp_server_image: IMAGE,
    github_mcp_server_digest: versions.github_mcp_server_digest,
    github_mcp_server_args: ["--read-only", "stdio"],
    condition_a_tools_list: aOverhead,
    condition_b_skill: bOverhead,
    notes: "Condition A bytes/tokens measure the raw tools/list result array serialized compactly (chars/4 estimate). Condition B is the generated SKILL.md index plus all per-tool reference files on disk; only the index is loaded up front by a skill-discovering agent, references are lazy.",
  };
  writeFileSync(join(SCHEMA_DIR, "schema-overhead.json"), JSON.stringify(overhead, null, 2) + "\n");
  console.log(`schema overhead: A tools=${aOverhead.tools_count} bytes=${aOverhead.tools_list_bytes_compact} (~${aOverhead.tokens_est_chars_div4} tok) | B skill total=${bOverhead.total_bytes} bytes (~${bOverhead.total_tokens_est} tok)`);
  regenerateSummary();
  if (has("--setup-only")) { console.log("setup-only: done"); return; }

  const seq = buildSequence();
  const done = completedKeys();
  console.log(`matrix: ${seq.length} runs planned (ABBA per task), ${has("--force") ? "force re-run" : "skipping completed"}`);
  for (const item of seq) {
    const key = `${item.task}|${item.condition}|${item.rep}`;
    if (!has("--force") && done.has(key)) { console.log(`skip completed ${key}`); continue; }
    await runOnce(item);
    regenerateSummary();
  }
  regenerateSummary();
  console.log("done. See benchmark/SUMMARY.md");
}

main().catch((e) => { console.error("FATAL", redact(String(e?.stack ?? e))); process.exit(1); });
