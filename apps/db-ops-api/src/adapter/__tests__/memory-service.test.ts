import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { ToolRegistry, MemoryPipeline, ProviderMemoryExtractor, InMemoryMemoryStore, memoryHash, type MemoryInput, type MemoryExtractor, type LLMProvider } from '@slide/agent-core';
import { createDeferred, createMockLlmProvider, createTempDirTracker } from '../../../tests/helpers/test-utils.js';
import { BusinessMemoryService } from '../memory-service.js';
import { DirectAdapter } from '../direct-adapter.js';
import { CanonicalStore, canonicalStore } from '../canonical-store.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { agentRunService, type AgentRun } from '../agent-run-service.js';
import type { ActorContext } from '../../auth/actor-context.js';

const actor = { userId: 1, username: 'A', roles: [], permissions: ['chat:view'], sessionVersion: 1, instanceScopes: {}, requestId: 'test' } as ActorContext;
const run: AgentRun = { id: 'r1', actorId: 1, sessionId: 's1', state: 'completed', messageId: 'request', idempotencyKey: 'request' };
const tempDirs = createTempDirTracker('business-memory-');
let directory: string;
let inputs: MemoryInput[];
let pipelines: MemoryPipeline[];
let adapters: DirectAdapter[];
let clients: WebSocket[];
let provider: LLMProvider;

beforeEach(async () => {
  recordVerifiedCredential(actor, 'unit-token', Date.now() / 1000 + 3600);
  vi.spyOn(chatDatabaseService, 'authorizeCancellation').mockResolvedValue(undefined);
  directory = tempDirs.make();
  pipelines = []; adapters = []; clients = [];
  inputs = [{ id: 'run_r1_user', content: 'I prefer concise Chinese replies.', hash: memoryHash('I prefer concise Chinese replies.') }];
  provider = createMockLlmProvider({ chat: vi.fn(async () => ({ content: '[]', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 2 }, shouldExecuteTools: false, hasToolCalls: false })) });
  vi.spyOn(chatDatabaseService, 'authorizeSession').mockImplementation(async (a, s) => { if (a.userId !== 1 || s !== 's1') throw new Error('not owner'); return {} as any; });
  vi.spyOn(agentRunService, 'getForActor').mockResolvedValue(run);
  vi.spyOn(canonicalStore, 'getCommittedMemoryInputs').mockImplementation(async () => inputs);
});

afterEach(async () => {
  for (const c of clients) c.terminate();
  await Promise.all(adapters.map((a) => a.dispose()));
  await Promise.all(pipelines.map((p) => p.close()));
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await tempDirs.cleanup();
});

function pipeline(extract: MemoryExtractor['extract'] = vi.fn(async (sources: readonly MemoryInput[]) => ({
  candidates: sources.map((s) => ({ kind: 'preference', subject: 'reply style', content: s.content, sources: [{ id: s.id, hash: s.hash, quote: s.content }], confidence: 1, operation: 'new' })),
  usage: { prompt_tokens: 10, completion_tokens: 5 },
}))) {
  const p = new MemoryPipeline(new InMemoryMemoryStore(), { extract }, async (_scope, ids) => inputs.filter((s) => ids.includes(s.id)), true);
  pipelines.push(p);
  return p;
}

const makeSvc = (p?: MemoryPipeline, opts?: { maxCount: number; maxTokens: number }) => new BusinessMemoryService(directory, 'workspace', async () => provider, p ?? pipeline(), opts);

function stubChatSession() {
  vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue({});
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [], nextCursor: undefined } as any);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue();
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
}

async function connection(p: MemoryPipeline) {
  vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv('JWT_SECRET_KEY', 'fake-jwt-secret-for-memory-test');
  const adapter = new DirectAdapter({
    workspace: directory, tools: new ToolRegistry(), llmProvider: provider, memoryWorkspaceId: 'workspace', memoryPipeline: p,
    actorContextService: { authenticateAccessToken: vi.fn(async () => actor), revalidateActor: vi.fn(async (a) => a) },
  });
  adapters.push(adapter);
  await adapter.start();
  const server = (adapter as any).wsServer;
  if (!server.address()) await new Promise<void>((r) => server.once('listening', r));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  clients.push(client);
  await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
  const socket = [...server.clients][0] as WebSocket;
  const send = vi.spyOn(socket, 'send');
  const handle = async (msg: unknown) => {
    await socket.listeners('message')[0].call(socket, Buffer.from(JSON.stringify(msg)));
    await (adapter as any).socketWriter.queued.get(socket)?.tail;
  };
  await handle({ type: 'auth', token: 'fake-access-token' });
  send.mockClear();
  return { adapter, handle, send, client };
}

it('default off causes no admission, canonical query or provider call; enabled requires workspace id', async () => {
  const service = new BusinessMemoryService(directory, undefined, async () => provider);
  await service.completed(actor, 's1', 'r1');
  expect(agentRunService.getForActor).not.toHaveBeenCalled();
  expect(canonicalStore.getCommittedMemoryInputs).not.toHaveBeenCalled();
  expect(provider.chat).not.toHaveBeenCalled();
  expect(await fs.readdir(directory)).toEqual([]);
  vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'true');
  expect(() => new BusinessMemoryService(directory, undefined, async () => provider)).toThrow('WORKSPACE_ID_REQUIRED');
});

it.each(['running', 'partial', 'cancelled', 'failed', 'timed_out'] as const)('does not extract %s or completion-pending candidates', async (state) => {
  vi.mocked(agentRunService.getForActor).mockResolvedValue({ ...run, state, result: { completionPending: true } });
  const p = pipeline();
  const spy = vi.spyOn(p, 'run');
  await makeSvc(p).completed(actor, 's1', 'r1');
  expect(spy).not.toHaveBeenCalled();
  expect(await fs.readdir(directory)).toEqual([]);
});

it('durable completed entrance creates retrievable, exportable scoped records; replay is idempotent', async () => {
  const service = makeSvc();
  await service.completed(actor, 's1', 'r1');
  await service.completed(actor, 's1', 'r1');
  const records = await service.request(actor, 's1', 'memory.list', {}) as any[];
  expect(records).toHaveLength(1);
  expect(records[0].scope).toEqual({ workspaceId: 'workspace', actorId: '1', sessionId: 's1' });
  expect(await service.request(actor, 's1', 'memory.export', {})).toEqual({ schemaVersion: 1, records });
  await expect(service.request({ ...actor, userId: 2 }, 's1', 'memory.delete', { recordId: records[0].id })).rejects.toThrow('not owner');
  await service.request(actor, 's1', 'memory.delete', { recordId: records[0].id });
  await service.completed(actor, 's1', 'r1');
  expect(await service.request(actor, 's1', 'memory.list', {})).toEqual([]);
});

it('actor ownership gates share and retry; invalid source does not return active memory', async () => {
  const service = makeSvc();
  await service.completed(actor, 's1', 'r1');
  const records = await service.request(actor, 's1', 'memory.list', {}) as any[];
  await expect(service.request({ ...actor, userId: 2 }, 's1', 'memory.retry', { runId: 'r1' })).rejects.toThrow();
  await expect(service.request(actor, 's1', 'memory.share', { recordId: records[0].id, actorIds: ['2'] })).rejects.toThrow('SHARE_INVALID');
  await service.request(actor, 's1', 'memory.share', { recordId: records[0].id, actorIds: [2] });
  inputs = [];
  expect(await service.request(actor, 's1', 'memory.list', {})).toMatchObject([{ status: 'uncertain', invalidSourceIds: ['run_r1_user'] }]);
});

it('canonical query enforces SQL owner, user role and completed-run boundary', async () => {
  const query = vi.fn(async (..._args: any[]) => [[{ message_id: inputs[0].id, content: inputs[0].content }], []]);
  const sql = new CanonicalStore(() => ({ query } as any));
  expect(await sql.getCommittedMemoryInputs(1, 's1', ['run_r1_user'])).toEqual(inputs);
  expect(query.mock.calls[0][0]).toContain("ar.state = 'completed'");
  expect(query.mock.calls[0][0]).toContain("cm.role = 'user'");
  expect(query.mock.calls[0][1]).toEqual([1, 's1', 'run_r1_user']);
});

it('authenticated WS completion waits for commit, delivers success before extraction and supports memory.list', async () => {
  const { adapter, handle, send } = await connection(pipeline());
  vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
  vi.spyOn(agentRunService, 'claim').mockResolvedValue({ run: { ...run, state: 'running' }, created: true });
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
  const complete = vi.spyOn(agentRunService, 'complete').mockImplementation(async (_run, event) => ({ ...run, result: { event } }));
  vi.spyOn(adapter, 'chat').mockImplementation(async (_s, _m, event) => { await event({ type: 'complete', finalContent: 'Answer', stopReason: 'completed' }); return { stopReason: 'completed', finalContent: 'Answer', usage: {} }; });
  const extraction = vi.spyOn(adapter, 'extractCompletedMemory');
  await handle({ type: 'chat.send', sessionKey: 's1', message: inputs[0].content, messageId: 'request', idempotencyKey: 'request' });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(extraction).toHaveBeenCalledTimes(1);
  expect(complete.mock.invocationCallOrder[0]).toBeLessThan(extraction.mock.invocationCallOrder[0]);
  expect(send.mock.calls.map(([v]) => JSON.parse(v as string)).some((e) => e.type === 'complete')).toBe(true);
  await handle({ type: 'memory.list', sessionKey: 's1', messageId: 'memory-query' });
  const result = send.mock.calls.map(([v]) => JSON.parse(v as string)).find((e) => e.type === 'memory.result');
  expect(result.result).toHaveLength(1);
  expect(result.messageId).toBe('memory-query');
});

it('extraction failure never changes committed completion; Stop cancels memory and close drains', async () => {
  const failP = pipeline(vi.fn(async () => { throw new Error('fake provider failure'); }));
  const { adapter: a1 } = await connection(failP);
  const finish = vi.spyOn(agentRunService, 'finish');
  await a1.extractCompletedMemory(actor, 's1', 'r1');
  expect(finish).not.toHaveBeenCalled();
  expect(run.state).toBe('completed');
  expect((await failP.store.transaction((s) => s.jobs))[0].state).toBe('failed');

  const entered = createDeferred<void>();
  const stopP = pipeline(vi.fn(async (_i, options: any) => {
    entered.resolve();
    await new Promise<void>((_res, rej) => options.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
    return { candidates: [], usage: {} };
  }));
  const { adapter: a2, handle } = await connection(stopP);
  const active = a2.extractCompletedMemory(actor, 's1', 'r1');
  await entered.promise;
  await handle({ type: 'memory.stop', sessionKey: 's1', runId: 'r1' });
  await active;
  await a2.dispose();
  expect(run.state).toBe('completed');
  expect((await stopP.store.transaction((s) => s.jobs))[0]).toMatchObject({ state: 'cancelled', attempts: 1 });
});

it('retrieves only source-valid records with budget and safe ID diagnostics; foreign actor is rejected', async () => {
  const service = makeSvc(pipeline(), { maxCount: 1, maxTokens: 1500 });
  await service.completed(actor, 's1', 'r1');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const result = await service.retrieve(actor, 's1', 'concise Chinese', 'request');
  expect(result.count).toBe(1);
  expect(result.tokens).toBeLessThanOrEqual(1500);
  expect(result.items[0].sources[0].id).toBe('run_r1_user');
  expect(JSON.stringify(log.mock.calls)).not.toContain(inputs[0].content);
  expect(JSON.stringify(log.mock.calls)).not.toContain('concise Chinese');
  await expect(service.retrieve({ ...actor, userId: 2 }, 's1', 'Chinese', 'request')).rejects.toThrow('not owner');
  inputs = [];
  expect((await service.retrieve(actor, 's1', 'Chinese', 'request2')).count).toBe(0);
});

it('chat provider sees selected reference with IDs; no-identity invoke and source lookup failure degrade safely', async () => {
  const { adapter } = await connection(pipeline());
  await adapter.extractCompletedMemory(actor, 's1', 'r1');
  stubChatSession();
  vi.mocked(provider.chat).mockResolvedValue({ content: 'Acknowledged.', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 2 }, shouldExecuteTools: false, hasToolCalls: false });
  provider.chatStream = vi.fn(async (messages, tools) => provider.chat(messages, tools));
  await adapter.chat('s1', 'concise Chinese', async () => {}, actor);
  const messages = vi.mocked(provider.chat).mock.calls[0][0];
  expect(messages.find((m) => m.role === 'tool')).toMatchObject({ source: 'derived', content: expect.stringContaining('run_r1_user') });
  expect(messages.filter((m) => m.role === 'system').some((m) => String(m.content).includes('concise Chinese'))).toBe(false);
  expect(messages.find((m) => m.role === 'user' && m.content === 'concise Chinese')).toBeDefined();
  vi.mocked(provider.chat).mockClear();
  await adapter.invoke('internal', 'concise Chinese');
  expect(vi.mocked(provider.chat).mock.calls[0][0].some((m) => m.role === 'tool')).toBe(false);

  await fs.writeFile(path.join(directory, 'MEMORY.md'), 'Never inject this legacy file on failure.');
  vi.mocked(canonicalStore.getCommittedMemoryInputs).mockRejectedValue(new Error('private-source-error'));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.mocked(provider.chatStream).mockClear();
  const res = await adapter.chat('s1', 'Chinese replies', async () => {}, actor);
  expect(res.stopReason).toBe('completed');
  expect(JSON.stringify(vi.mocked(provider.chatStream).mock.calls[0][0])).not.toContain('legacy file');
  expect(vi.mocked(provider.chatStream).mock.calls[0][0].some((m) => m.name === 'runtime_memory')).toBe(false);
  expect(JSON.stringify(log.mock.calls)).toContain('MEMORY_RETRIEVAL_FAILED');
  expect(JSON.stringify(log.mock.calls)).not.toContain('private-source-error');
});

describe('MAX-455 / #306 retry semantics', () => {
  it.each(['failed', 'running', 'cancelled', 'timed_out', 'partial', 'missing'])('rejects %s business run before extraction', async (state) => {
    vi.mocked(agentRunService.getForActor).mockResolvedValue(state === 'missing' ? null : { ...run, state: state as AgentRun['state'] });
    const extract = vi.fn(async () => ({ candidates: [], usage: {} }));
    await expect(makeSvc(pipeline(extract)).request(actor, 's1', 'memory.retry', { runId: 'r1' })).rejects.toThrow(state === 'missing' ? 'MEMORY_RUN_NOT_FOUND' : 'MEMORY_RUN_NOT_COMPLETED');
    expect(extract).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'timed_out', 'budget_exhausted', 'obsolete', 'succeeded'] as const)('reports terminal job %s without invoking extractor', async (state) => {
    const extract = vi.fn(async () => ({ candidates: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    const p = pipeline(extract);
    const service = makeSvc(p);
    await service.completed(actor, 's1', 'r1');
    await p.store.transaction((s) => { s.jobs[0].state = state; });
    extract.mockClear();
    expect(await service.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, state, reason: state });
    expect(extract).not.toHaveBeenCalled();
  });

  it('handles concurrent retry, preparation failure restoration, settled failure retry, exhausted attempts, and empty inputs', async () => {
    const enter = createDeferred<void>(), release = createDeferred<void>();
    const concExtract = vi.fn(async () => { enter.resolve(); await release.promise; return { candidates: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }; });
    const concSvc = makeSvc(pipeline(concExtract));
    const active = concSvc.request(actor, 's1', 'memory.retry', { runId: 'r1' });
    await enter.promise;
    try { expect(await concSvc.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'in_progress' }); } finally { release.resolve(); await active; }
    expect(concExtract).toHaveBeenCalledTimes(1);

    let broken = true;
    const extractor = new ProviderMemoryExtractor(async () => { if (broken) throw new Error('PROVIDER_CONFIG_UNAVAILABLE'); return provider; });
    const prepP = pipeline(extractor.extract.bind(extractor));
    const prepSvc = makeSvc(prepP);
    expect(await prepSvc.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'not_sent', state: 'failed' });
    broken = false;
    expect(await prepSvc.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: true, state: 'succeeded' });
    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect((await prepP.store.transaction((s) => s.jobs))[0]).toMatchObject({ attempts: 1, reservedTokens: 0 });

    const settledP = pipeline(vi.fn(async () => ({ candidates: [], usage: { prompt_tokens: 10, completion_tokens: 2 } })));
    const settledSvc = makeSvc(settledP);
    await settledSvc.completed(actor, 's1', 'r1');
    const old = await settledP.store.transaction((s) => { s.jobs[0].state = 'failed'; return s.jobs[0]; });
    expect(await settledSvc.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: true, reason: 'attempted', state: 'succeeded' });
    expect(await settledP.store.transaction((s) => s.jobs[0])).toMatchObject({ deadlineAt: old.deadlineAt, attempts: 2, usage: { prompt_tokens: 20, completion_tokens: 4 } });
    expect(await settledP.store.transaction((s) => Object.values(s.budgets)[0])).toEqual({ attempts: 2, tokens: 24 });

    const badExtract = vi.fn(async () => ({ candidates: 'invalid JSON', usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    const badP = pipeline(badExtract);
    const badSvc = makeSvc(badP);
    await badSvc.completed(actor, 's1', 'r1');
    expect(await badSvc.request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'budget_exhausted', state: 'budget_exhausted' });
    expect(badExtract).toHaveBeenCalledTimes(2);
    expect(await badP.store.transaction((s) => Object.values(s.budgets)[0])).toEqual({ attempts: 2, tokens: 24 });

    inputs = [];
    const emptyExtract = vi.fn(async () => ({ candidates: [], usage: {} }));
    expect(await makeSvc(pipeline(emptyExtract)).request(actor, 's1', 'memory.retry', { runId: 'r1' })).toMatchObject({ retried: false, reason: 'no_inputs', state: 'succeeded' });
    expect(emptyExtract).not.toHaveBeenCalled();
  });

  it('MAX-455/465: real WS retry returns preparation failure, actual retry and live permission rejection', async () => {
    let broken = true;
    const extractor = new ProviderMemoryExtractor(async () => { if (broken) throw new Error('PROVIDER_CONFIG_UNAVAILABLE'); return provider; });
    const { client } = await connection(pipeline(extractor.extract.bind(extractor)));
    const request = (messageId: string) => new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { client.off('message', receive); reject(new Error('memory response timeout')); }, 3000);
      const receive = (data: any) => { const ev = JSON.parse(String(data)); if (ev.messageId !== messageId) return; clearTimeout(timer); client.off('message', receive); resolve(ev); };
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
});

it('defaults to MySQL memory store, fails explicitly without DB, and writes zero workspace files', async () => {
  vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'true');
  const service = new BusinessMemoryService(directory, 'workspace', async () => provider);
  await expect(service.request(actor, 's1', 'memory.list', {})).rejects.toThrow();
  expect(await fs.readdir(directory)).toEqual([]);
});
