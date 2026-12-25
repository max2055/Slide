import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLogManager, MemoryAuditLogStore } from './audit-log.js';
import { registerSystemAuditRoutes } from './system-audit-routes.js';

describe('system audit routes', () => {
  let app: FastifyInstance, store: MemoryAuditLogStore;

  beforeEach(async () => {
    app = Fastify(); store = new MemoryAuditLogStore();
    const verifyToken = async (req: FastifyRequest) => {
      (req as any).user = { userId: 7, username: 'alice', roles: ['admin'], permissions: ['audit:view'], sessionVersion: 1, instanceScopes: {}, requestId: String(req.id) };
    };
    await registerSystemAuditRoutes(app, verifyToken, new AuditLogManager(store));
    app.patch('/api/users/:id', { preHandler: verifyToken }, async (_req, rep) => rep.code(204).send());
    await app.ready();
  });
  afterEach(async () => { await app.close(); });

  it('records state-changing requests without body, filters audit logs, and requires permission', async () => {
    await app.inject({ method: 'PATCH', url: '/api/users/42', payload: { ['pass' + 'word']: 'must-not-be-recorded' }, headers: { 'user-agent': 'audit-test' } });
    const result = await store.query({ eventType: 'system_operation' });
    expect(result.entries).toEqual([expect.objectContaining({ username: 'alice', action: 'PATCH /api/users/:id', resourceType: 'users', resourceId: '42', result: 'success', userAgent: 'audit-test' })]);
    expect(JSON.stringify(result.entries)).not.toContain('must-not-be-recorded');

    const res = await app.inject({ method: 'GET', url: `/api/audit/logs?eventType=system_operation&result=success&requestCategory=business&keyword=alice&startTime=${encodeURIComponent(new Date(0).toISOString())}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ total: 1, limit: 25, offset: 0 });
    expect((await app.inject('/api/audit/logs?result=failure')).json()).toMatchObject({ total: 0, items: [] });
    expect((await app.inject('/api/audit/logs?requestCategory=background')).json()).toMatchObject({ total: 0, items: [] });
    expect((await app.inject('/api/audit/logs?eventType=unknown&limit=0')).statusCode).toBe(400);

    const restricted = Fastify();
    await registerSystemAuditRoutes(restricted, async req => { (req as any).user = { userId: 8, username: 'viewer', permissions: [], roles: [], instanceScopes: {} }; }, new AuditLogManager(new MemoryAuditLogStore()));
    await restricted.ready();
    try { expect((await restricted.inject('/api/audit/logs')).statusCode).toBe(403); } finally { await restricted.close(); }
  });

  it.each([
    'result=unknown', 'result=', 'result=success&result=failure', 'requestCategory=Background', 'requestCategory=',
    'eventType=sql_execution', 'approvalRequestId=1', 'approvalRequestId=1&operationId=8813c4f4-871a-40ee-829a-36d59eb2240f',
    'resource=server:1&approvalRequestId=1&operationId=8813c4f4-871a-40ee-829a-36d59eb2240f',
    'resource=instance:1&approvalRequestId=1&approvalRequestId=2&operationId=8813c4f4-871a-40ee-829a-36d59eb2240f',
    'resource=instance:1&approvalRequestId=1&operationId=unbound',
  ])('rejects invalid audit filter or incomplete linked SQL scope (%s)', async query => {
    expect((await app.inject(`/api/audit/logs?${query}`)).statusCode).toBe(400);
  });
});
