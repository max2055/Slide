import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from './auth/actor-context.js';
import { registerFeedbackRoutes } from './feedback-routes.js';

const testActor: ActorContext = { userId: 7, username: 'alice', roles: [], permissions: [], sessionVersion: 1, instanceScopes: {}, requestId: 'feedback-route-test' };
const item = {
  id: 3, title: '连接页报错', description: '用户在连接页保存配置时看到错误提示。', source: 'manual' as const,
  status: 'pending' as const, createdBy: 7, createdByUsername: 'alice',
  createdAt: new Date('2026-09-04T00:00:00Z'), updatedAt: new Date('2026-09-04T01:00:00Z'),
};

async function withApp(service: any, fn: (app: FastifyInstance) => Promise<void>) {
  const app = Fastify();
  await registerFeedbackRoutes(app, async req => { (req as any).user = testActor; }, service);
  try { await fn(app); } finally { await app.close(); }
}

describe('feedback routes', () => {
  it('lists, creates, updates, and deletes feedback with strict payloads and hides invisible items', async () => {
    const service = {
      list: vi.fn().mockResolvedValue([item]),
      create: vi.fn().mockResolvedValue(item),
      update: vi.fn().mockResolvedValueOnce({ ...item, title: '更新后的标题', status: 'accepted' }).mockRejectedValueOnce(new Error('FEEDBACK_NOT_FOUND')),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    await withApp(service, async app => {
      const listed = await app.inject({ method: 'GET', url: '/api/feedback' });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().feedback[0]).toMatchObject({ id: 3, createdAt: '2026-09-04T00:00:00.000Z' });
      expect(service.list).toHaveBeenCalledWith(testActor);

      expect((await app.inject({ method: 'POST', url: '/api/feedback', payload: { title: '连接页报错', description: '用户在连接页保存配置时看到错误提示。' } })).statusCode).toBe(201);
      expect(service.create).toHaveBeenCalledWith(testActor, expect.objectContaining({ source: 'manual' }));

      expect((await app.inject({ method: 'PUT', url: '/api/feedback/3', payload: { title: '更新后的标题', description: '用户仍然看到错误提示。', status: 'accepted' } })).statusCode).toBe(200);
      expect(service.update).toHaveBeenCalledWith(testActor, 3, expect.objectContaining({ title: '更新后的标题', status: 'accepted' }));

      expect((await app.inject({ method: 'DELETE', url: '/api/feedback/3' })).statusCode).toBe(200);
      expect(service.delete).toHaveBeenCalledWith(testActor, 3);

      expect((await app.inject({ method: 'POST', url: '/api/feedback', payload: { title: '标题', description: '描述', source: 'agent' } })).statusCode).toBe(400);
      expect(service.create).toHaveBeenCalledTimes(1);
      expect((await app.inject({ method: 'PUT', url: '/api/feedback/3', payload: { title: '标题', description: '描述', status: 'unknown' } })).statusCode).toBe(400);
      expect(service.update).toHaveBeenCalledTimes(1);

      const missing = await app.inject({ method: 'PUT', url: '/api/feedback/99', payload: { title: '标题', description: '描述' } });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: 'FEEDBACK_NOT_FOUND' });
    });
  });
});
