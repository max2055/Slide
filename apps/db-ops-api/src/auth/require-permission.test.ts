import { describe, it, expect, vi } from 'vitest';
import { requirePermission } from './require-permission.js';

describe('requirePermission middleware', () => {
  const makeReply = () => ({ code: vi.fn().mockReturnThis(), send: vi.fn() });

  it('should return 401 when no user in request', async () => {
    const reply = makeReply();
    await requirePermission('instance:view')({ user: undefined } as any, reply as any);
    expect(reply.code).toHaveBeenCalledWith(401); expect(reply.send).toHaveBeenCalledWith({ error: '请先登录' });
  });

  it('should return 403 when user lacks the required permission', async () => {
    const reply = makeReply();
    await requirePermission('instance:view')({ user: { userId: 1, username: 'test', permissions: ['alert:view'] } } as any, reply as any);
    expect(reply.code).toHaveBeenCalledWith(403); expect(reply.send).toHaveBeenCalledWith({ error: '权限不足' });
  });

  it.each([
    ['direct permission match', { userId: 1, username: 'test', permissions: ['instance:view'] }, ['instance:view']],
    ['resource wildcard', { userId: 1, username: 'test', permissions: ['instance:*'] }, ['instance:view']],
    ['multiple required codes (any match)', { userId: 1, username: 'test', permissions: ['alert:view'] }, ['instance:view', 'alert:view']],
    ['super admin wildcard *', { userId: 1, username: 'test', permissions: ['*'] }, ['anything:anything']],
    ['admin identity with incomplete legacy permissions', { userId: 1, username: 'admin', roles: [], permissions: ['instance:view'] }, ['agent:security:manage']],
    ['action wildcard *:action', { userId: 1, username: 'test', permissions: ['*:view'] }, ['instance:view']],
  ])('should pass for %s', async (_label, user, required) => {
    const reply = makeReply();
    await requirePermission(...required)({ user } as any, reply as any);
    expect(reply.code).not.toHaveBeenCalled();
  });
});
