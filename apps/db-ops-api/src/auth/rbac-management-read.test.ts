import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { RbacService } from './rbac-service.js';
import { rbacApiRoutes } from './rbac-api.js';

vi.mock('../db-connection.js', () => ({ dbConnection: { getPool: vi.fn(), isConnected: vi.fn(() => true) } }));

const rolePermissionsPath = '/roles/1/permissions';
const instancePermissionsPath = ['', 'users', 1, 'instances'].join('/');
const userRolesPath = ['', 'users', 1, 'roles'].join('/');
const paths = [
  ['getRolePermissions', rolePermissionsPath, [{ id: 3, code: 'db:read', name: '读取', resource: 'db', action: 'read' }]],
  ['getUserInstanceAccess', instancePermissionsPath, [{ instance_id: 3, access_level: 'read-only' }]],
] as const;

async function withMgmtApp(fn: (app: FastifyInstance) => Promise<void>) {
  const app = Fastify();
  app.addHook('onSend', async (_req, _rep, payload) => { if (payload !== undefined) await new Promise<void>(r => setImmediate(r)); return payload; });
  app.decorate('verifyToken', async (req: any) => {
    if (req.headers.authorization) req.user = { permissions: req.headers.authorization === 'admin' ? ['admin:*'] : [] };
  });
  await app.register(rbacApiRoutes);
  try { await fn(app); } finally { await app.close(); }
}
afterEach(() => vi.restoreAllMocks());

describe.each(paths)('MAX-354/356 management read %s', (method, path, rows) => {
  it('keeps the default authorization fallback deny-by-default', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(dbConnection.getPool).mockReturnValue({ execute: vi.fn().mockRejectedValue(new Error('storage failure')) } as any);
    expect(await new RbacService()[method](1)).toEqual([]);
    vi.mocked(dbConnection.getPool).mockReturnValue(null);
    expect(await new RbacService()[method](1)).toEqual([]);
  });

  it.each(['error', 'no-pool', 'empty', 'rows'] as const)('%s: distinguishes unavailability from real results without leaking storage detail', async state => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const detail = 'SELECT credential FROM private_table: sensitive-storage-detail';
    const execute = vi.fn(async () => { if (state === 'error') throw new Error(detail); return [state === 'empty' ? [] : rows]; });
    vi.mocked(dbConnection.getPool).mockReturnValue(state === 'no-pool' ? null : { execute } as any);
    await withMgmtApp(async app => {
      expect((await app.inject({ url: `/api/v1/rbac${path}` })).statusCode).toBe(401);
      expect((await app.inject({ url: `/api/v1/rbac${path}`, headers: { authorization: 'viewer' } })).statusCode).toBe(403);
      expect(execute).not.toHaveBeenCalled();
      const res = await app.inject({ url: `/api/v1/rbac${path}`, headers: { authorization: 'admin' } });
      expect(res.statusCode).toBe(state === 'error' || state === 'no-pool' ? 503 : 200);
      if (res.statusCode === 200) expect(res.json()).toEqual(state === 'empty' ? [] : rows);
      else { expect(res.json().error).toEqual(expect.any(String)); expect(res.body).not.toMatch(/SELECT|credential|private_table|sensitive-storage-detail/); }
    });
  });
});

it.each([
  { action: 'getRole', path: '/roles/1', body: { id: 1, name: 'fixture', description: null, is_system: false, created_at: '2026-11-25 00:00:00' } },
  { action: 'getUserRoles', path: userRolesPath, body: [{ id: 2, role_id: 1, role_name: 'fixture' }] },
  { action: 'getUserRoles', path: userRolesPath, body: [] },
] as const)('D4 $action sends the JSON body through asynchronous onSend', ({ action, path, body }) => withMgmtApp(async app => {
  vi.spyOn(RbacService.prototype, action).mockResolvedValue(structuredClone(body) as any);
  const res = await app.inject({ url: `/api/v1/rbac${path}`, headers: { authorization: 'admin' } });
  expect(res.statusCode).toBe(200); expect(res.headers['content-type']).toMatch(/^application\/json/); expect(res.json()).toEqual(body);
}));

it.each([
  { action: 'assignPermissionToRole', method: 'POST', path: rolePermissionsPath, body: { permissionId: 2 }, status: 201 },
  { action: 'revokePermissionFromRole', method: 'DELETE', path: `${rolePermissionsPath}/2`, body: undefined, status: 200 },
  { action: 'grantInstanceAccess', method: 'POST', path: instancePermissionsPath, body: { instanceId: 2 }, status: 201 },
  { action: 'revokeInstanceAccess', method: 'DELETE', path: `${instancePermissionsPath}/2`, body: undefined, status: 200 },
  { action: 'createRole', method: 'POST', path: '/roles', body: { name: 'fixture' }, status: 201 },
  { action: 'updateRole', method: 'PUT', path: '/roles/1', body: { description: null }, status: 200 },
  { action: 'deleteRole', method: 'DELETE', path: '/roles/1', body: undefined, status: 200 },
  { action: 'createPermission', method: 'POST', path: '/permissions', body: { code: 'fixture:read', name: '读取', resource: 'fixture', action: 'read' }, status: 201 },
  { action: 'deletePermission', method: 'DELETE', path: '/permissions/1', body: undefined, status: 200 },
  { action: 'assignRoleToUser', method: 'POST', path: userRolesPath, body: { roleId: 2 }, status: 201 },
  { action: 'revokeRoleFromUser', method: 'DELETE', path: `${userRolesPath}/2`, body: undefined, status: 200 },
] as const)('MAX-730/D4 $action returns a JSON write receipt', ({ action, method, path, body, status }) => withMgmtApp(async app => {
  vi.spyOn(RbacService.prototype, action).mockResolvedValue({ success: true });
  const reply = await app.inject({ method, url: `/api/v1/rbac${path}`, headers: { authorization: 'admin' }, payload: body });
  expect(reply.statusCode).toBe(status); expect(reply.json()).toEqual({ success: true });
}));
