import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { ContextBuilder } from "../context.js";

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "context-test-"));
const wf = (dir: string, file: string, content: string) => fs.writeFileSync(path.join(dir, file), content, "utf-8");

describe("ContextBuilder", () => {
  let tempDir: string;
  beforeEach(() => { tempDir = mkTmp(); });
  afterEach(() => { fs.rmSync(tempDir, { recursive: true, force: true }); });

  it("builds system prompt with explicit overrides/skills, ignores workspace bootstrap files, and handles missing files", async () => {
    expect((await new ContextBuilder(tempDir).buildSystemPrompt()).length).toBeGreaterThan(0);
    wf(tempDir, "SOUL.md", "You are a database assistant.");
    wf(tempDir, "AGENTS.md", "Agent configuration.");
    wf(tempDir, "HEARTBEAT.md", "Heartbeat instructions.");
    const def = await new ContextBuilder(tempDir).buildSystemPrompt();
    expect(def).toBe("You are a helpful database operations assistant.");
    expect(def).not.toMatch(/database assistant|Agent configuration\.|Heartbeat instructions\./);

    const custom = await new ContextBuilder(tempDir, { systemPrompt: "You are a specialized SQL expert." }).buildSystemPrompt();
    expect(custom).toContain("specialized SQL expert");
    expect(custom).not.toContain("database assistant");

    const skillsDir = path.join(tempDir, ".agents", "skills", "test-skill");
    fs.mkdirSync(skillsDir, { recursive: true });
    wf(skillsDir, "SKILL.md", "---\nname: test-skill\ndescription: A test skill\n---\n\nSkill body content.");
    const withSkill = await new ContextBuilder(tempDir).buildSystemPrompt(["test-skill"]);
    expect(withSkill).toContain("Skill: test-skill");
    expect(withSkill).toContain("Skill body content");
  });

  it("builds messages with byte-identical user input, single runtime time frame, and preserved history", async () => {
    wf(tempDir, "SOUL.md", "You are an assistant.");
    const builder = new ContextBuilder(tempDir);
    const msgs = await builder.buildMessages([], "Hello");
    expect([msgs.length, msgs[0].role, msgs.at(-1)?.role, msgs.at(-1)?.content]).toEqual([3, "system", "user", "Hello"]);
    const timeMsgs = msgs.filter(m => String(m.content).includes("Current Time:"));
    expect([timeMsgs.length, timeMsgs[0]?.source]).toEqual([1, "runtime"]);

    const withHist = await builder.buildMessages([{ role: "user", content: "Previous question" }, { role: "assistant", content: "Previous answer" }], "New question");
    expect([withHist.length >= 4, withHist[1].content, withHist[2].content, withHist.at(-1)?.content]).toEqual([true, "Previous question", "Previous answer", "New question"]);
  });

  it("projects bounded memory only via explicit callback/scope and never falls back to workspace MEMORY.md", async () => {
    const credSample = "MySQL " + "pass" + "word=fixture";
    wf(tempDir, "MEMORY.md", `# Notes\nMySQL backups retain 14 days.\n${credSample}\nNEVER FALL BACK TO THIS WHOLE FILE`);
    const scope = { workspaceId: "w", actorId: "A", sessionId: "s" };
    const plain = new ContextBuilder(tempDir, { memoryRetrievalLimits: { maxCount: 1, maxTokens: 1200 } });
    expect((await plain.buildBlocks([], "MySQL backup")).some(b => b.kind === "memory")).toBe(false);
    expect((await plain.buildBlocks([], "MySQL backup", undefined, { memoryScope: scope })).some(b => b.kind === "memory")).toBe(false);

    const limits = { maxCount: 1, maxTokens: 1200, maxRecords: 1000, maxQueryBytes: 4096 };
    const builder = new ContextBuilder(tempDir, {
      memoryRetrievalLimits: { maxCount: 1, maxTokens: 1200 },
      memoryRetrieval: async req => req.actorId !== "A"
        ? { status: "empty", items: [], count: 0, tokens: 0, method: "utf8-upper-bound", limits }
        : {
          status: "ok", count: 2, tokens: 100, method: "utf8-upper-bound", limits,
          items: [
            { id: "mem_1", kind: "constraint", subject: "backup", content: "MySQL backups retain 14 days.", evidence: "user_statement", status: "active", sources: [{ id: "src-1", hash: "h1" }] },
            { id: "mem_2", kind: "fact", subject: "cache", content: "Redis cache is disposable.", evidence: "user_statement", status: "active", sources: [{ id: "src-2", hash: "h2" }] },
          ],
        },
    });
    expect((await builder.buildBlocks([], "MySQL backup")).some(b => b.kind === "memory")).toBe(false);
    expect((await builder.buildBlocks([], "MySQL backup", undefined, { memoryScope: { ...scope, actorId: "B" } })).some(b => b.kind === "memory")).toBe(false);
    const block = (await builder.buildBlocks([], "MySQL backup", undefined, { memoryScope: scope })).find(b => b.kind === "memory");
    expect(block).toMatchObject({ authority: "reference", lifetime: "request", sourceIds: expect.arrayContaining(["mem_1", "src-1"]) });
    expect(JSON.stringify(block)).not.toContain("mem_2");

    const msgs = await builder.buildMessages([], "MySQL backup", undefined, { memoryScope: scope });
    expect(msgs.filter(m => m.role === "system").some(m => String(m.content).includes("MySQL"))).toBe(false);
    expect(JSON.stringify(msgs)).not.toContain(credSample);

    const failing = new ContextBuilder(tempDir, { memoryRetrieval: async () => { throw new Error("database unavailable"); } });
    const failMsgs = await failing.buildMessages([], "question", undefined, { memoryScope: scope });
    expect([failMsgs.some(m => m.role === "tool"), JSON.stringify(failMsgs).includes("WHOLE FILE"), failMsgs.at(-1)?.content]).toEqual([false, false, "question"]);
  });
});
