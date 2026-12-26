import { describe, expect, it } from 'vitest';
import { AgentRunner, NoopHook } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import type { AgentHookContext, LLMProvider, LLMResponse, Message } from '../types.js';

const response = (content: string, finishReason = 'stop'): LLMResponse => ({
  content, finishReason, toolCalls: [], shouldExecuteTools: false, hasToolCalls: false,
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

interface ScenarioExpectation {
  name: string;
  responses: LLMResponse[];
  expectedRequests: number;
  stopReason: string;
  finalContent: string;
  error: string | null;
  reasonCode?: string;
  terminalPhase?: string;
}

const scenarios: ScenarioExpectation[] = [
  {
    name: 'legacy defect: repeated_text_accepted',
    responses: [response('正在分析数据库状态……\n'.repeat(20))],
    expectedRequests: 3,
    stopReason: 'error',
    finalContent: '',
    error: 'MODEL_REPETITION_LOOP',
    reasonCode: 'MODEL_REPETITION_LOOP',
  },
  {
    name: 'legacy defect: length_exhaustion_accepted',
    responses: [1, 2, 3, 4].map(i => response(`截断片段${i}`, 'length')),
    expectedRequests: 4,
    stopReason: 'output_limit',
    finalContent: '截断片段1截断片段2截断片段3截断片段4',
    error: 'OUTPUT_LIMIT',
    reasonCode: 'OUTPUT_LIMIT',
    terminalPhase: 'rejected_final_response',
  },
  {
    name: 'legacy defect: continuation_final_drops_prefix',
    responses: [response('第一部分结论。', 'length'), response('第二部分结论。')],
    expectedRequests: 2,
    stopReason: 'completed',
    finalContent: '第一部分结论。第二部分结论。',
    error: null,
    terminalPhase: 'final_response',
  },
  {
    name: 'legacy defect: empty_finalization_length_bypasses_recovery',
    responses: [response(''), response(''), response('仍未完成的截断答案', 'length')],
    expectedRequests: 6,
    stopReason: 'output_limit',
    finalContent: '仍未完成的截断答案',
    error: 'OUTPUT_LIMIT',
    reasonCode: 'OUTPUT_LIMIT',
    terminalPhase: 'rejected_final_response',
  },
  {
    name: 'normal response',
    responses: [response('诊断完成。')],
    expectedRequests: 1,
    stopReason: 'completed',
    finalContent: '诊断完成。',
    error: null,
    terminalPhase: 'final_response',
  },
  {
    name: 'provider error',
    responses: [{ ...response('', 'error'), error: 'fixture failure' }],
    expectedRequests: 1,
    stopReason: 'error',
    finalContent: 'fixture failure',
    error: 'fixture failure',
    reasonCode: 'PROVIDER_ERROR',
  },
];

describe('runtime compatibility invariants', () => {
  it.each(scenarios)('$name', async (scenario) => {
    const checkpoints: Record<string, unknown>[] = [];
    const lifecycle: string[] = [];
    let requests = 0;
    const chat: LLMProvider['chat'] = async () => scenario.responses[Math.min(requests++, scenario.responses.length - 1)];
    const hook = new NoopHook();
    hook.beforeIteration = async ctx => { lifecycle.push(`before:${ctx.iteration}`); };
    hook.afterIteration = async ctx => { lifecycle.push(`after:${ctx.iteration}`); };
    hook.finalizeContent = (_ctx, content) => content;

    const result = await new AgentRunner({
      chat,
      chatStream: (messages, tools, _callbacks, options) => chat(messages, tools, options),
      getDefaultModel: () => 'fixture',
    }).run({
      initialMessages: [{ role: 'user', content: '诊断数据库并输出结论' }],
      tools: new ToolRegistry(),
      model: 'fixture',
      maxIterations: 10,
      maxToolResultChars: 1000,
      hook,
      contextWindowTokens: 200_000,
      maxTokens: 4096,
      checkpointCallback: async payload => { checkpoints.push(structuredClone(payload)); },
      onProviderRequest: promise => {
        lifecycle.push('request-observed');
        void promise.then(() => lifecycle.push('settled'));
      },
    });

    expect(requests).toBe(scenario.expectedRequests);
    expect(result.stopReason).toBe(scenario.stopReason);
    expect(result.finalContent).toBe(scenario.finalContent);
    expect(result.error).toBe(scenario.error);
    if (scenario.reasonCode) {
      expect(result.resolution?.reasonCode).toBe(scenario.reasonCode);
    } else {
      expect(result.resolution).toBeUndefined();
    }
    if (scenario.terminalPhase) {
      expect(checkpoints.some(cp => cp.phase === scenario.terminalPhase)).toBe(true);
    }
    expect(lifecycle.filter(e => e === 'request-observed')).toHaveLength(scenario.expectedRequests);
    expect(lifecycle.filter(e => e.startsWith('before:'))).toHaveLength(scenario.expectedRequests);
    expect(lifecycle.filter(e => e.startsWith('after:'))).toHaveLength(scenario.expectedRequests);
    expect(checkpoints.at(-1)?.terminal_resolution).toBeDefined();
  });

  it('preserves streaming thinking, injection order, provider replacement and public defaults', async () => {
    const events: string[] = [];
    const contexts: Message[][] = [];
    const checkpoints: Record<string, unknown>[] = [];
    let calls = 0;
    const provider: LLMProvider = {
      getDefaultModel: () => 'replacement',
      chat: async () => { throw new Error('stream expected'); },
      chatStream: async (messages, _tools, callbacks) => {
        contexts.push(structuredClone(messages));
        await callbacks.onThinkingDelta?.('thinking');
        await callbacks.onContentDelta?.(`answer${++calls}`);
        return response(`answer${calls}`);
      },
    };
    const hook = new NoopHook();
    hook.wantsStreaming = () => true;
    hook.emitReasoning = async text => { events.push(`thinking:${text}`); };
    hook.emitReasoningEnd = async () => { events.push('thinking-end'); };
    hook.onStream = async (_ctx, text) => { events.push(`text:${text}`); };
    hook.onStreamEnd = async (_ctx, resuming) => { events.push(`stream-end:${resuming}`); };
    hook.afterIteration = async (ctx: AgentHookContext) => { events.push(`after:${ctx.iteration}`); };

    const runner = new AgentRunner({ ...provider, getDefaultModel: () => 'original' });
    expect(runner.getDefaultModel()).toBe('original');
    runner.setProvider(provider);
    expect(runner.getDefaultModel()).toBe('replacement');

    let drains = 0;
    const result = await runner.run({
      initialMessages: [{ role: 'user', content: 'first' }],
      tools: new ToolRegistry(),
      model: 'fixture',
      contextWindowTokens: 200_000,
      maxTokens: 4096,
      maxIterations: 4,
      maxToolResultChars: 1000,
      hook,
      injectionCallback: async () => ++drains === 1 ? [{ role: 'user', content: 'follow-up' }] : [],
      checkpointCallback: async payload => { checkpoints.push(structuredClone(payload)); },
    });

    expect(calls).toBe(2);
    expect(drains).toBe(2);
    expect(result.stopReason).toBe('completed');
    expect(result.finalContent).toBe('answer2');
    expect(result.error).toBeNull();
    expect(result.hadInjections).toBe(true);
    expect(contexts).toHaveLength(2);
    expect(contexts[1].some(m => m.role === 'assistant' && m.content === 'answer1')).toBe(true);
    expect(contexts[1].some(m => m.role === 'user' && m.content === 'follow-up')).toBe(true);
    expect(events).toEqual([
      'thinking:thinking', 'text:answer1', 'thinking-end', 'stream-end:true', 'after:0',
      'thinking:thinking', 'text:answer2', 'thinking-end', 'stream-end:false', 'after:1',
    ]);
    expect(checkpoints.filter(cp => cp.phase === 'final_response').length).toBeGreaterThanOrEqual(2);
    expect(checkpoints.at(-1)?.terminal_resolution).toEqual({ kind: 'response_ready' });
  });
});
