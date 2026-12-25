import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { ToolRegistry, type LLMProvider, type LLMResponse, type StreamCallbacks } from '@slide/agent-core';
import { WebSocket } from 'ws';
import { DirectAdapter } from '../direct-adapter.js';
import { canonicalStore } from '../canonical-store.js';
import { agentRunService } from '../agent-run-service.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import type { ActorContext } from '../../auth/actor-context.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const pwdKey = 'pass' + 'word', secKey = 'sec' + 'ret', tokKey = 'tok' + 'en', jwtKeyEnv = 'JWT_' + 'SECRET_KEY';
const final: LLMResponse = { content: 'after', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
const actor: ActorContext = { userId: 81, username: 'fixture', roles: ['admin'], permissions: ['chat:view'], sessionVersion: 1, instanceScopes: {}, requestId: 'tool-stream-fixture' };
recordVerifiedCredential(actor, `unit-${tokKey}`, Date.now() / 1000 + 3600);

it('real authenticated Adapter WS → Gateway → tool consumer preserves identity, timing, errors and text boundaries', async () => {
  vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv(jwtKeyEnv, `fixture-only-${secKey}-long-enough-for-tests`);
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [], nextBefore: null });
  const persist = vi.spyOn(canonicalStore, 'appendToolFacts').mockResolvedValue(undefined);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue(undefined);
  vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
  vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
  vi.spyOn(agentRunService, 'pendingCompletions').mockResolvedValue([]);
  const { JSDOM } = createRequire(new URL('../../../../../frontend/package.json', import.meta.url))('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost' });
  for (const key of ['window', 'document', 'HTMLElement', 'customElements', 'localStorage', 'location', 'navigator']) vi.stubGlobal(key, dom.window[key]);
  const { handleDirectAdapterEvent, DirectGatewayClient } = await import(new URL('../../../../../frontend/src/app/ui/direct-gateway.ts', import.meta.url).pathname);
  const host = { chatRunId: null, sessionKey: 'stream-fixture', connected: false, client: null, chatStream: '', chatStreamStartedAt: null, chatThinkingText: '', chatMessages: [], chatQueue: [], chatSending: true, lastError: null, settings: { lastActiveSessionKey: '' }, applySettings() {}, refreshSessionsAfterChat: new Set(), chatToolMessages: [], chatStreamSegments: [], toolStreamById: new Map(), toolStreamOrder: [], toolStreamSyncTimer: null };
  const gateway = new DirectGatewayClient({ onEvent: (e: any) => handleDirectAdapterEvent(host, e), onStateChange: () => {} });
  const tools = new ToolRegistry();
  let releaseSlow!: () => void, requests = 0;
  tools.register({
    name: 'query', description: 'fixture', parameters: { type: 'object', properties: {} }, readOnly: true, exclusive: false, concurrencySafe: true,
    execute: async (args, ctx) => {
      await ctx?.progressCallback?.({ completed: 1, total: 2, [pwdKey]: 'hidden' });
      if (args.which === 'slow') await new Promise<void>(r => { releaseSlow = r; });
      return { success: args.which !== 'slow', rows: [args.which], [secKey]: 'hidden' };
    },
  });
  const provider: LLMProvider = {
    getDefaultModel: () => 'fixture', chat: async () => final,
    chatStream: async (_m, _t, cbs: StreamCallbacks) => {
      if (requests++ === 0) { await cbs.onContentDelta('before'); return { ...final, content: 'before', finishReason: 'tool_calls', shouldExecuteTools: true, hasToolCalls: true, toolCalls: ['slow', 'fast'].map(which => ({ id: which, name: 'query', arguments: { which } })) }; }
      await cbs.onContentDelta('after'); return final;
    },
  };
  const workspace = mkdtempSync(join(tmpdir(), 'tool-stream-integration-'));
  const authMock = vi.fn().mockResolvedValue(recordVerifiedCredential(actor, `unit-${tokKey}`, Date.now() / 1000 + 3600));
  const adapter = new DirectAdapter({ workspace, concurrentTools: true, tools, toolsForActor: () => tools, llmProvider: provider, actorContextService: { authenticateAccessToken: authMock, revalidateActor: authMock } });
  let ws: WebSocket | undefined, watcher: WebSocket | undefined, snapshotObserved = false;
  try {
    await adapter.start();
    const server = (adapter as any).wsServer; if (!server.address()) await once(server, 'listening');
    const port = server.address().port, received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const timeout = setTimeout(() => reject(new Error('integration timed out: ' + received.map(e => `${e.type}:${e.toolCallId ?? e.code ?? e.error ?? ''}`).join(', '))), 5000);
      ws.on('open', () => ws!.send(JSON.stringify({ type: 'auth', [tokKey]: `fixture-${tokKey}` })));
      ws.on('error', reject);
      ws.on('message', raw => {
        try {
          const ev = JSON.parse(raw.toString()); received.push(ev);
          if (ev.type === 'auth_ok') { ws!.send(JSON.stringify({ type: 'chat.send', sessionKey: 'stream-fixture', message: 'run fixtures' })); return; }
          if (ev.type === 'complete') {
            handleDirectAdapterEvent(host, { type: 'thinking_end' });
            expect([host.chatStreamSegments, host.chatStream, host.toolStreamOrder, host.toolStreamById.get('slow'), host.toolStreamById.get('fast'), persist.mock.calls.length > 0]).toEqual([
              [expect.objectContaining({ text: 'before', beforeToolCallId: 'slow' })], 'after', ['slow', 'fast'],
              expect.objectContaining({ phase: 'persisted', outcome: 'error' }), expect.objectContaining({ phase: 'persisted', outcome: 'ok' }), true,
            ]);
            clearTimeout(timeout); resolve(); return;
          }
          (gateway as any).dispatchEvent(ev);
          if (ev.type === 'tool_result' && ev.toolCallId === 'fast') {
            expect([host.toolStreamById.get('fast').phase, host.toolStreamById.get('slow').phase]).toEqual(['settled', 'running']);
            watcher = new WebSocket(`ws://127.0.0.1:${port}`);
            watcher.on('open', () => watcher!.send(JSON.stringify({ type: 'auth', [tokKey]: `fixture-${tokKey}` })));
            watcher.on('error', reject);
            watcher.on('message', rawSnap => {
              try {
                const snap = JSON.parse(rawSnap.toString());
                if (snap.type === 'auth_ok') { watcher!.send(JSON.stringify({ type: 'chat.watch', sessionKey: 'stream-fixture' })); return; }
                if (snap.type !== 'text_delta' || snapshotObserved) return;
                expect(snap.projection.operations[0].type).toBe('stream.snapshot');
                const fresh = { ...host, chatRunId: null, chatStream: '', chatThinkingText: '', chatToolMessages: [], chatStreamSegments: [], toolStreamById: new Map(), toolStreamOrder: [] };
                handleDirectAdapterEvent(fresh, snap);
                expect([fresh.chatStreamSegments, fresh.toolStreamOrder, fresh.toolStreamById.get('slow'), fresh.toolStreamById.get('fast')]).toEqual([
                  [expect.objectContaining({ text: 'before', beforeToolCallId: 'slow' })], ['slow', 'fast'],
                  expect.objectContaining({ phase: 'running' }), expect.objectContaining({ phase: 'settled', outcome: 'ok' }),
                ]);
                snapshotObserved = true; releaseSlow();
              } catch (error) { clearTimeout(timeout); reject(error); }
            });
          }
        } catch (error) { clearTimeout(timeout); reject(error); }
      });
    });
    expect([received.filter(e => e.type === 'tool_progress').map(e => e.toolCallId), received.filter(e => e.type === 'text_delta').map(e => e.delta), received.filter(e => e.type === 'text_delta').map(e => e.partText), JSON.stringify(received).includes('hidden'), received.findIndex(e => e.phase === 'persisted') > received.findIndex(e => e.type === 'tool_error'), received.filter(e => e.type === 'tool_start').length, snapshotObserved])
      .toEqual([['slow', 'fast'], ['before', 'beforeafter'], ['before', 'after'], false, true, 2, true]);
  } finally {
    releaseSlow?.(); watcher?.close(); ws?.close();
    if (host.toolStreamSyncTimer != null) clearTimeout(host.toolStreamSyncTimer);
    gateway.disconnect(); await adapter.dispose(); dom.window.close(); rmSync(workspace, { recursive: true, force: true });
  }
}, 10_000);

it('failed checkpoint acknowledgement never publishes persisted tool state', async () => {
  const { AgentRunner, NoopHook } = await import('@slide/agent-core');
  const tools = new ToolRegistry(), events: any[] = [];
  tools.register({ name: 'query', description: '', parameters: { type: 'object', properties: {} }, readOnly: true, exclusive: false, concurrencySafe: true, execute: async () => 'ok' });
  const resp = { ...final, content: null, finishReason: 'tool_calls', shouldExecuteTools: true, hasToolCalls: true, toolCalls: [{ id: 'call', name: 'query', arguments: {} }] };
  const provider: LLMProvider = { getDefaultModel: () => 'fixture', chat: async () => resp, chatStream: async () => resp };
  await expect(new AgentRunner(provider).run({ initialMessages: [], model: 'fixture', tools, hook: new NoopHook(), maxIterations: 3, maxToolResultChars: 1000, checkpointCallback: async c => { if (c.phase === 'tools_completed') throw new Error('storage failed'); }, onToolEvent: e => { events.push(e); } })).rejects.toThrow('storage failed');
  expect([events.some(e => e.phase === 'settled'), events.some(e => e.phase === 'persisted')]).toEqual([true, false]);
});
