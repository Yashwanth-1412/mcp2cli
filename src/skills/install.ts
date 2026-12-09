import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, posix, win32 } from "node:path";
import { skillsStoreDir } from "../core/paths.js";
import type { FsContext } from "../core/types.js";

/**
 * Auto-install generated skills into the user-level skill discovery
 * directories of the harnesses present on this machine.
 *
 * The canonical generated skill lives in the mcp2cli store
 * (`<configDir>/skills/<serverId>/`); harness skill dirs get a symlink to
 * it (named `mcp2cli-<serverId>`, matching the SKILL.md frontmatter name),
 * falling back to a managed copy where symlinks are unavailable (Windows
 * without privilege/developer mode). Copies carry a `.mcp2cli-managed`
 * marker file so refresh/removal can tell our copies apart from a user's
 * own same-named skill directory, which is never overwritten or deleted.
 *
 * Targets:
 * - `~/.agents/skills` — always (the cross-harness Agent Skills location;
 *   created if missing)
 * - `<opencode config>/skills` — only when an OpenCode config dir exists
 * - `~/.claude/skills`, `~/.cursor/skills`, `~/.codex/skills` — only when
 *   the corresponding harness home dir exists
 */

const MANAGED_MARKER = ".mcp2cli-managed";

function joinFor(ctx: FsContext, ...parts: string[]): string {
  return (ctx.platform === "win32" ? win32 : posix).join(...parts);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Directory name used for installed skills (matches SKILL.md `name:`). */
export function skillInstallName(serverId: string): string {
  return `mcp2cli-${serverId}`;
}

export interface SkillLinkTarget {
  label: string;
  root: string;
}

export function skillLinkTargets(ctx: FsContext): SkillLinkTarget[] {
  const targets: SkillLinkTarget[] = [
    { label: ".agents/skills", root: joinFor(ctx, ctx.home, ".agents", "skills") },
  ];

  const opencodeBase =
    ctx.platform === "win32"
      ? joinFor(
          ctx,
          ctx.env.APPDATA ?? joinFor(ctx, ctx.home, "AppData", "Roaming"),
          "opencode",
        )
      : joinFor(ctx, ctx.env.XDG_CONFIG_HOME ?? joinFor(ctx, ctx.home, ".config"), "opencode");
  if (isDirectory(opencodeBase)) {
    targets.push({ label: "opencode/skills", root: joinFor(ctx, opencodeBase, "skills") });
  }
  if (isDirectory(joinFor(ctx, ctx.home, ".claude"))) {
    targets.push({
      label: "claude/skills",
      root: joinFor(ctx, ctx.home, ".claude", "skills"),
    });
  }
  if (isDirectory(joinFor(ctx, ctx.home, ".cursor"))) {
    targets.push({
      label: "cursor/skills",
      root: joinFor(ctx, ctx.home, ".cursor", "skills"),
    });
  }
  if (isDirectory(joinFor(ctx, ctx.home, ".codex"))) {
    targets.push({
      label: "codex/skills",
      root: joinFor(ctx, ctx.home, ".codex", "skills"),
    });
  }
  return targets;
}

export interface SkillInstallResult {
  /** Destination dirs now linked (or refreshed) to the canonical skill. */
  linked: string[];
  /** Destinations skipped, with the reason (foreign dir, no skill, ...). */
  skipped: { root: string; reason: string }[];
}

function canonicalSkillDir(ctx: FsContext, serverId: string): string {
  return joinFor(ctx, skillsStoreDir(ctx), serverId);
}

function isOurCopy(dest: string): boolean {
  try {
    return existsSync(join(dest, MANAGED_MARKER));
  } catch {
    return false;
  }
}

function symlinkPointsAt(ctx: FsContext, dest: string, canonical: string): boolean {
  try {
    const link = readlinkSync(dest);
    const pathImpl = ctx.platform === "win32" ? win32 : posix;
    const resolved = pathImpl.isAbsolute(link) ? link : pathImpl.join(pathImpl.dirname(dest), link);
    return pathImpl.resolve(resolved) === pathImpl.resolve(canonical);
  } catch {
    return false;
  }
}

function copyManagedSkill(canonical: string, dest: string): void {
  cpSync(canonical, dest, { recursive: true });
  writeFileSync(join(dest, MANAGED_MARKER), `${canonical}\n`, "utf8");
}

/** Link (or refresh) `mcp2cli-<serverId>` into every detected skill root. */
export function installServerSkill(ctx: FsContext, serverId: string): SkillInstallResult {
  const canonical = canonicalSkillDir(ctx, serverId);
  const targets = skillLinkTargets(ctx);
  const result: SkillInstallResult = { linked: [], skipped: [] };

  if (!existsSync(joinFor(ctx, canonical, "SKILL.md"))) {
    for (const target of targets) {
      result.skipped.push({ root: target.root, reason: "skill not generated yet" });
    }
    return result;
  }

  const name = skillInstallName(serverId);
  for (const target of targets) {
    const dest = joinFor(ctx, target.root, name);
    mkdirSync(target.root, { recursive: true });

    let existing: ReturnType<typeof lstatSync> | undefined;
    try {
      existing = lstatSync(dest);
    } catch {
      existing = undefined;
    }

    if (existing?.isSymbolicLink()) {
      if (symlinkPointsAt(ctx, dest, canonical)) {
        result.linked.push(dest);
      } else {
        result.skipped.push({ root: target.root, reason: "foreign symlink with same name" });
      }
      continue;
    }
    if (existing) {
      if (existing.isDirectory() && isOurCopy(dest)) {
        rmSync(dest, { recursive: true, force: true });
        copyManagedSkill(canonical, dest);
        result.linked.push(dest);
      } else {
        result.skipped.push({
          root: target.root,
          reason: "destination exists and is not managed by mcp2cli",
        });
      }
      continue;
    }

    try {
      symlinkSync(canonical, dest, ctx.platform === "win32" ? "junction" : undefined);
      result.linked.push(dest);
    } catch {
      try {
        copyManagedSkill(canonical, dest);
        result.linked.push(dest);
      } catch (err) {
        result.skipped.push({
          root: target.root,
          reason: err instanceof Error ? err.message.split("\n")[0]! : "install failed",
        });
      }
    }
  }
  return result;
}

/**
 * Remove only the links/copies mcp2cli itself installed for this server.
 * Returns the destination dirs removed. Foreign dirs are left untouched.
 */
export function removeServerSkillLinks(ctx: FsContext, serverId: string): string[] {
  const canonical = canonicalSkillDir(ctx, serverId);
  const storeDir = skillsStoreDir(ctx);
  const name = skillInstallName(serverId);
  const removed: string[] = [];

  for (const target of skillLinkTargets(ctx)) {
    const dest = joinFor(ctx, target.root, name);
    let existing: ReturnType<typeof lstatSync> | undefined;
    try {
      existing = lstatSync(dest);
    } catch {
      continue;
    }
    if (existing.isSymbolicLink()) {
      // Only unlink symlinks that point into our canonical store.
      let pointsIntoStore = symlinkPointsAt(ctx, dest, canonical);
      if (!pointsIntoStore) {
        try {
          const link = readlinkSync(dest);
          const pathImpl = ctx.platform === "win32" ? win32 : posix;
          const resolved = pathImpl.isAbsolute(link)
            ? link
            : pathImpl.join(pathImpl.dirname(dest), link);
          pointsIntoStore = pathImpl.resolve(resolved).startsWith(pathImpl.resolve(storeDir));
        } catch {
          pointsIntoStore = false;
        }
      }
      if (pointsIntoStore) {
        unlinkSync(dest);
        removed.push(dest);
      }
    } else if (existing.isDirectory() && isOurCopy(dest)) {
      rmSync(dest, { recursive: true, force: true });
      removed.push(dest);
    }
  }
  return removed;
}

export type SkillLinkStatus = "linked" | "missing" | "foreign";

export interface SkillLinkState {
  label: string;
  root: string;
  dest: string;
  status: SkillLinkStatus;
}

/** Report link state per detected skill root (no filesystem mutation). */
export function skillLinkStatus(ctx: FsContext, serverId: string): SkillLinkState[] {
  const canonical = canonicalSkillDir(ctx, serverId);
  const name = skillInstallName(serverId);
  return skillLinkTargets(ctx).map((target) => {
    const dest = joinFor(ctx, target.root, name);
    let status: SkillLinkStatus = "missing";
    try {
      const existing = lstatSync(dest);
      if (existing.isSymbolicLink()) {
        status = symlinkPointsAt(ctx, dest, canonical) ? "linked" : "foreign";
      } else if (existing.isDirectory() && isOurCopy(dest)) {
        status = "linked";
      } else {
        status = "foreign";
      }
    } catch {
      status = "missing";
    }
    return { label: target.label, root: target.root, dest, status };
  });
}

/** Read a managed-copy marker (used by tests/diagnostics). */
export function readManagedMarker(dest: string): string | undefined {
  try {
    return readFileSync(join(dest, MANAGED_MARKER), "utf8").trim();
  } catch {
    return undefined;
  }
}
