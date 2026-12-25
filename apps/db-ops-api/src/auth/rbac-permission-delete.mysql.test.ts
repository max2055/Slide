import type { Pool, PoolConnection } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { applyActorSecuritySchema } from './actor-context.js';
import { RbacService } from './rbac-service.js';
import { applyBaselineTables, applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.RBAC_TEST_MYSQL_PORT ?? process.env.AUTH_TEST_MYSQL_PORT);
const AUTH_TABLES = ['users', 'database_instances', 'chat_sessions', 'roles', 'permissions', 'role_permissions', 'user_roles', 'instance_permissions'] as const;

describe.skipIf(!port)('permission deletion with isolated MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool;
  let afterExecute: (sql: string) => Promise<void>;
  let beforeExecute: (sql: string) => void;
  const service = new RbacService();

  const execute = async (conn: Pool | PoolConnection, sql: string, values?: unknown[]) => {
    beforeExecute(sql);
    const result = await conn.execute(sql, values as any[]);
    await afterExecute(sql);
    return result;
  };
  const store = {
    execute: (sql: string, values?: unknown[]) => execute(pool, sql, values),
    getConnection: async () => {
      const conn = await pool.getConnection();
      return {
        beginTransaction: () => conn.beginTransaction(),
        execute: (sql: string, values?: unknown[]) => execute(conn, sql, values),
        commit: () => conn.commit(), rollback: () => conn.rollback(), release: () => conn.release(),
      };
    },
  };

  function barrier(pattern: RegExp) {
    let resume!: () => void, reached!: () => void;
    const paused = new Promise<void>(r => { reached = r; });
    const released = new Promise<void>(r => { resume = r; });
    afterExecute = async sql => { if (pattern.test(sql)) { reached(); await released; } };
    return { paused, resume };
  }

  async function blockedOrFinished(finished: () => boolean) {
    await expect.poll(async () => {
      if (finished()) return true;
      const [rows] = await schema.admin.query<any[]>(
        'SELECT COUNT(*) AS cnt FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID WHERE l.OBJECT_SCHEMA = ?',
        [schema.database],
      );
      return rows[0].cnt > 0;
    }, { timeout: 3000 }).toBe(true);
  }

  const state = async () => ({
    permissions: (await schema.rows('SELECT id FROM permissions WHERE id = 9001')).length,
    refs: (await schema.rows('SELECT role_id FROM role_permissions WHERE permission_id = 9001')).length,
    version: (await schema.rows('SELECT session_version FROM users WHERE id = 9001'))[0].session_version,
    revoked: (await schema.rows('SELECT revoked FROM refresh_tokens WHERE user_id = 9001'))[0].revoked,
  });

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      host: process.env.RBAC_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.RBAC_TEST_MYSQL_USER ?? 'root',
      passwordEnv: ['RBAC_TEST_MYSQL_PASSWORD', 'AUTH_TEST_MYSQL_PASSWORD'],
      prefix: 'rbac_delete', connectionLimit: 8, schemaMode: 'none',
    });
    pool = schema.pool;
    await applyBaselineTables(pool, AUTH_TABLES);
    await applyMigrationFiles(pool, ['005_add_refresh_tokens_and_grant_expiry']);
    await applyActorSecuritySchema(pool);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(store as unknown as Pool);
    console.info('MAX-336 isolated schema:', schema.database, await schema.rows('SELECT VERSION() AS version, @@transaction_isolation AS isolation_level, @@autocommit AS autocommit'));
  });

  beforeEach(async () => {
    beforeExecute = () => {};
    afterExecute = async () => {};
    for (const sql of [
      'DELETE FROM permissions WHERE id = 9001', 'DELETE FROM users WHERE id = 9001', 'DELETE FROM roles WHERE id = 9001',
      "INSERT INTO users (id, username, password_hash) VALUES (9001, 'max336', 'unused')",
      "INSERT INTO roles (id, name) VALUES (9001, 'max336')",
      "INSERT INTO permissions (id, code, name, resource, action) VALUES (9001, 'max336:view', 'fixture', 'max336', 'view')",
      'INSERT INTO user_roles (user_id, role_id) VALUES (9001, 9001)',
      "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (9001, REPEAT('a', 64), NOW() + INTERVAL 1 DAY)",
    ]) await pool.query(sql);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (schema) {
      await schema.pool.end().catch(() => undefined);
      await schema.admin.query(`DROP DATABASE IF EXISTS \`${schema.database}\``);
      const [remaining] = await schema.admin.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [schema.database]);
      expect(remaining).toEqual([]);
      console.info('MAX-336 schema cleanup verified:', schema.database);
      await schema.admin.end().catch(() => undefined);
    }
  });

  it('rejects deletion of a referenced permission and preserves session state', async () => {
    await pool.query('INSERT INTO role_permissions (role_id, permission_id) VALUES (9001, 9001)');
    expect(await service.deletePermission(9001)).toEqual({ success: false, error: '权限被 1 个角色引用，无法删除' });
    expect(await state()).toEqual({ permissions: 1, refs: 1, version: 1, revoked: 0 });
  });

  it('deletes an unreferenced permission and keeps deletion idempotent', async () => {
    expect(await service.deletePermission(9001)).toEqual({ success: true });
    expect(await service.deletePermission(9001)).toEqual({ success: true });
    expect(await state()).toEqual({ permissions: 0, refs: 0, version: 1, revoked: 0 });
  });

  it('assignment winning the race cannot be silently cascaded away', async () => {
    const gate = barrier(/^INSERT IGNORE INTO role_permissions/);
    const assignment = service.assignPermissionToRole(9001, 9001);
    await gate.paused;
    let finished = false;
    const deletion = service.deletePermission(9001).finally(() => { finished = true; });
    try { await blockedOrFinished(() => finished); } finally { gate.resume(); }
    const [assigned, deleted] = await Promise.all([assignment, deletion]);
    expect(assigned.success).toBe(true);
    expect(deleted.success).toBe(false);
    expect(await state()).toEqual({ permissions: 1, refs: 1, version: 2, revoked: 1 });
  });

  it('deletion winning the race makes the later assignment explicitly fail', async () => {
    const gate = barrier(/SELECT.*FROM role_permissions WHERE permission_id/);
    const deletion = service.deletePermission(9001);
    await gate.paused;
    let finished = false;
    const assignment = service.assignPermissionToRole(9001, 9001).finally(() => { finished = true; });
    try { await blockedOrFinished(() => finished); } finally { gate.resume(); }
    const [deleted, assigned] = await Promise.all([deletion, assignment]);
    expect(deleted.success).toBe(true);
    expect(assigned.success).toBe(false);
    expect(assigned.error).toBeTruthy();
    expect(await state()).toEqual({ permissions: 0, refs: 0, version: 1, revoked: 0 });
  });

  it('rolls back deletion and releases its lock on SQL failure', async () => {
    afterExecute = async sql => { if (sql.startsWith('DELETE FROM permissions')) throw new Error('injected delete failure'); };
    expect((await service.deletePermission(9001)).success).toBe(false);
    expect(await state()).toEqual({ permissions: 1, refs: 0, version: 1, revoked: 0 });
    afterExecute = async () => {};
    expect((await service.assignPermissionToRole(9001, 9001)).success).toBe(true);
  });

  it('rolls back assignment and session changes when token revocation fails', async () => {
    beforeExecute = sql => { if (sql.startsWith('UPDATE refresh_tokens')) throw new Error('injected revocation failure'); };
    expect((await service.assignPermissionToRole(9001, 9001)).success).toBe(false);
    expect(await state()).toEqual({ permissions: 1, refs: 0, version: 1, revoked: 0 });
    expect((await service.deletePermission(9001)).success).toBe(true);
  });

  it('duplicate assignment keeps sessions unchanged after the first grant', async () => {
    expect((await service.assignPermissionToRole(9001, 9001)).success).toBe(true);
    expect((await service.assignPermissionToRole(9001, 9001)).success).toBe(true);
    expect(await state()).toEqual({ permissions: 1, refs: 1, version: 2, revoked: 1 });
    expect((await service.revokePermissionFromRole(9001, 9001)).success).toBe(true);
    expect(await state()).toEqual({ permissions: 1, refs: 0, version: 3, revoked: 1 });
  });
});
