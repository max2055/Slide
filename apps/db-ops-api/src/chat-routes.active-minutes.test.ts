import Fastify from 'fastify';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ActorContext } from './auth/actor-context.js';
import { ChatAuthorization, ChatForbiddenError } from './auth/chat-authorization.js';
import {
  CHAT_SESSION_METADATA_INVALID_CODE,
  ChatDatabaseService,
  ChatSessionNotFoundError,
} from './chat-database-service.js';
import { registerChatRoutes, type ChatRouteDependencies } from './chat-routes.js';

const actor: ActorContext = {
  userId: 7, username: 'alice', roles: [], permissions: ['chat:view'],
  sessionVersion: 1, instanceScopes: {}, requestId: 'active-minutes',
};
const now = Date.parse('2026-11-11T00:00:00Z');

async function setup(overrides: Pick<ChatRouteDependencies, 'getModelDefaults' | 'authorizeChat'> & {
  service?: Partial<ChatRouteDependencies['service']>;
} = {}) {
  const { service: serviceOverrides, ...restOverrides } = overrides;
  const app = Fastify();
  const warnCalls: unknown[][] = [];
  app.addHook('onRequest', async (request) => {
    vi.spyOn(request.log, 'warn').mockImplementation(((...args: unknown[]) => {
      warnCalls.push(args);
    }) as typeof request.log.warn);
  });
  const getSessions = vi.fn<ChatRouteDependencies['service']['getSessions']>()
    .mockResolvedValue([
      { session_id: 'recent', last_message_at: new Date(now - 60_000) },
      { session_id: 'boundary', last_message_at: new Date(now - 600_000) },
      { session_id: 'older', last_message_at: new Date(now - 660_000) },
      { session_id: 'undated', last_message_at: null },
    ] as Awaited<ReturnType<ChatRouteDependencies['service']['getSessions']>>);
  const deps: ChatRouteDependencies = {
    authorizeChat: async a => a,
    verifyToken: async (request) => { Object.assign(request, { user: actor }); },
    service: serviceOverrides instanceof ChatDatabaseService
      ? serviceOverrides
      : {
          getSessions, getMessages: vi.fn(), getMessagePage: vi.fn(),
          getSessionMetadata: vi.fn(), updateSessionSettings: vi.fn(),
          deleteSession: vi.fn(), enforceMessageCap: vi.fn(),
          ...serviceOverrides,
        },
    handleChatSend: vi.fn(),
    ...restOverrides,
  };
  await registerChatRoutes(app, deps);
  vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => app.close());
  return { app, getSessions, service: deps.service, warnCalls };
}

afterEach(() => vi.restoreAllMocks());

describe('GET /api/sessions activeMinutes (#503)', () => {
  it.each([
    '', 'abc', '-1', '0', '10abc', '1.5', '1e2', '0x10', '+10',
    'NaN', 'Infinity', '01', '525601', '9007199254740992', '9'.repeat(100),
  ])('rejects invalid window %j before reading sessions', async (value) => {
    const { app, getSessions } = await setup();
    const response = await app.inject(`/api/sessions?activeMinutes=${encodeURIComponent(value)}`);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'activeMinutes must be a positive integer up to 525600' });
    expect(getSessions).not.toHaveBeenCalled();
  });

  it('rejects repeated parameters', async () => {
    const { app, getSessions } = await setup();
    const response = await app.inject('/api/sessions?activeMinutes=10&activeMinutes=20');
    expect(response.statusCode).toBe(400);
    expect(getSessions).not.toHaveBeenCalled();
  });

  it.each([
    ['', ['recent', 'boundary', 'older', 'undated']],
    ['?activeMinutes=1', []],
    ['?activeMinutes=10', ['recent']],
    ['?activeMinutes=525600', ['recent', 'boundary', 'older']],
  ])('preserves authorized results and strict window boundaries for %s', async (query, keys) => {
    const { app, getSessions } = await setup();
    const response = await app.inject(`/api/sessions${query}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().sessions.map((session: { key: string }) => session.key)).toEqual(keys);
    expect(response.json()).toMatchObject({ ok: true, defaults: {} });
    expect(getSessions).toHaveBeenCalledExactlyOnceWith(actor);
  });

  it('preserves service failure status rather than returning an empty success', async () => {
    const { app, getSessions } = await setup();
    getSessions.mockRejectedValueOnce(new Error('storage unavailable'));
    const response = await app.inject('/api/sessions?activeMinutes=10');
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: '获取会话列表失败：storage unavailable' });
  });

  it('runs authentication before parameter handling', async () => {
    const app = Fastify();
    const getSessions = vi.fn();
    await registerChatRoutes(app, {
      authorizeChat: async a => a,
    verifyToken: async (_request, reply) => { await reply.code(401).send({ error: 'Unauthorized' }); },
      service: { getSessions } as unknown as ChatRouteDependencies['service'],
      handleChatSend: vi.fn(),
    });
    try {
      expect((await app.inject('/api/sessions?activeMinutes=abc')).statusCode).toBe(401);
      expect(getSessions).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe('GET /api/sessions chat model defaults', () => {
  it('returns the effective model and provider even before a visible session exists', async () => {
    const getModelDefaults = vi.fn()
      .mockResolvedValueOnce({ model: 'scene-specific-model', modelProvider: 'configured-provider' })
      .mockResolvedValueOnce({ model: 'new-default', modelProvider: 'other-provider' });
    const { app, getSessions } = await setup({ getModelDefaults });
    getSessions.mockResolvedValue([]);
    const first = await app.inject('/api/sessions');
    const second = await app.inject('/api/sessions');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true, sessions: [], defaults: { model: 'scene-specific-model', modelProvider: 'configured-provider' } });
    expect(second.json().defaults).toEqual({ model: 'new-default', modelProvider: 'other-provider' });
  });

  it('retains authorized sessions when model configuration cannot be resolved', async () => {
    const getModelDefaults = vi.fn().mockRejectedValue(new Error('private configuration detail'));
    const { app } = await setup({ getModelDefaults });
    const response = await app.inject('/api/sessions?activeMinutes=10');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, sessions: [{ key: 'recent' }], defaults: {} });
    expect(response.body).not.toContain('private configuration detail');
  });

  it('does not resolve defaults for a denied actor and omits them on a later revocation', async () => {
    const getModelDefaults = vi.fn().mockResolvedValue({ model: 'scene-specific-model', modelProvider: 'configured-provider' });
    const authorizeChat = vi.fn().mockRejectedValue(new ChatForbiddenError());
    const { app } = await setup({ getModelDefaults, authorizeChat });
    const denied = await app.inject('/api/sessions');
    expect(denied.statusCode).toBe(403);
    expect(getModelDefaults).not.toHaveBeenCalled();

    authorizeChat.mockResolvedValueOnce(actor);
    const revoked = await app.inject('/api/sessions');
    expect(revoked.statusCode).toBe(403);
    expect(revoked.json()).toEqual({ error: '权限不足', code: 'CHAT_FORBIDDEN' });
    expect(getModelDefaults).toHaveBeenCalledOnce();
  });
});

describe('GET /api/sessions metadata parsing (#1192)', () => {
  it('degrades malformed metadata JSON to null for a single row and logs without sensitive content', async () => {
    const { app, getSessions, warnCalls } = await setup();
    getSessions.mockResolvedValueOnce([
      {
        session_id: 'valid-string',
        last_message_at: new Date(now - 10_000),
        metadata: JSON.stringify({
          status: 'archived',
          model: 'model-str',
          thinkingLevel: 'high',
          thinkingDefault: 'medium',
          thinkingLevels: ['low', 'high'],
        }),
      },
      {
        session_id: 'corrupt-row',
        last_message_at: new Date(now - 20_000),
        metadata: '{"token":"super-secret-value',
      },
      {
        session_id: 'non-object-json',
        last_message_at: new Date(now - 30_000),
        metadata: '[1,2,3]',
      },
      {
        session_id: 'decoded-array',
        last_message_at: new Date(now - 35_000),
        metadata: [1, 2, 3],
      },
      {
        session_id: 'valid-object',
        last_message_at: new Date(now - 40_000),
        metadata: { status: 'paused', model: 'model-obj' },
      },
      {
        session_id: 'null-proto-object',
        last_message_at: new Date(now - 45_000),
        metadata: Object.assign(Object.create(null), { status: 'archived', model: 'model-null-proto' }),
      },
    ] as Awaited<ReturnType<ChatRouteDependencies['service']['getSessions']>>);

    const response = await app.inject('/api/sessions');
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('super-secret-value');
    const body = response.json();
    expect(body.ok).toBe(true);
    expect(body.sessions).toMatchObject([
      {
        key: 'valid-string',
        status: 'archived',
        model: 'model-str',
        thinkingLevel: 'high',
        thinkingDefault: 'medium',
        thinkingLevels: ['low', 'high'],
      },
      {
        key: 'corrupt-row',
        status: 'active',
        model: null,
        thinkingLevel: null,
        thinkingDefault: null,
      },
      {
        key: 'non-object-json',
        status: 'active',
        model: null,
        thinkingLevel: null,
        thinkingDefault: null,
      },
      {
        key: 'decoded-array',
        status: 'active',
        model: null,
        thinkingLevel: null,
        thinkingDefault: null,
      },
      {
        key: 'valid-object',
        status: 'paused',
        model: 'model-obj',
      },
      {
        key: 'null-proto-object',
        status: 'archived',
        model: 'model-null-proto',
      },
    ]);
    expect(body.sessions[1]).not.toHaveProperty('thinkingLevels');
    expect(warnCalls).toEqual([[
      { code: 'CHAT_SESSION_METADATA_INVALID', sessionId: 'corrupt-row' },
      'Chat session metadata is invalid JSON',
    ]]);
    expect(JSON.stringify(warnCalls)).not.toContain('super-secret-value');
  });

  it('prefers getSession over getSessionMetadata in preSerialization to keep corrupt rows readable and filter revoked rows', async () => {
    const getSessionMetadata = vi.fn(async (_actor: ActorContext, sessionId: string) => {
      if (sessionId === 'corrupt-row') {
        throw new SyntaxError('Unexpected token in JSON: super-secret-value');
      }
      return null;
    });
    const receivers: unknown[] = [];
    const getSession = vi.fn(async function (this: unknown, _actor: ActorContext, sessionId: string) {
      receivers.push(this);
      if (sessionId === 'revoked-row') throw new ChatSessionNotFoundError();
      return { session_id: sessionId } as Awaited<ReturnType<NonNullable<ChatRouteDependencies['service']['getSession']>>>;
    });
    const { app, getSessions, service, warnCalls } = await setup({
      service: { getSession, getSessionMetadata },
    });
    getSessions.mockResolvedValue([
      {
        session_id: 'corrupt-row',
        last_message_at: new Date(now - 10_000),
        metadata: '{"token":"super-secret-value',
      },
      {
        session_id: 'revoked-row',
        last_message_at: new Date(now - 20_000),
        metadata: { status: 'active', model: 'secret-model' },
      },
      {
        session_id: 'healthy-row',
        last_message_at: new Date(now - 30_000),
        metadata: { status: 'paused', model: 'model-ok' },
      },
    ] as Awaited<ReturnType<ChatRouteDependencies['service']['getSessions']>>);

    const response = await app.inject('/api/sessions');
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('super-secret-value');
    expect(response.body).not.toContain('secret-model');
    expect(response.json()).toMatchObject({
      ok: true,
      sessions: [
        { key: 'corrupt-row', status: 'active', model: null, thinkingLevel: null, thinkingDefault: null },
        { key: 'healthy-row', status: 'paused', model: 'model-ok' },
      ],
    });
    expect(response.json().sessions[0]).not.toHaveProperty('thinkingLevels');
    expect(getSession).toHaveBeenCalledTimes(3);
    expect(receivers.every((receiver) => receiver === service)).toBe(true);
    expect(getSessionMetadata).not.toHaveBeenCalled();
    expect(warnCalls).toEqual([[
      { code: 'CHAT_SESSION_METADATA_INVALID', sessionId: 'corrupt-row' },
      'Chat session metadata is invalid JSON',
    ]]);
    expect(JSON.stringify(warnCalls)).not.toContain('super-secret-value');

    const queryCorrupt = await app.inject('/api/sessions?sessionKey=corrupt-row');
    expect(queryCorrupt.statusCode).toBe(200);
    expect(getSessionMetadata).not.toHaveBeenCalled();

    const queryRevoked = await app.inject('/api/sessions?sessionKey=revoked-row');
    expect(queryRevoked.statusCode).toBe(404);
    expect(queryRevoked.json()).toEqual({ error: 'Session not found', code: 'CHAT_SESSION_NOT_FOUND' });
    expect(getSessionMetadata).not.toHaveBeenCalled();
  });
});

describe('GET /api/chat/history metadata parsing (#1192)', () => {
  function setupHistoryWithRealService(sessionsById: Record<string, { user_id: number; metadata: unknown }>) {
    const query = vi.fn(async (sql: string, values: unknown[] = []): Promise<[any, unknown?]> => {
      if (sql.includes('FROM investigations')) return [[]];
      if (sql.includes('LEFT JOIN chat_messages')) {
        const sessionId = String(values[0]);
        const row = sessionsById[sessionId];
        if (!row || row.user_id !== actor.userId) return [[]];
        return [[{
          id: 101,
          message_id: `msg-${sessionId}`,
          parent_id: null,
          session_id: sessionId,
          role: 'user',
          content: 'hello',
          related_tool: null,
          related_skill: null,
          metadata: null,
          created_at: new Date(now - 5_000),
          authorized_session_id: 1,
        }]];
      }
      if (sql.includes('FROM chat_sessions')) {
        const sessionId = String(values[0]);
        const row = sessionsById[sessionId];
        if (!row || row.user_id !== actor.userId) return [[]];
        return [[{
          id: 1,
          session_id: sessionId,
          user_id: row.user_id,
          title: sessionId,
          instance_id: null,
          message_count: 1,
          last_message_at: new Date(now - 5_000),
          metadata: row.metadata,
          created_at: new Date(now - 10_000),
          updated_at: new Date(now - 5_000),
        }]];
      }
      return [[]];
    });
    const chatAccess = new ChatAuthorization();
    vi.spyOn(chatAccess, 'require').mockImplementation(async (a) => a);
    const service = new ChatDatabaseService(() => ({ query }), undefined, chatAccess);
    return setup({ service });
  }

  it('degrades malformed session metadata JSON to null with HTTP 200 and logs only sessionId and code', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app, warnCalls } = await setupHistoryWithRealService({
      'corrupt-history': { user_id: actor.userId, metadata: '{"token":"super-secret-history-value' },
    });

    const response = await app.inject('/api/chat/history?sessionKey=corrupt-history');
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('super-secret-history-value');
    expect(response.json()).toMatchObject({
      messages: [{ id: 'msg-corrupt-history', role: 'user', content: 'hello' }],
      model: null,
      thinkingLevel: null,
    });
    expect(warnCalls).toEqual([[
      { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'corrupt-history' },
      'Chat session metadata is invalid JSON',
    ]]);
    expect(JSON.stringify(warnCalls)).not.toContain('super-secret-history-value');
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it.each([
    ['json-array', '[1,2,3]'],
    ['json-primitive', '42'],
    ['json-null', 'null'],
    ['decoded-array', ['a', 'b']],
    ['decoded-primitive', 123],
  ])('normalizes non-plain-object metadata (%s) to null without warning', async (sessionId, metadata) => {
    const { app, warnCalls } = await setupHistoryWithRealService({
      [sessionId]: { user_id: actor.userId, metadata },
    });

    const response = await app.inject(`/api/chat/history?sessionKey=${sessionId}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      messages: [{ id: `msg-${sessionId}`, role: 'user', content: 'hello' }],
      model: null,
      thinkingLevel: null,
    });
    expect(warnCalls).toEqual([]);
  });

  it.each([
    ['valid-json-string', JSON.stringify({ model: 'model-str', thinkingLevel: 'high' }), 'model-str', 'high'],
    ['valid-plain-object', { model: 'model-obj', thinkingLevel: 'low' }, 'model-obj', 'low'],
    ['valid-null-proto', Object.assign(Object.create(null), { model: 'model-null', thinkingLevel: 'medium' }), 'model-null', 'medium'],
  ])('preserves valid session metadata (%s)', async (sessionId, metadata, expectedModel, expectedThinking) => {
    const { app, warnCalls } = await setupHistoryWithRealService({
      [sessionId]: { user_id: actor.userId, metadata },
    });

    const response = await app.inject(`/api/chat/history?sessionKey=${sessionId}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      messages: [{ id: `msg-${sessionId}`, role: 'user', content: 'hello' }],
      model: expectedModel,
      thinkingLevel: expectedThinking,
    });
    expect(warnCalls).toEqual([]);
  });

  it('preserves 404 ChatSessionNotFoundError for missing or foreign sessions without warning', async () => {
    const { app, warnCalls } = await setupHistoryWithRealService({
      'foreign-corrupt': { user_id: 999, metadata: '{"token":"foreign-secret' },
    });

    const foreign = await app.inject('/api/chat/history?sessionKey=foreign-corrupt');
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual({ error: 'Session not found', code: 'CHAT_SESSION_NOT_FOUND' });
    expect(foreign.body).not.toContain('foreign-secret');

    const missing = await app.inject('/api/chat/history?sessionKey=does-not-exist');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Session not found', code: 'CHAT_SESSION_NOT_FOUND' });
    expect(warnCalls).toEqual([]);
  });

  it('degrades malformed string metadata returned by a mocked getSessionMetadata without leaking secrets', async () => {
    const getMessages = vi.fn().mockResolvedValue([
      { message_id: 'm-1', sequence: 1, role: 'user', content: 'hi', created_at: new Date(now - 1_000) },
    ]);
    const getSessionMetadata = vi.fn().mockResolvedValue('{"apiKey":"raw-mock-secret' as unknown as Record<string, unknown>);
    const getSession = vi.fn().mockResolvedValue({ session_id: 'mock-corrupt' } as Awaited<ReturnType<NonNullable<ChatRouteDependencies['service']['getSession']>>>);
    const { app, warnCalls } = await setup({
      service: { getMessages, getSessionMetadata, getSession },
    });

    const response = await app.inject('/api/chat/history?sessionKey=mock-corrupt');
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('raw-mock-secret');
    expect(response.json()).toMatchObject({
      messages: [{ id: 'm-1', role: 'user', content: 'hi' }],
      model: null,
      thinkingLevel: null,
    });
    expect(warnCalls).toEqual([[
      { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'mock-corrupt' },
      'Chat session metadata is invalid JSON',
    ]]);
    expect(JSON.stringify(warnCalls)).not.toContain('raw-mock-secret');
  });
});
