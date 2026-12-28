import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ContextBuilder } from '../context.js';
import { currentTime } from '../context-block.js';
import { projectProviderMessages } from '../message-parts.js';
import { fitOutputCap } from '../model-context.js';
import { AgentRunner, NoopHook } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import { estimateAdaptivePromptTokens, estimateAdaptiveTextTokens } from '../token-estimation.js';
import { autoCompact, validateSummaryRecord } from '../runtime/auto-compact.js';
import { ContextManager, pruneToolResults, sliceHeadTailCodePoints } from '../runtime/context-manager.js';
import { RapidRefill } from '../runtime/rapid-refill.js';
import { exponentialJitterBackoffMs, RecoveryPolicy } from '../runtime/recovery-policy.js';
import type { LLMResponse, Message } from '../types.js';
import { makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply } from './test-helpers.js';

describe('Phase 1 & 2 agent-core runtime upgrades', () => {
  it('places memory after history and buckets runtime timestamps for KV prefix stability', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-ctx-'));
    try {
      const builder = new ContextBuilder(tmp, {
        memoryRetrieval: async () => ({
          status: 'ok', count: 1, tokens: 30, method: 'utf8-upper-bound',
          limits: { maxCount: 2, maxTokens: 1000, maxRecords: 100, maxQueryBytes: 1024 },
          items: [{ id: 'm1', kind: 'fact', subject: 'db', content: 'Primary is mysql 8.4', evidence: 'user_statement', status: 'active', sources: [{ id: 's1', hash: 'h1' }] }],
        }),
      });
      const blocks = await builder.buildBlocks(
        [{ role: 'user', content: 'old q' }, { role: 'assistant', content: 'old a' }],
        'new q',
        undefined,
        { memoryScope: { workspaceId: 'w', actorId: 'a', sessionId: 's' } },
      );
      expect(blocks.map(b => b.kind)).toEqual(['policy', 'history', 'memory', 'runtime', 'current_user']);
      const t1 = currentTime(new Date('2026-12-28T10:12:03.123Z'), { bucketMinutes: 10 });
      const t2 = currentTime(new Date('2026-12-28T10:19:59.999Z'), { bucketMinutes: 10 });
      expect(t1).toBe(t2);
      expect(t1).toContain('2026-12-28T10:10Z');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('calibrates CJK token density, anchors to provider usage, prices vision media, and fits output cap dynamically', () => {
    const cjk = '数据库主从同步延迟排查与慢查询优化报告'.repeat(10);
    expect(estimateAdaptiveTextTokens(cjk)).toBeLessThan(Buffer.byteLength(cjk, 'utf8') * 0.5);

    expect(fitOutputCap(32_768, 128_000, 20_000)).toBe(32_768);
    expect(fitOutputCap(32_768, 32_000, 28_000)).toBe(3_000);
    expect(fitOutputCap(32_768, 32_000, 31_500)).toBe(1_024);

    const provider = Object.assign(makeProvider({ model: 'deepseek-flash' }), {
      getModelCapabilities: () => ({
        model: 'deepseek-flash', contextWindowTokens: 128_000, maxOutputTokens: 32_768,
        supportsTools: true, supportsVision: true, source: 'configuration' as const, version: 'test/v1',
      }),
    });
    const baseMsgs: Message[] = [{ role: 'user', content: 'hello world' }];
    const cm = new ContextManager(makeRunSpec({
      initialMessages: baseMsgs, model: 'deepseek-flash', maxTokens: 4096,
      contextPolicy: { tokenMeter: 'anchored', dynamicOutputCap: true },
    }), provider);
    cm.observeProviderUsage(baseMsgs, { prompt_tokens: 500, completion_tokens: 20 });
    expect(cm.estimation).toBe('estimated');
    const anchored = cm.estimate([...baseMsgs, { role: 'assistant', content: 'short reply' }]);
    expect(anchored.method).toBe('exact');
    expect(anchored.tokens).toBeGreaterThan(500);
    expect(anchored.tokens).toBeLessThan(600);

    // Vision model accepts calibrated image blocks instead of slamming tokens = contextWindowTokens
    const imgMsgs: Message[] = [{
      role: 'user',
      content: [{ type: 'text', text: 'check screenshot' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' }, _meta: { tokens: 1200 } }],
    }];
    expect(estimateAdaptivePromptTokens(imgMsgs, [], 'deepseek-flash').tokens).toBeGreaterThanOrEqual(1200);
    expect(() => cm.assertFits(imgMsgs)).not.toThrow();
  });

  it('runs KV-cache-preserving markdown compaction with bounded pins, legacy v1 read compat, and graceful pressure failure', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('discover_database_endpoints', async () => 'ok'));
    const raw: Message[] = [
      { role: 'system', content: 'You are Slide ops assistant.' },
      ...Array.from({ length: 12 }, (_, i) => ([
        { role: 'user' as const, content: `Check subnet ${i}: ${'payload '.repeat(80)}` },
        { role: 'assistant' as const, content: null, tool_calls: [{ id: `tc-${i}`, type: 'function', function: { name: 'discover_database_endpoints', arguments: JSON.stringify({ cidr: `10.17.${i}.0/24` }) } }] },
        { role: 'tool' as const, tool_call_id: `tc-${i}`, name: 'discover_database_endpoints', content: `Found hosts in 10.17.${i}.0/24: ${'host '.repeat(200)}` },
        { role: 'assistant' as const, content: `Completed subnet ${i}.` },
      ])).flat(),
      { role: 'user', content: 'summarize remaining hosts' },
    ];
    const spec = makeRunSpec({
      initialMessages: raw, model: 'deepseek-flash', tools, maxIterations: 4,
      contextWindowTokens: 32_000, maxTokens: 4096,
      checkpointCallback: async () => {},
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
    });
    const seenCalls: Array<{ messages: Message[]; tools: unknown[] }> = [];
    const provider = Object.assign(makeProvider({
      model: 'deepseek-flash',
      chatStream: async (messages, callTools) => {
        seenCalls.push({ messages: structuredClone(messages), tools: [...callTools] });
        return makeReply('<compacted-summary>\n**当前目标**：盘点网段主机\n**已完成**：完成 10.17.0-11 扫描\n</compacted-summary>', {
          usage: { prompt_tokens: 4000, completion_tokens: 120, cached_tokens: 3500 },
        });
      },
    }), {
      getModelCapabilities: () => ({
        model: 'deepseek-flash', contextWindowTokens: 32_000, maxOutputTokens: 16_384,
        supportsTools: true, source: 'configuration' as const, version: 'test/v1',
        reasoning: { protocol: 'deepseek_thinking' as const, levels: ['none', 'low', 'high'], defaultLevel: 'low' },
      }),
    });
    const manager = new ContextManager(spec, provider);
    await autoCompact(manager, raw, provider, new RecoveryPolicy(), new RapidRefill(undefined, 5), async () => {});

    // Reuses conversation tools and system prompt for KV prefix cache hit
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0].tools).toHaveLength(1);
    expect(seenCalls[0].messages[0]).toMatchObject({ role: 'system', content: 'You are Slide ops assistant.' });
    expect(manager.summary).toMatchObject({ schemaVersion: 2, format: 'markdown' });
    expect(manager.summary?.markdown).toContain('盘点网段主机');

    // Bounded pins do NOT accumulate settled historical tool call argument tables
    const projected = manager.project(raw);
    expect(JSON.stringify(projected)).not.toContain('result_recorded_not_success_assertion');

    // Round-trips both v2 markdown and legacy v1 structured JSON summary records
    expect(validateSummaryRecord(manager.summary)).toEqual(manager.summary);
    const legacyV1 = {
      schemaVersion: 1, sourceStart: 0, sourceEnd: 3, sourceHash: 'a'.repeat(64),
      summary: { goal: ['inspect'], constraints: [], done: [], pending: [], evidence: [], uncertain: [] },
    };
    expect(validateSummaryRecord(legacyV1)).toMatchObject({ schemaVersion: 1, summary: legacyV1.summary });

    // Graceful pressure compaction failure continues the turn instead of aborting
    let mainCalls = 0;
    const flakyProvider = Object.assign(makeProvider({
      model: 'deepseek-flash',
      chat: async () => { mainCalls++; return makeReply('Recovered without killing turn'); },
      chatStream: async () => ({ ...makeReply(''), finishReason: 'error', error: 'summary transient fail', errorKind: 'provider_error' }),
    }), {
      getModelCapabilities: () => ({
        model: 'deepseek-flash', contextWindowTokens: 32_000, maxOutputTokens: 16_384,
        supportsTools: true, source: 'configuration' as const, version: 'test/v1',
      }),
    });
    const r = await new AgentRunner(flakyProvider).run({
      ...spec,
      contextPolicy: { ...spec.contextPolicy, watermark: 0.15, target: 0.05 },
    });
    expect(r.stopReason).toBe('completed');
    expect(r.finalContent).toBe('Recovered without killing turn');
    expect(mainCalls).toBe(1);
  });

  it('prunes all ops tools safely on Unicode code points and preserves head + tail', () => {
    const emojiStr = '头部数据🚀'.repeat(400) + 'MIDDLE'.repeat(500) + '尾部错误码🔥ERR_999';
    const sliced = sliceHeadTailCodePoints(emojiStr, 300);
    expect(Array.from(sliced).length).toBeLessThanOrEqual(300);
    expect(sliced).toContain('头部数据🚀');
    expect(sliced).toContain('尾部错误码🔥ERR_999');
    expect(() => encodeURIComponent(sliced)).not.toThrow();

    const msgs: Message[] = Array.from({ length: 8 }, (_, i) => ({
      role: 'tool',
      tool_call_id: `call-${i}`,
      name: 'discover_database_endpoints',
      content: `HEAD_${i} ` + 'x'.repeat(3000) + ` TAIL_${i}`,
    }));
    const pruned = pruneToolResults(msgs, { keepRecent: 2 });
    expect(String(pruned[0].content)).toContain('older output pruned');
    expect(String(pruned[0].content)).toContain('HEAD_0');
    expect(String(pruned[0].content)).toContain('TAIL_0');
    expect(pruned[7].content).toBe(msgs[7].content);
  });

  it('returns non-fatal structured TOOL_TIMEOUT for read-only tools, aborts write-tool timeouts to prevent replay, and retries step-1 transient errors', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('slow_read', async (_p, ctx) => new Promise((_r, rej) => {
      ctx?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }), { readOnly: true, timeoutMs: 20 }));
    tools.register(makeTool('slow_write', async (_p, ctx) => new Promise((_r, rej) => {
      ctx?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }), { readOnly: false, timeoutMs: 20 }));

    let step = 0;
    const seenToolMsgs: string[] = [];
    const readProvider = makeProvider({
      chat: async msgs => {
        step++;
        if (step === 1) {
          // Step-1 transient 429 before any output streamed should retry cleanly even without checkpoint anchor
          return { ...makeReply(''), finishReason: 'error', error: 'rate limited', providerStatus: 429, retryAfterMs: 1 };
        }
        if (step === 2) return makeToolReply([{ id: 't1', name: 'slow_read', arguments: {} }]);
        seenToolMsgs.push(String(msgs.find(m => m.tool_call_id === 't1')?.content));
        return makeReply('Handled read timeout gracefully');
      },
    });
    const readRes = await new AgentRunner(readProvider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: 'run read ops' }],
      tools, maxIterations: 6, toolTimeoutMode: 'return-error', toolTimeoutGraceMs: 50,
      recoveryLimits: { total: 12, stream: 5 },
      hook: new NoopHook(),
    }));
    expect(readRes.stopReason).toBe('completed');
    expect(readRes.finalContent).toBe('Handled read timeout gracefully');
    expect(seenToolMsgs[0]).toContain('TOOL_TIMEOUT');
    expect(seenToolMsgs[0]).toContain('只读工具');

    // Write tool timeout MUST still abort the turn with TOOL_TIMEOUT so hanging mutations are never auto-replayed
    let writeSteps = 0;
    const writeProvider = makeProvider({
      chat: async () => {
        writeSteps++;
        return makeToolReply([{ id: 'tw', name: 'slow_write', arguments: {} }]);
      },
    });
    const writeRes = await new AgentRunner(writeProvider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: 'run write ops' }],
      tools, maxIterations: 6, toolTimeoutMode: 'return-error', toolTimeoutGraceMs: 50,
      hook: new NoopHook(),
    }));
    expect(writeRes.resolution?.reasonCode).toBe('TOOL_TIMEOUT');
    expect(writeSteps).toBe(1);

    // Backoff respects exponential growth + jitter + retryAfterMs floor
    expect(exponentialJitterBackoffMs(1, undefined, () => 0.5)).toBe(1000);
    expect(exponentialJitterBackoffMs(3, undefined, () => 0.5)).toBe(4000);
    expect(exponentialJitterBackoffMs(1, 5000, () => 0.5)).toBe(5000);
  });

  it('exempts pollingSafe tools from hard repeat blocking and emits progressive reminder on normal tools', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('poll_status', async () => 'running', { readOnly: true, pollingSafe: true }));
    tools.register(makeTool('normal_lookup', async () => 'same', { readOnly: true }));
    const runner = new AgentRunner(makeProvider());
    const counts: Record<string, number> = {};
    const runSpec = makeRunSpec({ tools, loopGuardThreshold: 5 });
    for (let i = 0; i < 9; i++) {
      const out = await runner.runTool(runSpec, { id: `p-${i}`, name: 'poll_status', arguments: { id: 1 } }, counts);
      expect(out.event.status).toBe('ok');
      if (i >= 7) expect(String(out.result)).toContain('轮询');
    }
    const counts2: Record<string, number> = {};
    const out3 = await (async () => {
      await runner.runTool(runSpec, { id: 'n-1', name: 'normal_lookup', arguments: { a: 1 } }, counts2);
      await runner.runTool(runSpec, { id: 'n-2', name: 'normal_lookup', arguments: { a: 1 } }, counts2);
      return runner.runTool(runSpec, { id: 'n-3', name: 'normal_lookup', arguments: { a: 1 } }, counts2);
    })();
    expect(out3.event.status).toBe('ok');
    expect(String(out3.result)).toContain('已连续 3 次');
  });

  it('stamps replayModel/replayProvider on tool-turn messages, strips cross-model reasoning, and shares anchored ContextManager in ModelStep', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('ping_db', async () => 'ok', { readOnly: true }));

    // 1. Verify TurnLoop stamps replayModel + replayProvider on tool-turn assistant messages
    let turn = 0;
    const capturedHistories: Message[][] = [];
    const providerA = Object.assign(makeProvider({
      model: 'model-a',
      chat: async msgs => {
        capturedHistories.push(structuredClone(msgs));
        turn++;
        if (turn === 1) {
          return {
            ...makeToolReply([{ id: 'c1', name: 'ping_db', arguments: {} }]),
            reasoningContent: 'model-a private chain',
            _extra: { reasoning_content: 'model-a private chain', thinking_blocks: [{ type: 'thinking', signature: 'sig-a' }] },
          } as any;
        }
        return makeReply('done');
      },
    }), {
      getProviderIdentity: () => 'openai:https://provider-a.invalid',
      getModelCapabilities: () => ({
        model: 'model-a', contextWindowTokens: 8192, maxOutputTokens: 2048,
        supportsTools: true, reasoning: { protocol: 'deepseek_thinking' as const },
        source: 'configuration' as const, version: 'test/v1',
      }),
    });
    const runRes = await new AgentRunner(providerA).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: 'check' }],
      tools, model: 'model-a', maxIterations: 4, hook: new NoopHook(),
    }));
    const toolTurnAsst = runRes.messages.find(m => m.role === 'assistant' && m.tool_calls?.length);
    expect(toolTurnAsst?.replayModel).toBe('model-a');
    expect(toolTurnAsst?.replayProvider).toBe('openai:https://provider-a.invalid');

    // Cross-model AND cross-provider projection MUST strip reasoning_content and thinking_blocks
    const sameModelProj = projectProviderMessages(
      [{ role: 'user', content: 'check' }, toolTurnAsst!, { role: 'tool', tool_call_id: 'c1', content: 'ok' }],
      { supportsVision: false, reasoning: 'tool-turn', targetModel: 'model-a', targetProvider: 'openai:https://provider-a.invalid' },
    );
    expect(sameModelProj[1].reasoning_content).toBe('model-a private chain');

    const diffModelProj = projectProviderMessages(
      [{ role: 'user', content: 'check' }, toolTurnAsst!, { role: 'tool', tool_call_id: 'c1', content: 'ok' }],
      { supportsVision: false, reasoning: 'tool-turn', targetModel: 'model-b', targetProvider: 'openai:https://provider-a.invalid' },
    );
    expect(diffModelProj[1].reasoning_content).toBeUndefined();
    expect(diffModelProj[1].thinking_blocks).toBeUndefined();

    const diffProviderProj = projectProviderMessages(
      [{ role: 'user', content: 'check' }, toolTurnAsst!, { role: 'tool', tool_call_id: 'c1', content: 'ok' }],
      { supportsVision: false, reasoning: 'tool-turn', targetModel: 'model-a', targetProvider: 'anthropic:https://provider-b.invalid' },
    );
    expect(diffProviderProj[1].reasoning_content).toBeUndefined();
    expect(diffProviderProj[1].thinking_blocks).toBeUndefined();

    // 2. Anchored ContextManager shared into ModelStep prevents false CONTEXT_UNRECOVERABLE
    // when provider reports lower true prompt_tokens than un-anchored heuristic
    let anchoredSteps = 0;
    const denseAscii = 'SELECT * FROM t WHERE id = 1; '.repeat(450); // ~13.5k chars -> un-anchored heuristic > 4000 tokens
    const anchoredProvider = Object.assign(makeProvider({
      model: 'compact-model',
      chat: async () => {
        anchoredSteps++;
        if (anchoredSteps === 1) {
          return { ...makeToolReply([{ id: 'a1', name: 'ping_db', arguments: {} }]), usage: { prompt_tokens: 1200, completion_tokens: 50 } };
        }
        return { ...makeReply('anchored ok'), usage: { prompt_tokens: 1350, completion_tokens: 20 } };
      },
    }), {
      getModelCapabilities: () => ({
        model: 'compact-model', contextWindowTokens: 6000, maxOutputTokens: 1500,
        supportsTools: true, source: 'configuration' as const, version: 'test/v1',
      }),
    });
    const anchoredRes = await new AgentRunner(anchoredProvider).run(makeRunSpec({
      initialMessages: [{ role: 'user', content: denseAscii }],
      tools, model: 'compact-model', maxTokens: 1500, contextWindowTokens: 6000, maxIterations: 4,
      contextPolicy: { compactionMode: 'cache-friendly', tokenMeter: 'anchored', dynamicOutputCap: true },
      hook: new NoopHook(),
    }));
    expect(anchoredRes.stopReason).toBe('completed');
    expect(anchoredRes.finalContent).toBe('anchored ok');
    expect(anchoredSteps).toBe(2);
  });
});
