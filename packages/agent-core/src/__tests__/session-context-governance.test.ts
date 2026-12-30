import { describe, expect, it, vi } from 'vitest';
import { AgentRunner, NoopHook } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import { autoCompact, validateSummaryRecord } from '../runtime/auto-compact.js';
import { ContextManager, DEFAULT_PRUNE_LEVELS, sourceHash } from '../runtime/context-manager.js';
import { RapidRefill } from '../runtime/rapid-refill.js';
import { RecoveryPolicy, RuntimeError } from '../runtime/recovery-policy.js';
import type { Message } from '../types.js';
import { makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply } from './test-helpers.js';

describe('session context governance & non-locking compaction', () => {
  it('tracks lastPromptTokens separately from cumulative usage across multi-step tool turns', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('read_db', async () => 'ok', { readOnly: true }));
    let step = 0;
    const provider = makeProvider({
      model: 'ctx-1m',
      chat: async () => {
        step++;
        if (step === 1) {
          return { ...makeToolReply([{ id: 't1', name: 'read_db', arguments: {} }]), usage: { prompt_tokens: 1200, completion_tokens: 50 } };
        }
        return { ...makeReply('all done'), usage: { prompt_tokens: 1850, completion_tokens: 40 } };
      },
    });
    const res = await new AgentRunner(provider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: 'check' }],
      tools, model: 'ctx-1m', maxIterations: 4, contextWindowTokens: 100_000, maxTokens: 4096,
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
      hook: new NoopHook(),
    }));
    expect(res.stopReason).toBe('completed');
    expect(res.usage.prompt_tokens).toBe(3050);
    expect(res.usage.completion_tokens).toBe(90);
    expect(res.lastPromptTokens).toBe(1850);
  });

  it('elastically advances cut points and applies non-destructive pruning without mutating raw history', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('dump_logs', async () => 'ok', { readOnly: true }));
    const raw: Message[] = [
      { role: 'system', id: 'sys-1', content: 'System policy.' },
      { role: 'user', id: 'u-1', content: 'First task.' },
      { role: 'assistant', id: 'a-1', content: null, tool_calls: [{ id: 'c-1', type: 'function', function: { name: 'dump_logs', arguments: '{}' } }] },
      { role: 'tool', id: 'r-1', tool_call_id: 'c-1', name: 'dump_logs', content: 'LOG_HEAD ' + 'x'.repeat(24_000) + ' LOG_TAIL' },
      { role: 'assistant', id: 'a-2', content: 'First summary reply.' },
      { role: 'user', id: 'u-2', content: 'Second task.' },
    ];
    const snapshot = structuredClone(raw);
    const spec = makeRunSpec({
      initialMessages: raw, model: 'small-win', tools, maxIterations: 4,
      contextWindowTokens: 6000, maxTokens: 1024,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    const provider = makeProvider({
      model: 'small-win',
      chatStream: async () => makeReply('<compacted-summary>\n**当前目标**：查日志\n</compacted-summary>'),
    });
    const cm = new ContextManager(spec, provider);
    const split = cm.elasticSplit(raw, msgs => msgs, { previousEnd: 2 });
    expect(split.end).toBeGreaterThan(2);
    expect(split.fits).toBe(true);

    // Raw messages remain completely untouched even after deterministic compaction fallback
    const failingProvider = makeProvider({
      model: 'small-win',
      chatStream: async () => ({ ...makeReply(''), finishReason: 'error', error: 'upstream 502', errorKind: 'provider_error' }),
    });
    const tracker = new RapidRefill(undefined, 5);
    await autoCompact(cm, raw, failingProvider, new RecoveryPolicy(), tracker, async () => {}, true, [], {
      allowDeterministicFallback: true,
      pruneOptions: DEFAULT_PRUNE_LEVELS[2],
    });
    expect(raw).toEqual(snapshot);
    expect(cm.summary).toMatchObject({ schemaVersion: 2, format: 'markdown', kind: 'deterministic-fallback' });
    expect(cm.summary?.markdown).toContain('确定性兜底摘要');
    expect(validateSummaryRecord(cm.summary)).toEqual(cm.summary);
    expect(() => cm.assertFits(cm.project(raw, [], cm.inputBudget, false))).not.toThrow();
  });

  it('clamps an oversized single user message inside boundedPins and survives CONTEXT_OVERFLOW with deterministic fallback', async () => {
    const hugeUser: Message = { role: 'user', id: 'u-huge', content: 'USER_HEAD ' + '中'.repeat(30_000) + ' USER_TAIL' };
    const raw: Message[] = [
      { role: 'system', id: 'sys', content: 'Policy.' },
      hugeUser,
    ];
    const spec = makeRunSpec({
      initialMessages: raw, model: 'tiny-win', maxIterations: 6,
      contextWindowTokens: 6000, maxTokens: 1024,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    let chatCalls = 0;
    const savedCheckpoints: Array<Record<string, unknown>> = [];
    const provider = makeProvider({
      model: 'tiny-win',
      chat: async () => {
        chatCalls++;
        if (chatCalls === 1) {
          return { ...makeReply(''), finishReason: 'error', error: 'context_length_exceeded: prompt too long', errorCode: 'context_length_exceeded' };
        }
        return { ...makeReply('recovered after overflow'), usage: { prompt_tokens: 900, completion_tokens: 30 } };
      },
      chatStream: async () => ({ ...makeReply(''), finishReason: 'error', error: 'summary down', errorKind: 'provider_error' }),
    });
    const res = await new AgentRunner(provider).run({
      ...spec,
      checkpointCallback: async cp => { savedCheckpoints.push(structuredClone(cp)); },
    });
    expect(res.stopReason).toBe('completed');
    expect(res.finalContent).toBe('recovered after overflow');
    expect(res.lastPromptTokens).toBe(900);
    expect(chatCalls).toBe(2);
    const savedSummary = savedCheckpoints.find(c => c.context_summary_v1);
    expect(savedSummary?.context_summary_v1).toMatchObject({ schemaVersion: 2, kind: 'deterministic-fallback' });
    expect(savedSummary?.context_summary_cursor_v1).toMatchObject({ id: 'u-huge', role: 'user' });
  });

  it('recovers deterministically when RapidRefill streak is exhausted in overflow mode, while preserving USER_CANCELLED', async () => {
    const raw: Message[] = [
      { role: 'system', id: 's', content: 'Policy.' },
      { role: 'user', id: 'u1', content: 'q1' },
      { role: 'assistant', id: 'a1', content: 'answer 1' },
      { role: 'user', id: 'u2', content: 'q2' },
    ];
    const spec = makeRunSpec({
      initialMessages: raw, model: 'm', contextWindowTokens: 8000, maxTokens: 1024,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    const tracker = new RapidRefill({ schemaVersion: 1, compactCount: 5, successfulCompacts: 5, toolBatchesSinceCompact: 0, rapidRefills: 5 }, 5);
    const cm = new ContextManager(spec, makeProvider({ model: 'm' }));
    await autoCompact(cm, raw, makeProvider({ model: 'm' }), new RecoveryPolicy(), tracker, async () => {}, true, [], {
      allowDeterministicFallback: true,
    });
    expect(cm.summary?.kind).toBe('deterministic-fallback');

    const ctrl = new AbortController();
    ctrl.abort(new RuntimeError('USER_CANCELLED', 'Cancelled by user'));
    const cm2 = new ContextManager({ ...spec, signal: ctrl.signal }, makeProvider({ model: 'm' }));
    const persistSpy = vi.fn(async () => {});
    await expect(autoCompact(cm2, raw, makeProvider({ model: 'm' }), new RecoveryPolicy(), new RapidRefill(undefined, 5), persistSpy, true, [], {
      allowDeterministicFallback: true,
    })).rejects.toMatchObject({ code: 'USER_CANCELLED' });
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it('caps repeated CONTEXT_OVERFLOW retries instead of looping forever', async () => {
    const spec = makeRunSpec({
      initialMessages: [{ role: 'user', id: 'u1', content: 'still too big for upstream' }],
      model: 'tiny-upstream', maxIterations: 10, contextWindowTokens: 8000, maxTokens: 1024,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    let calls = 0;
    const provider = makeProvider({
      model: 'tiny-upstream',
      chat: async () => {
        calls++;
        return { ...makeReply(''), finishReason: 'error', error: 'context_length_exceeded', errorCode: 'context_length_exceeded' };
      },
      chatStream: async () => makeReply('<compacted-summary>short</compacted-summary>'),
    });
    const res = await new AgentRunner(provider).run(spec);
    expect(res.resolution?.reasonCode).toBe('CONTEXT_OVERFLOW');
    expect(calls).toBeLessThanOrEqual(4);
  });

  it('preserves summary when forceCompact triggers after an existing summary without mutating sourceHash', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('read', async () => 'R'.repeat(6000), { readOnly: true }));
    const raw: Message[] = [
      { role: 'system', id: 'sys', content: 'Policy.' },
      { role: 'user', id: 'u1', content: 'step 1' },
      { role: 'assistant', id: 'a1', content: 'done 1' },
      { role: 'user', id: 'u2', content: 'step 2' },
      { role: 'assistant', id: 'a2', content: null, tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', id: 'tr-1', tool_call_id: 'tc-1', name: 'read', content: 'LONG '.repeat(2500) },
    ];
    const spec = makeRunSpec({
      initialMessages: raw, tools, model: 'm', contextWindowTokens: 8000, maxTokens: 1024, maxIterations: 4,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    const cm = new ContextManager(spec, makeProvider({ model: 'm' }));
    const initialSourceHash = sourceHash(raw.slice(0, 3));
    cm.summary = {
      schemaVersion: 2, format: 'markdown', kind: 'llm', sourceStart: 0, sourceEnd: 3, sourceHash: initialSourceHash,
      generation: 1, provenance: 'original', originalSourceIds: ['sys', 'u1', 'a1'], markdown: 'prev summary',
    };
    const provider = makeProvider({
      model: 'm',
      chatStream: async () => makeReply('<compacted-summary>next summary</compacted-summary>'),
    });
    await autoCompact(cm, raw, provider, new RecoveryPolicy(), new RapidRefill(undefined, 5), async () => {}, true, [], {
      allowDeterministicFallback: true,
      pruneOptions: DEFAULT_PRUNE_LEVELS[2],
    });
    expect(sourceHash(raw.slice(0, 3))).toBe(initialSourceHash);
    expect(cm.summary?.generation).toBe(2);
    expect(cm.summary?.sourceEnd).toBeGreaterThan(3);
  });

  it('skips trivial user-only prefix cuts and advances past oversized historical tool batches to drop below watermark in one pass', () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('read_logs', async () => 'ok', { readOnly: true }));
    const raw: Message[] = [
      { role: 'system', id: 'sys', content: 'Policy.' },
      { role: 'user', id: 'u1', content: 'first check' },
      { role: 'assistant', id: 'a1-tc', content: null, tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read_logs', arguments: '{}' } }] },
      { role: 'tool', id: 'tr-1', tool_call_id: 'tc-1', name: 'read_logs', content: 'DIAG_1 '.repeat(1800) },
      { role: 'assistant', id: 'a1', content: 'first done' },
      { role: 'user', id: 'u2', content: 'second check' },
      { role: 'assistant', id: 'a2-tc', content: null, tool_calls: [{ id: 'tc-2', type: 'function', function: { name: 'read_logs', arguments: '{}' } }] },
      { role: 'tool', id: 'tr-2', tool_call_id: 'tc-2', name: 'read_logs', content: 'DIAG_2 '.repeat(1800) },
      { role: 'assistant', id: 'a2', content: 'second done' },
      { role: 'user', id: 'u3', content: 'summarize now' },
    ];
    const spec = makeRunSpec({
      initialMessages: raw, tools, model: 'tight-12k', contextWindowTokens: 12_000, maxTokens: 1536, maxToolResultChars: 64_000,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    const cm = new ContextManager(spec, makeProvider({ model: 'tight-12k' }));
    const split = cm.elasticSplit(raw);
    // Must NOT stop at index 2 ([system, u1] with zero assistant/tool history); skips to batch 2 (index 6)
    // when batch 2 fits below target, and advances all the way to latestUser (index 9) when batch 2 is also oversized.
    expect(split.end).toBe(6);
    expect(raw.slice(0, split.end).some(m => m.role === 'tool')).toBe(true);
    expect(split.fits).toBe(true);

    raw[7] = { ...raw[7], content: 'DIAG_2 '.repeat(4500) };
    const splitOversized = cm.elasticSplit(raw);
    expect(splitOversized.end).toBe(9);
    expect(splitOversized.fits).toBe(true);
  });

  it('does not proactively compact an unread single-turn tool batch while it still fits inputBudget, but allows forced overflow cut', () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('fixture_read', async () => 'ok', { readOnly: true }));
    const raw: Message[] = [
      { role: 'system', id: 'sys', content: 'Policy.' },
      { role: 'user', id: 'u1', content: 'check database' },
      { role: 'assistant', id: 'a1-tc', content: 'durable narration', tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'fixture_read', arguments: '{}' } }] },
      { role: 'tool', id: 'tr-1', tool_call_id: 'tc-1', name: 'fixture_read', content: 'settled fixture' },
    ];
    // Mirrors controlled-mysql runtime qualification (8192 window, 4096 maxTokens -> inputBudget=3072, where input + maxTokens > inputBudget).
    const spec = makeRunSpec({
      initialMessages: raw, tools, model: 'controlled-mysql', contextWindowTokens: 8192, maxTokens: 4096, maxToolResultChars: 64_000,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    const cm = new ContextManager(spec, makeProvider({ model: 'controlled-mysql' }));
    // Proactive split must NEVER advance to raw.length (4) over an unread tool result when it fits inputBudget.
    expect(cm.elasticSplit(raw).end).toBeLessThan(raw.length);
    expect(cm.shouldCompact(raw)).toBe(false);

    // When the single unread tool result genuinely exceeds inputBudget, hard-budget compaction still activates and can cut raw.length.
    const overflowingRaw: Message[] = [
      raw[0],
      raw[1],
      raw[2],
      { ...raw[3], content: 'HUGE_ROW '.repeat(5000) },
    ];
    expect(cm.shouldCompact(overflowingRaw)).toBe(true);
    expect(cm.elasticSplit(overflowingRaw, msgs => msgs, { force: true }).end).toBe(overflowingRaw.length);
  });
});
