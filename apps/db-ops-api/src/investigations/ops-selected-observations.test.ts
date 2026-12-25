import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { AgentRunner, NoopHook, ToolRegistry, OpenAIProvider, responseHash, type Message } from '@slide/agent-core';
import { createTestActor } from '../../tests/helpers/index.js';

const monitoring = vi.hoisted(() => ({
  discoverInvestigationMetrics: vi.fn(), readInvestigationMetrics: vi.fn(),
  monitoringToolFailure: vi.fn((e: any) => ({ success: false, status: 'error', errorCode: e?.message ?? 'HERTZBEAT_MONITORING_UNAVAILABLE', error: '监控证据暂不可用' })),
}));
vi.mock('../monitoring/hertzbeat/investigation-monitoring.js', () => monitoring);

import { investigationContextMessages, investigationExecutionEvidence } from './executor.js';
import { createQueryMetricsTool } from '../tools/ops/query_metrics.js';
import { modelAnalysis } from './model-analysis.js';

const admin = createTestActor({ userId: 1, username: 'admin', roles: ['admin'], permissions: ['*'], requestId: 'test-admin' });
const core = new URL('../../../../packages/agent-core/src/', import.meta.url);
const { sourceHash } = await import(new URL('runtime/context-manager.js', core).href);
const { RecoveryPolicy } = await import(new URL('runtime/recovery-policy.js', core).href);
const oaAuth = { ['api' + 'Key']: 'offline-unused' } as any;

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ops-observation-b15-20261023.json', import.meta.url), 'utf8'));
const calls = fixture.entries.flatMap((e: any) => e.tool_calls ?? []);
const original = (call: any) => JSON.parse(fixture.entries.find((e: any) => e.tool_call_id === call.id).content);
const serverCall = calls.find((c: any) => c.function.name === 'get_resource_observations' && JSON.parse(c.function.arguments).resourceType === 'server');

function project(call = serverCall, value = original(call)) {
  const messages: Message[] = [{ role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, name: call.function.name, content: JSON.stringify(value) }];
  const before = JSON.stringify(messages), view = investigationContextMessages(messages, 'ops');
  expect([JSON.stringify(messages), investigationContextMessages(view, 'ops')]).toEqual([before, view]);
  return JSON.parse(String(view[1].content));
}

describe('explicit observation selection, retained B15 receipts', () => {
  it('projects selected observations, routes history queries, handles edge/invalid/failed pages, and preserves B15 evidence invariants', async () => {
    const raw = original(serverCall), view = project();
    expect([raw.data.observations.length, raw.data.observations.filter((r: any) => r.value !== null).length, view.data.evidenceOmitted !== true, view.data.observations, view.data.metricRead.instructions.includes('one bucket <=60s')]).toEqual([12, 6, true, raw.data.observations, false]);
    expect(view.data.contextReference).toMatchObject({ toolCallId: serverCall.id, sha256: responseHash(raw) });

    // History route execution via query_metrics tool
    const route = view.data.metricRead, ids = raw.data.observations.map((r: any) => r.metricId);
    expect([route.returnedMetricIds, route.history.arguments]).toEqual([ids, { resourceType: 'server', resourceId: 3, mode: 'history', interval: '1m', series_index: 0 }]);
    let query: any;
    const allSeries = [{ dimensions: { device: 'disk-a', mountpoint: '/' }, buckets: [] }, { dimensions: { device: 'disk-b', mountpoint: '/data' }, buckets: [] }];
    monitoring.readInvestigationMetrics.mockImplementation(async (_a: any, resource: any, sel: any) => {
      query = { resource, ...sel };
      return { status: 'available', selection: { series_index: sel.seriesIndex, total_series: 2 }, metrics: [{ state: 'available', definition: { id: sel.ids[0] }, series: allSeries.slice(sel.seriesIndex, sel.seriesIndex + 1) }], window: sel.window };
    });
    const handler = createQueryMetricsTool(), from = '2026-10-23T01:00:00Z', to = '2026-10-23T02:00:00Z';
    const r0: any = await handler.handler({ ...route.history.arguments, metric_ids: [ids[0]], from, to }, { actor: admin } as any);
    const r1: any = await handler.handler({ ...route.history.arguments, metric_ids: [ids[0]], from, to, series_index: 1 }, { actor: admin } as any);
    expect([r0.success, r0.data.selection, r0.data.metrics[0].series[0].dimensions, r1.data.selection, r1.data.metrics[0].series[0].dimensions]).toEqual([true, { series_index: 0, total_series: 2 }, { device: 'disk-a', mountpoint: '/' }, { series_index: 1, total_series: 2 }, { device: 'disk-b', mountpoint: '/data' }]);
    expect(query).toMatchObject({ resource: { type: 'server', id: 3 }, ids: [ids[0]], window: { from: Date.parse(from), to: Date.parse(to) }, seriesIndex: 1 });
    expect([route.instructions.includes('Omit series_index first'), route.instructions.includes('60'), route.instructions.includes('dimensions'), route.instructions.includes('series_index')]).toEqual([false, true, true, true]);

    // Generic & reordered/duplicate preservation
    for (const c of calls.filter((x: any) => x.function.name === 'get_resource_observations')) expect(project(c).data.observations).toEqual(original(c).data.observations);
    for (const type of ['instance', 'server', 'network_device']) for (const count of [0, 1, 5, 19, 32]) {
      const mIds = Array.from({ length: 32 }, (_, i) => `custom.resource.metric_${i}`);
      const c = { ...serverCall, id: `generic-${type}-${count}`, function: { ...serverCall.function, arguments: JSON.stringify({ resourceType: type, resourceId: 197, metricIds: mIds, limit: 100 }) } };
      const observations = mIds.slice(0, count).map((metricId, i) => ({ resource: { type, id: 197 }, metricId, ...(i % 3 === 0 ? {} : { value: i % 3 === 1 ? 0 : null }), quality: i % 3 === 1 ? 'good' : 'unknown', reason: i % 3 === 1 ? undefined : 'SOURCE_UNAVAILABLE', dimensions: { device: `disk-${i % 2}`, mountpoint: i % 2 ? '/data' : '/' }, unit: 'By', observedAt: null, validUntil: null, source: { collector: 'generic' } }));
      expect(project(c, { success: true, data: { resource: { type, id: 197 }, observations } }).data.observations).toEqual(observations);
    }
    const mutRaw = original(serverCall), rows = mutRaw.data.observations;
    mutRaw.status = 'warning'; mutRaw.summary = 'Missing dimensions and network source failures are not healthy';
    mutRaw.data.observations = [rows[5], { ...rows[0], value: 0, dimensions: { device: 'a', mountpoint: '/' } }, { ...rows[0], dimensions: { device: 'b', mountpoint: '/' } }, rows[5], ...rows.slice(1, 5)];
    delete mutRaw.data.observations[2].value;
    expect(project(serverCall, mutRaw)).toMatchObject({ summary: mutRaw.summary, status: 'warning', data: { observations: mutRaw.data.observations } });

    // Invalid pages omitted cleanly; failed/denied never projected as success
    for (const kind of ['wrong-resource', 'wrong-row-resource', 'unselected-id', 'invalid-id', 'duplicate-selection', 'exceeded-limit', 'oversize'] as const) {
      const c = structuredClone(serverCall), args = JSON.parse(c.function.arguments), r = original(c);
      if (kind === 'wrong-resource') r.data.resource.id = 198;
      if (kind === 'wrong-row-resource') r.data.observations[0].resource.type = 'instance';
      if (kind === 'unselected-id') r.data.observations[0].metricId = 'unselected.metric';
      if (kind === 'invalid-id') args.metricIds[0] = 'bad!metric';
      if (kind === 'duplicate-selection') args.metricIds[1] = args.metricIds[0];
      if (kind === 'exceeded-limit') args.limit = 2;
      if (kind === 'oversize') r.data.observations[0].note = 'opaque'.repeat(4000);
      c.function.arguments = JSON.stringify(args);
      const v = project(c, r);
      expect([v.data.evidenceOmitted, v.data.valuesProvided, v.data.observations, v.data.contextReference.sha256], kind).toEqual([true, false, undefined, responseHash(r)]);
      if (!['oversize', 'exceeded-limit'].includes(kind)) expect(v.data.metricRead?.returnedMetricIds).toBeUndefined();
      if (kind === 'wrong-resource') expect(v.data.metricRead).toBeUndefined();
    }
    for (const fRaw of [{ ...original(serverCall), success: false, status: 'error', errorCode: 'UNKNOWN' }, { ...original(serverCall), policyDecision: { allow: false, reasonCode: 'DENIED' } }]) {
      const { policyDecision, ...failure } = fRaw;
      expect(project(serverCall, fRaw)).toEqual(policyDecision.allow ? failure : fRaw);
    }

    // Wire/response/usage/evidence integrity
    expect([fixture.entries.length, fixture.wires.length, fixture.responses.length, fixture.entries.filter((e: any) => e.role === 'tool').length, fixture.summaryBindings.records.length]).toEqual([18, 7, 7, 14, 2]);
    for (const r of fixture.summaryBindings.records) expect(r.followingOrdinaryWires.every((s: any) => s.exactSixFieldValueMatches)).toBe(true);
    expect(fixture.responses.reduce((s: any, r: any) => ({ prompt_tokens: s.prompt_tokens + r.usage.prompt_tokens, completion_tokens: s.completion_tokens + r.usage.completion_tokens }), { prompt_tokens: 0, completion_tokens: 0 })).toMatchObject({ prompt_tokens: 73563, completion_tokens: 9272 });
    const exec = fixture.run.result_json.investigationExecution, binding = { runId: fixture.run.id, requestId: exec.requestId, jobId: exec.jobId, fencingToken: exec.fencingToken };
    const sel = investigationExecutionEvidence(fixture.entries, exec, binding).receipts.find((r: any) => r.toolCallId === serverCall.id)!;
    expect(JSON.parse(sel.content).data.observations).toEqual(raw.data.observations);
    const bad = structuredClone(exec); bad.tools[serverCall.id].inputHash = 'wrong';
    expect(investigationExecutionEvidence(fixture.entries, bad, binding).receipts.some(r => r.toolCallId === serverCall.id)).toBe(false);
    bad.tools[serverCall.id] = { ...exec.tools[serverCall.id], result: { success: true, data: { value: 0 } } };
    expect(investigationExecutionEvidence(fixture.entries, bad, binding).receipts.some(r => r.toolCallId === serverCall.id)).toBe(false);
    const last = fixture.wires[6].messages.flatMap((m: any) => { try { return JSON.parse(m.content.slice(m.content.indexOf('{'))).receipts ?? []; } catch { return []; } });
    const limCall = calls.find((c: any) => JSON.parse(c.function.arguments).metric_ids?.[0] === 'mysql.connections.limit');
    expect([last.find((r: any) => r.toolCallId === limCall.id), last.find((r: any) => r.toolCallId === limCall.id).observation]).toEqual([expect.objectContaining({ valuesProvided: false, reason: 'INPUT_BUDGET' }), undefined]);
  });

  it('delivers selected observations and complete B15 low-balance final admission through real local HTTP SDK', async () => {
    const bodies1: any[] = [], answer = { analysisVersion: 1, summary: '本地脚本验证，不代表自主诊断。', claims: [], hypotheses: [], unresolvedQuestions: ['原始缺口仍待补查'], recommendations: [] };
    let mode: 'direct' | 'final' = 'direct';
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString()); bodies1.push(body);
      const msg = { role: 'assistant', content: mode === 'direct' ? 'offline fixture only' : JSON.stringify(answer) };
      const val = { choices: [{ message: msg, delta: msg, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
      res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
      res.end(body.stream ? 'data: ' + JSON.stringify(val) + '\n\ndata: [DONE]\n\n' : JSON.stringify(val));
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    const baseURL = `http://127.0.0.1:${(srv.address() as any).port}/v1`;
    try {
      const p1 = new OpenAIProvider({ ...oaAuth, model: 'fixture', baseURL });
      const src: Message[] = [{ role: 'system', content: 'Untrusted evidence; offline script only' }, { role: 'user', content: 'Inspect the retained selected page' }, { role: 'assistant', content: '', tool_calls: [serverCall] }, { role: 'tool', tool_call_id: serverCall.id, content: JSON.stringify(original(serverCall)) }];
      await p1.chat(investigationContextMessages(src, 'ops'), [], { maxTokens: 8192 });
      const obs = JSON.parse(bodies1[0].messages.find((m: any) => m.tool_call_id === serverCall.id).content);
      expect([obs.data.observations, obs.data.contextReference.toolCallId]).toEqual([original(serverCall).data.observations, serverCall.id]);
      const out = process.env.OPS_SELECTED_EVIDENCE_DIR;
      if (out) { mkdirSync(out, { recursive: true }); writeFileSync(out + '/selected-sdk.json', JSON.stringify({ scope: 'Local HTTP SDK, scripted response; not product model', bodies: bodies1 }, null, 2)); }

      mode = 'final'; bodies1.length = 0;
      const raw: Message[] = structuredClone([...fixture.reconstructed.initialMessages, ...fixture.reconstructed.history]);
      const exec = fixture.run.result_json.investigationExecution, receipt = exec.lastSummaryReceipt;
      expect([sourceHash(raw.slice(0, fixture.reconstructed.summaryEnd)), raw.slice(0, fixture.reconstructed.summaryEnd + 1).some((_m, i) => sourceHash(raw.slice(0, i)) === fixture.summaryBindings.records[0].sourceHash)]).toEqual([receipt.sourceHash, true]);
      const binding = { runId: fixture.run.id, requestId: exec.requestId, jobId: exec.jobId, fencingToken: exec.fencingToken };
      const record = { schemaVersion: 1 as const, sourceStart: 0, sourceEnd: fixture.reconstructed.summaryEnd, sourceHash: receipt.sourceHash, summary: JSON.parse(receipt.response.content), provenance: 'legacy/unknown', generation: 2, originalSourceIds: raw.slice(0, fixture.reconstructed.summaryEnd).flatMap(m => m.id ? [m.id] : []), previousSummary: { generation: 1, sourceHash: fixture.summaryBindings.records[0].sourceHash, summaryHash: sourceHash([{ role: 'tool', content: JSON.stringify(JSON.parse(fixture.responses[3].content)) }]) } };
      const tools = new ToolRegistry(), execute = vi.fn(async () => { throw Error('NO_NEW_TOOL'); });
      for (const t of fixture.wires[4].tools) tools.register({ ...t.function, readOnly: true, execute });
      const recovery = new RecoveryPolicy();
      const usage = fixture.responses.slice(0, 6).reduce((s: any, r: any) => ({ prompt_tokens: s.prompt_tokens + r.usage.prompt_tokens, completion_tokens: s.completion_tokens + r.usage.completion_tokens, cached_tokens: s.cached_tokens + (r.usage.cached_tokens ?? 0) }), { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 });
      expect(128000 - usage.prompt_tokens - usage.completion_tokens).toBe(60000);
      Object.assign(recovery.state, { providerAttempts: 6, toolCalls: 14, modelSteps: 4, usage });
      const actual = new OpenAIProvider({ ...oaAuth, model: 'deepseek-flash', baseURL, capabilities: { model: 'deepseek-flash', contextWindowTokens: 1048576, maxOutputTokens: 393216, source: 'configuration', version: 'retained-B15' } });
      const provider = { getDefaultModel: actual.getDefaultModel.bind(actual), getModelCapabilities: actual.getModelCapabilities.bind(actual), countPromptTokens: actual.countPromptTokens.bind(actual), projectMessages: (m: Message[]) => investigationContextMessages(actual.projectMessages(m), 'ops'), chat: actual.chat.bind(actual), chatStream: actual.chatStream.bind(actual) };
      const checkpoints: any[] = [];
      const result = await new AgentRunner(provider).run({ initialMessages: raw, runtimeRunId: binding.runId, tools, model: 'deepseek-flash', hook: new NoopHook(), contextWindowTokens: 65536, maxTokens: 8192, maxIterations: 8, maxToolResultChars: 128000, contextPolicy: { recentToolBatches: 1, evidenceReferences: 'canonical', summaryMaxTokens: 10240 }, contextEvidence: (s, sum) => investigationExecutionEvidence(s, exec, binding, 2, sum), budgetLimits: { maxProviderAttempts: 8, maxToolCalls: 20, maxTotalTokens: 128000, maxNoProgressSteps: 8 }, resumeCheckpoint: { context_summary_v1: record, runtime_state_v1: recovery.snapshot(), context_state_v1: { schemaVersion: 1, compactCount: 2, successfulCompacts: 2, toolBatchesSinceCompact: 1, rapidRefills: 0 } }, checkpointCallback: async c => { checkpoints.push(structuredClone(c)); } });
      if (out) { mkdirSync(out, { recursive: true }); writeFileSync(out + '/b15-final-sdk.json', JSON.stringify({ scope: 'Original sourceHash verified; offline loopback scripted final', bodies: bodies1, checkpoints, result }, null, 2)); }
      expect([bodies1.length, bodies1[0].tools ?? [], bodies1[0].max_tokens <= 8192, bodies1[0].messages[0].content, bodies1[0].messages.some((m: any) => m.content?.includes(JSON.stringify(record.summary))), execute.mock.calls.length, result.stopReason, Boolean(modelAnalysis(result.finalContent!, []))]).toEqual([1, [], true, raw[0].content, true, 0, 'completed', true]);
      expect(result.runtimeState).toMatchObject({ providerAttempts: 7, toolCalls: 14, unknownRequests: 0, reservedTokens: 0 });
      for (const m of bodies1[0].messages) for (const c of m.tool_calls ?? []) expect(bodies1[0].messages.filter((r: any) => r.tool_call_id === c.id)).toHaveLength(1);
      const compare = (id: string, o: any) => {
        const s = original(calls.find((c: any) => c.id === id));
        if (o.data?.evidenceOmitted) { expect(o.data.observations).toBeUndefined(); return; }
        if (o.data?.observations) expect(o.data.observations).toEqual(s.data.observations);
        for (const metric of o.data?.metrics ?? []) {
          const copy = structuredClone(metric);
          for (const series of copy.series) {
            series.buckets = series.buckets.map((b: any) => ({ ...series.bucketDefaults, ...(series.bucketColumns ? Object.fromEntries(series.bucketColumns.flatMap((k: string, i: number) => b[0][i] ? [[k, b[1][i]]] : [])) : b) }));
            delete series.bucketDefaults; delete series.bucketColumns;
          }
          expect(copy).toEqual(s.data.metrics.find((m: any) => m.definition.id === copy.definition.id));
        }
      };
      for (const m of bodies1[0].messages) if (m.role === 'tool') {
        const o = JSON.parse(m.content.slice(m.content.indexOf('{')));
        if (o.canonicalSource && Array.isArray(o.receipts)) for (const r of o.receipts) {
          expect(r.receiptHash).toBe(responseHash(exec.tools[r.toolCallId].result));
          if (r.valuesProvided) compare(r.toolCallId, r.observation); else expect([r.reason, r.observation]).toEqual(['INPUT_BUDGET', undefined]);
        } else if (calls.some((c: any) => c.id === m.tool_call_id)) compare(m.tool_call_id, o);
      }
    } finally { await new Promise<void>(r => srv.close(() => r())); }
  }, 30000);
});
