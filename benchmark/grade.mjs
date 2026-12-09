#!/usr/bin/env node
/**
 * Grader for the github-vscode benchmark.
 *
 * Recomputes ground truth LIVE from the GitHub REST API at grading time
 * (no hardcoded answers) with the same semantics the agents were asked for:
 *
 *   T1  10 most recently CREATED open issues in microsoft/vscode.
 *       REST: GET /repos/microsoft/vscode/issues?state=open&sort=created
 *       &direction=desc -- PRs filtered out (the REST issues endpoint
 *       includes PRs; the GitHub MCP `list_issues` tool, GraphQL-backed
 *       in github-mcp-server v2.x, returns issues only). Paginate until
 *       10 issues are collected. Compare exact ordered numbers + titles.
 *
 *   T2  Most recently UPDATED open PR whose title contains "test"
 *       (case-insensitive substring).
 *       REST: GET /repos/microsoft/vscode/pulls?state=open&sort=updated
 *       &direction=desc, paginated; first match wins. Detail fields
 *       (author, changed_files, additions, deletions) from
 *       GET /repos/microsoft/vscode/pulls/{n}.
 *
 *   T3  Label counts over the 300 most recently UPDATED open issues.
 *       REST issues endpoint as above (sort=updated), PRs filtered,
 *       paginate until 300 issues are collected (3 pages of 100 issues
 *       via the MCP tool). Top 5 labels by count, ties alphabetical.
 *
 * Token: GITHUB_PERSONAL_ACCESS_TOKEN or GITHUB_TOKEN env, else
 * `gh auth token` if available. Never printed.
 *
 * Usage:
 *   node benchmark/grade.mjs --task T1 --answer <path/to/answer.json> [--out grade.json]
 * Exit code: 0 = pass, 1 = fail, 2 = error (missing answer / API error).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const task = arg("--task");
const answerPath = arg("--answer");
const outPath = arg("--out");
if (!["T1", "T2", "T3"].includes(task) || !answerPath) {
  console.error("usage: node grade.mjs --task T1|T2|T3 --answer <path> [--out <path>]");
  process.exit(2);
}

function resolveToken() {
  if (process.env.GITHUB_PERSONAL_ACCESS_TOKEN) return process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const t = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
    if (t) return t;
  } catch { /* unauthenticated fallback */ }
  return "";
}

const token = resolveToken();
async function gh(path) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "mcp2cli-bench-grader",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path}: ${await res.text().then((s) => s.slice(0, 300))}`);
  return res.json();
}

/** Collect N open issues (PRs filtered) in created/updated desc order. */
async function collectIssues(sort, n) {
  const out = [];
  for (let page = 1; page <= 10 && out.length < n; page++) {
    const items = await gh(
      `/repos/microsoft/vscode/issues?state=open&sort=${sort}&direction=desc&per_page=100&page=${page}`,
    );
    for (const it of items) {
      if (it.pull_request) continue; // issues endpoint includes PRs
      out.push(it);
      if (out.length >= n) break;
    }
    if (items.length === 0) break;
  }
  return out;
}

async function expectedT1() {
  const issues = await collectIssues("created", 10);
  return { issues: issues.map((i) => ({ number: i.number, title: i.title })) };
}

async function expectedT2() {
  for (let page = 1; page <= 20; page++) {
    const prs = await gh(
      `/repos/microsoft/vscode/pulls?state=open&sort=updated&direction=desc&per_page=100&page=${page}`,
    );
    const hit = prs.find((p) => p.title.toLowerCase().includes("test"));
    if (hit) {
      const d = await gh(`/repos/microsoft/vscode/pulls/${hit.number}`);
      return {
        pr: d.number,
        title: d.title,
        author: d.user?.login ?? null,
        changed_files: d.changed_files,
        additions: d.additions,
        deletions: d.deletions,
      };
    }
    if (prs.length === 0) break;
  }
  throw new Error("no open PR with 'test' in title found in first 2000 updated PRs");
}

async function expectedT3() {
  const issues = await collectIssues("updated", 300);
  const counts = new Map();
  for (const issue of issues) {
    for (const label of issue.labels ?? []) {
      const name = typeof label === "string" ? label : label.name;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 5)
    .map(([label, count]) => [label, count]);
  return { total: issues.length, top_labels: top };
}

function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

function grade(task, expected, actual) {
  const diff = [];
  let pass = true;
  if (task === "T1") {
    const expNums = expected.issues.map((i) => i.number);
    const actNums = Array.isArray(actual?.issues) ? actual.issues.map((i) => i.number) : null;
    if (!eq(expNums, actNums)) { pass = false; diff.push(`issue numbers differ: expected ${JSON.stringify(expNums)} actual ${JSON.stringify(actNums)}`); }
    if (Array.isArray(actual?.issues)) {
      expected.issues.forEach((e, idx) => {
        const a = actual.issues[idx];
        if (a && typeof a.title === "string" && a.title.trim() !== e.title.trim()) {
          pass = false;
          diff.push(`title[${idx}] (#${e.number}) differs: expected ${JSON.stringify(e.title)} actual ${JSON.stringify(a.title)}`);
        } else if (!a || typeof a.title !== "string") {
          pass = false; diff.push(`title[${idx}] missing/not a string`);
        }
      });
    }
  } else if (task === "T2") {
    for (const k of ["pr", "title", "author", "changed_files", "additions", "deletions"]) {
      if (actual?.[k] !== expected[k]) {
        pass = false;
        diff.push(`${k} differs: expected ${JSON.stringify(expected[k])} actual ${JSON.stringify(actual?.[k] ?? null)}`);
      }
    }
  } else if (task === "T3") {
    if (actual?.total !== expected.total) {
      pass = false; diff.push(`total differs: expected ${expected.total} actual ${JSON.stringify(actual?.total ?? null)}`);
    }
    const canon = (pairs) => (Array.isArray(pairs) ? pairs.map((p) => [String(p?.[0]), Number(p?.[1])]) : null);
    const expC = canon(expected.top_labels);
    const actRaw = canon(actual?.top_labels);
    const actC = actRaw ? [...actRaw].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) : null;
    if (!eq(expC, actC)) {
      pass = false;
      diff.push(`top_labels differ: expected ${JSON.stringify(expC)} actual ${JSON.stringify(actRaw)}`);
    } else if (!eq(expC, actRaw)) {
      // Ordering tolerance: only when canonical (count desc, label asc) forms match,
      // i.e. the raw order differed solely among equal counts.
      diff.push("top_labels ordering tolerated: raw order differed only among equal-count labels (canonical order matches)");
    }
  }
  return { pass, diff };
}

async function main() {
  let actual = null;
  let answerError = null;
  try {
    actual = JSON.parse(readFileSync(answerPath, "utf8"));
  } catch (e) {
    answerError = `cannot read/parse answer.json: ${e.message}`;
  }
  let expected = null;
  let apiError = null;
  try {
    expected = task === "T1" ? await expectedT1() : task === "T2" ? await expectedT2() : await expectedT3();
  } catch (e) {
    apiError = e.message;
  }
  let result;
  let exit = 0;
  if (answerError) {
    result = { task, pass: false, graded_at: new Date().toISOString(), expected, actual: null, diff: [answerError] };
    exit = 2;
  } else if (apiError) {
    result = { task, pass: false, graded_at: new Date().toISOString(), expected: null, actual, diff: [`ground-truth fetch failed: ${apiError}`] };
    exit = 2;
  } else {
    const { pass, diff } = grade(task, expected, actual);
    result = { task, pass, graded_at: new Date().toISOString(), expected, actual, diff };
    exit = pass ? 0 : 1;
  }
  const text = JSON.stringify(result, null, 2);
  if (outPath) writeFileSync(outPath, text + "\n", "utf8");
  console.log(text);
  process.exit(exit);
}

main();
