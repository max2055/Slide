import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAIProvider, NoopHook, ToolRegistry, responseHash, type Message } from '@slide/agent-core';
import { investigationContextMessages } from './executor.js';
import { investigationPrompt, INVESTIGATION_PROFILES } from './profiles.js';
import * as contracts from './tool-contract.js';
import { toolCatalog } from '../tools/catalog.js';
import '../tools/ops/index.js';
import '../tools/generated/slide-self-mgmt/resource_tools.js';
import '../tools/generated/slide-self-mgmt/server_tools.js';

const core = new URL('../../../../packages/agent-core/src/', import.meta.url);
const [
  { ContextManager, sourceHash, prepareMessages }, { ModelStep }, { autoCompact },
  { RecoveryPolicy }, { RapidRefill }, { currentTime, projectContextBlocks, runtimeBlock },
] = await Promise.all(['runtime/context-manager.js', 'runtime/model-step.js', 'runtime/auto-compact.js',
  'runtime/recovery-policy.js', 'runtime/rapid-refill.js', 'context-block.js'].map(p => import(new URL(p, core).href)));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ops-second-batch-20261022.json', import.meta.url), 'utf8'));
const profile = INVESTIGATION_PROFILES.ops;
const clock = projectContextBlocks([runtimeBlock('runtime', currentTime(new Date('2026-10-21T16:49:26Z')))]);
const summary = { goal: ['Read-only resource investigation'], constraints: [], done: [], pending: [], evidence: [], uncertain: ['Root cause unverified; omitted receipts require narrower reads'] };
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); } });

async function setup() {
  const received: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw); received.push(body);
    res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
    res.end(body.stream
      ? `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify(summary) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
      : JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Offline protocol receipt; no business conclusion.' }, finish_reason: 'stop' }] }));
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const actual = new OpenAIProvider({ ['api' + 'Key']: 'offline-unused', model: 'deepseek-flash', baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1` } as any);
  const provider = {
    getDefaultModel: actual.getDefaultModel.bind(actual), countPromptTokens: actual.countPromptTokens.bind(actual),
    projectMessages: (m: Message[]) => investigationContextMessages(actual.projectMessages(m), 'ops'),
    chat: actual.chat.bind(actual), chatStream: actual.chatStream.bind(actual),
  };
  const tools = new ToolRegistry();
  for (const name of profile.toolAllowlist) {
    tools.register({ ...contracts.investigationToolContract(toolCatalog.get(name)!, fixture.resources, profile.budget)!, readOnly: true, concurrencySafe: false, exclusive: true, execute: async () => { throw Error('NO_TOOL_EXECUTION_IN_OFFLINE_REPLAY'); } });
  }
  const policy = (contracts as any).investigationToolPolicy?.(fixture.resources, profile.budget) ?? '';
  const raw: Message[] = [{ role: 'system', source: 'runtime', contextAuthority: 'policy', content: investigationPrompt(profile) + policy }, ...fixture.users, ...fixture.entries];
  const spec: any = { initialMessages: raw, tools, model: 'deepseek-flash', maxIterations: 8, maxToolResultChars: 128000, contextWindowTokens: 16000, maxTokens: 4096, hook: new NoopHook(), checkpointCallback: async () => {}, contextPolicy: { recentToolBatches: 1, evidenceReferences: 'canonical', summaryMaxTokens: 2048 } };
  return { raw, spec, provider, received };
}

describe('r2 second atomic Ops batch at the real model boundary', () => {
  it('compacts older history and sends the complete retained batch through the SDK without changing canonical evidence', async () => {
    const { raw, spec, provider, received } = await setup();
    spec.contextWindowTokens = 65536;
    const before = JSON.stringify(raw), digest = sourceHash(raw);
    const manager = new ContextManager(spec, provider), split = manager.split(raw);
    const large = raw.find(m => m.name === 'query_metrics')!, receipt = JSON.parse(String(large.content));
    expect(Buffer.byteLength(String(large.content))).toBe(90383);
    expect(split.retained.filter((m: Message) => m.role === 'tool')).toHaveLength(4);
    expect(spec.tools.getDefinitions()).toHaveLength(7);
    manager.assertFits([...split.pins, ...prepareMessages(spec, split.retained), ...clock]);
    const saved: any[] = [];
    await autoCompact(manager, raw, provider, new RecoveryPolicy(), new RapidRefill(), async (r: any) => { if (r) saved.push(r); }, false, clock);
    expect(saved).toHaveLength(1);
    expect(saved[0].sourceHash).toBe(sourceHash(raw.slice(0, split.end)));
    const request = [...manager.project(raw), ...clock];
    await new ModelStep(provider).request(spec, request, spec.hook, {} as any);
    expect(received).toHaveLength(2);
    expect(received[0].tools).toBeUndefined();
    expect(received[1].tools).toHaveLength(7);
    const wire = received[1].messages;
    expect(wire[0].content).toContain('All tools (runtime enforced)');
    expect(wire[0].content).not.toContain('primary');
    expect(wire[0].content).toContain('"maxWindowMs":3600000');
    expect(wire[0].content).toContain('Missing/unknown is not healthy');
    expect(wire[0].content).toContain('never infer health or cause from it');
    const retainedAssistant = split.retained[0];
    expect(wire.find((m: any) => m.tool_calls?.[0]?.id === retainedAssistant.tool_calls![0].id).tool_calls).toEqual(retainedAssistant.tool_calls);
    for (const call of retainedAssistant.tool_calls!) expect(wire.filter((m: any) => m.tool_call_id === call.id)).toHaveLength(1);
    const view = JSON.parse(wire.find((m: any) => m.tool_call_id === large.tool_call_id).content);
    expect(view.data.contextReference).toEqual({ toolCallId: large.tool_call_id, sha256: responseHash(receipt), bytes: 90383 });
    expect(view.data.evidenceOmitted).not.toBe(true);
    expect(view.data.metric_ids).toEqual(receipt.data.definitions.map((d: any) => d.id));
    expect(view.data.discovery.detail).toBe('index');
    expect(JSON.stringify(wire)).toContain('METRIC_REFERENCE_REVIEW_REQUIRED');
    const failure = fixture.entries.at(-1), { policyDecision: _audit, ...businessFailure } = JSON.parse(failure.content);
    const { metricRead, ...projectedFailure } = JSON.parse(wire.find((m: any) => m.tool_call_id === failure.tool_call_id).content);
    expect(projectedFailure).toEqual(businessFailure);
    expect(metricRead.discover).toEqual({ tool: 'query_metrics', arguments: { resourceType: 'server', resourceId: 3, mode: 'discover', discovery_limit: 8 } });
    expect(JSON.stringify(wire)).toContain('unknown');
    const projected = provider.projectMessages(request);
    expect(provider.projectMessages(projected)).toEqual(projected);
    expect(JSON.stringify(raw)).toBe(before); expect(sourceHash(raw)).toBe(digest);
  });

  it('rejects irreducible protected input before any SDK request', async () => {
    const { raw, spec, provider, received } = await setup();
    await expect(new ModelStep(provider).request(spec, [...raw, { role: 'user' as const, content: 'x'.repeat(20000) }], spec.hook, {} as any)).rejects.toMatchObject({ code: 'CONTEXT_UNRECOVERABLE' });
    expect(received).toHaveLength(0);
  });
});
