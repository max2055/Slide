import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rbacApiRoutes } from './rbac-api.js';
import { dbConnection } from '../db-connection.js';

vi.mock('../db-connection.js', () => ({ dbConnection: { getPool: vi.fn(), isConnected: vi.fn(() => true) } }));

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const u = (id: string, tail: string) => ['', 'users', id, tail].join('/');
const writes: Array<readonly [Method, string, Record<string, unknown>]> = [
  ['POST', '/roles', { name: 'operator' }], ['PUT', '/roles/1', { description: 'updated' }],
  ['POST', '/permissions', { code: 'fixture:read', name: '读取', resource: 'fixture', action: 'read' }],
  ['POST', '/roles/1/permissions', { permissionId: 2 }], ['POST', u('1', 'roles'), { roleId: 2 }],
  ['POST', u('1', 'instances'), { instanceId: 2 }], ['PUT', u('1', 'roles'), { roleIds: [], expectedRoleIds: [] }],
];
const idRoutes: Array<[Method, string, unknown?]> = [
  ['GET', '/roles/BAD'], ['PUT', '/roles/BAD', { description: 'updated' }], ['DELETE', '/roles/BAD'],
  ['DELETE', '/permissions/BAD'], ['POST', '/roles/BAD/permissions', { permissionId: 2 }],
  ['DELETE', '/roles/BAD/permissions/2'], ['DELETE', '/roles/1/permissions/BAD'], ['GET', '/roles/BAD/permissions'],
  ['POST', u('BAD', 'roles'), { roleId: 2 }], ['DELETE', u('BAD', 'roles/2')], ['DELETE', u('1', 'roles/BAD')],
  ['GET', u('BAD', 'roles')], ['POST', u('BAD', 'instances'), { instanceId: 2 }],
  ['DELETE', u('BAD', 'instances/2')], ['DELETE', u('1', 'instances/BAD')], ['GET', u('BAD', 'instances')],
  ['PUT', u('BAD', 'roles'), { roleIds: [], expectedRoleIds: [] }],
];

describe('RBAC route input boundaries (#493 / #494 / #495)', () => {
  let app: FastifyInstance, execute: ReturnType<typeof vi.fn>;
  const send = (method: Method, path: string, body?: unknown, authorization: string | undefined = 'admin') => app.inject({
    method, url: `/api/v1/rbac${path}`,
    headers: { ...(authorization ? { authorization } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    execute = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.startsWith('SELECT id FROM users')) return [[{ id: 1 }], []];
      if (sql === 'SELECT id FROM permissions WHERE id = ? FOR UPDATE') return [values?.[0] === 2 ? [{ id: 2 }] : [], []];
      return sql.startsWith('SELECT') ? [[], []] : [{ insertId: 7, affectedRows: 1 }, []];
    });
    const conn = { execute, beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn() };
    vi.mocked(dbConnection.getPool).mockReturnValue({ execute, getConnection: vi.fn(async () => conn) } as any);
    app = Fastify();
    app.decorate('verifyToken', async (req: any) => {
      if (req.headers.authorization) req.user = { username: 'fixture', permissions: req.headers.authorization === 'admin' ? ['admin:*'] : [] };
    });
    await app.register(rbacApiRoutes);
    await app.ready();
  });
  afterEach(async () => { await app.close(); });

  it('rejects malformed bodies, IDs, arrays, permissions, and roles before DB, with auth/rbac guards first', async () => {
    const validPut = { roleIds: [], expectedRoleIds: [] };
    for (const body of [{}, { roleIds: [], expectedRoleIds: null }, { roleIds: [1, 1], expectedRoleIds: [] }, { roleIds: ['1'], expectedRoleIds: [] }]) {
      expect((await send('PUT', u('1', 'roles'), body)).statusCode).toBe(400);
    }
    expect([(await send('PUT', u('1', 'roles'), validPut, '')).statusCode, (await send('PUT', u('1', 'roles'), validPut, 'viewer')).statusCode]).toEqual([401, 403]);
    for (const field of ['roleIds', 'expectedRoleIds']) {
      for (const val of [undefined, null, {}, 1, '1', [0], [-1], [1.5], [9007199254740992], [true], [null], [[]], [{}], ['1'], [1, 1]]) {
        expect((await send('PUT', u('1', 'roles'), { ...validPut, [field]: val })).statusCode).toBe(400);
      }
    }
    for (const [method, path] of writes) {
      for (const body of [null, undefined, [], ['x'], 'text', 1, true, false]) {
        const res = await send(method, path, body);
        expect([res.statusCode, typeof res.json().error], `${method} ${path}`).toEqual([400, 'string']);
      }
    }
    for (const [method, path, body] of idRoutes) {
      for (const id of ['not-a-number', '0', '-1', '1.5', '9007199254740992', 'Infinity', '1e2', '0x10', '%20', '%20%31', '1abc']) {
        expect((await send(method, path.replace('BAD', id), body)).statusCode, id).toBe(400);
      }
    }
    for (const [path, key] of [['/roles/1/permissions', 'permissionId'], [u('1', 'roles'), 'roleId'], [u('1', 'instances'), 'instanceId']]) {
      for (const val of [null, true, [], [1], {}, 0, -1, 1.5, 9007199254740992, 'NaN', '1e2', '0x10', ' 1 ']) {
        expect((await send('POST', path, { [key]: val })).statusCode, JSON.stringify(val)).toBe(400);
      }
    }
    const validPerm = writes[2][2];
    const badPerms: unknown[] = [{ code: validPerm.code }, { ...validPerm, resource: 'other' }, { ...validPerm, action: 'write' }, { ...validPerm, code: 'Fixture:read' }, { ...validPerm, description: {} }];
    for (const f of ['code', 'name', 'resource', 'action']) for (const v of [undefined, null, '', '  ', 1, true, [], {}]) badPerms.push({ ...validPerm, [f]: v });
    for (const [f, len] of [['code', 101], ['name', 101], ['resource', 51], ['action', 51], ['description', 256]] as const) badPerms.push({ ...validPerm, [f]: 'a'.repeat(len) });
    for (const b of badPerms) expect((await send('POST', '/permissions', b)).statusCode).toBe(400);

    for (const method of ['POST', 'PUT'] as const) {
      const p = method === 'POST' ? '/roles' : '/roles/1';
      for (const name of [null, '', '  ', 1, {}, [], 'a'.repeat(51)]) expect((await send(method, p, { name })).statusCode).toBe(400);
      for (const description of [1, {}, [], 'a'.repeat(256)]) expect((await send(method, p, { name: 'valid', description })).statusCode).toBe(400);
    }
    for (const [method, path, body] of [...writes, ...idRoutes.map(([m, p, b]) => [m, p.replace('BAD', 'bad'), b] as const)]) {
      expect([(await send(method, path, body, '')).statusCode, (await send(method, path, body, 'viewer')).statusCode]).toEqual([401, 403]);
    }
    expect([vi.mocked(dbConnection.getPool).mock.calls.length, execute.mock.calls.length]).toEqual([0, 0]);
  });

  it('keeps valid admin requests, numeric string IDs, missing parent 400, schema boundaries, and safe-int 404 working', async () => {
    for (const [method, path, body] of writes) expect((await send(method, path, body)).statusCode).toBe(method === 'PUT' ? 200 : 201);
    for (const [path, key] of [['/roles/1/permissions', 'permissionId'], [u('1', 'roles'), 'roleId'], [u('1', 'instances'), 'instanceId']]) {
      expect((await send('POST', path, { [key]: '2' })).statusCode).toBe(201);
    }
    expect(execute).toHaveBeenCalled();

    execute.mockClear();
    const missing = await send('POST', '/roles/1/permissions', { permissionId: 999 });
    expect([missing.statusCode, missing.json().error, execute.mock.calls.some(([s]) => s.startsWith('INSERT'))]).toEqual([400, '权限不存在', false]);

    expect((await send('POST', '/roles', { name: '角'.repeat(50), description: '描'.repeat(255) })).statusCode).toBe(201);
    const res = 'r'.repeat(49), act = 'a'.repeat(50);
    expect((await send('POST', '/permissions', { code: `${res}:${act}`, name: '权'.repeat(100), resource: res, action: act, description: '描'.repeat(255) })).statusCode).toBe(201);
    expect((await send('PUT', '/roles/1', { description: '' })).statusCode).toBe(200);

    for (const id of ['2147483647', '9007199254740991']) {
      expect((await send('GET', `/roles/${id}`)).statusCode).toBe(404);
      expect(execute).toHaveBeenLastCalledWith(expect.any(String), [Number(id)]);
    }
  });
});
