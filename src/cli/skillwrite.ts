import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { skillsStoreDir } from "../core/paths.js";
import type { FsContext, ServerDef, ToolDef } from "../core/types.js";
import { renderSkill } from "../skills/skill.js";

/**
 * Write (or refresh) the generated skill for a server:
 * - `<configDir>/skills/<id>/SKILL.md` plus one reference file per tool
 * - a copy at `<cwd>/.agents/skills/<id>/` for agent pickup
 *
 * Pure function of (server, tools) content — re-rendering an unchanged
 * schema is byte-identical, so refreshes are cheap and deterministic.
 */

export interface WrittenSkill {
  storeDir: string;
  agentsDir: string;
}

export function writeSkillFiles(
  ctx: FsContext,
  server: ServerDef,
  tools: ToolDef[],
): WrittenSkill {
  const rendered = renderSkill(server, tools);
  const storeDir = join(skillsStoreDir(ctx), server.id);
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(join(storeDir, "SKILL.md"), rendered.index, "utf8");
  for (const [relativePath, content] of rendered.references) {
    const target = join(storeDir, relativePath);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  const agentsDir = join(ctx.cwd, ".agents", "skills", server.id);
  mkdirSync(join(agentsDir, ".."), { recursive: true });
  rmSync(agentsDir, { recursive: true, force: true });
  cpSync(storeDir, agentsDir, { recursive: true });
  return { storeDir, agentsDir };
}

/** Remove both the skill store dir and the `<cwd>` agent copy. */
export function removeSkillFiles(ctx: FsContext, serverId: string): void {
  rmSync(join(skillsStoreDir(ctx), serverId), { recursive: true, force: true });
  rmSync(join(ctx.cwd, ".agents", "skills", serverId), {
    recursive: true,
    force: true,
  });
}
