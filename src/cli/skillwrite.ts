import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { skillsStoreDir } from "../core/paths.js";
import type { FsContext, ServerDef, ToolDef } from "../core/types.js";
import {
  installServerSkill,
  removeServerSkillLinks,
  skillInstallName,
  type SkillInstallResult,
} from "../skills/install.js";
import { renderSkill } from "../skills/skill.js";

/**
 * Write (or refresh) the generated skill for a server:
 * - `<configDir>/skills/<id>/SKILL.md` plus one reference file per tool
 *   (canonical store — the source of truth)
 * - a copy at `<cwd>/.agents/skills/mcp2cli-<id>/` for project pickup
 * - links into detected user-level harness skill dirs
 *   (`~/.agents/skills`, OpenCode/Claude/Cursor/Codex — see
 *   `src/skills/install.ts`), unless `linkSkills: false`
 *
 * Pure function of (server, tools) content — re-rendering an unchanged
 * schema is byte-identical, so refreshes are cheap and deterministic.
 */

export interface WrittenSkill extends SkillInstallResult {
  storeDir: string;
  agentsDir: string;
}

export interface WriteSkillOptions {
  /** Link into harness skill dirs after writing. Default true. */
  linkSkills?: boolean;
}

const NO_LINKS: SkillInstallResult = { linked: [], skipped: [] };

export function writeSkillFiles(
  ctx: FsContext,
  server: ServerDef,
  tools: ToolDef[],
  opts: WriteSkillOptions = {},
): WrittenSkill {
  const rendered = renderSkill(server, tools);
  const storeDir = join(skillsStoreDir(ctx), server.id);
  // Wipe first: the canonical store is fully generated, so stale reference
  // files for removed/renamed tools must not linger across rewrites.
  rmSync(storeDir, { recursive: true, force: true });
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(join(storeDir, "SKILL.md"), rendered.index, "utf8");
  for (const [relativePath, content] of rendered.references) {
    const target = join(storeDir, relativePath);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  const agentsDir = join(ctx.cwd, ".agents", "skills", skillInstallName(server.id));
  mkdirSync(join(agentsDir, ".."), { recursive: true });
  rmSync(agentsDir, { recursive: true, force: true });
  cpSync(storeDir, agentsDir, { recursive: true });
  const install =
    opts.linkSkills === false ? NO_LINKS : installServerSkill(ctx, server.id);
  return { storeDir, agentsDir, ...install };
}

/**
 * Remove the skill store dir, the `<cwd>` agent copy (current and legacy
 * plain-id names), and any harness skill links mcp2cli installed.
 * Returns the harness link destinations that were removed.
 */
export function removeSkillFiles(ctx: FsContext, serverId: string): string[] {
  const unlinked = removeServerSkillLinks(ctx, serverId);
  rmSync(join(skillsStoreDir(ctx), serverId), { recursive: true, force: true });
  rmSync(join(ctx.cwd, ".agents", "skills", skillInstallName(serverId)), {
    recursive: true,
    force: true,
  });
  // Legacy project-copy location (pre-linking builds used the plain id).
  // That plain-id dir could also be a user's own skill, so only delete it
  // when it carries the mcp2cli-managed marker file.
  const legacyDir = join(ctx.cwd, ".agents", "skills", serverId);
  if (existsSync(join(legacyDir, ".mcp2cli-managed"))) {
    rmSync(legacyDir, { recursive: true, force: true });
  }
  return unlinked;
}
