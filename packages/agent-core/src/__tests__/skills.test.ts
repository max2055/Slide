import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { SkillsLoader } from "../skills.js";

function writeSkill(dir: string, name: string, fm: Record<string, unknown>, body: string): void {
  const skillDir = path.join(dir, ".agents", "skills", name);
  fs.mkdirSync(skillDir, { recursive: true });
  const yaml = Object.entries(fm).map(([k, v]) =>
    Array.isArray(v) ? `${k}:\n${v.map(i => `  - ${i}`).join("\n")}`
      : typeof v === "object" && v !== null ? `${k}:\n${Object.entries(v as Record<string, unknown>).map(([sk, sv]) => `  ${sk}: ${JSON.stringify(sv)}`).join("\n")}`
        : `${k}: ${v}`,
  ).join("\n");
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\n${yaml}\n---\n\n${body}`, "utf-8");
}

describe("SkillsLoader", () => {
  let tempDir: string;
  beforeEach(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-test-")); });
  afterEach(() => { fs.rmSync(tempDir, { recursive: true, force: true }); });

  it("discovers, loads, summarizes, filters unavailable bins, and builds context for skills", () => {
    expect(new SkillsLoader(tempDir).listSkills()).toEqual([]);

    writeSkill(tempDir, "always-skill", { name: "always-skill", description: "Always loaded skill", always: true }, "Always skill body.");
    writeSkill(tempDir, "normal-skill", { name: "normal-skill", description: "Normal skill" }, "Normal skill body.");
    const loader = new SkillsLoader(tempDir);
    expect(loader.listSkills().map(s => s.name).sort()).toEqual(["always-skill", "normal-skill"]);
    const loaded = loader.loadSkill("normal-skill")!;
    expect([loaded.includes("---"), loaded.includes("Normal skill body")]).toEqual([false, true]);
    expect(loader.buildSkillsSummary()).toMatch(/normal-skill.*Normal skill|Normal skill.*normal-skill/s);
    expect(loader.getAlwaysSkills()).toEqual(["always-skill"]);
    expect(loader.getSkillMetadata("always-skill")).toMatchObject({ name: "always-skill", description: "Always loaded skill", always: true });

    const ctx = loader.loadSkillsForContext(["always-skill", "normal-skill"]);
    for (const s of ["Skill: always-skill", "Always skill body.", "Skill: normal-skill", "Normal skill body."]) expect(ctx).toContain(s);

    writeSkill(tempDir, "needs-bogus-bin", { name: "needs-bogus-bin", description: "Missing bin", requires: { bins: ["__this_tool_does_not_exist__"] } }, "Body");
    const loader2 = new SkillsLoader(tempDir);
    expect([loader2.listSkills(false).length, loader2.listSkills(true).length]).toEqual([3, 2]);
  });
});
