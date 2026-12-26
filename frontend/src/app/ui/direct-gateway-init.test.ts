import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { initChatClient, handleDirectAdapterEvent } from './direct-gateway.ts';
import * as api from '../../api/index.ts';
import * as appSettings from './app-settings.ts';
import { loadAgents, type AgentsState } from './controllers/agents.ts';
import { loadSessions, type SessionsState } from './controllers/sessions.ts';
import { MockWebSocket, jsonResponse } from '../../testing/test-harness.ts';

class AutoWs extends MockWebSocket {
  static latest: AutoWs | null = null;
  constructor() { super(); AutoWs.latest = this; queueMicrotask(() => this.onopen?.(new Event('open'))); }
}

const waitAuth = async () => {
  await vi.waitFor(() => expect(AutoWs.latest?.frames.length).toBeGreaterThan(0));
  AutoWs.latest!.receive({ type: 'auth_ok' });
};

describe('initChatClient', () => {
  beforeEach(() => {
    AutoWs.latest = null;
    vi.stubGlobal('WebSocket', AutoWs);
    const values = new Map<string, string>([['token', 'jwt-token']]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v),
      removeItem: (k: string) => values.delete(k), clear: () => values.clear(),
    });
    (window as any).__apiClient = { getToken: () => localStorage.getItem('token') };
  });

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); delete (window as any).__apiClient; });

  it.each([
    ['agents', 'network'], ['agents', 'http'], ['agents', 'json'],
    ['sessions', 'network'], ['sessions', 'http'], ['sessions', 'json'],
    ['agents', 'forbidden'], ['sessions', 'forbidden'],
    ['agents', 'shape'], ['sessions', 'shape'], ['both', 'network'],
  ])('continues initialization and recovers after %s %s failure', async (failedLoader, failure) => {
    const agents = { agents: [{ id: 'agent-1' }], defaultId: 'agent-1' };
    const sessions = { ok: true, sessions: [{ key: 'session-1' }], defaults: {} };
    let failing = true;
    const fetch = vi.spyOn(api, 'authFetch').mockImplementation(async url => {
      const isAgents = String(url) === '/api/agents';
      if (failing && (failedLoader === 'both' || failedLoader === (isAgents ? 'agents' : 'sessions'))) {
        if (failure === 'network') throw new Error('offline');
        if (failure === 'http') return new Response('', { status: 503 });
        if (failure === 'forbidden') return new Response('', { status: 403 });
        if (failure === 'shape') return jsonResponse({});
        return new Response('{invalid json');
      }
      return jsonResponse(isAgents ? agents : sessions);
    });
    vi.spyOn(api.apiClient, 'getToken').mockReturnValue('jwt-token');
    const permissions = vi.spyOn(api.apiClient, 'fetchResponseWithAuth').mockResolvedValue(jsonResponse(['chat:read']));
    const refresh = vi.spyOn(appSettings, 'refreshActiveTab').mockResolvedValue(undefined);
    const host = {
      client: null, connected: false, lastError: '检查 API Key',
      agentsLoading: false, agentsError: null, agentsList: null, agentsSelectedId: null,
      sessionsLoading: false, sessionsError: null, sessionsResult: null,
      sessionsFilterActive: '', sessionsFilterLimit: '', sessionsIncludeGlobal: false, sessionsIncludeUnknown: false,
    } as AgentsState & SessionsState & { lastError: string | null };

    initChatClient(host); await waitAuth();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(localStorage.getItem('permissions')).toBe('["chat:read"]'));

    expect([fetch.mock.calls.length, String(fetch.mock.calls[0][0])]).toEqual([2, '/api/agents']);
    expect(String(fetch.mock.calls[1][0])).toMatch(/^\/api\/sessions\?/);
    expect(permissions).toHaveBeenCalledExactlyOnceWith('/api/auth/permissions');
    expect([host.agentsLoading, host.sessionsLoading, host.connected, host.lastError]).toEqual([false, false, true, '检查 API Key']);
    for (const loader of ['agents', 'sessions'] as const) {
      if (failedLoader === loader || failedLoader === 'both') {
        expect(host[`${loader}Error`]).toBe(failure === 'forbidden'
          ? loader === 'agents' ? '无权读取 Agent 列表，请联系管理员。' : '无权读取会话，请联系管理员。'
          : loader === 'agents' ? '无法读取 Agent 列表，请刷新重试。' : '无法读取会话列表，请刷新重试。');
        expect(loader === 'agents' ? host.agentsList : host.sessionsResult).toBeNull();
      } else {
        expect(host[`${loader}Error`]).toBeNull();
        expect(loader === 'agents' ? host.agentsList : host.sessionsResult).toEqual(loader === 'agents' ? agents : { ...sessions, queriedActiveMinutes: 120 });
      }
    }

    failing = false; await loadAgents(host); await loadSessions(host);
    expect([host.agentsError, host.sessionsError, host.agentsLoading, host.sessionsLoading, host.agentsSelectedId]).toEqual([null, null, false, false, 'agent-1']);
    expect([host.agentsList, host.sessionsResult]).toEqual([agents, sessions]);
  });

  it.each([
    ['HTTP failure', () => Promise.resolve(new Response('["users:manage"]', { status: 500 }))],
    ['invalid JSON', () => Promise.resolve(new Response('{'))],
    ['error object', () => Promise.resolve(jsonResponse({ error: 'failed' }))],
    ['mixed array', () => Promise.resolve(jsonResponse(['users:view', 42]))],
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('does not cache or announce %s and exposes a recoverable error', async (_name, response) => {
    vi.spyOn(api.apiClient, 'fetchResponseWithAuth').mockImplementation(u => u === '/api/auth/permissions' ? response() : Promise.resolve(jsonResponse({ agents: [], sessions: [] })));
    const loaded = vi.fn(); window.addEventListener('slide-permissions-loaded', loaded);
    try {
      const host: Record<string, unknown> = { client: null, connected: false };
      initChatClient(host); await waitAuth();
      await vi.waitFor(() => expect(host.permissionsError).toBeTruthy());
      expect([localStorage.getItem('permissions'), loaded.mock.calls.length, host.connected]).toEqual([null, 0, true]);
      initChatClient(host); await waitAuth();
      expect(vi.mocked(api.apiClient.fetchResponseWithAuth).mock.calls.filter(([u]) => u === '/api/auth/permissions')).toHaveLength(1);
    } finally { window.removeEventListener('slide-permissions-loaded', loaded); }
  });

  it.each([1006, 1012, 4008])('handles close %s: records cold recovery and preserves run failure across reconnect', async code => {
    localStorage.setItem('permissions', '["chat:read"]');
    vi.spyOn(api, 'authFetch').mockResolvedValue(jsonResponse({ agents: [], sessions: [] }));
    vi.spyOn(appSettings, 'refreshActiveTab').mockResolvedValue(undefined);

    const h1: Record<string, unknown> = { client: null, connected: false, sessionKey: 'one', chatRunId: 'run', chatRecoveryNotice: null, lastError: '模型 API 认证失败，请检查 API Key' };
    initChatClient(h1); await waitAuth();
    AutoWs.latest!.closeWith(code, 'fixture');
    expect([h1.connected, Boolean(h1.connectionError), h1.lastError]).toEqual([false, true, '模型 API 认证失败，请检查 API Key']);
    (h1.client as any).reconnect(); await waitAuth();
    expect([h1.connectionError, h1.lastError]).toEqual([null, '模型 API 认证失败，请检查 API Key']);
    handleDirectAdapterEvent(h1, {
      type: 'stream.snapshot', sessionKey: 'one',
      stream: { version: 1, runId: 'cold', turnId: 'cold', streamEpoch: 'cold', subscriptionId: 'sub', fromSeq: 0, toSeq: 0 },
      snapshot: { version: 1, runId: 'cold', attempt: 0, sequence: 0, phase: 'preparing', parts: [] },
      recovery: { cold: true, truncated: true, omittedParts: 0, detailRef: { sessionKey: 'one', runId: 'run', kind: 'authorized-history' } },
    });
    expect(h1.chatRecoveryNotice).toContain('未保存的流尾部可能丢失');
    (h1.client as any).disconnect();
  });

  it('handles JWT auth, corrupt permission cache, idle reconnect (#MAX-723), 4001 logout, and stale-socket expiry (#MAX-684)', async () => {
    // JWT auth without device identity
    const h0: Record<string, unknown> = { client: null, connected: false, lastError: null };
    initChatClient(h0); expect(h0.client).toBeTruthy();
    await vi.waitFor(() => expect(AutoWs.latest?.frames).toContainEqual({ type: 'auth', capabilities: ['parts-stream-v1'], token: 'jwt-token' }));
    expect(h0.connected).toBe(false);
    AutoWs.latest!.receive({ type: 'auth_ok' });
    await vi.waitFor(() => expect(h0.connected).toBe(true));
    (h0.client as any).disconnect();

    // Corrupt permission cache replaced
    localStorage.setItem('permissions', '{"error":"old failure"}');
    const fetchWithAuth = vi.spyOn(api.apiClient, 'fetchResponseWithAuth').mockImplementation(u => Promise.resolve(jsonResponse(u === '/api/auth/permissions' ? ['servers:view'] : { agents: [], sessions: [] })));
    const h1: Record<string, unknown> = { client: null, connected: false };
    initChatClient(h1); await waitAuth();
    await vi.waitFor(() => expect(h1.userPermissions).toEqual(new Set(['servers:view'])));
    expect(localStorage.getItem('permissions')).toBe('["servers:view"]');
    (h1.client as any).disconnect(); fetchWithAuth.mockRestore();

    // Idle reconnect (#MAX-723)
    localStorage.setItem('permissions', '["chat:read"]');
    vi.spyOn(api, 'authFetch').mockResolvedValue(jsonResponse({ agents: [], sessions: [] }));
    vi.spyOn(appSettings, 'refreshActiveTab').mockResolvedValue(undefined);
    const h2: Record<string, unknown> = { client: null, connected: false, chatMessage: '保留草稿' };
    initChatClient(h2); await waitAuth();
    AutoWs.latest!.closeWith(1006, 'fixture');
    expect([h2.connected, h2.connectionError, h2.chatMessage]).toEqual([false, '连接已中断，正在重新连接', '保留草稿']);
    expect(AutoWs.latest!.frames.map(f => f.type)).not.toContain('chat.send');
    (h2.client as any).disconnect();

    // 4001 auth failure clears busy state & token
    const h3: Record<string, unknown> = {
      client: null, connected: false, lastError: null, chatLoading: true, chatSending: true,
      chatRunId: 'run-1', chatStream: 'partial', chatStreamStartedAt: Date.now(), chatThinkingText: 'thinking',
      chatThinkingComplete: false, chatQueue: [{ id: 'queued' }], refreshSessionsAfterChat: new Set(['run-1']),
      chatMessageProjection: null,
    };
    initChatClient(h3); await vi.waitFor(() => expect(AutoWs.latest?.frames.length).toBeGreaterThan(0));
    AutoWs.latest!.closeWith(4001, 'Unauthorized');
    expect([h3.connected, h3.chatLoading, h3.chatSending, h3.chatRunId, h3.chatStream, h3.chatQueue, h3.lastError, localStorage.getItem('token')])
      .toEqual([false, false, false, null, null, [], '登录已失效，请重新登录。', null]);

    // MAX-684: old socket expiry preserves fresh token
    localStorage.setItem('token', 'jwt-token'); localStorage.setItem('permissions', '["chat:view"]');
    const h4: Record<string, unknown> = { client: null, connected: false, sessionKey: 'one', chatMessages: [{ content: 'private history' }], chatRunId: 'old-run', chatStream: 'private stream' };
    initChatClient(h4); await waitAuth();
    const oldSock = AutoWs.latest!;
    localStorage.setItem('token', 'fresh-credential');
    oldSock.closeWith(4001, 'old credential expired');
    expect([localStorage.getItem('token'), h4.chatMessages, h4.chatStream, h4.chatRunId]).toEqual(['fresh-credential', [], null, null]);
    expect(h4.connectionError).toContain('凭证已更新');
    (h4.client as any).reconnect();
    await vi.waitFor(() => expect(AutoWs.latest?.frames.length).toBeGreaterThan(0));
    expect(AutoWs.latest!.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'fresh-credential' }));
    oldSock.receive({
      type: 'stream.snapshot', sessionKey: 'one',
      stream: { version: 1, streamEpoch: 'old', runId: 'old-run', turnId: 'turn', subscriptionId: 'sub', fromSeq: 1, toSeq: 1 },
      snapshot: { version: 1, runId: 'old-run', attempt: 1, sequence: 1, phase: 'generating', parts: [{ messageId: 'm', part: { id: 'p', type: 'text', text: 'late private stream', source: 'fact', status: 'partial' } }] },
    });
    expect(h4.chatMessages).toEqual([]);
    (h4.client as any).disconnect();
  });
});
