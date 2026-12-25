import { expect, it } from 'vitest';
import { ContextManager, estimatePromptTokens, normalizeToolGroups } from '../runtime/context-manager.js';
import { ToolRegistry } from '../tool-registry.js';
import { AgentRunner } from '../runner.js';
import type { AgentRunSpec, Message } from '../types.js';
import { makeProvider, makeRunSpec } from './test-helpers.js';

const spec = (extra: Partial<AgentRunSpec> = {}) => makeRunSpec({ initialMessages: [], maxIterations: 2, contextWindowTokens: 8000, maxTokens: 500, ...extra });
const call: Message = { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }, { id: 'b', type: 'function', function: { name: 'write', arguments: '{}' } }] };

it('estimates conservatively, normalizes tool groups, bounds giant results, and protects recent batches & admission boundaries', async () => {
  expect(estimatePromptTokens([{ role: 'user', content: '中文'.repeat(1000) }], [])).toBeGreaterThanOrEqual(6000);
  expect(estimatePromptTokens([], [{ description: 'x'.repeat(9000) }])).toBeGreaterThanOrEqual(9000);
  expect(estimatePromptTokens([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/a.png' } }] }], [])).toBeGreaterThanOrEqual(4096);

  const normIn: Message[] = [{ role: 'tool', tool_call_id: 'orphan', content: 'bad' }, call, { role: 'tool', tool_call_id: 'a', content: 'ok' }, { role: 'tool', tool_call_id: 'a', content: 'duplicate' }, { role: 'user', content: 'next' }];
  const bNorm = structuredClone(normIn), norm = normalizeToolGroups(normIn);
  expect([norm.map(m => m.role), norm[2], normIn]).toEqual([['assistant', 'tool', 'tool', 'user'], expect.objectContaining({ tool_call_id: 'b' }), bNorm]);

  const giantIn: Message[] = [{ role: 'user', content: 'goal' }, call, { role: 'tool', tool_call_id: 'a', content: '中'.repeat(10000) }];
  const cm = new ContextManager(spec()); cm.assertFits(cm.project(giantIn));
  expect(JSON.stringify(giantIn)).toContain('中'.repeat(10000));

  let calls = 0; const forbid = async () => { calls++; throw new Error('dispatch'); };
  expect([(await new AgentRunner(makeProvider({ chat: forbid, chatStream: forbid })).run(spec({ initialMessages: [{ role: 'user', content: '中'.repeat(10000) }] }))).resolution?.reasonCode, calls]).toEqual(['CONTEXT_UNRECOVERABLE', 0]);

  for (const kind of ['schema', 'throw']) {
    const tools = new ToolRegistry(); tools.getDefinitions = () => [{ name: 'huge', description: 'x'.repeat(9000), parameters: { type: 'object', properties: {} } }];
    const res = await new AgentRunner(makeProvider({ chat: forbid, chatStream: forbid, countPromptTokens: kind === 'throw' ? () => { throw new Error('broken tokenizer'); } : undefined })).run(spec({ tools, initialMessages: [{ role: 'user', content: 'hi' }] }));
    expect([calls, res.resolution?.reasonCode]).toEqual([0, 'CONTEXT_UNRECOVERABLE']);
  }

  const rawLong: Message[] = [{ role: 'system', content: 'read only' }, { role: 'user', content: 'goal db-42' }];
  for (let i = 0; i < 5; i++) rawLong.push({ role: 'assistant', content: null, tool_calls: [{ id: String(i), type: 'function', function: { name: 'inspect', arguments: '{"id":"db-42"}' } }] }, { role: 'tool', tool_call_id: String(i), content: `evidence-${i}` });
  const spLong = new ContextManager(spec()).split(rawLong);
  expect([spLong.end, spLong.retained.length, JSON.stringify(spLong.pins).includes('result_recorded_not_success_assertion')]).toEqual([8, 4, true]);
  expect(spLong.pins).toContainEqual(rawLong[1]);

  const rawDur: Message[] = [{ role: 'system', content: 'Read only' }, { role: 'user', content: 'inspect db-42' }];
  for (let i = 0; i < 3; i++) rawDur.push({ role: 'assistant', content: null, tool_calls: [{ id: `read-${i}`, type: 'function', function: { name: 'inspect', arguments: '{"id":"db-42"}' } }] }, { role: 'tool', tool_call_id: `read-${i}`, content: `evidence-${i}` });
  const bDur = structuredClone(rawDur), spDur = new ContextManager(spec({ checkpointCallback: async () => {}, contextPolicy: { recentToolBatches: 1 } })).split(rawDur);
  expect([spDur.end, spDur.retained, JSON.stringify(spDur.pins).includes('read-0'), JSON.stringify(spDur.pins).includes('read-1'), rawDur]).toEqual([6, rawDur.slice(6), true, true, bDur]);
  expect(() => new ContextManager(spec({ contextPolicy: { recentToolBatches: 1 } }))).toThrow();
  expect(() => new ContextManager(spec({ checkpointCallback: async () => {}, contextPolicy: { recentToolBatches: 0 } as any }))).toThrow();

  const latest: Message[] = [call, { role: 'tool', tool_call_id: 'a', content: 'evidence-a' }, { role: 'tool', tool_call_id: 'b', content: 'evidence-b' }];
  const rawLat: Message[] = [{ role: 'system', content: 'Read only' }, { role: 'user', content: 'original goal' }, ...latest, { role: 'user', content: 'continue checking' }];
  const bLat = structuredClone(rawLat), spLat = new ContextManager(spec({ checkpointCallback: async () => {}, contextPolicy: { recentToolBatches: 1 } })).split(rawLat);
  expect([spLat.end, spLat.retained, rawLat]).toEqual([2, [...latest, rawLat.at(-1)], bLat]);
  expect(spLat.pins).toEqual(expect.arrayContaining([rawLat[0], rawLat[1]]));

  const lateTools = new ToolRegistry();
  const rLate = await new AgentRunner(makeProvider({ chat: forbid, chatStream: forbid })).run(spec({ tools: lateTools, initialMessages: [{ role: 'user', content: 'hi' }], checkpointCallback: async () => { lateTools.getDefinitions = () => [{ name: 'late', description: 'x'.repeat(9000), parameters: { type: 'object', properties: {} } }]; } }));
  expect([calls, rLate.runtimeError?.code]).toEqual([0, 'CONTEXT_UNRECOVERABLE']);
});
