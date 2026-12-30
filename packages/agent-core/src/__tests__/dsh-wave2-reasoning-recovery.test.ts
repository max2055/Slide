import { describe, expect, it } from 'vitest';
import { AgentRunner, NoopHook } from '../runner.js';
import { stepDownReasoningEffort } from '../model-context.js';
import { ToolRegistry } from '../tool-registry.js';
import type { LLMCallOptions, LLMResponse } from '../types.js';
import { makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply } from './test-helpers.js';

describe('DSH Wave 2: reasoning-only & reasoning-exhausted recovery', () => {
  it('steps down reasoning effort along model-supported and canonical ladders cleanly', () => {
    expect(stepDownReasoningEffort('max', ['none', 'low', 'medium', 'high', 'max'])).toBe('high');
    expect(stepDownReasoningEffort('high', ['none', 'low', 'medium', 'high', 'max'])).toBe('medium');
    expect(stepDownReasoningEffort('low', ['none', 'low', 'medium', 'high'], false)).toBe('low');
    expect(stepDownReasoningEffort('low', ['none', 'low', 'medium', 'high'], true)).toBe('none');
    expect(stepDownReasoningEffort(undefined, ['low', 'high'])).toBe('low');
    expect(stepDownReasoningEffort('off', ['off', 'low', 'high'])).toBe('off');
  });

  it('recovers from reasoning-exhausted length turn by boosting maxTokens and stepping down reasoningEffort', async () => {
    const seenOpts: LLMCallOptions[] = [];
    const seenPrompts: string[] = [];
    let step = 0;
    const provider = Object.assign(makeProvider({
      model: 'deepseek-reasoner',
      chat: async (msgs, _tools, opts): Promise<LLMResponse> => {
        step++;
        seenOpts.push({ ...(opts ?? {}) });
        seenPrompts.push(msgs.map(m => String(m.content ?? '')).join('\n'));
        if (step === 1) {
          return {
            content: null,
            reasoningContent: 'Long internal chain of thought that hit the output ceiling...',
            finishReason: 'length',
            toolCalls: [],
            hasToolCalls: false,
            shouldExecuteTools: false,
            usage: { prompt_tokens: 500, completion_tokens: 2048 },
          };
        }
        return makeReply('根因是索引缺失，建议添加联合索引。', { usage: { prompt_tokens: 600, completion_tokens: 80 } });
      },
    }), {
      getModelCapabilities: () => ({
        model: 'deepseek-reasoner', contextWindowTokens: 128_000, maxOutputTokens: 32_768,
        supportsTools: true,
        reasoning: { protocol: 'deepseek_thinking' as const, levels: ['none', 'low', 'medium', 'high', 'max'], defaultLevel: 'high' },
        source: 'configuration' as const, version: 'test/v1',
      }),
    });

    const res = await new AgentRunner(provider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: '分析慢 SQL' }],
      tools: new ToolRegistry(),
      model: 'deepseek-reasoner',
      maxTokens: 2048,
      reasoningEffort: 'high',
      maxIterations: 4,
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
      hook: new NoopHook(),
    }));

    expect(res.stopReason).toBe('completed');
    expect(res.finalContent).toContain('根因是索引缺失');
    expect(seenOpts).toHaveLength(2);
    expect(seenOpts[0].maxTokens).toBe(2048);
    expect(seenOpts[0].reasoningEffort).toBe('high');
    // Retry boosts maxTokens (2048 -> 4096) and steps reasoningEffort down (high -> medium)
    expect(seenOpts[1].maxTokens).toBe(4096);
    expect(seenOpts[1].reasoningEffort).toBe('medium');
    expect(seenPrompts[1]).toContain('exhausted the output token limit during internal reasoning');
  });

  it('recovers from reasoning-only stop turn with targeted prompt and resets overrides after tool progress', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('check_db', async () => 'db ok', { readOnly: true }));
    let step = 0;
    const seenPrompts: string[] = [];
    const provider = makeProvider({
      model: 'reasoner',
      chat: async (msgs): Promise<LLMResponse> => {
        step++;
        seenPrompts.push(msgs.map(m => String(m.content ?? '')).join('\n'));
        if (step === 1) {
          return {
            content: null,
            reasoningContent: 'I should check the database first.',
            finishReason: 'stop',
            toolCalls: [],
            hasToolCalls: false,
            shouldExecuteTools: false,
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          };
        }
        if (step === 2) return makeToolReply([{ id: 'tc-1', name: 'check_db', arguments: {} }]);
        return makeReply('数据库状态正常');
      },
    });

    const res = await new AgentRunner(provider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: '检查数据库' }],
      tools, model: 'reasoner', maxIterations: 5, hook: new NoopHook(),
    }));

    expect(res.stopReason).toBe('completed');
    expect(res.finalContent).toBe('数据库状态正常');
    expect(seenPrompts[1]).toContain('produced internal reasoning only');
  });

  it('terminates cleanly with REASONING_EXHAUSTED when recovery budget is exhausted', async () => {
    const provider = makeProvider({
      model: 'reasoner',
      chat: async (): Promise<LLMResponse> => ({
        content: null,
        reasoningContent: 'Endless thinking...',
        finishReason: 'length',
        toolCalls: [],
        hasToolCalls: false,
        shouldExecuteTools: false,
        usage: { prompt_tokens: 200, completion_tokens: 2048 },
      }),
    });
    const res = await new AgentRunner(provider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: 'hi' }],
      tools: new ToolRegistry(), model: 'reasoner', maxIterations: 5,
      recoveryLimits: { total: 4, empty: 1 },
      hook: new NoopHook(),
    }));
    expect(res.stopReason).toBe('output_limit');
    expect(res.resolution?.reasonCode).toBe('REASONING_EXHAUSTED');
  });
});
