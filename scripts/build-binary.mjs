#!/usr/bin/env node
// Build the standalone mcp2cli binary with Bun --compile.
//
// Usage:
//   node scripts/build-binary.mjs [--target <bun-target>] [--outfile <path>] [--version <v>]
//
// Defaults: host target, dist-bin/mcp2cli-<os>-<arch>[.exe] under the repo
// root, and the version from package.json. The version is embedded via
// --define so the binary (which has no package.json at runtime) still
// reports the right --version. Requires Bun on PATH.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inlineValue;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 2) {
      inlineValue = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (arg === "--target" || arg === "--outfile" || arg === "--version") {
      const key = arg.slice(2);
      const value = inlineValue ?? argv[++i];
      if (value === undefined || value === "") {
        console.error(`error: ${arg} requires a value`);
        process.exit(2);
      }
      opts[key] = value;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/build-binary.mjs [--target <bun-target>] [--outfile <path>] [--version <v>]",
      );
      process.exit(0);
    } else {
      console.error(`error: unknown argument "${arg}"`);
      console.error(
        "Usage: node scripts/build-binary.mjs [--target <bun-target>] [--outfile <path>] [--version <v>]",
      );
      process.exit(2);
    }
  }
  return opts;
}

function defaultTarget() {
  switch (process.platform) {
    case "darwin":
      return process.arch === "arm64" ? "bun-darwin-arm64" : "bun-darwin-x64";
    case "linux":
      return process.arch === "arm64" ? "bun-linux-arm64" : "bun-linux-x64";
    case "win32":
      return "bun-windows-x64";
    default:
      console.error(
        `error: unsupported host platform "${process.platform}" (${process.arch}); pass --target explicitly`,
      );
      process.exit(1);
  }
}

/** `bun-<os>-<arch>...` -> `mcp2cli-<os>-<arch>[.exe]` (windows gets .exe). */
function defaultOutfile(target) {
  const parts = target.split("-");
  const os = parts[1] ?? process.platform;
  const arch = parts[2] ?? process.arch;
  const exe = os === "windows" || process.platform === "win32" ? ".exe" : "";
  return join(repoRoot, "dist-bin", `mcp2cli-${os}-${arch}${exe}`);
}

function defaultVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version !== "") return pkg.version;
  } catch {
    // Fall through to the error below.
  }
  console.error("error: could not read version from package.json; pass --version <v>");
  process.exit(1);
}

const opts = parseArgs(process.argv.slice(2));
const target = opts.target ?? defaultTarget();
const version = opts.version ?? defaultVersion();
const outfile = opts.outfile
  ? resolve(repoRoot, opts.outfile)
  : defaultOutfile(target);

mkdirSync(dirname(outfile), { recursive: true });

const define = `process.env.MCP2CLI_EMBEDDED_VERSION="${version.replace(/"/g, "")}"`;
const result = spawnSync(
  "bun",
  [
    "build",
    "src/cli/main.ts",
    "--compile",
    `--target=${target}`,
    `--outfile=${outfile}`,
    "--define",
    define,
  ],
  { cwd: repoRoot, stdio: "inherit" },
);

if (result.error) {
  if (result.error.code === "ENOENT") {
    console.error(
      "error: bun not found on PATH. Install Bun (https://bun.sh) or use npm (`npm install -g @yashwanth-1412/mcp2cli`) instead.",
    );
  } else {
    console.error(`error: failed to run bun: ${result.error.message}`);
  }
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

let size;
try {
  size = statSync(outfile).size;
} catch (err) {
  console.error(`error: bun reported success but ${outfile} was not produced: ${err.message}`);
  process.exit(1);
}
console.log(`${outfile} (${size} bytes)`);
