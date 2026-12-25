import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ChatSessionNotFoundError } from '../chat-database-service.js';
import { registerChatRoutes } from '../chat-routes.js';
import type { ActorContext } from './actor-context.js';
import { createTestActor } from '../../tests/helpers/index.js';

const actor: ActorContext = Object.freeze(createTestActor({ userId: 7, username: 'alice', roles: Object.freeze([]), permissions: Object.freeze(['chat:view']), requestId: 'route-request' }));
function routeDependencies() {
  const service = {
    getMessages: vi.fn().mockResolvedValue([{ role: 'user', content: 'hello', created_at: new Date('2026-07-17T00:00:00.000Z') }]),
    getMessagePage: vi.fn(), getSessionMetadata: vi.fn().mockResolvedValue(null),
    getSessions: vi.fn().mockResolvedValue([{ session_id: 'owner-session', title: 'Owner session', last_message_at: new Date('2026-07-17T00:00:00.000Z'), message_count: 1, metadata: null, instance_id: null }]),
    updateSessionSettings: vi.fn().mockResolvedValue(true), deleteSession: vi.fn().mockResolvedValue(true), enforceMessageCap: vi.fn().mockResolvedValue(2),
  };
  return { service, handleChatSend: vi.fn().mockResolvedValue({ sessionKey: 'server-session', finalContent: 'answer', usage: { prompt_tokens: 1 } }), verifyToken: vi.fn(async (req: any) => { req.user = actor; }), authorizeChat: async (a: ActorContext) => a };
}

describe('chat REST actor boundary and cursor pages', () => {
  it('forwards actor across routes, preserves 404 JSON over HTTP hooks, rejects invalid limits/caps, and supports cursor pagination', async () => {
    // Real socket 404 with preSerialization hook (MAX-684)
    const app1 = Fastify(), d1 = routeDependencies();
    app1.addHook('preSerialization', async (_req, _rep, payload) => payload);
    d1.service.getMessages.mockRejectedValue(new ChatSessionNotFoundError());
    await registerChatRoutes(app1, d1);
    try {
      const addr = await app1.listen({ host: '127.0.0.1', port: 0 });
      const res = await fetch(`${addr}/api/chat/history?sessionKey=private`);
      expect([res.status, await res.json()]).toEqual([404, { error: 'Session not found', code: 'CHAT_SESSION_NOT_FOUND' }]);
    } finally { await app1.close(); }

    // Happy-path actor forwarding & invalid limit/cap rejection
    const app2 = Fastify(), d2 = routeDependencies();
    await registerChatRoutes(app2, d2);
    try {
      for (const req of [
        { method: 'POST', url: '/api/chat/send', payload: { message: 'hello' } },
        { method: 'GET', url: '/api/chat/history?sessionKey=owner-session&limit=10' },
        { method: 'GET', url: '/api/sessions' },
        { method: 'PATCH', url: '/api/sessions/owner-session', payload: { model: 'model-a' } },
        { method: 'DELETE', url: '/api/sessions/owner-session' },
        { method: 'POST', url: '/api/sessions/owner-session/cap', payload: { maxMessages: 20 } },
      ] as const) expect((await app2.inject(req as any)).statusCode).toBe(200);
      expect(d2.handleChatSend).toHaveBeenCalledWith(actor, { message: 'hello', sessionKey: undefined });
      expect(d2.service.getMessages).toHaveBeenCalledWith(actor, 'owner-session', 10);
      expect(d2.service.getSessions).toHaveBeenCalledWith(actor);
      expect(d2.service.updateSessionSettings).toHaveBeenCalledWith(actor, 'owner-session', { model: 'model-a', thinkingLevel: undefined });
      expect(d2.service.deleteSession).toHaveBeenCalledWith(actor, 'owner-session');
      expect(d2.service.enforceMessageCap).toHaveBeenCalledWith(actor, 'owner-session', 20);

      d2.service.getMessages.mockClear(); d2.service.enforceMessageCap.mockClear();
      for (const limit of ['0', '-1', '1.5', 'NaN', '501']) expect((await app2.inject({ method: 'GET', url: `/api/chat/history?sessionKey=owner-session&limit=${limit}` })).statusCode).toBe(400);
      for (const maxMessages of [0, -1, 1.5, 'NaN', 10_001]) expect((await app2.inject({ method: 'POST', url: '/api/sessions/owner-session/cap', payload: { maxMessages } })).statusCode).toBe(400);
      expect([d2.service.getMessages.mock.calls.length, d2.service.enforceMessageCap.mock.calls.length]).toEqual([0, 0]);

      // Missing/unauthorized mapped uniformly to 404
      d2.handleChatSend.mockRejectedValueOnce(new ChatSessionNotFoundError());
      d2.service.getMessages.mockRejectedValueOnce(new ChatSessionNotFoundError());
      d2.service.updateSessionSettings.mockRejectedValueOnce(new ChatSessionNotFoundError());
      d2.service.deleteSession.mockRejectedValueOnce(new ChatSessionNotFoundError());
      d2.service.enforceMessageCap.mockRejectedValueOnce(new ChatSessionNotFoundError());
      for (const req of [
        { method: 'POST', url: '/api/chat/send', payload: { message: 'forbidden', sessionKey: 'other-session' } },
        { method: 'GET', url: '/api/chat/history?sessionKey=other-session' },
        { method: 'PATCH', url: '/api/sessions/other-session', payload: { model: 'forbidden-model' } },
        { method: 'DELETE', url: '/api/sessions/missing-session' },
        { method: 'POST', url: '/api/sessions/other-session/cap', payload: { maxMessages: 10 } },
      ] as const) {
        const r = await app2.inject(req as any);
        expect([r.statusCode, r.json()]).toEqual([404, { error: 'Session not found', code: 'CHAT_SESSION_NOT_FOUND' }]);
      }
      expect(d2.handleChatSend).toHaveBeenLastCalledWith(actor, { message: 'forbidden', sessionKey: 'other-session' });
    } finally { await app2.close(); }

    // Cursor pagination
    const app3 = Fastify(), d3 = routeDependencies();
    const getMessagePage = vi.fn().mockResolvedValue({ messages: [{ message_id: 'message-2', sequence: 2, role: 'user', content: 'older', created_at: new Date() }], nextBefore: 2 });
    await registerChatRoutes(app3, { ...d3, service: { ...d3.service, getMessagePage } });
    try {
      const rOk = await app3.inject({ method: 'GET', url: '/api/chat/history?sessionKey=owner-session&paged=true&before=20&limit=10' });
      expect([rOk.statusCode, rOk.json(), d3.service.getMessages.mock.calls.length]).toEqual([200, expect.objectContaining({ messages: [expect.objectContaining({ id: 'message-2', sequence: 2 })], nextBefore: 2 }), 0]);
      expect(getMessagePage).toHaveBeenCalledWith(actor, 'owner-session', 10, 20);
      for (const q of ['paged=true&before=-1', 'paged=true&before=1.5', 'before=20', 'paged=true&before=9007199254740992']) expect((await app3.inject({ method: 'GET', url: `/api/chat/history?sessionKey=owner-session&${q}` })).statusCode).toBe(400);
      getMessagePage.mockRejectedValueOnce(new ChatSessionNotFoundError());
      expect((await app3.inject({ method: 'GET', url: '/api/chat/history?sessionKey=foreign&paged=true' })).statusCode).toBe(404);
    } finally { await app3.close(); }
  });
});
