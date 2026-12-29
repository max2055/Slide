import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { NoopHook, OpenAIProvider, responseHash, ToolRegistry, type Message } from '@slide/agent-core';
import { createTestActor } from '../../tests/helpers/index.js';
const monitoring = vi.hoisted(() => ({
  discoverInvestigationMetrics: vi.fn(), readInvestigationMetrics: vi.fn(),
  monitoringToolFailure: vi.fn((e: any) => ({ success: false, status: 'error', errorCode: e?.message ?? 'HERTZBEAT_MONITORING_UNAVAILABLE', error: '监控证据暂不可用' })),
}));
vi.mock('../monitoring/hertzbeat/investigation-monitoring.js', () => monitoring);
import { investigationContextMessages } from './executor.js';
import { investigationPrompt, INVESTIGATION_PROFILES } from './profiles.js';
import { investigationToolContract, investigationToolPolicy } from './tool-contract.js';
import { MONITORING_ANALYSIS_POLICY } from './model-analysis.js';
import { resolveInvestigationRuntime } from './runtime-configuration.js';
import { toolCatalog } from '../tools/catalog.js';
import '../tools/ops/index.js';
import '../tools/generated/slide-self-mgmt/resource_tools.js';
import '../tools/generated/slide-self-mgmt/server_tools.js';
import { createQueryMetricsTool } from '../tools/ops/query_metrics.js';

const admin = createTestActor({ userId: 1, username: 'admin', roles: ['admin'], permissions: ['*'], requestId: 'test-admin' });
const ZERO_FIXTURE_DEFINITION = { id: 'mysql.slow_queries.total', semantic_version: '1.0.0', meaning: 'Slow queries count', category: 'performance', scope: 'instance', unit: 'count', kind: 'gauge', temporality: 'instant', dimensions: [] };
const core = new URL('../../../../packages/agent-core/src/', import.meta.url);
const [{ ContextManager, sourceHash }, { ModelStep }, { autoCompact }, { RecoveryPolicy }, { RapidRefill }, { currentTime, projectContextBlocks, runtimeBlock }] = await Promise.all([
  import(new URL('runtime/context-manager.js', core).href), import(new URL('runtime/model-step.js', core).href),
  import(new URL('runtime/auto-compact.js', core).href), import(new URL('runtime/recovery-policy.js', core).href),
  import(new URL('runtime/rapid-refill.js', core).href), import(new URL('context-block.js', core).href),
]);
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ops-six-tool-20261021.json', import.meta.url), 'utf8'));
const postFixFixture = JSON.parse(readFileSync(new URL('./fixtures/ops-post-query-fix-20261022.json', import.meta.url), 'utf8'));
const clockSuffix = (iso: string) => projectContextBlocks([runtimeBlock('runtime', currentTime(new Date(iso)))]);
const offlineCred = ['offline', 'unused'].join('-');

function setup(retained = fixture) {
  const tools = new ToolRegistry(), profile = INVESTIGATION_PROFILES.ops;
  for (const name of profile.toolAllowlist) {
    const contract = investigationToolContract(toolCatalog.get(name)! as any, [{ type: 'instance', id: 1 }, { type: 'server', id: 3 }], profile.budget)!;
    tools.register({ ...contract, readOnly: true, concurrencySafe: false, exclusive: true, execute: async () => { throw new Error('offline only'); } });
  }
  const actual = new OpenAIProvider({ apiKey: offlineCred, model: 'deepseek-flash' });
  const provider = { getDefaultModel: () => 'deepseek-flash', countPromptTokens: actual.countPromptTokens.bind(actual), projectMessages: (m: Message[]) => investigationContextMessages(actual.projectMessages(m), 'ops') };
  const raw: Message[] = [
    { role: 'system', source: 'runtime', contextAuthority: 'policy', content: investigationPrompt(profile) + investigationToolPolicy([{ type: 'instance', id: 1 }, { type: 'server', id: 3 }], profile.budget) },
    ...retained.users, ...retained.entries,
  ];
  const spec: any = { initialMessages: raw, tools, model: 'deepseek-flash', maxIterations: 8, maxToolResultChars: 128000, contextWindowTokens: 20000, maxTokens: 4096, hook: new NoopHook(), checkpointCallback: async () => {}, contextPolicy: { recentToolBatches: 1, evidenceReferences: 'canonical', summaryMaxTokens: 2048 } };
  return { raw, spec, provider };
}

async function withLocalLlm(summary: Record<string, unknown>, toolReply: string, capabilities: Record<string, unknown> | undefined, work: (p: any, bodies: any[]) => Promise<void>) {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString()); bodies.push(body);
    const content = body.tools?.length ? toolReply : JSON.stringify(summary);
    res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
    const resp = { id: 'local', choices: [{ index: 0, message: { role: 'assistant', content }, delta: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
    res.end(body.stream ? `data: ${JSON.stringify(resp)}\n\ndata: [DONE]\n\n` : JSON.stringify(resp));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const actual = new OpenAIProvider({ apiKey: offlineCred, model: 'deepseek-flash', ...(capabilities ? { capabilities: capabilities as any } : {}), baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1` });
    await work({
      getDefaultModel: () => actual.getDefaultModel(), countPromptTokens: actual.countPromptTokens.bind(actual),
      getModelCapabilities: actual.getModelCapabilities.bind(actual),
      projectMessages: (m: Message[]) => investigationContextMessages(actual.projectMessages(m), 'ops'),
      chat: actual.chat.bind(actual), chatStream: actual.chatStream.bind(actual),
    }, bodies);
  } finally { await new Promise<void>((r, j) => server.close(e => (e ? j(e) : r()))); }
}

describe('normal Ops first six-tool batch admission', () => {
  it('fits the real retained batch including clock and all seven scoped schemas without mutating evidence', async () => {
    const { raw, spec, provider } = setup(), before = JSON.stringify(raw), digest = sourceHash(raw);
    const manager = new ContextManager(spec, provider as any);
    const request = [...manager.project(raw), ...clockSuffix('2026-10-21T15:52:41.400Z')], projection = provider.projectMessages(request);
    expect(manager.split(raw).end).toBe(2); expect(spec.tools.getDefinitions()).toHaveLength(7);
    expect(projection.filter(m => m.role === 'tool')).toHaveLength(6);
    expect(projection.filter(m => m.role === 'assistant')[0].tool_calls).toHaveLength(6);
    expect(manager.tokens(request)).toBeLessThanOrEqual(manager.inputBudget); manager.assertFits(projection);

    let sends = 0;
    await new ModelStep({ ...provider, chat: async (msgs: Message[]) => { sends++; expect(msgs).toEqual(provider.projectMessages(projection)); return { content: 'offline receipt', toolCalls: [], usage: {}, finishReason: 'stop' }; } } as any).request(spec, request, spec.hook, {} as any);
    expect(sends).toBe(1); expect(JSON.stringify(raw)).toBe(before); expect(sourceHash(raw)).toBe(digest);
    expect(provider.projectMessages(projection)).toEqual(projection);
    for (const receipt of raw.filter(m => m.role === 'tool')) {
      const val = JSON.parse(String(receipt.content)), proj = JSON.parse(String(projection.find(m => m.tool_call_id === receipt.tool_call_id)!.content));
      if (!proj.data?.evidenceOmitted) {
        const { policyDecision: _a, ...biz } = val;
        expect(proj.data).toEqual(biz.data); expect(proj.status).toEqual(biz.status); expect(proj.success).toBe(true); expect(val.policyDecision.allow).toBe(true);
      }
    }
  });

  it('still rejects irreducible protected growth before the recording sink', async () => {
    const { raw, spec, provider } = setup(); let sends = 0;
    await expect(new ModelStep({ ...provider, chat: async () => { sends++; } } as any).request(spec, [...raw, { role: 'user' as const, content: 'x'.repeat(65536) }], spec.hook, {} as any)).rejects.toMatchObject({ code: 'CONTEXT_UNRECOVERABLE' });
    expect(sends).toBe(0);
  });
});

describe('post-query-fix Ops second batch admission', () => {
  it('leaves room for a durable summary with the actual six-tool batch, reasoning and all seven schemas', async () => {
    const retained = structuredClone(postFixFixture), { raw, spec, provider } = setup(retained), before = JSON.stringify(raw), digest = sourceHash(raw);
    const manager = new ContextManager(spec, provider as any), split = manager.split(raw);
    manager.summary = { schemaVersion: 1, sourceStart: 0, sourceEnd: split.end, sourceHash: sourceHash(raw.slice(0, split.end)), summary: { goal: ['pending'], constraints: [], done: [], pending: [], evidence: [], uncertain: [] } };
    const request = [...manager.project(raw), ...clockSuffix('2026-10-22T01:05:34Z')], view = provider.projectMessages(request);
    const lastAsst = retained.entries.filter((m: Message) => m.role === 'assistant').at(-1);
    expect(spec.tools.getDefinitions()).toHaveLength(7);
    for (const call of lastAsst.tool_calls) expect(view.filter(m => m.role === 'tool' && m.tool_call_id === call.id)).toHaveLength(1);
    expect((view.find(m => m.role === 'assistant' && m.tool_calls?.[0].id === lastAsst.tool_calls[0].id) as any)?._extra).toEqual(lastAsst._extra);
    manager.assertFits(request); expect(manager.inputBudget - manager.tokens(request)).toBeGreaterThan(128);
    let sends = 0;
    await new ModelStep({ ...provider, chat: async (msgs: Message[]) => { sends++; expect(msgs).toEqual(provider.projectMessages(view)); return { content: 'offline only', toolCalls: [], usage: {}, finishReason: 'stop' }; } } as any).request(spec, request, spec.hook, {} as any);
    expect(sends).toBe(1); expect(JSON.stringify(raw)).toBe(before); expect(sourceHash(raw)).toBe(digest); expect(provider.projectMessages(view)).toEqual(view);
  });
});

it('compacts and restores three completed batches through the real SDK using only a local receiver', async () => {
  const retained = structuredClone(postFixFixture), { raw, spec } = setup(retained), before = JSON.stringify(raw);
  spec.contextWindowTokens = 32768;
  await withLocalLlm({ goal: ['inspect instance1/server3'], constraints: ['read only'], done: [], pending: ['narrow reads'], evidence: [], uncertain: ['coverage gaps; no replay'] }, 'offline analysis; root cause unverified', undefined, async (p, bodies) => {
    const manager = new ContextManager(spec, p), recovery = new RecoveryPolicy(), tracker = new RapidRefill(), checkpoints: any[] = [];
    const persist = async (r: any) => { if (r) checkpoints.push(structuredClone(r)); }, suffix = clockSuffix('2026-10-22T01:05:34Z');
    await autoCompact(manager, raw, p, recovery, tracker, persist, false, suffix);
    manager.assertFits([...manager.project(raw), ...suffix]);
    const originalBatch = raw.slice(manager.split(raw).end);
    for (const [batch, count] of [[2, 6], [3, 3]]) {
      const copied = structuredClone(originalBatch).map((m: Message) => { const { messageParts: _mp, ...fact } = m; return { ...fact, ...(m.id ? { id: `${m.id}_b${batch}` } : {}) }; });
      const calls = copied[0].tool_calls!.slice(0, count), ids = new Map(calls.map(c => [c.id, `${c.id}_b${batch}`]));
      copied[0].tool_calls = calls.map(c => ({ ...c, id: ids.get(c.id)! }));
      raw.push(copied[0], ...copied.slice(1).filter(m => ids.has(m.tool_call_id!)).map(m => ({ ...m, tool_call_id: ids.get(m.tool_call_id!)! })));
      tracker.completeBatch(); await autoCompact(manager, raw, p, recovery, tracker, persist, false, suffix);
      const view = [...manager.project(raw), ...suffix]; manager.assertFits(view);
      const restored = new ContextManager(spec, p); restored.summary = structuredClone(checkpoints.at(-1));
      expect(p.projectMessages([...restored.project(raw), ...suffix])).toEqual(p.projectMessages(view));
      for (const call of copied[0].tool_calls!) expect(p.projectMessages(view).filter((m: Message) => m.tool_call_id === call.id)).toHaveLength(1);
      await new ModelStep(p).request(spec, view, spec.hook, {} as any);
      expect(raw.filter(m => m.role === 'tool')).toHaveLength(batch === 2 ? 17 : 20);
    }
    expect(JSON.stringify(raw.slice(0, retained.entries.length + retained.users.length + 1))).toBe(before);
    expect(checkpoints).toHaveLength(3); expect(bodies).toHaveLength(5); expect(bodies.filter(b => b.tools?.length)).toHaveLength(2);
    for (const body of bodies) {
      expect(body.max_tokens).toBe(body.tools?.length ? 4096 : 2048);
      for (const m of body.messages.filter((x: any) => x.role === 'assistant' && x.tool_calls)) for (const call of m.tool_calls) expect(body.messages.filter((r: any) => r.role === 'tool' && r.tool_call_id === call.id)).toHaveLength(1);
    }
    const changed = structuredClone(raw); changed[1].content = 'changed source';
    expect(() => manager.project(changed)).toThrow('Summary source no longer matches history');
  });
});

async function sdkReadableMetrics(states: string[], taskWindow?: number, taskOutput = 4096) {
  const retained = structuredClone(postFixFixture);
  const metricData = JSON.parse(retained.entries.find((m: any) => m.name === 'query_metrics' && m.role === 'tool').content).data;
  const { raw, spec } = setup(retained);
  const capability = { model: spec.model, contextWindowTokens: 1048576, maxOutputTokens: 393216, source: 'configuration' as const, version: 'offline-capability' };
  if (taskWindow) { raw[0].content += MONITORING_ANALYSIS_POLICY; Object.assign(spec, resolveInvestigationRuntime(capability, { contextWindowTokens: taskWindow, maxTokens: taskOutput })); spec.contextPolicy.summaryMaxTokens = spec.summaryMaxTokens; }
  const original = JSON.stringify(raw);
  await withLocalLlm({ goal: ['read observations'], constraints: ['read only'], done: [], pending: ['check source quality'], evidence: [], uncertain: ['unknown is not healthy; never replay'] }, 'offline only', capability, async (p, bodies) => {
    const manager = new ContextManager(spec, p), recovery = new RecoveryPolicy(), tracker = new RapidRefill(), saved: any[] = [];
    const persist = async (r: any) => { if (r) saved.push(structuredClone(r)); }, suffix = clockSuffix('2026-10-22T01:05:34Z');
    await autoCompact(manager, raw, p, recovery, tracker, persist, false, suffix);
    for (const state of states) {
      const metric = structuredClone(metricData.metrics[state === 'capacity' ? 1 : 0]), bucket = metric.series[0].buckets[0];
      if (state === 'zero') {
        Object.assign(metric, { definition: structuredClone(ZERO_FIXTURE_DEFINITION), capability: { status: 'supported', basis: [{ kind: 'resource', evidence: 'offline fixture' }] }, attempt: null });
        Object.assign(bucket, { metric: { id: metric.definition.id, semantic_version: metric.definition.semantic_version }, unit: 'count', value: { encoding: 'uint64', value: '0' }, sources: [] });
      } else if (state === 'stale') bucket.freshness = 'stale';
      else if (state === 'unknown' || state === 'temporary_failure') {
        metric.state = state; Object.assign(bucket, { value: null, quality: { status: 'unknown', reason: 'source_error' }, accuracy: 'unknown', coverage: 0, freshness: 'unknown' });
        if (state === 'temporary_failure') metric.attempt = { ...metric.attempt, status: 'failed', error: 'timeout' };
      }
      const data = { ...structuredClone(metricData), metrics: [metric] }; monitoring.readInvestigationMetrics.mockResolvedValueOnce(data);
      const args = { resourceType: 'instance', resourceId: 1, mode: 'history', metric_ids: [metric.definition.id], from: data.window.from, to: data.window.to, series_index: 0 };
      const receipt = await createQueryMetricsTool().handler(args, { actor: admin }); expect(receipt.success).toBe(true);
      const id = `narrow_${state}`;
      raw.push({ role: 'assistant', content: 'read the bounded metric', tool_calls: [{ id, type: 'function', function: { name: 'query_metrics', arguments: JSON.stringify(args) } }], _extra: { reasoning_content: 'Retain quality and sources before drawing any conclusion.' } } as any, { role: 'tool', name: 'query_metrics', tool_call_id: id, content: JSON.stringify(receipt) });
      tracker.completeBatch();
      if (!taskWindow || manager.shouldCompact(raw, suffix)) await autoCompact(manager, raw, p, recovery, tracker, persist, false, suffix);
      const view = [...manager.project(raw), ...suffix]; manager.assertFits(view);
      const restored = new ContextManager(spec, p); restored.summary = structuredClone(saved.at(-1));
      expect(p.projectMessages([...restored.project(raw), ...suffix])).toEqual(p.projectMessages(view));
      await new ModelStep(p).request(spec, view, spec.hook, {} as any);
      const wire = bodies.at(-1), result = JSON.parse(wire.messages.find((m: any) => m.tool_call_id === id).content);
      expect(result.data.metrics).toEqual([metric]); expect(result.data.evidenceOmitted).not.toBe(true);
      expect(wire.messages.find((m: any) => m.tool_calls?.[0]?.id === id).reasoning_content).toBe('Retain quality and sources before drawing any conclusion.');
      expect(result.data.contextReference.sha256).toBe(responseHash(receipt));
      expect(result.summary).toBe(receipt.summary); expect(result.next_actions).toEqual(receipt.next_actions);
      for (const m of wire.messages.filter((x: any) => x.role === 'assistant' && x.tool_calls)) for (const c of m.tool_calls) expect(wire.messages.filter((r: any) => r.tool_call_id === c.id)).toHaveLength(1);
    }
    expect(JSON.stringify(raw.slice(0, retained.entries.length + retained.users.length + 1))).toBe(original);
    expect(raw.filter(m => m.role === 'tool')).toHaveLength(11 + states.length);
    expect(bodies.filter(b => b.tools?.length)).toHaveLength(states.length);
    if (taskWindow) for (const body of bodies) expect(body.max_tokens).toBe(body.tools?.length ? taskOutput : 10240);
    if (!taskWindow) expect(saved).toHaveLength(1 + states.length);
  });
}

const ALL_STATES = ['uptime', 'capacity', 'zero', 'unknown', 'temporary_failure', 'stale'];
it.each(ALL_STATES)('sends the %s single-metric observation through the SDK after r4 and durable compaction', async s => { await sdkReadableMetrics([s]); });
it('preserves the rapid-refill stop for repeated narrow-read compactions instead of deleting history or relaxing admission', async () => { await expect(sdkReadableMetrics(ALL_STATES)).rejects.toMatchObject({ code: 'CONTEXT_RAPID_REFILL' }); });
it('sends six consecutive readable observations with the production planning predicate in the verified task window', async () => { await sdkReadableMetrics(ALL_STATES, 32768); });
it('qualifies the larger task allocation after a real truncated-summary receipt', async () => { await sdkReadableMetrics(ALL_STATES, 65536, 8192); });
it('refuses the current full analysis prompt at 16k instead of bypassing protected context admission', async () => { await expect(sdkReadableMetrics(ALL_STATES, 16000)).rejects.toMatchObject({ code: 'CONTEXT_UNRECOVERABLE' }); });
