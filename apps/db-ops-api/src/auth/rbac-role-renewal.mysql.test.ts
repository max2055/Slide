import { createHash, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVerifyToken } from '../auth-middleware.js';
import { dbConnection } from '../db-connection.js';
import { ActorAuthenticationError, ActorContextService, applyActorSecuritySchema, signAccessToken } from './actor-context.js';
import { rbacApiRoutes } from './rbac-api.js';
import { RbacService } from './rbac-service.js';
import { applyBaselineTables, applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.RBAC_TEST_MYSQL_PORT ?? process.env.AUTH_TEST_MYSQL_PORT);
const ROLES_PATH = ['/api/v1/rbac', 'users', '7', 'roles'].join('/');
const AUTH_TABLES = ['users', 'database_instances', 'chat_sessions', 'roles', 'permissions', 'role_permissions', 'user_roles', 'instance_permissions'] as const;

describe.skipIf(!port)('user role renewal with isolated MySQL and real JWT', () => {
  const jwtKey = randomUUID();
  const rawRefresh = randomUUID();
  const service = new RbacService();
  let schema: MysqlTestSchema, pool: Pool, contexts: ActorContextService, app: FastifyInstance, headers: { authorization: string };
  let failAt = '', failOnMatch = 1, matches = 0;

  const store = {
    execute: (sql: string, values?: unknown[]) => pool.execute(sql, values as any[]),
    getConnection: async () => {
      const conn = await pool.getConnection();
      return {
        beginTransaction: () => conn.beginTransaction(),
        execute: async (sql: string, values?: unknown[]) => {
          if (failAt && sql.startsWith(failAt) && ++matches === failOnMatch) throw new Error('injected renewal transaction failure');
          return conn.execute(sql, values as any[]);
        },
        commit: () => conn.commit(), rollback: () => conn.rollback(), release: () => conn.release(),
      };
    },
  };

  const state = async () => ({
    grants: await schema.rows<any>('SELECT id, grant_expiry, created_at FROM user_roles WHERE user_id = 7 AND role_id = 1'),
    version: (await schema.rows<any>('SELECT session_version FROM users WHERE id = 7'))[0].session_version,
    revoked: (await schema.rows<any>('SELECT revoked FROM refresh_tokens WHERE user_id = 7'))[0].revoked,
  });
  const completeState = async () => ({
    grants: await schema.rows<any>('SELECT id, role_id, grant_expiry, created_at FROM user_roles WHERE user_id = 7 ORDER BY role_id'),
    users: await schema.rows<any>('SELECT session_version FROM users WHERE id = 7'),
    tokens: await schema.rows<any>('SELECT id, revoked FROM refresh_tokens WHERE user_id = 7 ORDER BY id'),
  });
  const assign = () => app.inject({ method: 'POST', url: ROLES_PATH, headers, payload: { roleId: 1 } });

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      host: process.env.RBAC_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.RBAC_TEST_MYSQL_USER ?? 'root',
      passwordEnv: ['RBAC_TEST_MYSQL_PASSWORD', 'AUTH_TEST_MYSQL_PASSWORD'],
      prefix: 'rbac_renew', connectionLimit: 8, schemaMode: 'none',
    });
    pool = schema.pool;
    await applyBaselineTables(pool, AUTH_TABLES);
    await applyMigrationFiles(pool, ['005_add_refresh_tokens_and_grant_expiry']);
    await applyActorSecuritySchema(pool);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(store as unknown as Pool);
    contexts = new ActorContextService(() => store);
    app = Fastify();
    app.decorate('verifyToken', createVerifyToken(jwtKey, contexts));
    await app.register(rbacApiRoutes);
    await app.ready();
    console.info('MAX-345 isolated schema:', schema.database, await schema.rows('SELECT VERSION() AS version, @@transaction_isolation AS isolation_level'));
  });

  beforeEach(async () => {
    failAt = ''; failOnMatch = 1; matches = 0;
    await schema.clearTables(['users', 'roles', 'permissions']);
    for (const sql of [
      "INSERT INTO users (id, username, password_hash) VALUES (7, 'target', 'unused'), (8, 'administrator', 'unused')",
      "INSERT INTO roles (id, name) VALUES (1, 'reader'), (2, 'admin')",
      "INSERT INTO permissions (id, code, name, resource, action) VALUES (1, 'instance:view', 'read', 'instance', 'view'), (2, 'admin:*', 'admin', 'admin', '*')",
      'INSERT INTO role_permissions (role_id, permission_id) VALUES (1, 1), (2, 2)',
      'INSERT INTO user_roles (user_id, role_id) VALUES (8, 2)',
    ]) await pool.query(sql);
    await pool.query('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (7, ?, NOW() + INTERVAL 1 DAY)',
      [createHash('sha256').update(rawRefresh).digest('hex')]);
    headers = { authorization: `Bearer ${signAccessToken(await contexts.loadActiveActor(8), jwtKey)}` };
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    if (schema) {
      await schema.pool.end().catch(() => undefined);
      await schema.admin.query(`DROP DATABASE IF EXISTS \`${schema.database}\``);
      const [remaining] = await schema.admin.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [schema.database]);
      expect(remaining).toEqual([]);
      console.info('MAX-345 schema cleanup verified:', schema.database);
      await schema.admin.end().catch(() => undefined);
    }
  });

  it('grants a never-assigned role and invalidates old access and refresh tokens', async () => {
    const jwt = signAccessToken(await contexts.loadActiveActor(7), jwtKey);
    expect((await assign()).statusCode).toBe(201);
    const res = await state();
    expect(res.grants).toHaveLength(1);
    expect(res.grants[0].grant_expiry).toBeNull();
    expect(res).toMatchObject({ version: 2, revoked: 1 });
    expect((await contexts.loadActiveActor(7)).permissions).toContain('instance:view');
    await expect(contexts.authenticateAccessToken(jwt, jwtKey)).rejects.toBeInstanceOf(ActorAuthenticationError);
    await expect(contexts.rotateRefreshToken(rawRefresh)).rejects.toBeInstanceOf(ActorAuthenticationError);
  });

  it.each(['NOW() - INTERVAL 1 DAY', 'NOW()'])('restores an expired grant (%s) without replacing the row', async expiry => {
    await pool.query(`INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, ${expiry})`);
    const before = await state();
    const jwt = signAccessToken(await contexts.loadActiveActor(7), jwtKey);
    expect((await contexts.loadActiveActor(7)).permissions).not.toContain('instance:view');
    expect((await assign()).statusCode).toBe(201);
    expect(await state()).toEqual({ grants: [{ ...before.grants[0], grant_expiry: null }], version: 2, revoked: 1 });
    expect((await contexts.loadActiveActor(7)).permissions).toContain('instance:view');
    await expect(contexts.authenticateAccessToken(jwt, jwtKey)).rejects.toBeInstanceOf(ActorAuthenticationError);
    await expect(contexts.rotateRefreshToken(rawRefresh)).rejects.toBeInstanceOf(ActorAuthenticationError);
  });

  it.each(['NULL', 'NOW() + INTERVAL 1 DAY'])('keeps active duplicates (%s) and their sessions unchanged', async expiry => {
    await pool.query(`INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, ${expiry})`);
    const before = await state();
    const jwt = signAccessToken(await contexts.loadActiveActor(7), jwtKey);
    expect((await assign()).statusCode).toBe(201);
    expect(await state()).toEqual(before);
    expect((await contexts.authenticateAccessToken(jwt, jwtKey)).permissions).toContain('instance:view');
    expect((await contexts.rotateRefreshToken(rawRefresh)).actor.sessionVersion).toBe(1);
  });

  it.each(['UPDATE user_roles', 'UPDATE users', 'UPDATE refresh_tokens'])('rolls back an expired renewal when %s fails', async sql => {
    await pool.query('INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, NOW() - INTERVAL 1 DAY)');
    const before = await state();
    failAt = sql;
    expect((await assign()).statusCode).toBe(400);
    expect(await state()).toEqual(before);
    expect((await contexts.loadActiveActor(7)).permissions).not.toContain('instance:view');
    failAt = '';
    expect((await assign()).statusCode).toBe(201);
    expect(await state()).toMatchObject({ version: 2, revoked: 1 });
  });

  it('rolls back a new grant when refresh revocation fails', async () => {
    const before = await state();
    failAt = 'UPDATE refresh_tokens';
    expect((await assign()).statusCode).toBe(400);
    expect(await state()).toEqual(before);
  });

  it('serializes concurrent renewals into one session invalidation', async () => {
    await pool.query('INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, NOW() - INTERVAL 1 DAY)');
    expect((await Promise.all([assign(), assign()])).map(r => r.statusCode)).toEqual([201, 201]);
    expect(await state()).toMatchObject({ version: 2, revoked: 1, grants: [{ grant_expiry: null }] });
  });

  it('denies non-admin renewal and leaves the expired grant untouched', async () => {
    await pool.query('INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, NOW() - INTERVAL 1 DAY)');
    const before = await state();
    headers = { authorization: `Bearer ${signAccessToken(await contexts.loadActiveActor(7), jwtKey)}` };
    expect((await assign()).statusCode).toBe(403);
    expect(await state()).toEqual(before);
  });

  it('keeps revocation behavior for a renewed role', async () => {
    expect((await service.assignRoleToUser(7, 1)).success).toBe(true);
    expect((await service.revokeRoleFromUser(7, 1)).success).toBe(true);
    expect(await state()).toEqual({ grants: [], version: 3, revoked: 1 });
  });

  it.each(['DELETE FROM user_roles', 'INSERT INTO user_roles', 'UPDATE refresh_tokens'])('MAX-340 restores the complete set when %s fails', async failure => {
    await pool.query("INSERT INTO roles (id, name) VALUES (3, 'old-third')");
    await pool.query('INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, NOW()+INTERVAL 1 DAY), (7, 3, NULL)');
    const before = await completeState();
    failAt = failure;
    failOnMatch = failure.startsWith('DELETE') ? 2 : 1;
    expect((await service.replaceUserRoles(7, [2], [1, 3])).success).toBe(false);
    expect(await completeState()).toEqual(before);
  });

  it('MAX-340 preserves unchanged binding expiry and identity on successful replacement', async () => {
    await pool.query('INSERT INTO user_roles (user_id, role_id, grant_expiry) VALUES (7, 1, NOW()+INTERVAL 1 DAY)');
    const before = await completeState();
    expect(await service.replaceUserRoles(7, [1, 2], [1])).toEqual({ success: true });
    const after = await completeState();
    expect(after.grants.find(r => r.role_id === 1)).toEqual(before.grants[0]);
    expect(after.grants.map(r => r.role_id)).toEqual([1, 2]);
  });

  it('MAX-340 concurrent replacements reject stale snapshot and commit one complete set', async () => {
    await pool.query("INSERT INTO roles (id, name) VALUES (3, 'replacement')");
    await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES (7, 1)');
    const results = await Promise.all([service.replaceUserRoles(7, [2], [1]), service.replaceUserRoles(7, [3], [1])]);
    expect(results.filter(r => r.success)).toHaveLength(1);
    expect(results.filter(r => r.conflict)).toHaveLength(1);
    const rows = await schema.rows<any>('SELECT role_id FROM user_roles WHERE user_id = 7');
    expect(rows).toHaveLength(1);
    expect([2, 3]).toContain(rows[0].role_id);
  });

  it('MAX-340 real JWT replacement authorizes administrator and denies ordinary user', async () => {
    await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES (7, 1)');
    const denied = await app.inject({
      method: 'PUT', url: ROLES_PATH,
      headers: { authorization: `Bearer ${signAccessToken(await contexts.loadActiveActor(7), jwtKey)}` },
      payload: { roleIds: [], expectedRoleIds: [1] },
    });
    expect(denied.statusCode).toBe(403);
    const saved = await app.inject({ method: 'PUT', url: ROLES_PATH, headers, payload: { roleIds: [], expectedRoleIds: [1] } });
    expect(saved.statusCode).toBe(200);
    expect((await state()).grants).toEqual([]);
  });
});
