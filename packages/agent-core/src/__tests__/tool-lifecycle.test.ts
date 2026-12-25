import { afterEach, expect, it, vi } from 'vitest';
import { ToolExecutor, executeTools } from '../runtime/tool-executor.js';
import { ToolRegistry } from '../tool-registry.js';
import type { AgentRunSpec } from '../types.js';
import { normalizeToolEvent, buildToolPreview, type ToolLifecycleEvent } from '../tool-stream.js';
import { deferred, makeRunSpec, makeTool } from './test-helpers.js';

const spec = (tools: ToolRegistry, onToolEvent: AgentRunSpec['onToolEvent']) =>
  makeRunSpec({ initialMessages: [], model: 'fixture', tools, maxIterations: 3, concurrentTools: true, onToolEvent });
const call = (id: string) => ({ id, name: 'query', arguments: { id } });
afterEach(() => { vi.useRealTimers(); });

it('tracks parallel tool lifecycles, failures, loop-guard blocks, unknown timeouts, and pre-cancelled calls', async () => {
  const tools = new ToolRegistry(), dSlow = deferred(), dFast = deferred();
  tools.register(makeTool('query', async (args, ctx) => {
    await ctx?.progressCallback?.({ toolCallId: 'forged', completed: 1, total: 2 });
    if (args.id === 'slow') await dSlow.promise;
    return { rows: [args.id] };
  }));
  const ev1: ToolLifecycleEvent[] = [];
  const pend = executeTools(spec(tools, e => { ev1.push(e); if (e.toolCallId === 'fast' && e.phase === 'settled') dFast.resolve(); }), [call('slow'), call('fast')], {}, 1, new ToolExecutor());
  await dFast.promise;
  expect([ev1.find(e => e.toolCallId === 'slow' && e.phase === 'settled'), ev1.filter(e => e.progress).map(e => e.toolCallId)]).toEqual([undefined, ['slow', 'fast']]);
  dSlow.resolve();
  expect([(await pend).events.map(e => e.toolCallId), ev1.filter(e => e.toolCallId === 'fast').map(e => e.phase)]).toEqual([['slow', 'fast'], ['planned', 'queued', 'running', 'running', 'settled']]);

  const tErr = new ToolRegistry(), exErr = vi.fn(async () => ({ success: false, error: 'denied' }));
  tErr.register(makeTool('query', exErr));
  const ev2: ToolLifecycleEvent[] = [], s2 = { ...spec(tErr, e => { ev2.push(e); }), loopGuardThreshold: 1 }, counts = {}, exec = new ToolExecutor();
  expect((await exec.runTool(s2, call('a'), counts)).event.status).toBe('error');
  await exec.runTool(s2, { ...call('b'), arguments: call('a').arguments }, counts);
  expect([exErr.mock.calls.length, ev2.filter(e => e.toolCallId === 'b').map(e => e.phase)]).toEqual([1, ['settled']]);
  tErr.register(makeTool('query', async () => { throw new Error('broken'); }));
  expect((await exec.runTool(s2, call('c'), {})).event).toMatchObject({ toolCallId: 'c', status: 'error' });

  vi.useFakeTimers();
  const tTo = new ToolRegistry(), dTo = deferred<unknown>(); let prog!: (e: Record<string, unknown>) => Promise<void> | void;
  tTo.register(makeTool('query', async (_a, ctx) => { prog = ctx!.progressCallback!; return dTo.promise; }));
  const ev3: ToolLifecycleEvent[] = [];
  const pTo = new ToolExecutor().runTool({ ...spec(tTo, e => { ev3.push(e); }), toolTimeoutMs: 20, onToolExecution: () => {} }, call('a'), {});
  await vi.advanceTimersByTimeAsync(21);
  expect((await pTo).event.outcome).toBe('unknown');
  const len = ev3.length; await prog({ completed: 2 }); dTo.resolve('late success'); await vi.advanceTimersByTimeAsync(0);
  expect(ev3).toHaveLength(len);
  vi.useRealTimers();

  const ctrl = new AbortController(); ctrl.abort(); const ev4: ToolLifecycleEvent[] = [];
  await new ToolExecutor().runTool({ ...spec(new ToolRegistry(), e => { ev4.push(e); }), signal: ctrl.signal }, call('a'), {});
  expect(ev4).toMatchObject([{ phase: 'settled', outcome: 'cancelled', toolCallId: 'a' }]);
});

it('validates wire events, redacts/bounds previews, and preserves list_resources refs without depth truncation', () => {
  const start = { type: 'tool_start', toolCallId: 'a', toolName: 'query', occurredAt: 1, args: {} };
  expect(normalizeToolEvent(start)).toMatchObject({ name: 'query', phase: 'running' });
  for (const invalid of [{ ...start, toolCallId: '' }, { ...start, toolName: 1 }, { ...start, occurredAt: NaN }, { ...start, args: [] },
    { ...start, outcome: 'success' }, { ...start, sequence: -1 }, { ...start, type: 'tool_state', phase: 'fake' },
    { ...start, type: 'tool_progress', progress: null }, { ...start, type: 'tool_error', error: {} },
    { ...start, type: 'tool_result', preview: { kind: 'text', text: 'x'.repeat(4097), truncated: true } },
    { type: 'tool_start', toolName: 'query', args: {} }]) expect(normalizeToolEvent(invalid)).toBeNull();

  const sensitive: Record<string, unknown> = { ['pass' + 'word']: 'hidden', nested: { ['api_' + 'key']: 'hidden', ['tok' + 'en']: 'hidden' }, rows: Array.from({ length: 1000 }, () => 'x'.repeat(1000)) };
  const preview = buildToolPreview(sensitive, 'a');
  expect([preview.kind, preview.text.length <= 4096, preview.text.includes('hidden'), preview.truncated, preview.detailsRef]).toEqual(['json', true, false, true, { kind: 'tool-call', toolCallId: 'a' }]);
  expect(buildToolPreview('tok' + 'en=hidden Bearer hidden-' + 'secret', 'a').text).not.toContain('hidden');
  const circular: Record<string, unknown> = {}; circular.self = circular;
  expect(buildToolPreview(circular, 'a').text).toContain('[CIRCULAR]');

  const payload = { success: true, data: { items: [{ resource: { type: 'instance', id: 1 }, label: 'mysql3306', status: 'active' }, { resource: { type: 'server', id: 6 }, label: '麒麟 Linux', status: 'online' }, { resource: { type: 'network_device', id: 3 }, label: 'core-sw-01', status: 'online' }], truncated: false } };
  const resPrev = buildToolPreview(payload, 'res-list');
  expect([resPrev.truncated, JSON.parse(resPrev.text)]).toEqual([false, payload]);
});
