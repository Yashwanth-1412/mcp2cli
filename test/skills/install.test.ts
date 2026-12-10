import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { skillsStoreDir } from "../../src/core/paths.js";
import {
  installServerSkill,
  removeServerSkillLinks,
  skillLinkStatus,
  skillLinkTargets,
} from "../../src/skills/install.js";
import type { FsContext } from "../../src/core/types.js";

function makeCtx(): { ctx: FsContext; tmp: string } {
  const tmp = mkdtempSync(join(tmpdir(), "mcp2cli-install-test-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  const ctx: FsContext = {
    home,
    cwd: join(tmp, "work"),
    platform: process.platform,
    env: { MCP2CLI_CONFIG_DIR: join(tmp, "cfg") },
  };
  mkdirSync(ctx.cwd, { recursive: true });
  return { ctx, tmp };
}

/** OpenCode config base the product scans (APPDATA on win32, ~/.config elsewhere). */
function opencodeBaseDir(ctx: FsContext): string {
  return ctx.platform === "win32"
    ? join(ctx.home, "AppData", "Roaming", "opencode")
    : join(ctx.home, ".config", "opencode");
}

function seedCanonical(ctx: FsContext, id = "fixture"): string {
  const dir = join(skillsStoreDir(ctx), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: mcp2cli-${id}\n---\nbody-for-${id}\n`, "utf8");
  return dir;
}

describe("skillLinkTargets", () => {
  it("always includes ~/.agents/skills and detected harness dirs only", () => {
    const { ctx } = makeCtx();
    expect(skillLinkTargets(ctx).map((t) => t.label)).toEqual([".agents/skills"]);

    mkdirSync(opencodeBaseDir(ctx), { recursive: true });
    mkdirSync(join(ctx.home, ".claude"), { recursive: true });
    const labels = skillLinkTargets(ctx).map((t) => t.label);
    expect(labels).toContain("opencode/skills");
    expect(labels).toContain("claude/skills");
    expect(labels).not.toContain("cursor/skills");
    expect(labels).not.toContain("codex/skills");
  });
});

describe("installServerSkill", () => {
  it("links the canonical skill into ~/.agents/skills and is idempotent", () => {
    const { ctx } = makeCtx();
    seedCanonical(ctx);
    const dest = join(ctx.home, ".agents", "skills", "mcp2cli-fixture");

    const first = installServerSkill(ctx, "fixture");
    expect(first.linked).toContain(dest);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("body-for-fixture");

    const second = installServerSkill(ctx, "fixture");
    expect(second.linked).toContain(dest);
    expect(skillLinkStatus(ctx, "fixture").find((s) => s.label === ".agents/skills")?.status).toBe(
      "linked",
    );
  });

  it("never overwrites a foreign skill dir with the same name", () => {
    const { ctx } = makeCtx();
    seedCanonical(ctx);
    const dest = join(ctx.home, ".agents", "skills", "mcp2cli-fixture");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "mine\n", "utf8");

    const result = installServerSkill(ctx, "fixture");
    expect(result.linked).not.toContain(dest);
    expect(result.skipped.some((s) => s.reason.includes("not managed"))).toBe(true);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("mine\n");
    expect(skillLinkStatus(ctx, "fixture").find((s) => s.label === ".agents/skills")?.status).toBe(
      "foreign",
    );

    // Removal must also leave the foreign dir alone.
    expect(removeServerSkillLinks(ctx, "fixture")).toEqual([]);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("mine\n");
  });

  it("removes only its own links, leaving the canonical skill in place", () => {
    const { ctx } = makeCtx();
    const canonical = seedCanonical(ctx);
    mkdirSync(opencodeBaseDir(ctx), { recursive: true });
    installServerSkill(ctx, "fixture");

    const destAgents = join(ctx.home, ".agents", "skills", "mcp2cli-fixture");
    const destOpencode = join(opencodeBaseDir(ctx), "skills", "mcp2cli-fixture");
    expect(existsSync(join(destAgents, "SKILL.md"))).toBe(true);
    expect(existsSync(join(destOpencode, "SKILL.md"))).toBe(true);

    const removed = removeServerSkillLinks(ctx, "fixture");
    expect(removed).toContain(destAgents);
    expect(removed).toContain(destOpencode);
    expect(existsSync(join(destAgents, "SKILL.md"))).toBe(false);
    expect(existsSync(join(destOpencode, "SKILL.md"))).toBe(false);
    expect(existsSync(join(canonical, "SKILL.md"))).toBe(true);
  });

  it("reports missing status before install", () => {
    const { ctx } = makeCtx();
    seedCanonical(ctx);
    expect(skillLinkStatus(ctx, "fixture")[0]?.status).toBe("missing");
  });
});
