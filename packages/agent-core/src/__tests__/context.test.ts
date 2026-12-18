/**
 * Tests for the Slide TypeScript ContextBuilder implementation.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { ContextBuilder } from "../context.js";

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "context-test-"));
}

function writeFile(dir: string, filename: string, content: string): void {
  fs.writeFileSync(path.join(dir, filename), content, "utf-8");
}

describe("ContextBuilder", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("buildSystemPrompt() does NOT auto-inject workspace bootstrap files (SOUL.md, AGENTS.md, HEARTBEAT.md)", async () => {
    writeFile(tempDir, "SOUL.md", "You are a database assistant.");
    writeFile(tempDir, "AGENTS.md", "Agent configuration.");
    writeFile(tempDir, "HEARTBEAT.md", "Heartbeat instructions.");

    const builder = new ContextBuilder(tempDir);
    const prompt = await builder.buildSystemPrompt();

    expect(prompt).not.toContain("You are a database assistant");
    expect(prompt).not.toContain("Agent configuration.");
    expect(prompt).not.toContain("Heartbeat instructions.");
    expect(prompt).toBe("You are a helpful database operations assistant.");
  });

  it("buildSystemPrompt() uses explicit configured systemPrompt option", async () => {
    const builder = new ContextBuilder(tempDir, { systemPrompt: "You are a specialized SQL expert." });
    const prompt = await builder.buildSystemPrompt();

    expect(prompt).toContain("specialized SQL expert");
  });

  it("buildSystemPrompt() falls back to generic identity when no systemPrompt configured", async () => {
    const builder = new ContextBuilder(tempDir);
    const prompt = await builder.buildSystemPrompt();
    expect(prompt.length).toBeGreaterThan(0);
  });

  it("buildSystemPrompt() includes skills when skillNames provided", async () => {
    const skillsDir = path.join(tempDir, ".agents", "skills", "test-skill");
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillsDir, "SKILL.md"),
      "---\nname: test-skill\ndescription: A test skill\n---\n\nSkill body content.",
      "utf-8",
    );
    writeFile(tempDir, "SOUL.md", "You are an assistant.");

    const builder = new ContextBuilder(tempDir);
    const prompt = await builder.buildSystemPrompt(["test-skill"]);

    expect(prompt).toContain("Skill: test-skill");
    expect(prompt).toContain("Skill body content");
  });

  it("buildMessages() returns an array starting with system message and ending with user message", async () => {
    writeFile(tempDir, "SOUL.md", "You are an assistant.");

    const builder = new ContextBuilder(tempDir);
    const messages = await builder.buildMessages([], "Hello, what can you do?");

    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages[0].role).toBe("system");
    expect(messages[messages.length - 1].role).toBe("user");
  });

  it("user message stays byte-identical and runtime time appears once separately", async () => {
    writeFile(tempDir, "SOUL.md", "You are an assistant.");

    const builder = new ContextBuilder(tempDir);
    const messages = await builder.buildMessages([], "Hello");

    const lastMsg = messages[messages.length - 1];
    expect(typeof lastMsg.content).toBe("string");
    const content = lastMsg.content as string;
    expect(content).toBe("Hello");
    expect(messages.filter(m => String(m.content).includes("Current Time:"))).toHaveLength(1);
    expect(messages.find(m => String(m.content).includes("Current Time:"))?.source).toBe("runtime");
  });

  it("includes history messages in the messages array", async () => {
    writeFile(tempDir, "SOUL.md", "You are an assistant.");

    const history = [
      { role: "user" as const, content: "Previous question" },
      { role: "assistant" as const, content: "Previous answer" },
    ];

    const builder = new ContextBuilder(tempDir);
    const messages = await builder.buildMessages(history, "New question");

    expect(messages.length).toBeGreaterThanOrEqual(4);
    expect(messages[1].content).toBe("Previous question");
    expect(messages[2].content).toBe("Previous answer");
  });

  it("handles missing bootstrap files gracefully (no throw)", async () => {
    const builder = new ContextBuilder(tempDir);
    const prompt = await builder.buildSystemPrompt();
    expect(prompt.length).toBeGreaterThan(0);
  });

  it("buildMessages() handles empty history gracefully", async () => {
    writeFile(tempDir, "SOUL.md", "You are an assistant.");

    const builder = new ContextBuilder(tempDir);
    const messages = await builder.buildMessages([], "Hello");

    expect(messages.length).toBe(3);
  });

  it("configured systemPrompt is returned even when workspace contains unrelated SOUL.md", async () => {
    writeFile(tempDir, "SOUL.md", "Untrusted workspace override.");

    const builder = new ContextBuilder(tempDir, { systemPrompt: "You are a monitoring specialist." });
    const prompt = await builder.buildSystemPrompt();
    expect(prompt).toContain("monitoring specialist");
    expect(prompt).not.toContain("Untrusted workspace override");
  });
});

describe('bounded memory request projection', () => {
  it('never reads workspace MEMORY.md without an explicit memoryRetrieval callback or request memory', async () => {
    const directory = createTempDir();
    try {
      writeFile(directory, 'MEMORY.md', '# Notes\nMySQL backups retain 14 days.\nMySQL password=fixture');
      const scope = { workspaceId: 'w', actorId: 'A', sessionId: 's' };
      const plain = new ContextBuilder(directory, { memoryRetrievalLimits: { maxCount: 1, maxTokens: 1200 } });
      expect((await plain.buildBlocks([], 'MySQL backup')).some(b => b.kind === 'memory')).toBe(false);
      expect((await plain.buildBlocks([], 'MySQL backup', undefined, { memoryScope: scope })).some(b => b.kind === 'memory')).toBe(false);

      const builder = new ContextBuilder(directory, {
        memoryRetrievalLimits: { maxCount: 1, maxTokens: 1200 },
        memoryRetrieval: async (requestedScope) => {
          if (requestedScope.actorId !== 'A') {
            return { status: 'empty', items: [], count: 0, tokens: 0, method: 'utf8-upper-bound', limits: { maxCount: 1, maxTokens: 1200, maxRecords: 1000, maxQueryBytes: 4096 } };
          }
          return {
            status: 'ok',
            items: [
              { id: 'mem_1', kind: 'constraint', subject: 'backup', content: 'MySQL backups retain 14 days.', evidence: 'user_statement', status: 'active', sources: [{ id: 'src-1', hash: 'h1' }] },
              { id: 'mem_2', kind: 'fact', subject: 'cache', content: 'Redis cache is disposable.', evidence: 'user_statement', status: 'active', sources: [{ id: 'src-2', hash: 'h2' }] },
            ],
            count: 2,
            tokens: 100,
            method: 'utf8-upper-bound',
            limits: { maxCount: 1, maxTokens: 1200, maxRecords: 1000, maxQueryBytes: 4096 },
          };
        },
      });
      expect((await builder.buildBlocks([], 'MySQL backup')).some(b => b.kind === 'memory')).toBe(false);
      expect((await builder.buildBlocks([], 'MySQL backup', undefined, { memoryScope: { ...scope, actorId: 'B' } })).some(b => b.kind === 'memory')).toBe(false);
      const blocks = await builder.buildBlocks([], 'MySQL backup', undefined, { memoryScope: scope });
      const memoryBlock = blocks.find(b => b.kind === 'memory');
      expect(memoryBlock).toMatchObject({ authority: 'reference', lifetime: 'request', sourceIds: expect.arrayContaining(['mem_1', 'src-1']) });
      expect(JSON.stringify(memoryBlock)).not.toContain('mem_2');
      const messages = await builder.buildMessages([], 'MySQL backup', undefined, { memoryScope: scope });
      expect(messages.filter(m => m.role === 'system').some(m => String(m.content).includes('MySQL'))).toBe(false);
      expect(JSON.stringify(messages)).not.toContain('password=fixture');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  it('retrieval failure returns no memory and never reads full MEMORY.md', async () => {
    const directory = createTempDir();
    try {
      writeFile(directory, 'MEMORY.md', 'NEVER FALL BACK TO THIS WHOLE FILE');
      const builder = new ContextBuilder(directory, { memoryRetrieval: async () => { throw new Error('database unavailable'); } });
      const messages = await builder.buildMessages([], 'question', undefined, { memoryScope: { workspaceId: 'w', actorId: 'A', sessionId: 's' } });
      expect(messages.some(m => m.role === 'tool')).toBe(false); expect(JSON.stringify(messages)).not.toContain('WHOLE FILE');
      expect(messages.at(-1)?.content).toBe('question');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});
