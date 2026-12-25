import { expect, it } from 'vitest';
import { AgentRunner } from '../runner.js';
import type { AgentRunSpec, LLMResponse, Message } from '../types.js';
import { makeProvider, makeReply, makeRunSpec } from './test-helpers.js';

const bad = '正在分析数据库状态……\n'.repeat(20);
const resp = (c: string, finishReason = 'stop') => makeReply(c, { finishReason, usage: { prompt_tokens: 2, completion_tokens: 3 } });

async function run(responses: LLMResponse[], overrides: Partial<AgentRunSpec> = {}) {
  const requests: Message[][] = [], checkpoints: unknown[] = [];
  const provider = makeProvider({ model: 'fixture', chatStream: async () => { throw new Error('not streaming'); }, chat: async m => { requests.push(structuredClone(m)); return responses[Math.min(requests.length - 1, responses.length - 1)]; } });
  const result = await new AgentRunner(provider).run(makeRunSpec({ initialMessages: [{ role: 'user', content: '诊断数据库并输出结论' }], model: 'fixture', checkpointCallback: async p => { checkpoints.push(p); }, ...overrides }));
  return { result, requests, checkpoints };
}

it('rejects repetition loops, preserves clean recovery/observe/injection flows, and respects explicit user repetition requests', async () => {
  const rRej = await run([resp(bad)]);
  expect([rRej.result.stopReason, rRej.result.resolution?.reasonCode, rRej.requests.length, JSON.stringify([rRej.result.messages, rRej.requests, rRej.checkpoints]).includes(bad.replaceAll('\n', '\\n'))]).toEqual(['error', 'MODEL_REPETITION_LOOP', 3, false]);

  const rRec = await run([resp(bad), resp('数据库连接正常。')]);
  expect([rRec.result.finalContent, rRec.requests.length, rRec.result.messages]).toEqual(['数据库连接正常。', 2, [{ role: 'user', content: '诊断数据库并输出结论' }, { role: 'assistant', id: expect.stringMatching(/^model_/), content: '数据库连接正常。', tool_calls: undefined }]]);

  const rEmp = await run([resp(''), resp(''), resp(bad)]);
  expect([rEmp.result.stopReason, rEmp.result.resolution?.reasonCode]).toEqual(['error', 'MODEL_REPETITION_LOOP']);

  for (const txt of ['', '好', '是的', 'SELECT 1 UNION ALL SELECT 1;', '{"values":[1,1,1]}']) {
    expect((await run([resp(txt || '正常')])).result.stopReason).toBe('completed');
  }

  const rObs = await run([resp(bad)], { supervisorMode: 'observe' });
  expect([rObs.requests.length, rObs.result.stopReason]).toEqual([1, 'completed']);

  let injected = false;
  const rInj = await run([resp(bad), resp('已处理新要求。')], { injectionCallback: async () => injected ? [] : (injected = true, [{ role: 'user', content: '只检查连接' }]) });
  expect([rInj.result.hadInjections, JSON.stringify([rInj.requests, rInj.checkpoints, rInj.result.messages]).includes('正在分析'), rInj.result.messages.some(m => typeof m.content === 'string' && m.content.includes('只检查连接'))]).toEqual([true, false, true]);

  const rTool = await run([{ ...resp('done'), hasToolCalls: true, toolCalls: [{ id: 'pending', name: 'write', arguments: {} }] }]);
  expect([rTool.result.resolution?.reasonCode, rTool.requests.length, rTool.result.toolsUsed]).toEqual(['UNRESOLVED_TOOL_CALLS', 1, []]);

  const rUsr = await run([resp(bad)], { initialMessages: [{ role: 'user', content: '请重复以下文字二十次：正在分析数据库状态……' }] });
  expect([rUsr.result.stopReason, rUsr.requests.length]).toEqual(['completed', 1]);

  const rMax = await run([resp(bad)], { maxIterations: 1 });
  expect([rMax.requests.length, rMax.result]).toEqual([1, expect.objectContaining({ stopReason: 'max_iterations', finalContent: '', resolution: expect.objectContaining({ kind: 'partial', reasonCode: 'MAX_MODEL_STEPS' }) })]);

  const rHist = await run([resp(bad)], { initialMessages: [{ role: 'user', content: '请重复以下文字二十次' }, { role: 'assistant', content: '旧回复' }, { role: 'user', content: '诊断数据库' }] });
  expect(rHist.result.resolution?.reasonCode).toBe('MODEL_REPETITION_LOOP');
});
