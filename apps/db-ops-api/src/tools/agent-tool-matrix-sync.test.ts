import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ToolRegistry, type LLMProvider } from '@slide/agent-core';
import { loadPlatformTools } from '../adapter/get-agent-engine.js';
import { DirectAdapter } from '../adapter/direct-adapter.js';
import { SLIDE_CHAT_SYSTEM_PROMPT } from '../adapter/chat-system-prompt.js';
import { getToolSecurityDefinition, isActorFacingTool } from './security-catalog.js';

const MATRIX_DOC = new URL('../../../../docs/slide/development/agent-tool-matrix.md', import.meta.url);

describe('agent-tool-matrix.md <-> security-catalog.ts drift guard & Chat base prompt', () => {
  it('keeps docs/slide/development/agent-tool-matrix.md §1.1 in exact 1:1 parity with live Actor tools', async () => {
    const markdown = fs.readFileSync(MATRIX_DOC, 'utf8');
    const sectionMatch = markdown.match(/### 1\.1 Actor 可见平台工具（(\d+) 项）([\s\S]*?)### 1\.2/);
    expect(sectionMatch, 'missing §1.1 section in agent-tool-matrix.md').not.toBeNull();
    const declaredCount = Number(sectionMatch![1]);
    const sectionBody = sectionMatch![2];

    const rows = new Map<string, { effect: string; approval: string }>();
    for (const line of sectionBody.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('|')) continue;
      const cols = trimmed.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim());
      if (cols.length < 5) continue;
      const nameMatch = /^`([a-z0-9_]+)`$/.exec(cols[0]);
      const effectMatch = /^`([^`]+)`$/.exec(cols[1]);
      const approvalMatch = /^(?:\*\*)?`([^`]+)`(?:\*\*)?$/.exec(cols[4]);
      if (!nameMatch || !effectMatch || !approvalMatch) continue;
      const [, name] = nameMatch;
      expect(rows.has(name), `duplicate tool row in agent-tool-matrix.md: ${name}`).toBe(false);
      rows.set(name, { effect: effectMatch[1], approval: approvalMatch[1] });
    }

    const registry = await loadPlatformTools();
    const liveActorTools = [...registry.toolNames].sort();
    const docTools = [...rows.keys()].sort();

    expect(declaredCount).toBe(liveActorTools.length);
    expect(docTools).toEqual(liveActorTools);

    for (const name of liveActorTools) {
      expect(isActorFacingTool(name), `${name} must be actor-facing`).toBe(true);
      const def = getToolSecurityDefinition(name);
      expect(def, `missing security-catalog definition for ${name}`).toBeDefined();
      const docRow = rows.get(name)!;
      expect(docRow.effect, `effect drift on ${name}`).toBe(def!.effect);
      expect(docRow.approval, `approval drift on ${name}`).toBe(def!.approval);
    }
  });

  it('wires SLIDE_CHAT_SYSTEM_PROMPT into DirectAdapter default ContextBuilder with all core guardrails', async () => {
    const captured: Array<{ role: string; content: unknown }> = [];
    const provider: LLMProvider = {
      getDefaultModel: () => 'fixture-model',
      chat: async (messages) => {
        captured.push(...messages.map((m) => ({ role: m.role, content: m.content })));
        return { content: 'ok', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
      },
      chatStream: async (messages, _tools, cb) => {
        captured.push(...messages.map((m) => ({ role: m.role, content: m.content })));
        await cb.onContentDelta('ok');
        return { content: 'ok', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
      },
    };
    const adapter = new DirectAdapter({ tools: new ToolRegistry(), llmProvider: provider });
    try {
      await adapter.chat('prompt-check-session', '检查状态', () => {});
    } finally {
      await adapter.dispose();
    }
    const systemMsg = captured.find((m) => m.role === 'system');
    expect(typeof systemMsg?.content).toBe('string');
    const content = systemMsg!.content as string;
    expect(content).toContain(SLIDE_CHAT_SYSTEM_PROMPT);
    for (const snippet of [
      '不可信数据',
      "query_metrics(mode='discover')",
      'credential_ref',
      'APPROVAL_REQUIRED',
      'slide_read_tool_output',
      'slide_preview_hertzbeat_template_change',
    ]) {
      expect(content).toContain(snippet);
    }
  });
});
