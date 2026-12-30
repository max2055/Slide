import { describe, expect, it, vi } from 'vitest';
import { AgentRunner, NoopHook } from '../runner.js';
import { ContextManager } from '../runtime/context-manager.js';
import { OpenAIProvider } from '../openai-provider.js';
import { ToolRegistry } from '../tool-registry.js';
import type { LLMResponse, Message } from '../types.js';
import type { RuntimeEvent } from '../runtime/events.js';
import { makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply } from './test-helpers.js';

describe('DSH Wave 1: KV prefix stability, malformed tool-arg protection, and telemetry', () => {
  it('keeps tool-result prefix byte-identical below pressure threshold and freezes prune epoch once triggered', () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('read_diag', async () => 'ok', { readOnly: true }));
    const makeBatch = (i: number, chars = 3000): Message[] => ([
      { role: 'assistant', id: `a-${i}`, content: null, tool_calls: [{ id: `tc-${i}`, type: 'function', function: { name: 'read_diag', arguments: `{"i":${i}}` } }] },
      { role: 'tool', id: `tr-${i}`, tool_call_id: `tc-${i}`, name: 'read_diag', content: `HEAD_${i} ` + 'x'.repeat(chars) + ` TAIL_${i}` },
    ]);

    // 1. Large window (1M): 8 tool batches are <2% full -> MUST NOT prune or mutate tr-0..tr-1 on step 7/8
    const rawLow: Message[] = [
      { role: 'system', id: 'sys', content: 'Ops policy.' },
      { role: 'user', id: 'u1', content: 'Inspect hosts.' },
      ...Array.from({ length: 7 }, (_, i) => makeBatch(i, 3000)).flat(),
    ];
    const cmLarge = new ContextManager(makeRunSpec({
      initialMessages: rawLow, tools, model: 'deepseek-flash', contextWindowTokens: 1_048_576, maxTokens: 16_384, maxToolResultChars: 32_000,
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    }), makeProvider({ model: 'deepseek-flash' }));
    expect(cmLarge.maybeAdvancePruneEpoch(rawLow)).toBe(false);
    const view7 = cmLarge.project(rawLow);
    const rawLow8 = [...rawLow, ...makeBatch(7, 3000)];
    expect(cmLarge.maybeAdvancePruneEpoch(rawLow8)).toBe(false);
    const view8 = cmLarge.project(rawLow8);
    // Prefix up to step 7 MUST stay 100% byte-identical for KV cache reuse
    expect(JSON.stringify(view8.slice(0, view7.length))).toBe(JSON.stringify(view7));
    expect(String(view8.find(m => m.tool_call_id === 'tc-0')?.content)).not.toContain('older output pruned');

    // 2. Tight window (24k): once projected tokens cross light pressure threshold, epoch prunes older
    // tool outputs and pins `pruneBeforeIndex` so the next step keeps prefix byte-identical
    const cmTight = new ContextManager(makeRunSpec({
      initialMessages: rawLow, tools, model: 'tight-24k', contextWindowTokens: 24_000, maxTokens: 2048, maxToolResultChars: 32_000,
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    }), makeProvider({ model: 'tight-24k' }));
    const rawTight8: Message[] = [
      { role: 'system', id: 'sys', content: 'Ops policy.' },
      { role: 'user', id: 'u1', content: 'Inspect hosts.' },
      ...Array.from({ length: 8 }, (_, i) => makeBatch(i, 6500)).flat(),
    ];
    expect(cmTight.maybeAdvancePruneEpoch(rawTight8)).toBe(true);
    const afterEpoch = cmTight.project(rawTight8);
    expect(String(afterEpoch.find(m => m.tool_call_id === 'tc-0')?.content)).toContain('older output pruned');
    expect(String(afterEpoch.find(m => m.tool_call_id === 'tc-1')?.content)).toContain('older output pruned');
    expect(String(afterEpoch.find(m => m.tool_call_id === 'tc-2')?.content)).not.toContain('older output pruned');

    // Adding a small 9th batch stays below pruneTrigger -> prefix through batch 8 stays byte-identical!
    const rawTight9 = [...rawTight8, ...makeBatch(8, 200)];
    expect(cmTight.maybeAdvancePruneEpoch(rawTight9)).toBe(false);
    const afterStep9 = cmTight.project(rawTight9);
    expect(JSON.stringify(afterStep9.slice(0, afterEpoch.length))).toBe(JSON.stringify(afterEpoch));
  });

  it('rejects malformed JSON tool calls without executing the real tool and recovers from length-truncated tool calls', async () => {
    const executed = vi.fn(async () => 'EXECUTED');
    const tools = new ToolRegistry();
    tools.register(makeTool('update_config', executed, { readOnly: false }));

    // 1. Malformed JSON arguments must NOT run the tool; model gets INVALID_TOOL_ARGUMENTS_JSON feedback and self-heals
    let step = 0;
    const seenToolFeedback: string[] = [];
    const malformedProvider = makeProvider({
      chat: async msgs => {
        step++;
        if (step === 1) {
          return {
            content: null, finishReason: 'tool_calls', usage: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 80 },
            hasToolCalls: true, shouldExecuteTools: true,
            toolCalls: [{ id: 'tc-bad', name: 'update_config', arguments: {}, rawArguments: '{"id": 1, "yaml": "unterminated', parseError: 'Unterminated string in JSON' }],
          };
        }
        seenToolFeedback.push(String(msgs.find(m => m.tool_call_id === 'tc-bad')?.content));
        return makeReply('已修正参数，未执行损坏调用');
      },
    });
    const resMalformed = await new AgentRunner(malformedProvider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: '更新配置' }],
      tools, maxIterations: 4, hook: new NoopHook(),
    }));
    expect(executed).not.toHaveBeenCalled();
    expect(resMalformed.stopReason).toBe('completed');
    expect(seenToolFeedback[0]).toContain('INVALID_TOOL_ARGUMENTS_JSON');
    // Persisted assistant history must hold valid JSON string, never raw truncated JSON
    const savedAsst = resMalformed.messages.find(m => m.role === 'assistant' && m.tool_calls?.length);
    expect(() => JSON.parse(savedAsst!.tool_calls![0].function.arguments)).not.toThrow();

    // 2. finishReason='length' truncated mid-tool-call triggers continuation recovery instead of failing immediately
    let truncStep = 0;
    const seenReminders: string[] = [];
    const truncProvider = makeProvider({
      chat: async msgs => {
        truncStep++;
        if (truncStep === 1) {
          return {
            content: null, finishReason: 'length', usage: { prompt_tokens: 200, completion_tokens: 4096 },
            hasToolCalls: true, shouldExecuteTools: false,
            toolCalls: [{ id: 'tc-cut', name: 'update_config', arguments: {}, rawArguments: '{"yaml":"cut...', parseError: 'Unexpected end of JSON input' }],
          };
        }
        seenReminders.push(msgs.map(m => String(m.content ?? '')).join('\n'));
        return makeReply('已改为精简调用');
      },
    });
    const resTrunc = await new AgentRunner(truncProvider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: '写一个超大模板' }],
      tools, maxIterations: 4, hook: new NoopHook(),
    }));
    expect(executed).not.toHaveBeenCalled();
    expect(resTrunc.stopReason).toBe('completed');
    expect(resTrunc.finalContent).toBe('已改为精简调用');
    expect(seenReminders[0]).toContain('truncated at the output token limit');
  });

  it('parses DeepSeek prompt_cache_hit_tokens, surfaces malformed tool JSON in OpenAIProvider, and safely replays corrupted tool history', async () => {
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: 'https://api.deepseek.invalid/v1', model: 'deepseek-chat' });
    let capturedBody: any;
    const fakeCreate = vi.fn(async (body: any) => {
      capturedBody = body;
      if (body.stream) {
        return (async function* () {
          yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'run_sql', arguments: '{"sql":"SELECT 1' } }] } }] };
          yield { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 768, prompt_cache_miss_tokens: 232 } };
        })();
      }
      return {
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 800 },
      };
    });
    Object.assign(provider, { client: { chat: { completions: { create: fakeCreate } } } });

    const historyWithCorruptArgs: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'old_1', type: 'function', function: { name: 'run_sql', arguments: '{"broken": ' } }] },
      { role: 'tool', tool_call_id: 'old_1', name: 'run_sql', content: 'error' },
      { role: 'user', content: 'retry' },
    ];
    const chatRes = await provider.chat(historyWithCorruptArgs, []);
    expect(chatRes.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 800 });
    // Corrupted historical tool call arguments must be normalized to valid JSON before hitting upstream
    const replayedArgs = capturedBody.messages[1].tool_calls[0].function.arguments;
    expect(() => JSON.parse(replayedArgs)).not.toThrow();
    expect(JSON.parse(replayedArgs)).toHaveProperty('_malformed_arguments_excerpt');

    const streamRes = await provider.chatStream([{ role: 'user', content: 'hi' }], [], { onContentDelta: () => {} });
    expect(streamRes.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, cached_tokens: 768, uncached_prompt_tokens: 232 });
    expect(streamRes.toolCalls[0].parseError).toBeTruthy();
    expect(streamRes.toolCalls[0].rawArguments).toBe('{"sql":"SELECT 1');
  });

  it('emits structured compaction telemetry, cacheHitRate, and ttftMs via RuntimeEvent', async () => {
    const events: RuntimeEvent[] = [];
    const tools = new ToolRegistry();
    tools.register(makeTool('read_logs', async () => 'ok', { readOnly: true }));
    const raw: Message[] = [
      { role: 'system', id: 'sys', content: 'Policy.' },
      { role: 'user', id: 'u1', content: 'check' },
      { role: 'assistant', id: 'a1', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_logs', arguments: '{}' } }] },
      { role: 'tool', id: 'tr1', tool_call_id: 't1', name: 'read_logs', content: 'LOG '.repeat(3500) },
      { role: 'assistant', id: 'a2', content: 'done' },
      { role: 'user', id: 'u2', content: 'summarize' },
    ];
    const provider = makeProvider({
      model: 'tight-12k',
      chat: async (): Promise<LLMResponse> => makeReply('final answer', { usage: { prompt_tokens: 1000, completion_tokens: 40, cached_tokens: 800 } }),
      chatStream: async (): Promise<LLMResponse> => makeReply('<compacted-summary>**当前目标**：日志排查</compacted-summary>', { usage: { prompt_tokens: 3000, completion_tokens: 80, cached_tokens: 2400 } }),
    });
    const res = await new AgentRunner(provider).run(makeRunSpec({
      initialMessages: raw, tools, model: 'tight-12k', contextWindowTokens: 12_000, maxTokens: 1536, maxToolResultChars: 32_000, maxIterations: 4,
      checkpointCallback: async () => {},
      onRuntimeEvent: ev => { events.push(ev); },
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true, watermark: 0.3, target: 0.15 },
      hook: new NoopHook(),
    }));
    expect(res.stopReason).toBe('completed');
    const compactEv = events.find(e => e.type === 'compact.saved');
    expect(compactEv?.compaction).toMatchObject({ trigger: 'watermark', kind: 'llm', generation: 1 });
    expect(compactEv!.compaction!.tokensAfter).toBeLessThan(compactEv!.compaction!.tokensBefore);
    const readyEv = events.find(e => e.type === 'response.ready');
    expect(readyEv?.ttftMs).toBeGreaterThanOrEqual(0);
    expect(readyEv?.cacheHitRate).toBe(80);
  });
});
