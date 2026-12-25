import { expect, it } from 'vitest';
import { AgentRunner, NoopHook } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import type { RuntimeEvent } from '../index.js';
import { makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply, StreamingHook } from './test-helpers.js';

const failStream = async () => { throw new Error('unused'); };

it('correlates ordered recovery, observe mode, concurrent tools, observer errors, tool deltas, and single rejection callbacks', async () => {
  const ev1: RuntimeEvent[] = []; let n1 = 0;
  await new AgentRunner(makeProvider({ model: 'fixture', chatStream: failStream, chat: async () => makeReply(++n1 === 1 ? 'secret-user-prose'.repeat(20) : '正常') }))
    .run(makeRunSpec({ initialMessages: [{ role: 'user', content: 'private-user-text' }], model: 'secret-model', maxIterations: 5, maxToolResultChars: 100, runtimeRunId: '00000000-0000-0000-0000-000000000001', onRuntimeEvent: e => { ev1.push(e); } }));
  expect([ev1.map(e => e.type), new Set(ev1.map(e => e.runId)).size, new Set(ev1.map(e => e.turnId)).size, ev1.map(e => e.sequence), JSON.stringify(ev1).match(/secret|private/)]).toEqual([
    ['model.start', 'candidate.reject', 'stream.reset', 'recovery.start', 'model.start', 'response.ready'], 1, 1, [1, 2, 3, 4, 5, 6], null,
  ]);
  expect(ev1.at(-1)).toMatchObject({ unknownRequests: 2, recoveryCount: 1 });

  for (const onRuntimeEvent of [() => { throw new Error('observer'); }, async () => { throw new Error('observer'); }]) {
    expect((await new AgentRunner(makeProvider({ model: 'fixture', chatStream: failStream, chat: async () => makeReply('ok') })).run(makeRunSpec({ initialMessages: [], maxIterations: 1, maxToolResultChars: 100, onRuntimeEvent }))).stopReason).toBe('completed');
  }

  const evObs: RuntimeEvent[] = []; let obsCalls = 0;
  const rObs = await new AgentRunner(makeProvider({ model: 'fixture', chatStream: failStream, chat: async () => { obsCalls++; return makeReply('正在分析数据库状态……\n'.repeat(20)); } }))
    .run(makeRunSpec({ initialMessages: [], maxIterations: 4, maxToolResultChars: 100, supervisorMode: 'observe', onRuntimeEvent: e => { evObs.push(e); } }));
  expect([rObs.stopReason, obsCalls, evObs.map(e => e.type)]).toEqual(['completed', 1, ['model.start', 'candidate.observe_repetition', 'response.ready']]);

  const evTool: RuntimeEvent[] = []; let tc = 0; const t1 = new ToolRegistry();
  t1.register(makeTool('read', async () => 'evidence'));
  await new AgentRunner(makeProvider({ model: 'fixture', chatStream: failStream, chat: async () => tc++ ? makeReply('ok') : makeToolReply([1, 2].map(n => ({ id: `private-${n}`, name: 'read', arguments: { secret: n } }))) }))
    .run(makeRunSpec({ initialMessages: [], tools: t1, maxIterations: 4, maxToolResultChars: 100, onRuntimeEvent: e => { evTool.push(e); } }));
  expect([evTool.filter(e => e.type === 'tool.start').map(e => e.toolIndex), evTool.filter(e => e.type === 'tool.returned').map(e => e.toolIndex).sort(), /private|secret/.test(JSON.stringify(evTool))]).toEqual([[1, 2], [1, 2], false]);

  const deltas: Record<string, unknown>[] = [];
  class ToolDeltaHook extends StreamingHook { async onToolInput(_ctx: any, d: Record<string, unknown>) { deltas.push(d); } }
  let sc = 0; const t2 = new ToolRegistry(); t2.register(makeTool('inspect', async () => 'done'));
  const rStr = await new AgentRunner(makeProvider({ model: 'fixture', chat: failStream, chatStream: async (_m, _t, cb) => {
    if (sc++ === 0) { await cb.onToolCallDelta?.({ index: 0, id: 'tc-1', name: 'inspect', argumentsChunk: '{"k":1}' }); return makeToolReply([{ id: 'tc-1', name: 'inspect', arguments: { k: 1 } }]); }
    await cb.onContentDelta('all good'); return makeReply('all good');
  } })).run(makeRunSpec({ initialMessages: [{ role: 'user', content: 'run inspect' }], tools: t2, hook: new ToolDeltaHook(), maxIterations: 4, maxToolResultChars: 100 }));
  expect([rStr.stopReason, deltas.length > 0, deltas[0]]).toEqual(['completed', true, expect.objectContaining({ id: 'tc-1', name: 'inspect' })]);

  let rejectCount = 0;
  const rRej = await new AgentRunner(makeProvider({ model: 'fixture', chatStream: failStream, chat: async () => makeReply('重复输出片段用于触发监督拒收。'.repeat(25)) }))
    .run(makeRunSpec({ initialMessages: [{ role: 'user', content: 'test' }], hook: Object.assign(new NoopHook(), { onCandidateRejected: async () => { rejectCount++; } }), maxIterations: 1, maxToolResultChars: 100 }));
  expect([rRej.stopReason !== 'completed', rejectCount]).toEqual([true, 1]);
});
