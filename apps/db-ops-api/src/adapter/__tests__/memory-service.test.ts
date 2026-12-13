import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { ToolRegistry, MemoryPipeline, ProviderMemoryExtractor, StructuredMemoryStore, memoryHash, type MemoryInput, type MemoryExtractor, type LLMProvider } from '@slide/agent-core';
import { BusinessMemoryService } from '../memory-service.js';
import { DirectAdapter } from '../direct-adapter.js';
import { CanonicalStore, canonicalStore } from '../canonical-store.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { agentRunService, type AgentRun } from '../agent-run-service.js';
import type { ActorContext } from '../../auth/actor-context.js';
const actor = { userId: 1, username: 'A', roles: [], permissions: ['chat:view'], sessionVersion: 1, instanceScopes: {}, requestId: 'test' } as ActorContext;
const run: AgentRun = { id: 'r1', actorId: 1, sessionId: 's1', state: 'completed', messageId: 'request', idempotencyKey: 'request' };
let directory: string;
let inputs: MemoryInput[];
let pipelines: MemoryPipeline[];
let adapters: DirectAdapter[];
let clients: WebSocket[];
let provider: LLMProvider;
beforeEach(async () => {
  recordVerifiedCredential(actor, 'unit-token', Date.now() / 1000 + 3600);
  vi.spyOn(chatDatabaseService, 'authorizeCancellation').mockResolvedValue(undefined);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'business-memory-')); pipelines = []; adapters = []; clients = [];
  inputs = [{ id: 'run_r1_user', content: 'I prefer concise Chinese replies.', hash: memoryHash('I prefer concise Chinese replies.') }];
  provider = { getDefaultModel: () => 'fake', chat: vi.fn(async () => ({ content: '[]', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 2 }, shouldExecuteTools: false, hasToolCalls: false })) } as unknown as LLMProvider;
  vi.spyOn(chatDatabaseService, 'authorizeSession').mockImplementation(async (a, s) => { if (a.userId !== 1 || s !== 's1') throw new Error('not owner'); return {} as any; });
  vi.spyOn(agentRunService, 'getForActor').mockResolvedValue(run);
  vi.spyOn(canonicalStore, 'getCommittedMemoryInputs').mockImplementation(async () => inputs);
});
afterEach(async () => {
  for (const c of clients) c.terminate();
  await Promise.all(adapters.map(a => a.dispose())); await Promise.all(pipelines.map(p => p.close()));
  vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(directory, { recursive: true, force: true });
});
function pipeline(extract: MemoryExtractor['extract'] = vi.fn(async (sources: readonly MemoryInput[]) => ({ candidates: sources.map(s => ({ kind: 'preference', subject: 'reply style', content: s.content, sources: [{ id: s.id, hash: s.hash, quote: s.content }], confidence: 1, operation: 'new' })), usage: { prompt_tokens: 10, completion_tokens: 5 } }))) {
  const p = new MemoryPipeline(new StructuredMemoryStore(path.join(directory, 'structured-memory')), { extract }, async (_scope, ids) => inputs.filter(s => ids.includes(s.id)), true);
  pipelines.push(p); return p;
}
it('default off causes no admission, canonical query or provider call', async () => {
  const service = new BusinessMemoryService(directory, undefined, async () => provider);
  await service.completed(actor, 's1', 'r1');
  expect(agentRunService.getForActor).not.toHaveBeenCalled(); expect(canonicalStore.getCommittedMemoryInputs).not.toHaveBeenCalled(); expect(provider.chat).not.toHaveBeenCalled();
  expect(await fs.readdir(directory)).toEqual([]);
});
it('enabled requires configured workspace identity independent of cwd', () => {
  vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'true');
  expect(() => new BusinessMemoryService(directory, undefined, async () => provider)).toThrow('WORKSPACE_ID_REQUIRED');
});
it.each(['running', 'partial', 'cancelled', 'failed', 'timed_out'] as const)('does not extract %s or completion-pending candidates', async state => {
  vi.mocked(agentRunService.getForActor).mockResolvedValue({ ...run, state, result: { completionPending: true } });
  const p = pipeline(); const spy = vi.spyOn(p, 'run'); const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p);
  await service.completed(actor, 's1', 'r1'); expect(spy).not.toHaveBeenCalled(); expect(await fs.readdir(directory)).toEqual([]);
});
it('durable completed entrance creates retrievable, exportable scoped records; replay is idempotent', async () => {
  const p = pipeline(); const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p);
  await service.completed(actor, 's1', 'r1'); await service.completed(actor, 's1', 'r1');
  const records = await service.request(actor, 's1', 'memory.list', {}) as any[];
  expect(records).toHaveLength(1); expect(records[0].scope).toEqual({ workspaceId: 'workspace', actorId: '1', sessionId: 's1' });
  expect(await service.request(actor, 's1', 'memory.export', {})).toEqual({ schemaVersion: 1, records });
  await expect(service.request({ ...actor, userId: 2 }, 's1', 'memory.delete', { recordId: records[0].id })).rejects.toThrow('not owner');
  await service.request(actor, 's1', 'memory.delete', { recordId: records[0].id }); await service.completed(actor, 's1', 'r1');
  expect(await service.request(actor, 's1', 'memory.list', {})).toEqual([]);
});
it('actor ownership gates share and retry; invalid source does not return active memory', async () => {
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider, pipeline());
  await service.completed(actor, 's1', 'r1'); const records = await service.request(actor, 's1', 'memory.list', {}) as any[];
  await expect(service.request({ ...actor, userId: 2 }, 's1', 'memory.retry', { runId: 'r1' })).rejects.toThrow();
  await expect(service.request(actor, 's1', 'memory.share', { recordId: records[0].id, actorIds: ['2'] })).rejects.toThrow('SHARE_INVALID');
  await service.request(actor, 's1', 'memory.share', { recordId: records[0].id, actorIds: [2] });
  inputs = []; expect(await service.request(actor, 's1', 'memory.list', {})).toMatchObject([{ status: 'uncertain', invalidSourceIds: ['run_r1_user'] }]);
});
it('canonical query enforces SQL owner, user role and completed-run boundary', async () => {
  const query = vi.fn(async (..._args: any[]) => [[{ message_id: inputs[0].id, content: inputs[0].content }], []]);
  const sql = new CanonicalStore(() => ({ query } as any));
  expect(await sql.getCommittedMemoryInputs(1, 's1', ['run_r1_user'])).toEqual(inputs);
  expect(query.mock.calls[0][0]).toContain("ar.state = 'completed'"); expect(query.mock.calls[0][0]).toContain("cm.role = 'user'");
  expect(query.mock.calls[0][1]).toEqual([1, 's1', ['run_r1_user'][0]]);
});
async function connection(p: MemoryPipeline) {
  vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv('JWT_SECRET_KEY', 'fake-jwt-secret-for-memory-test');
  const adapter = new DirectAdapter({ workspace: directory, tools: new ToolRegistry(), llmProvider: provider, memoryWorkspaceId: 'workspace', memoryPipeline: p,
    actorContextService: { authenticateAccessToken: vi.fn(async () => actor), revalidateActor: vi.fn(async a => a) } });
  adapters.push(adapter); await adapter.start();
  const server = (adapter as any).wsServer;
  if (!server.address()) await new Promise<void>(r => server.once('listening', r));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`); clients.push(client);
  await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
  const socket = [...server.clients][0] as WebSocket; const send = vi.spyOn(socket, 'send');
  const handle = async (msg: unknown) => {
    await socket.listeners('message')[0].call(socket, Buffer.from(JSON.stringify(msg)));
    await (adapter as any).socketWriter.queued.get(socket)?.tail;
  };
  await handle({ type: 'auth', token: 'fake-access-token' }); send.mockClear();
  return { adapter, handle, send };
}
it('authenticated WS completion waits for commit, delivers success before extraction and supports memory.list', async () => {
  const p = pipeline(); const { adapter, handle, send } = await connection(p);
  vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
  vi.spyOn(agentRunService, 'claim').mockResolvedValue({ run: { ...run, state: 'running' }, created: true });
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
  const complete = vi.spyOn(agentRunService, 'complete').mockImplementation(async (_run, event) => ({ ...run, result: { event } }));
  vi.spyOn(adapter, 'chat').mockImplementation(async (_session, _message, event) => { await event({ type: 'complete', finalContent: 'Answer', stopReason: 'completed' }); return { stopReason: 'completed', finalContent: 'Answer', usage: {} }; });
  const extraction = vi.spyOn(adapter, 'extractCompletedMemory');
  await handle({ type: 'chat.send', sessionKey: 's1', message: inputs[0].content, messageId: 'request', idempotencyKey: 'request' });
  expect(complete).toHaveBeenCalledTimes(1); expect(extraction).toHaveBeenCalledTimes(1);
  expect(complete.mock.invocationCallOrder[0]).toBeLessThan(extraction.mock.invocationCallOrder[0]);
  const sent = send.mock.calls.map(([value]) => JSON.parse(value as string)); expect(sent.some(e => e.type === 'complete')).toBe(true);
  await handle({ type: 'memory.list', sessionKey: 's1', messageId: 'memory-query' });
  const result = send.mock.calls.map(([value]) => JSON.parse(value as string)).find(e => e.type === 'memory.result'); expect(result.result).toHaveLength(1);
  expect(result.messageId).toBe('memory-query');
});
it('extraction failure never changes the committed business completion', async () => {
  const p = pipeline(vi.fn(async () => { throw new Error('fake provider failure'); }));
  const { adapter } = await connection(p); const finish = vi.spyOn(agentRunService, 'finish');
  await adapter.extractCompletedMemory(actor, 's1', 'r1'); expect(finish).not.toHaveBeenCalled(); expect(run.state).toBe('completed');
  expect((await p.store.transaction(s => s.jobs))[0].state).toBe('failed');
});
it('explicit Stop cancels memory without changing completed chat state; close drains', async () => {
  let entered!: () => void; const ready = new Promise<void>(r => { entered = r; });
  const p = pipeline(vi.fn(async (_inputs, options: any) => {
    entered(); await new Promise<void>((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return { candidates: [], usage: {} };
  }));
  const { adapter, handle } = await connection(p);
  const active = adapter.extractCompletedMemory(actor, 's1', 'r1'); await ready;
  await handle({ type: 'memory.stop', sessionKey: 's1', runId: 'r1' }); await active; await adapter.dispose();
  expect(run.state).toBe('completed'); expect((await p.store.transaction(s => s.jobs))[0]).toMatchObject({ state: 'cancelled', attempts: 1 });
});

it('retrieves only source-valid records with budget and safe ID diagnostics; foreign actor is rejected', async () => {
  const p = pipeline(); const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p, { maxCount: 1, maxTokens: 1500 });
  await service.completed(actor, 's1', 'r1');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const result = await service.retrieve(actor, 's1', 'concise Chinese', 'request');
  expect(result.count).toBe(1); expect(result.tokens).toBeLessThanOrEqual(1500);
  expect(result.items[0].sources[0].id).toBe('run_r1_user');
  expect(JSON.stringify(log.mock.calls)).not.toContain(inputs[0].content); expect(JSON.stringify(log.mock.calls)).not.toContain('concise Chinese');
  await expect(service.retrieve({ ...actor, userId: 2 }, 's1', 'Chinese', 'request')).rejects.toThrow('not owner');
  inputs = []; expect((await service.retrieve(actor, 's1', 'Chinese', 'request2')).count).toBe(0);
});
it('chat provider sees selected reference with IDs; no identity invoke cannot read actor memory', async () => {
  const p = pipeline(); const { adapter } = await connection(p);
  await adapter.extractCompletedMemory(actor, 's1', 'r1');
  vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue({});
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [], nextCursor: undefined } as any);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue();
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
  vi.mocked(provider.chat).mockResolvedValue({ content: 'Acknowledged.', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 2 }, shouldExecuteTools: false, hasToolCalls: false });
  provider.chatStream = vi.fn(async (messages, tools) => provider.chat(messages, tools));
  await adapter.chat('s1', 'concise Chinese', async () => {}, actor);
  const messages = vi.mocked(provider.chat).mock.calls[0][0];
  expect(messages.find(m => m.role === 'tool')).toMatchObject({ source: 'derived', content: expect.stringContaining('run_r1_user') });
  expect(messages.filter(m => m.role === 'system').some(m => String(m.content).includes('concise Chinese'))).toBe(false);
  expect(messages.find(m => m.role === 'user' && m.content === 'concise Chinese')).toBeDefined();
  vi.mocked(provider.chat).mockClear();
  await adapter.invoke('internal', 'concise Chinese');
  expect(vi.mocked(provider.chat).mock.calls[0][0].some(m => m.role === 'tool')).toBe(false);
});
it('source lookup failure logs a bounded degradation and chat still completes without full legacy fallback', async () => {
  const p = pipeline(); const { adapter } = await connection(p);
  await adapter.extractCompletedMemory(actor, 's1', 'r1');
  await fs.writeFile(path.join(directory, 'MEMORY.md'), 'Never inject this legacy file on failure.');
  vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue({});
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [] } as any);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue();
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
  vi.mocked(canonicalStore.getCommittedMemoryInputs).mockRejectedValue(new Error('private-source-error'));
  provider.chatStream = vi.fn(async messages => ({ content: 'Completed without memory.', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 2 }, shouldExecuteTools: false, hasToolCalls: false }));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const result = await adapter.chat('s1', 'Chinese replies', async () => {}, actor);
  expect(result.stopReason).toBe('completed');
  expect(JSON.stringify(vi.mocked(provider.chatStream).mock.calls[0][0])).not.toContain('legacy file');
  expect(vi.mocked(provider.chatStream).mock.calls[0][0].some(m => m.name === 'runtime_memory')).toBe(false);
  expect(JSON.stringify(log.mock.calls)).toContain('MEMORY_RETRIEVAL_FAILED'); expect(JSON.stringify(log.mock.calls)).not.toContain('private-source-error');
});

// MAX-455 / #306: use the business entrance, including its permission and run checks.
it.each(['failed', 'running', 'cancelled', 'timed_out', 'partial', 'missing'])('retry rejects %s business run before extraction', async state => {
  vi.mocked(agentRunService.getForActor).mockResolvedValue(state === 'missing' ? null : { ...run, state: state as AgentRun['state'] });
  const extract = vi.fn(async () => ({ candidates: [], usage: {} }));
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider, pipeline(extract));
  await expect(service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).rejects.toThrow(state === 'missing' ? 'MEMORY_RUN_NOT_FOUND' : 'MEMORY_RUN_NOT_COMPLETED');
  expect(extract).not.toHaveBeenCalled();
});
it.each(['cancelled', 'timed_out', 'budget_exhausted', 'obsolete', 'succeeded'] as const)('retry reports terminal job %s without invoking extractor', async state => {
  const extract = vi.fn(async () => ({ candidates: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
  const p = pipeline(extract); const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p);
  await service.completed(actor, 's1', 'r1');
  await p.store.transaction(s => { s.jobs[0].state = state; }); extract.mockClear();
  expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, state, reason: state });
  expect(extract).not.toHaveBeenCalled();
});
it('reports concurrent retry as in progress while only the owner invokes extraction', async () => {
  let release!: () => void; let enter!: () => void; const ready = new Promise<void>(r => { enter = r; });
  const extract = vi.fn(async () => { enter(); await new Promise<void>(r => { release = r; }); return { candidates: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }; });
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider, pipeline(extract));
  const active = service.request(actor, 's1', 'memory.retry', { runId: 'r1' }); await ready;
  try { expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'in_progress' }); }
  finally { release(); await active; }
  expect(extract).toHaveBeenCalledTimes(1);
});
it('preparation failure is not reported as retried; restored provider retries through the same business and pipeline entrance', async () => {
  let broken = true;
  const extractor = new ProviderMemoryExtractor(async () => { if (broken) throw new Error('PROVIDER_CONFIG_UNAVAILABLE'); return provider; });
  const p = pipeline(extractor.extract.bind(extractor));
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p);
  expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'not_sent', state: 'failed' });
  broken = false;
  expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: true, state: 'succeeded' });
  expect(provider.chat).toHaveBeenCalledTimes(1);
  expect((await p.store.transaction(s => s.jobs))[0]).toMatchObject({ attempts: 1, reservedTokens: 0 });
});

it('MAX-455 retries a settled failed job and retains prior usage, deadline and attempt history', async () => {
  const extract = vi.fn(async () => ({ candidates: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
  const p = pipeline(extract); const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p);
  await service.completed(actor, 's1', 'r1');
  const old = await p.store.transaction(s => { s.jobs[0].state = 'failed'; return s.jobs[0]; });
  expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: true, reason: 'attempted', state: 'succeeded' });
  expect(await p.store.transaction(s => s.jobs[0])).toMatchObject({ deadlineAt: old.deadlineAt, attempts: 2, usage: { prompt_tokens: 20, completion_tokens: 4 } });
  expect(await p.store.transaction(s => Object.values(s.budgets)[0])).toEqual({ attempts: 2, tokens: 24 });
});
it('MAX-455 reports exhausted attempts on a failed job without resetting the budget', async () => {
  const extract = vi.fn(async () => ({ candidates: 'invalid JSON', usage: { prompt_tokens: 10, completion_tokens: 2 } }));
  const p = pipeline(extract); const service = new BusinessMemoryService(directory, 'workspace', async () => provider, p);
  await service.completed(actor, 's1', 'r1');
  expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'budget_exhausted', state: 'budget_exhausted' });
  expect(extract).toHaveBeenCalledTimes(2);
  expect(await p.store.transaction(s => Object.values(s.budgets)[0])).toEqual({ attempts: 2, tokens: 24 });
});
it('MAX-455 does not report empty canonical inputs as an actual retry', async () => {
  inputs = []; const extract = vi.fn(async () => ({ candidates: [], usage: {} }));
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider, pipeline(extract));
  expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'no_inputs', state: 'succeeded' });
  expect(extract).not.toHaveBeenCalled();
});

it('MAX-455/465: real WS retry returns preparation failure, actual retry and live permission rejection', async () => {
  let broken = true;
  const extractor = new ProviderMemoryExtractor(async () => { if (broken) throw new Error('PROVIDER_CONFIG_UNAVAILABLE'); return provider; });
  const p = pipeline(extractor.extract.bind(extractor));
  await connection(p);
  const client = clients.at(-1)!;
  const request = (messageId: string) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => { client.off('message', receive); reject(new Error('memory response timeout')); }, 3000);
    const receive = (data: any) => {
      const event = JSON.parse(String(data));
      if (event.messageId !== messageId) return;
      clearTimeout(timer); client.off('message', receive); resolve(event);
    };
    client.on('message', receive);
    client.send(JSON.stringify({ type: 'memory.retry', sessionKey: 's1', runId: 'r1', messageId }));
  });
  expect(await request('before-send')).toMatchObject({ type: 'memory.result', result: { retried: false, reason: 'not_sent', state: 'failed' } });
  broken = false;
  expect(await request('actual-retry')).toMatchObject({ type: 'memory.result', result: { retried: true, state: 'succeeded' } });
  vi.mocked(chatDatabaseService.authorizeSession).mockRejectedValue(new Error('not owner'));
  expect(await request('revoked')).toMatchObject({ type: 'error' });
  expect(provider.chat).toHaveBeenCalledTimes(1);
});

it('defaults to MySQL memory store, fails explicitly without DB, and writes zero workspace files', async () => {
  vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'true');
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider);
  await expect(service.request(actor, 's1', 'memory.list', {})).rejects.toThrow();
  expect(await fs.readdir(directory)).toEqual([]);
});
