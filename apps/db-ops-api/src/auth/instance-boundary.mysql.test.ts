import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createVerifyToken } from '../auth-middleware.js';
import { canReadResource } from '../resources/resource-service.js';
import type { ResourceRef } from '../resources/types.js';
import { ActorContextService, applyActorSecuritySchema, signAccessToken, type ActorContext } from './actor-context.js';
import { getAccessibleInstanceIds, hasInstanceAccess, requireInstanceAccess, requireUnrestrictedInstanceAccess } from './require-instance-access.js';
import { requirePermission } from './require-permission.js';
import { applyBaselineTables, applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.AUTH_TEST_MYSQL_PORT);
const AUTH_TABLES = ['users', 'database_instances', 'chat_sessions', 'roles', 'permissions', 'role_permissions', 'user_roles', 'instance_permissions'] as const;
type ActorPool = ReturnType<NonNullable<ConstructorParameters<typeof ActorContextService>[0]>>;

describe.skipIf(!port)('bounded actors with real JWT and isolated MySQL grants', () => {
  const jwtKey = randomUUID();
  const boundary = Object.freeze({ instanceIds: Object.freeze([1]), serverIds: Object.freeze([10]), networkDeviceIds: Object.freeze([20]) });
  let schema: MysqlTestSchema, pool: Pool, contexts: ActorContextService, app: FastifyInstance, headers: { authorization: string };

  const actorOf = (request: FastifyRequest) => (request as FastifyRequest & { user: ActorContext }).user;
  const bounded = async (): Promise<ActorContext> => Object.freeze({ ...await contexts.loadActiveActor(7, 1), resourceBoundary: boundary });
  const call = (url: string, method: 'GET' | 'POST' = 'GET') => app.inject({ method, url, headers });

  beforeAll(async () => {
    schema = await createMysqlTestSchema({ port, passwordEnv: 'AUTH_TEST_MYSQL_PASSWORD', prefix: 'auth_boundary', schemaMode: 'none' });
    pool = schema.pool;
    await applyBaselineTables(pool, AUTH_TABLES);
    await applyMigrationFiles(pool, ['005_add_refresh_tokens_and_grant_expiry']);
    await applyActorSecuritySchema(pool);
    await pool.execute("INSERT INTO users (id, username, password_hash) VALUES (7, 'bounded-worker', 'not-a-login-hash')");
    await pool.execute("INSERT INTO roles (id, name) VALUES (1, 'diagnostic-reader'), (2, 'admin'), (3, 'global-instance-manager')");
    for (const [id, code] of [[1, 'instance:view'], [2, 'servers:view'], [3, 'network_devices:view'], [4, '*'], [5, 'instance:*']] as const) {
      const [resource, action] = code.split(':');
      await pool.execute('INSERT INTO permissions (id, code, name, resource, action) VALUES (?, ?, ?, ?, ?)', [id, code, code, resource, action ?? '*']);
    }
    await pool.execute('INSERT INTO role_permissions (role_id, permission_id) VALUES (1, 1), (1, 2), (1, 3), (2, 4), (3, 5)');
    for (const id of [1, 2]) {
      await pool.execute("INSERT INTO database_instances (id, name, host, port, username, password_encrypted) VALUES (?, ?, 'fixture.invalid', 3306, 'fixture', 'unused')", [id, `fixture-${id}`]);
    }
    contexts = new ActorContextService(() => pool as unknown as ActorPool);
    app = Fastify();
    app.addHook('preHandler', createVerifyToken(jwtKey, contexts));
    app.addHook('preHandler', async request => {
      (request as FastifyRequest & { user: ActorContext }).user = Object.freeze({ ...actorOf(request), resourceBoundary: boundary });
    });
    app.get('/fixtures/instances', { preHandler: requirePermission('instance:view') }, async request => {
      const ids = getAccessibleInstanceIds(actorOf(request));
      if (ids?.length === 0) return { items: [], count: 0 };
      const [items] = await pool.execute<RowDataPacket[]>(`SELECT id, name FROM database_instances${ids ? ` WHERE id IN (${ids.map(() => '?').join(',')})` : ''} ORDER BY id`, ids ?? []);
      return { items, count: items.length };
    });
    app.get('/fixtures/instances/:id', { preHandler: [requirePermission('instance:view'), requireInstanceAccess()] },
      async request => ({ id: Number((request.params as { id: string }).id), content: 'protected fixture' }));
    app.post('/fixtures/instances/:id', { preHandler: [requirePermission('instance:view'), requireInstanceAccess('read-write')] }, async () => ({ accepted: true }));
    app.post('/fixtures/global', { preHandler: requireUnrestrictedInstanceAccess() }, async () => ({ accepted: true }));
    await app.ready();
  });

  beforeEach(async () => {
    for (const sql of [
      "UPDATE users SET status = 'active', session_version = 1 WHERE id = 7",
      'DELETE FROM user_roles WHERE user_id = 7',
      'DELETE FROM instance_permissions WHERE user_id = 7',
      'INSERT INTO user_roles (user_id, role_id) VALUES (7, 1)',
      "INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (7, 1, 'read-only'), (7, 2, 'admin')",
    ]) await pool.execute(sql);
    headers = { authorization: `Bearer ${signAccessToken(await contexts.loadActiveActor(7, 1), jwtKey)}` };
  });

  afterAll(async () => {
    await app?.close();
    await schema?.close();
  });

  it('lists/counts only the intersection and blocks a boundary-excluded URL despite an explicit grant', async () => {
    const list = await call('/fixtures/instances');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ items: [{ id: 1, name: 'fixture-1' }], count: 1 });
    expect((await call('/fixtures/instances/1')).statusCode).toBe(200);
    const excluded = await call('/fixtures/instances/2');
    expect(excluded.statusCode).toBe(403);
    expect(excluded.body).not.toContain('protected fixture');
    expect((await call('/fixtures/instances/1', 'POST')).statusCode).toBe(403);
  });

  it.each(['delete', 'expire'] as const)('same JWT loses list, count and URL access immediately after grant %s', async mode => {
    expect((await call('/fixtures/instances/1')).statusCode).toBe(200);
    await pool.execute(mode === 'delete'
      ? 'DELETE FROM instance_permissions WHERE user_id = 7 AND instance_id = 1'
      : 'UPDATE instance_permissions SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 7 AND instance_id = 1');
    const list = await call('/fixtures/instances');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ items: [], count: 0 });
    expect((await call('/fixtures/instances/1')).statusCode).toBe(403);
    expect((await call('/fixtures/instances/2')).statusCode).toBe(403);
  });

  it('revalidates retained actors from live grants without losing any resource ceiling', async () => {
    const retained = await bounded();
    await pool.execute('DELETE FROM instance_permissions WHERE user_id = 7 AND instance_id = 1');
    const current = await contexts.revalidateActor(retained);
    expect(current.resourceBoundary).toEqual(boundary);
    expect(getAccessibleInstanceIds(current)).toEqual([]);
    expect(hasInstanceAccess(current, 1)).toBe(false);
    expect(hasInstanceAccess(current, 2)).toBe(false);
    expect((await call('/fixtures/instances/1')).statusCode).toBe(403);
  });

  it('later admin promotion allows boundary instances without explicit grants while retaining the ceiling', async () => {
    const retained = await bounded();
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (7, 2)');
    await pool.execute('DELETE FROM instance_permissions WHERE user_id = 7 AND instance_id = 1');
    const current = await contexts.revalidateActor(retained);
    expect(current.permissions).toContain('*');
    expect(current.resourceBoundary).toEqual(boundary);
    expect(getAccessibleInstanceIds(current)).toEqual([1]);
    expect(hasInstanceAccess(current, 1, 'admin')).toBe(true);
    expect(hasInstanceAccess(current, 2)).toBe(false);
    expect((await call('/fixtures/instances')).json()).toEqual({ items: [{ id: 1, name: 'fixture-1' }], count: 1 });
    expect((await call('/fixtures/instances/1')).statusCode).toBe(200);
    expect((await call('/fixtures/instances/1', 'POST')).statusCode).toBe(200);
    expect((await call('/fixtures/instances/2')).statusCode).toBe(403);
    expect((await call('/fixtures/global', 'POST')).statusCode).toBe(403);
  });

  it.each([[3, 'role-delete'], [3, 'role-expire'], [3, 'permission-delete'], [2, 'role-delete'], [2, 'role-expire']] as const)(
    'same JWT and retained actor lose global role %s access immediately after %s', async (roleId, mode) => {
      await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (7, ?)', [roleId]);
      await pool.execute('DELETE FROM instance_permissions WHERE user_id = 7');
      const retained = await bounded();
      expect(getAccessibleInstanceIds(retained)).toEqual([1]);
      expect((await call('/fixtures/instances/1')).statusCode).toBe(200);
      expect((await call('/fixtures/instances/2')).statusCode).toBe(403);
      if (mode === 'role-delete') await pool.execute('DELETE FROM user_roles WHERE user_id = 7 AND role_id = ?', [roleId]);
      else if (mode === 'role-expire') await pool.execute('UPDATE user_roles SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 7 AND role_id = ?', [roleId]);
      else await pool.execute('DELETE FROM role_permissions WHERE role_id = 3 AND permission_id = 5');
      try {
        const current = await contexts.revalidateActor(retained);
        expect(current.resourceBoundary).toEqual(boundary);
        expect(current.permissions).not.toContain('instance:*');
        expect(current.permissions).not.toContain('*');
        expect(current.roles).not.toContain('admin');
        expect(getAccessibleInstanceIds(current)).toEqual([]);
        expect(hasInstanceAccess(current, 1)).toBe(false);
        expect(hasInstanceAccess(current, 2)).toBe(false);
        const list = await call('/fixtures/instances');
        expect(list.statusCode).toBe(200);
        expect(list.json()).toEqual({ items: [], count: 0 });
        expect((await call('/fixtures/instances/1')).statusCode).toBe(403);
        expect((await call('/fixtures/instances/2')).statusCode).toBe(403);
        expect((await call('/fixtures/global', 'POST')).statusCode).toBe(403);
      } finally {
        if (mode === 'permission-delete') await pool.execute('INSERT INTO role_permissions (role_id, permission_id) VALUES (3, 5)');
      }
    },
  );

  it('requires every instance/server/network scope and rejects each excluded scope after refresh', async () => {
    const current = await contexts.revalidateActor(await bounded());
    const required: ResourceRef[] = [{ type: 'instance', id: 1 }, { type: 'server', id: 10 }, { type: 'network_device', id: 20 }];
    expect(required.every(ref => canReadResource(current, ref))).toBe(true);
    for (let index = 0; index < required.length; index++) {
      expect(required.map((ref, i) => i === index ? { ...ref, id: ref.id + 1 } : ref).every(ref => canReadResource(current, ref))).toBe(false);
    }
    await pool.execute('UPDATE user_roles SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 7');
    const revoked = await contexts.revalidateActor(current);
    expect(canReadResource(revoked, required[1])).toBe(false);
    expect(canReadResource(revoked, required[2])).toBe(false);
    expect((await call('/fixtures/instances')).statusCode).toBe(403);
  });

  it.each(['inactive', 'version'] as const)('same JWT and retained actor fail closed on user %s change', async mode => {
    const retained = await bounded();
    await pool.execute(mode === 'inactive' ? "UPDATE users SET status = 'inactive' WHERE id = 7" : 'UPDATE users SET session_version = 2 WHERE id = 7');
    await expect(contexts.revalidateActor(retained)).rejects.toThrow('Authentication failed');
    const res = await call('/fixtures/instances');
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('fixture-1');
  });
});
