import { describe, expect, it, vi } from 'vitest';
import { AgentRunner } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import { deferred, makeProvider, makeRunSpec, makeTool, makeToolReply } from './test-helpers.js';

const toolProvider = (calls = [{ id: 'call-1', name: 'wait', arguments: {} }]) =>
  makeProvider({ chat: async () => makeToolReply(calls) });
const spec = (tools: ToolRegistry, signal = new AbortController().signal, extra = {}) =>
  makeRunSpec({ tools, maxIterations: 1, maxToolResultChars: 1024, signal, ...extra });

describe('AgentRunner lifecycle', () => {
  it('orders concurrent/exclusive tool batches, passes abort signals, and closes checkpoints on fatal errors', async () => {
    const tools = new ToolRegistry(), order: string[] = [], dFirst = deferred();
    for (const name of ['first', 'second', 'exclusive', 'last']) {
      tools.register(makeTool(name, async () => {
        order.push(`start:${name}`);
        if (name === 'first') await dFirst.promise;
        if (name === 'second') dFirst.resolve();
        order.push(`end:${name}`); return name;
      }, { concurrencySafe: name !== 'exclusive', exclusive: name === 'exclusive' }));
    }
    const r1 = await new AgentRunner(toolProvider(['first', 'second', 'exclusive', 'last'].map(name => ({ id: name, name, arguments: {} }))))
      .run(spec(tools, undefined, { concurrentTools: true }));
    expect(order).toEqual(['start:first', 'start:second', 'end:second', 'end:first', 'start:exclusive', 'end:exclusive', 'start:last', 'end:last']);
    expect(r1.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content])).toEqual(['first', 'second', 'exclusive', 'last'].map(n => [n, n]));

    // Passes abort signal
    const tSig = new ToolRegistry(), ctrl = new AbortController(); let received: AbortSignal | undefined;
    tSig.register(makeTool('wait', async (_p, ctx) => { received = ctx?.signal; return 'done'; }, { concurrencySafe: false }));
    const outSig = await new AgentRunner(toolProvider()).runTool(spec(tSig, ctrl.signal), { id: 'call-1', name: 'wait', arguments: {} }, {});
    expect([outSig.event.status, received]).toEqual(['ok', ctrl.signal]);

    // Closes checkpoint before stopping on fatal tool error
    const tFat = new ToolRegistry(); tFat.register(makeTool('mutate', async () => 'ok', { readOnly: false, concurrencySafe: false }));
    vi.spyOn(tFat, 'execute').mockRejectedValue(new Error('database unavailable'));
    const cps: Record<string, unknown>[] = [];
    const rFat = await new AgentRunner(toolProvider([{ id: 'call-1', name: 'mutate', arguments: {} }])).run(
      spec(tFat, undefined, { failOnToolError: true, checkpointCallback: async (p: Record<string, unknown>) => { cps.push(p); } }),
    );
    expect(rFat.stopReason).toBe('tool_error');
    expect(cps.at(-1)).toMatchObject({ phase: 'tools_completed', pendingToolCalls: [] });
  });

  it('allows distinct sequential/concurrent calls, blocks repeated/alternating identical calls, and redacts loop-guard logs', async () => {
    const tDb = new ToolRegistry(), ex = vi.fn().mockResolvedValue('created');
    tDb.register(makeTool('slide_add_database', ex, { readOnly: false }));
    const runner = new AgentRunner(toolProvider()), counts: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      const o = await runner.runTool(spec(tDb, undefined, { failOnToolError: true }), { id: `call-${i}`, name: 'slide_add_database', arguments: { host: `db-${i}`, port: 3306 } }, counts);
      expect([o.event.status, o.error]).toEqual(['ok', null]);
    }
    expect(ex).toHaveBeenCalledTimes(12);

    ex.mockClear();
    const batch = Array.from({ length: 11 }, (_, i) => ({ id: `call-${i}`, name: 'slide_add_database', arguments: { host: `db-${i}`, port: 3306 } }));
    const rBatch = await new AgentRunner(toolProvider(batch)).run(spec(tDb, undefined, { concurrentTools: true, failOnToolError: true }));
    expect([rBatch.error, rBatch.toolEvents.length, rBatch.toolEvents.every(e => e.status === 'ok'), ex.mock.calls.length]).toEqual([null, 11, true, 11]);

    // Repeated call guard & non-fatal recovery
    const tProbe = new ToolRegistry(); let n = 0;
    tProbe.register(makeTool('probe', async () => 'ok'));
    tProbe.register(makeTool('probe_a', async () => 'same-a'));
    tProbe.register(makeTool('probe_b', async () => 'same-b'));
    tProbe.register(makeTool('probe_live', async () => `sample-${++n}`));
    const cRep: Record<string, number> = {}, sRep = spec(tProbe, undefined, { failOnToolError: true, loopGuardThreshold: 2 });
    expect((await runner.runTool(sRep, { id: '1', name: 'probe', arguments: { id: 7 } }, cRep)).error).toBeNull();
    expect((await runner.runTool(sRep, { id: '2', name: 'probe', arguments: { id: 7 } }, cRep)).error).toBeNull();
    const blk = await runner.runTool(sRep, { id: '3', name: 'probe', arguments: { id: 7 } }, cRep);
    expect([blk.event.detail, String(blk.result).includes('same parameters'), blk.error]).toEqual(['repeated identical tool call blocked', true, null]);
    expect((await runner.runTool(sRep, { id: '4', name: 'probe', arguments: { id: 8 } }, cRep)).event.status).toBe('ok');
    expect((await runner.runTool(sRep, { id: '5', name: 'probe', arguments: { id: 7 } }, cRep)).event.status).toBe('ok');

    // Alternating static A/B blocked at call 11; alternating live retest allowed
    const cAlt: Record<string, number> = {}, sAlt = spec(tProbe, undefined, { loopGuardThreshold: 5 });
    let blockedAt = -1;
    for (let i = 1; i <= 12; i++) {
      const o = await runner.runTool(sAlt, { id: `alt-${i}`, name: i % 2 ? 'probe_a' : 'probe_b', arguments: { target: 1 } }, cAlt);
      if (o.event.detail === 'repeated identical tool call blocked') { blockedAt = i; break; }
    }
    expect(blockedAt).toBe(11);
    const cLive: Record<string, number> = {};
    for (let i = 1; i <= 12; i++) expect((await runner.runTool(sAlt, { id: `live-${i}`, name: i % 2 ? 'probe_live' : 'probe_b', arguments: { target: 1 } }, cLive)).event.status).toBe('ok');

    // Redacts sensitive values in loop-guard logs without conflating refs
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cRed: Record<string, number> = {}, sRed = spec(tProbe, undefined, { loopGuardThreshold: 1 });
    await runner.runTool(sRed, { id: '1', name: 'probe', arguments: { credential_ref: 'ref-a' } }, cRed);
    await runner.runTool(sRed, { id: '2', name: 'probe', arguments: { credential_ref: 'ref-b' } }, cRed);
    await runner.runTool(sRed, { id: '3', name: 'probe', arguments: { credential_ref: 'ref-b' } }, cRed);
    expect([warn.mock.calls.length, warn.mock.calls[0][1]]).toEqual([1, expect.objectContaining({ signature: '{"credential_ref":"[REDACTED]"}' })]);
    warn.mockRestore();
  });

  it('runs at most one tool-disabled repair turn when validateFinalResponse rejects a candidate', async () => {
    const tools = new ToolRegistry();
    tools.register(makeTool('probe', async () => 'ok'));
    const seenToolCounts: number[] = [];
    const seenPrompts: string[] = [];
    let attempt = 0;
    const provider = makeProvider({
      chat: async (messages, defs) => {
        attempt++;
        seenToolCounts.push(defs.length);
        seenPrompts.push(messages.map(m => String(m.content ?? '')).join('\n'));
        return {
          content: attempt === 1 ? '{"bad":true}' : '{"analysisVersion":1,"summary":"repaired"}',
          finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false,
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        };
      },
    });
    const phases: string[] = [];
    const res = await new AgentRunner(provider).run(makeRunSpec({
      tools, maxIterations: 4, maxToolResultChars: 1024,
      checkpointCallback: async p => { if (typeof p.phase === 'string') phases.push(p.phase); },
      validateFinalResponse: content => content.includes('analysisVersion')
        ? { ok: true }
        : { ok: false, repairPrompt: '[Runtime 修复] 缺少 analysisVersion', disableTools: true },
    }));
    expect(res.stopReason).toBe('completed');
    expect(res.finalContent).toBe('{"analysisVersion":1,"summary":"repaired"}');
    expect(attempt).toBe(2);
    expect(seenToolCounts).toEqual([1, 0]);
    expect(seenPrompts[1]).toContain('[Runtime 修复] 缺少 analysisVersion');
    expect(phases).toContain('repair_final_response');
    expect(phases.at(-1)).toBe('final_response');

    // Never loops past 1 repair attempt even if candidate stays invalid
    let badAttempts = 0;
    const alwaysBad = makeProvider({
      chat: async () => {
        badAttempts++;
        return { content: 'still-bad', finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 10, completion_tokens: 10 } };
      },
    });
    const res2 = await new AgentRunner(alwaysBad).run(makeRunSpec({
      tools, maxIterations: 5, maxToolResultChars: 1024,
      validateFinalResponse: () => ({ ok: false, repairPrompt: 'fix json', disableTools: true }),
    }));
    expect(res2.stopReason).toBe('completed');
    expect(badAttempts).toBe(2);
    expect(res2.finalContent).toBe('still-bad');

    // §2.2 Review Defect #6a: insufficient token budget skips repair instead of degrading completed run into partial TOKEN_BUDGET
    let lowBudgetCalls = 0;
    const lowBudgetProvider = makeProvider({
      chat: async () => {
        lowBudgetCalls++;
        return { content: '{"bad":true}', finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 900, completion_tokens: 90 } };
      },
    });
    const resLow = await new AgentRunner(lowBudgetProvider).run(makeRunSpec({
      tools, maxIterations: 4, maxToolResultChars: 1024,
      budgetLimits: { maxToolCalls: 4, maxProviderAttempts: 4, maxTotalTokens: 1050, maxNoProgressSteps: 4 },
      validateFinalResponse: () => ({ ok: false, repairPrompt: 'fix json', disableTools: true }),
    }));
    expect(resLow.stopReason).toBe('completed');
    expect(lowBudgetCalls).toBe(1);

    // §2.2 Review Defect #6b: resuming from a repair_final_response checkpoint preserves attempts=1, forceAnswerOnly=true, and reminder
    let resumedCalls = 0;
    let resumedDefs = -1;
    let resumedSawReminder = false;
    const resumeProvider = makeProvider({
      chat: async (msgs, defs) => {
        resumedCalls++;
        resumedDefs = defs.length;
        resumedSawReminder = msgs.some(m => String(m.content ?? '').includes('PERSISTED_REPAIR_HINT'));
        return { content: 'still-invalid-after-resume', finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 10, completion_tokens: 10 } };
      },
    });
    const resResume = await new AgentRunner(resumeProvider).run(makeRunSpec({
      tools, maxIterations: 5, maxToolResultChars: 1024,
      resumeCheckpoint: { phase: 'repair_final_response', final_repair_v1: { attempts: 1, forceAnswerOnly: true, repairPrompt: 'PERSISTED_REPAIR_HINT' } },
      validateFinalResponse: () => ({ ok: false, repairPrompt: 'should-not-run-twice', disableTools: true }),
    }));
    expect(resResume.stopReason).toBe('completed');
    expect(resumedCalls).toBe(1);
    expect(resumedDefs).toBe(0);
    expect(resumedSawReminder).toBe(true);
  });
});
