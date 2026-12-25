import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { createMockReply } from '../../tests/helpers/index.js';
import {
  filterByInstanceAccess, getAccessibleInstanceIds, hasInstanceAccess,
  hasUnrestrictedInstanceAccess, requireInstanceAccess, requireUnrestrictedInstanceAccess,
} from './require-instance-access.js';

describe('requireInstanceAccess middleware', () => {
  it.each([
    ['unauthenticated -> 401', undefined, { user: undefined, params: { id: '42' } }, 401, { error: '请先登录' }],
    ['missing id -> 400', undefined, { user: { userId: 1, permissions: [], instanceScopes: {} }, params: {} }, 400, { error: '缺少实例 ID' }],
    ['no scope -> 403', undefined, { user: { userId: 1, permissions: [], instanceScopes: {} }, params: { id: '42' } }, 403, { error: '无权访问该实例' }],
    ['read-only passes default', undefined, { user: { userId: 1, permissions: [], instanceScopes: { 42: 'read-only' } }, params: { id: '42' } }, null, null],
    ['below minLevel -> 403', 'read-write', { user: { userId: 1, permissions: [], instanceScopes: { 42: 'read-only' } }, params: { id: '42' } }, 403, { error: '权限不足，需要 read-write 级别' }],
    ['meets minLevel', 'read-write', { user: { userId: 1, permissions: [], instanceScopes: { 42: 'admin' } }, params: { id: '42' } }, null, null],
    ['global wildcard passes', 'admin', { user: { userId: 1, permissions: ['*'], instanceScopes: {} }, params: { id: '42' } }, null, null],
    ['instance:* wildcard passes', 'admin', { user: { userId: 1, permissions: ['instance:*'], instanceScopes: {} }, params: { id: '42' } }, null, null],
    ['empty boundary denies wildcard', undefined, { user: { permissions: ['*'], instanceScopes: { 7: 'admin' }, resourceBoundary: { instanceIds: [] } }, params: { id: '7' } }, 403, null],
    ['unknown level denied', undefined, { user: { permissions: [], instanceScopes: { 7: 'unknown', 8: 'read-only' } }, params: { id: '7' } }, 403, null],
  ] as const)('%s', async (_label, minLevel, request, expectedCode, expectedBody) => {
    const reply = createMockReply();
    await requireInstanceAccess(minLevel as any)(request as any, reply as any);
    if (expectedCode === null) expect(reply.code).not.toHaveBeenCalled();
    else {
      expect(reply.code).toHaveBeenCalledWith(expectedCode);
      if (expectedBody) expect(reply.send).toHaveBeenCalledWith(expectedBody);
    }
  });

  it('checks instance access, row filtering, unrestricted detection, and valid levels', async () => {
    const user = { permissions: ['instance:view'], instanceScopes: { 7: 'read-only', 8: 'read-write' } } as const;
    expect([hasInstanceAccess(user, 7, 'read-only'), hasInstanceAccess(user, 7, 'read-write'), hasInstanceAccess(user, 8, 'read-write'), hasInstanceAccess(user, 9, 'read-only')]).toEqual([true, false, true, false]);
    expect(hasInstanceAccess({ permissions: ['instance:*'], instanceScopes: {} }, 9, 'admin')).toBe(true);

    const rows = [{ id: 1, instance_id: 7 }, { id: 2, instance_id: 8 }, { id: 3, instance_id: null }];
    expect(filterByInstanceAccess({ permissions: ['instance:view'], instanceScopes: { 7: 'read-only' } }, rows, (r) => r.instance_id)).toEqual([{ id: 1, instance_id: 7 }, { id: 3, instance_id: null }]);

    expect(hasUnrestrictedInstanceAccess({ permissions: ['*'] })).toBe(true);
    expect(hasUnrestrictedInstanceAccess({ permissions: ['instance:*'] })).toBe(true);
    expect(hasUnrestrictedInstanceAccess({ permissions: ['instance:view'], instanceScopes: { 8: 'read-only' } })).toBe(false);
    expect(getAccessibleInstanceIds({ permissions: ['instance:view'], instanceScopes: { 8: 'read-only', 3: 'admin' } })).toEqual([3, 8]);
    expect(getAccessibleInstanceIds({ permissions: ['instance:view'], instanceScopes: {} })).toEqual([]);
    expect(getAccessibleInstanceIds({ permissions: ['instance:*'], instanceScopes: {} })).toBeNull();
    expect(getAccessibleInstanceIds({ permissions: ['*'], instanceScopes: { 7: 'admin' }, resourceBoundary: { instanceIds: [] } })).toEqual([]);
    expect(getAccessibleInstanceIds({ permissions: [], instanceScopes: { 7: 'unknown', 8: 'read-only' } } as any)).toEqual([8]);

    const scopedReply = createMockReply();
    await requireUnrestrictedInstanceAccess()({ user: { permissions: ['collector:manage'], instanceScopes: { 7: 'admin' } } }, scopedReply as any);
    expect(scopedReply.code).toHaveBeenCalledWith(403);
    const unrestrictedReply = createMockReply();
    await requireUnrestrictedInstanceAccess()({ user: { permissions: ['instance:*'], instanceScopes: {} } }, unrestrictedReply as any);
    expect(unrestrictedReply.code).not.toHaveBeenCalled();
  });

  it('intersects list, filter, levels, and URL access with resource boundaries', async () => {
    const user = { permissions: ['instance:view'], instanceScopes: { 7: 'read-only', 8: 'admin' }, resourceBoundary: { instanceIds: [7, 9] } } as const;
    expect(getAccessibleInstanceIds(user)).toEqual([7]);
    expect(hasUnrestrictedInstanceAccess(user)).toBe(false);
    expect(filterByInstanceAccess(user, [7, 8, 9], (id) => id)).toEqual([7]);
    expect([hasInstanceAccess(user, 7), hasInstanceAccess(user, 7, 'read-write'), hasInstanceAccess(user, 8, 'admin'), hasInstanceAccess(user, 9)]).toEqual([true, false, false, false]);
    for (const id of [8, 9]) {
      const reply = createMockReply();
      await requireInstanceAccess()({ user, params: { id: String(id) } }, reply as any);
      expect(reply.code).toHaveBeenCalledWith(403);
    }
    const okReply = createMockReply();
    await requireInstanceAccess()({ user, params: { instanceId: '7' } }, okReply as any);
    expect(okReply.code).not.toHaveBeenCalled();
  });

  // MAX-346 / #497: global grants remain effective inside a resource boundary.
  it.each([{ permissions: ['*'] }, { permissions: ['instance:*'] }, { roles: ['admin'] }])(
    'limits global grant %j to valid boundary IDs without requiring scopes',
    async (grant) => {
      const user = { ...grant, instanceScopes: {}, resourceBoundary: { instanceIds: [9, 7, 9, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1] } };
      expect(getAccessibleInstanceIds(user)).toEqual([7, 9]);
      expect(hasUnrestrictedInstanceAccess(user)).toBe(false);
      for (const level of ['read-only', 'read-write', 'admin'] as const) {
        expect([hasInstanceAccess(user, 7, level), hasInstanceAccess(user, 8, level)]).toEqual([true, false]);
      }
      expect(filterByInstanceAccess(user, [7, 8, 9], (id) => id)).toEqual([7, 9]);
      for (const id of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(hasInstanceAccess(user, id)).toBe(false);
      const reply = createMockReply(), globalReply = createMockReply();
      await requireInstanceAccess('admin')({ user, params: { id: '9' } }, reply as any);
      expect(reply.code).not.toHaveBeenCalled();
      await requireUnrestrictedInstanceAccess()({ user }, globalReply as any);
      expect(globalReply.code).toHaveBeenCalledWith(403);
    },
  );

  it.each(['0', '-1', '1.5', 'NaN', '9007199254740992'])('rejects invalid URL instance ID %s even for an unrestricted actor', async (id) => {
    const reply = createMockReply();
    await requireInstanceAccess()({ user: { permissions: ['*'] }, params: { id } }, reply as any);
    expect(reply.code).toHaveBeenCalledWith(400);
  });

  it('applies boundaries in get_instance_summary and a real Fastify HTTP listener', async () => {
    const { instanceDatabaseService } = await import('../instance-database-service.js');
    const { getInstanceSummaryTool } = await import('../tools/ops/get_instance_summary.js');
    const rows = [{ id: 1, name: 'allowed' }, { id: 2, name: 'denied' }];
    const single = vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue(rows[0] as any);
    const all = vi.spyOn(instanceDatabaseService, 'getAllInstances').mockResolvedValue(rows as any);
    const context = { actor: { permissions: ['instance:*'], instanceScopes: {}, resourceBoundary: { instanceIds: [1] } } } as any;
    const app = Fastify();
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => { (req as any).user = context.actor; });
    app.get('/instances/:id', { preHandler: requireInstanceAccess('admin') }, async () => ({ allowed: true }));
    app.get('/instances', async (req) => ({ ids: getAccessibleInstanceIds((req as any).user) }));
    app.get('/global', { preHandler: requireUnrestrictedInstanceAccess() }, async () => ({ allowed: true }));
    try {
      expect(await getInstanceSummaryTool.handler({ instance_id: 1 }, context)).toMatchObject({ success: true, data: { count: 1 } });
      single.mockClear();
      expect(await getInstanceSummaryTool.handler({ instance_id: 2 }, context)).toMatchObject({ success: false, errorCode: 'INSTANCE_SCOPE_DENIED' });
      expect(single).not.toHaveBeenCalled();
      expect(await getInstanceSummaryTool.handler({}, context)).toMatchObject({ success: true, data: { count: 1, instances: [{ id: 1 }] } });

      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      expect((await fetch(`${base}/instances/1`)).status).toBe(200);
      expect((await fetch(`${base}/instances/2`)).status).toBe(403);
      expect((await fetch(`${base}/instances/0`)).status).toBe(400);
      expect((await fetch(`${base}/global`)).status).toBe(403);
      expect(await (await fetch(`${base}/instances`)).json()).toEqual({ ids: [1] });
    } finally {
      await app.close();
      single.mockRestore();
      all.mockRestore();
    }
  });
});
