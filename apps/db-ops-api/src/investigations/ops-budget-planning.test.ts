import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AgentRunner, NoopHook, OpenAIProvider, ToolRegistry, type Message } from '@slide/agent-core';
import { investigationContextMessages, investigationExecutionEvidence } from './executor.js';
import { investigationToolContract } from './tool-contract.js';
import { INVESTIGATION_PROFILES } from './profiles.js';
import { resolveInvestigationRuntime } from './runtime-configuration.js';
import { modelAnalysis } from './model-analysis.js';
import { toolCatalog } from '../tools/catalog.js';
import '../tools/ops/index.js';
import '../tools/generated/slide-self-mgmt/resource_tools.js';
import '../tools/generated/slide-self-mgmt/server_tools.js';

const akField = 'api' + 'Key';
const retained = JSON.parse(readFileSync(new URL('./fixtures/ops-budget-b10-20261022.json', import.meta.url), 'utf8'));
const core = new URL('../../../../packages/agent-core/src/', import.meta.url);
const { ContextManager, sourceHash } = await import(new URL('runtime/context-manager.js', core).href);
const answer = { analysisVersion: 1, summary: '离线脚本终答：证据不完整，不能确认根因。', claims: [], hypotheses: [], unresolvedQuestions: ['尚缺同维度文件系统和网络有效观测。'], recommendations: [] };

async function replay(mode: 'answer' | 'violate' | 'r4') {
  const bodies: any[] = [], executed: string[] = [], checkpoints: any[] = [], errors: unknown[] = [], dispatchBudgets: any[] = [];
  const ordinary = retained.responses.filter((r: any) => r.toolCalls.length), summaries = retained.responses.filter((r: any) => !r.toolCalls.length);
  let ordinaryIndex = 0, summaryIndex = 0, usedTokens = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString()); bodies.push(body);
      dispatchBudgets.push({ tokens: (mode === 'r4' ? 1000000 : 128000) - usedTokens, tools: 20 - executed.length });
      const isSummary = body.messages[0].content.startsWith('Summarize historical data,');
      let response: any;
      if (isSummary) response = summaries[summaryIndex++ % summaries.length];
      else {
        const final = !body.tools?.length || (mode === 'r4' && ordinaryIndex === 5);
        response = final && mode !== 'violate'
          ? { content: JSON.stringify(answer), toolCalls: [], finishReason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 10 } }
          : ordinary[ordinaryIndex % ordinary.length];
        if (mode === 'r4' && !final) response = { ...response, content: null, toolCalls: ordinary[2].toolCalls.slice(0, 2).map((c: any) => ({ ...c, id: `${c.id}_r4_${ordinaryIndex}` })) };
        ordinaryIndex++;
      }
      const message = { role: 'assistant', content: response.content, ...response._extra, ...(response.toolCalls.length ? { tool_calls: response.toolCalls.map((c: any) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } : {}) };
      const value = { id: 'local', choices: [{ index: 0, message, delta: message, finish_reason: response.finishReason }], usage: response.usage };
      usedTokens += response.usage.prompt_tokens + response.usage.completion_tokens;
      res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
      res.end(body.stream ? `data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n` : JSON.stringify(value));
    } catch (e) { errors.push(String(e)); res.statusCode = 500; res.end('{}'); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const evidenceState: any = { schemaVersion: 1, requestId: 'local-request', jobId: 'local-job', fencingToken: 1, tools: {} };
    const evidenceBinding = { runId: 'local-run', requestId: 'local-request', jobId: 'local-job', fencingToken: 1 };
    const tools = new ToolRegistry(), scope = [{ type: 'instance', id: 1 }, { type: 'server', id: 3 }];
    for (const name of INVESTIGATION_PROFILES.ops.toolAllowlist) {
      const contract = investigationToolContract(toolCatalog.get(name)!, scope, INVESTIGATION_PROFILES.ops.budget)!;
      tools.register({ ...contract, readOnly: true, concurrencySafe: false, exclusive: true, execute: async args => {
        const batch = mode === 'r4' ? ordinary[2] : ordinary[ordinaryIndex - 1];
        const call = batch.toolCalls.find((c: any) => c.name === name && JSON.stringify(c.arguments) === JSON.stringify(args));
        expect(call).toBeDefined();
        const receipt = retained.tools.find((m: any) => m.tool_call_id === call.id);
        expect(receipt).toBeDefined(); executed.push(call.id);
        const value = JSON.parse(receipt.content);
        evidenceState.tools[call.id] = { name, inputHash: createHash('sha256').update(JSON.stringify(args)).digest('hex'), status: 'returned', result: value };
        return value;
      } });
    }
    const capability = { model: 'deepseek-flash', contextWindowTokens: 1048576, maxOutputTokens: 393216, source: 'configuration' as const, version: 'retained-B10-capacity' };
    const actual = new OpenAIProvider({ [akField]: 'offline-unused', model: capability.model, capabilities: capability, baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1` } as any);
    const provider = { getDefaultModel: actual.getDefaultModel.bind(actual), getModelCapabilities: actual.getModelCapabilities.bind(actual), countPromptTokens: actual.countPromptTokens.bind(actual), projectMessages: (m: Message[]) => investigationContextMessages(actual.projectMessages(m), 'ops'), chat: actual.chat.bind(actual), chatStream: actual.chatStream.bind(actual) };
    const initialMessages: Message[] = structuredClone(retained.initialMessages);
    if (mode === 'r4') { const r4 = JSON.parse(readFileSync(new URL('./fixtures/ops-post-query-fix-20261022.json', import.meta.url), 'utf8')); initialMessages.push(...r4.users, ...r4.entries); }
    const original = structuredClone(initialMessages);
    const spec: any = {
      initialMessages, tools, model: capability.model, hook: new NoopHook(), ...resolveInvestigationRuntime(capability, { contextWindowTokens: 65536, maxTokens: 8192 }),
      maxIterations: mode === 'r4' ? 16 : 8, maxToolResultChars: 128000, contextPolicy: { recentToolBatches: 1, evidenceReferences: 'canonical', summaryMaxTokens: 10240 },
      contextEvidence: (s: readonly Message[]) => investigationExecutionEvidence(s, evidenceState, evidenceBinding),
      budgetLimits: { maxProviderAttempts: mode === 'r4' ? 16 : 8, maxToolCalls: 20, maxTotalTokens: mode === 'r4' ? 1000000 : 128000, maxNoProgressSteps: 8 },
      checkpointCallback: async (c: any) => { checkpoints.push(structuredClone(c)); },
    };
    const admissionFailures: any[] = [], origAssert = ContextManager.prototype.assertFits;
    const spy = vi.spyOn(ContextManager.prototype, 'assertFits').mockImplementation(function (this: any, msgs: any, limit: any, schemas: any) { try { return origAssert.call(this, msgs, limit, schemas); } catch (e) { admissionFailures.push({ estimate: this.lastEstimate, limit: limit ?? this.inputBudget, stack: String((e as Error).stack), messages: msgs }); throw e; } });
    let result: any; try { result = await new AgentRunner(provider).run(spec); } finally { spy.mockRestore(); }
    expect([errors, initialMessages]).toEqual([[], original]);
    for (const [idx, body] of bodies.entries()) {
      const isSum = body.messages[0].content.startsWith('Summarize historical data,');
      if (isSum) expect(body.max_tokens).toBe(10240); else expect([body.max_tokens > 0, body.max_tokens <= 8192]).toEqual([true, true]);
      for (const m of body.messages.filter((x: any) => x.tool_calls)) for (const c of m.tool_calls) expect(body.messages.filter((r: any) => r.role === 'tool' && r.tool_call_id === c.id)).toHaveLength(1);
      if (!isSum) {
        const hint = body.messages.find((m: any) => m.content?.startsWith('Execution budget:'))?.content;
        expect([hint.includes(`remainingProviderAttempts=${spec.budgetLimits.maxProviderAttempts - idx}`), hint.includes(`remainingToolCalls=${dispatchBudgets[idx].tools}`), hint.includes(`remainingTotalTokens=${dispatchBudgets[idx].tokens}`)]).toEqual([true, true, true]);
      }
    }
    const manager = new ContextManager(spec, provider); manager.summary = checkpoints.at(-1).context_summary_v1;
    if (manager.summary) {
      expect([manager.summary.sourceHash, JSON.stringify(result.messages).includes('Execution budget:')]).toEqual([sourceHash(result.messages.slice(0, manager.summary.sourceEnd)), false]);
      const restored = new ContextManager(spec, provider); restored.summary = structuredClone(manager.summary);
      expect(restored.project(result.messages)).toEqual(manager.project(result.messages));
    }
    const dir = process.env.OPS_BUDGET_EVIDENCE_DIR;
    if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${mode}.json`), JSON.stringify({ mode, bodies, dispatchBudgets, executed, checkpoints, result, admissionFailures }, null, 2)); }
    return { bodies, executed, result, checkpoints, ordinaryIndex, summaryIndex };
  } finally { await new Promise<void>((r, rej) => server.close(e => e ? rej(e) : r())); }
}

it('replays B10 answer-only, violate-rejection, and r4 long-history compaction chains', async () => {
  const ans = await replay('answer');
  expect([ans.ordinaryIndex, ans.summaryIndex, ans.bodies.length, ans.bodies.at(-1).tools ?? [], ans.executed.length, ans.result.stopReason]).toEqual([5, 3, 8, [], 15, 'completed']);
  expect(modelAnalysis(ans.result.finalContent, [])).not.toBeNull();

  const vio = await replay('violate');
  expect([vio.ordinaryIndex, vio.summaryIndex, vio.bodies.length, vio.executed.length]).toEqual([5, 3, 8, 15]);
  expect(vio.result.resolution).toMatchObject({ kind: 'partial', reasonCode: 'MAX_PROVIDER_ATTEMPTS' });
  expect(vio.checkpoints.at(-1)).toMatchObject({ phase: 'rejected_tool_batch', pendingToolCalls: [], rejectedToolCalls: expect.any(Array) });

  const r4 = await replay('r4');
  expect([r4.ordinaryIndex, r4.summaryIndex > 0, r4.result.stopReason, r4.executed.length]).toEqual([6, true, 'completed', 10]);
}, 30_000);
