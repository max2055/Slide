import Fastify from 'fastify';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { registerAgentToolApprovalRoutes } from './agent-tool-approval-routes.js';
import { AgentToolApprovalService } from './agent-tool-approval-service.js';
import { applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.APPROVAL_TEST_MYSQL_PORT);
const HMAC_ENV = ['AGENT', 'APPROVAL', 'HMAC', 'KEY'].join('_');
const HMAC_VAL = 'max351-synthetic-hmac-key-32-characters';

describe.skipIf(!port)('atomic batch reviews: real MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool;
  const service = () => new AgentToolApprovalService(() => pool as any, 'max351-test-hmac-key');
  const rows = () => schema.rows<any>('SELECT id, status, reviewer_id, review_note FROM agent_tool_approvals ORDER BY id');

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      host: process.env.APPROVAL_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.APPROVAL_TEST_MYSQL_USER ?? 'root', passwordEnv: 'APPROVAL_TEST_MYSQL_PASSWORD',
      prefix: 'approval_batch', connectionLimit: 6, schemaMode: 'none',
    });
    pool = schema.pool;
    await pool.query('CREATE TABLE users (id INT UNSIGNED PRIMARY KEY)');
    await pool.query('INSERT INTO users VALUES (7), (9)');
    await applyMigrationFiles(pool, ['054_agent_tool_approvals', '068_agent_tool_approval_scopes']);
    console.info('MAX-351 MySQL', await schema.rows('SELECT VERSION() AS version, @@transaction_isolation AS isolation_level'));
  });

  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS batch_failure');
    await schema.clearTables(['agent_tool_approvals']);
    for (const id of [41, 42, 43]) {
      await pool.execute(
        "INSERT INTO agent_tool_approvals (id, tool_name, requester_id, binding_hash, args_redacted, resource_json, policy_snapshot, expires_at) VALUES (?, 'execute_code', 7, ?, '{}', '{}', '{}', NOW() + INTERVAL 1 HOUR)",
        [id, 'a'.repeat(64)],
      );
    }
  });

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (schema) {
      await schema.pool.end().catch(() => undefined);
      await schema.admin.query(`DROP DATABASE IF EXISTS \`${schema.database}\``);
      expect((await schema.admin.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [schema.database]))[0]).toEqual([]);
      console.info('MAX-351 isolated schema cleanup verified');
      await schema.admin.end().catch(() => undefined);
    }
  });

  async function withBatchApp(run: (post: (action: 'approve' | 'reject') => Promise<Response>) => Promise<void>) {
    const app = Fastify();
    await registerAgentToolApprovalRoutes(app, async req => {
      (req as any).user = { userId: 9, roles: ['admin'], permissions: ['approval:approve'] };
    });
    try {
      const addr = await app.listen({ host: '127.0.0.1', port: 0 });
      await run(action => fetch(`${addr}/api/agent/approvals/batch-review`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolName: 'execute_code', action }),
      }));
    } finally { await app.close(); }
  }

  it.each([41, 42, 43])('rolls back every row on a real trigger failure at ID %i and permits an explicit retry', async id => {
    await pool.query(`CREATE TRIGGER batch_failure BEFORE UPDATE ON agent_tool_approvals FOR EACH ROW BEGIN IF OLD.id = ${id} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'batch failure'; END IF; END`);
    await expect(service().reviewPendingByTool('execute_code', 9, 'approve')).rejects.toThrow('batch failure');
    expect((await rows()).map(r => [r.status, r.reviewer_id, r.review_note])).toEqual(Array.from({ length: 3 }, () => ['pending', null, null]));
    await pool.query('DROP TRIGGER batch_failure');
    expect(await service().reviewPendingByTool('execute_code', 9, 'reject', 'retry')).toEqual(['41', '42', '43']);
    expect((await rows()).every(r => r.status === 'rejected' && r.review_note === 'retry')).toBe(true);
  });

  it('observes a concurrent committed status change while waiting for the row lock', async () => {
    const other = await pool.getConnection();
    await other.beginTransaction();
    await other.query("UPDATE agent_tool_approvals SET status = 'rejected' WHERE id = 42");
    let selected!: () => void;
    const selecting = new Promise<void>(r => { selected = r; });
    const wrapped = {
      execute: pool.execute.bind(pool),
      getConnection: async () => {
        const c = await pool.getConnection();
        return {
          release: () => c.release(), destroy: () => c.destroy(), beginTransaction: () => c.beginTransaction(),
          rollback: () => c.rollback(), commit: () => c.commit(),
          execute: async (sql: string, values?: unknown[]) => { const p = c.execute(sql, values as any[]); if (sql.includes('FOR UPDATE')) selected(); return p; },
        };
      },
    };
    const batch = new AgentToolApprovalService(() => wrapped, 'max351-test-hmac-key').reviewPendingByTool('execute_code', 9, 'approve');
    try {
      await selecting;
      await other.commit();
      expect(await batch).toEqual(['41', '43']);
      expect((await rows()).map(r => r.status)).toEqual(['approved', 'rejected', 'approved']);
    } finally { await other.rollback(); other.release(); }
  });

  it('serializes competing batches so each ID is reviewed once', async () => {
    const results = await Promise.all([service().reviewPendingByTool('execute_code', 9, 'approve'), service().reviewPendingByTool('execute_code', 9, 'reject')]);
    expect(results.flat().sort()).toEqual(['41', '42', '43']);
    expect(new Set((await rows()).map(r => r.status)).size).toBe(1);
  });

  it('returns a sanitized HTTP failure with no completed reviews, then succeeds on explicit retry', async () => {
    vi.stubEnv(HMAC_ENV, HMAC_VAL);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    await pool.query("CREATE TRIGGER batch_failure BEFORE UPDATE ON agent_tool_approvals FOR EACH ROW BEGIN IF OLD.id = 42 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'internal synthetic detail'; END IF; END");
    await withBatchApp(async post => {
      const failed = await post('reject');
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ reasonCode: 'AGENT_APPROVAL_BATCH_REVIEW_FAILED' });
      expect((await rows()).map(r => r.status)).toEqual(['pending', 'pending', 'pending']);
      await pool.query('DROP TRIGGER batch_failure');
      const ok = await post('reject');
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ approvalIds: ['41', '42', '43'], count: 3, success: true });
      expect((await rows()).map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    });
  });

  it('keeps the existing batch limit and excludes expired and action-plan records', async () => {
    await pool.query('UPDATE agent_tool_approvals SET expires_at = NOW() - INTERVAL 1 SECOND WHERE id = 41');
    await pool.query("UPDATE agent_tool_approvals SET tool_name = 'operations_action_plan' WHERE id = 42");
    for (let id = 100; id < 201; id++) {
      await pool.query("INSERT INTO agent_tool_approvals (id, tool_name, requester_id, binding_hash, args_redacted, resource_json, policy_snapshot, expires_at) VALUES (?, 'execute_code', 7, ?, '{}', '{}', '{}', NOW() + INTERVAL 1 HOUR)", [id, 'b'.repeat(64)]);
    }
    expect(await service().reviewPendingByTool('operations_action_plan', 9, 'approve')).toEqual([]);
    const ids = await service().reviewPendingByTool('execute_code', 9, 'approve');
    expect(ids).toHaveLength(100);
    expect(ids.slice(0, 2)).toEqual(['43', '100']);
    expect((await rows()).filter(r => r.status === 'pending').map(r => r.id)).toEqual([41, 42, 199, 200]);
  });

  it('reports a lost COMMIT acknowledgement over real HTTP and reconciles committed rows', async () => {
    vi.stubEnv(HMAC_ENV, HMAC_VAL);
    let commits = 0;
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({
      execute: pool.execute.bind(pool),
      getConnection: async () => {
        const c: PoolConnection = await pool.getConnection();
        return {
          release: () => c.release(), destroy: () => c.destroy(), beginTransaction: () => c.beginTransaction(), rollback: () => c.rollback(),
          commit: async () => { await c.commit(); commits++; throw new Error('synthetic lost acknowledgement'); },
          execute: (sql: string, values?: unknown[]) => c.execute(sql, values as any[]),
        };
      },
    } as any);
    await withBatchApp(async post => {
      const res = await post('approve');
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ reasonCode: 'AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN' });
      expect(commits).toBe(1);
      expect((await rows()).map(r => r.status)).toEqual(['approved', 'approved', 'approved']);
      expect(await service().reviewPendingByTool('execute_code', 9, 'approve')).toEqual([]);
    });
  });
});
