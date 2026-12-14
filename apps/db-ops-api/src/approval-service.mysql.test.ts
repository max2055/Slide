import { readFile, readdir, mkdtemp, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { executeSql } = vi.hoisted(() => ({ executeSql: vi.fn() }));
vi.mock('./sql-executor', () => ({ sqlExecutor: { executeSql } }));
vi.mock('./llm-service', () => ({ llmService: {} }));
import { dbConnection } from './db-connection.js';
import { approvalService } from './approval-service.js';
import { MigrationRunner } from './migrations/runner.js';
import { assertSchemaInvariants } from './migrations/invariants.js';
import { hashApprovalTargetIdentity } from './security/approval-execution-authorizer.js';

// Real approval storage and target writes; the executor boundary is injected to
// simulate a lost driver response. This is not a full application/driver E2E.
const port = Number(process.env.APPROVAL_TEST_MYSQL_PORT);
describe.skipIf(!port)('SQL approval settlement: isolated MySQL', () => {
  let pool: Pool;
  let requestId: number;
  let created = false;
  let previousWriteDrivers: string | undefined;
  const database = `sql_approval_test_${randomUUID().replaceAll('-', '')}`;
  const targetDb = 'test_db';
  const targetIdentityHash = hashApprovalTargetIdentity({
    dbType: 'mysql',
    host: '127.0.0.1',
    port: 3306,
    username: 'fixture',
    instanceDefaultDatabase: targetDb,
    effectiveDatabase: targetDb,
  });
  const seedApprovalActorsAndInstance = async () => {
    await pool.query(
      "INSERT IGNORE INTO users (id, username, password_hash, status, session_version) VALUES (3, 'approval-test-admin', 'not-a-login-hash', 'active', 1)",
    );
    await pool.query(
      "INSERT IGNORE INTO user_roles (user_id, role_id) SELECT 3, id FROM roles WHERE name = 'admin' LIMIT 1",
    );
    await pool.query(
      "INSERT IGNORE INTO database_instances (id, name, environment, db_type, host, port, username, password_encrypted, database_name, status, lifecycle_state) VALUES (7, 'approval-settlement-fixture', 'testing', 'mysql', '127.0.0.1', 3306, 'fixture', 'unused', ?, 'active', 'available')",
      [targetDb],
    );
  };
  const options = {
    host: process.env.APPROVAL_TEST_MYSQL_HOST ?? '127.0.0.1', port,
    user: process.env.APPROVAL_TEST_MYSQL_USER ?? 'root', password: process.env.APPROVAL_TEST_MYSQL_PASSWORD,
    connectionLimit: 5, multipleStatements: true,
  };
  beforeAll(async () => {
    previousWriteDrivers = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'mysql';
    pool = mysql.createPool(options);
    await pool.query(`CREATE DATABASE ${database}`);
    created = true;
    await pool.end();
    pool = mysql.createPool({ ...options, database });
    await new MigrationRunner(pool).run();
    await new MigrationRunner(pool).run();
    await seedApprovalActorsAndInstance();
    await pool.query('CREATE TABLE target_counter (n INT NOT NULL)');
    await pool.query('INSERT INTO target_counter VALUES (0)');
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
  }, 120_000);
  afterAll(async () => {
    if (previousWriteDrivers === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = previousWriteDrivers;
    vi.restoreAllMocks();
    if (created) await pool.query(`DROP DATABASE ${database}`);
    await pool?.end();
  });
  beforeEach(async () => {
    executeSql.mockReset();
    await seedApprovalActorsAndInstance();
    await pool.query('DELETE FROM approval_events');
    await pool.query('DELETE FROM approval_requests');
    await pool.query('UPDATE target_counter SET n=0');
    const [result] = await pool.execute<any>(
      "INSERT INTO approval_requests (instance_id, sql_text, sql_hash, target_database, target_identity_hash) VALUES (7, 'UPDATE target_counter SET n=n+1', 'test-hash', ?, ?)",
      [targetDb, targetIdentityHash],
    );
    requestId = result.insertId;
    executeSql.mockImplementation(async () => {
      await pool.query('UPDATE target_counter SET n=n+1');
      return { success: true, executionState: 'succeeded' };
    });
  });
  const review = (hooks = {}) => approvalService.reviewRequest(requestId, { action: 'approve', reviewed_by: 3 }, hooks);
  const state = async () => {
    const [rows] = await pool.query<any[]>('SELECT status, execution_result FROM approval_requests WHERE id=?', [requestId]);
    const [target] = await pool.query<any[]>('SELECT n FROM target_counter');
    return { ...rows[0], writes: target[0].n };
  };

  it('upgrades the complete pre-151 schema, preserves comments and supports replay', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'max334-migrations-'));
    try {
      const source = new URL('../sql/migrations/', import.meta.url);
      for (const name of await readdir(source)) {
        if (name.endsWith('.sql') && name < '151_') await copyFile(new URL(name, source), join(directory, name));
      }
      // Rebuild this disposable database at the previously released schema.
      await pool.query('SET FOREIGN_KEY_CHECKS=0');
      const [tables] = await pool.query<any[]>('SHOW TABLES');
      for (const table of tables) await pool.query('DROP TABLE `' + Object.values(table)[0] + '`');
      await pool.query('SET FOREIGN_KEY_CHECKS=1');
      await new MigrationRunner(pool, directory).run();
      await new MigrationRunner(pool).run();
      const migration = await readFile(new URL('../sql/migrations/151_approval_reconciliation_event.sql', import.meta.url), 'utf8');
      await pool.query(migration);
      await assertSchemaInvariants(pool);
      await pool.query("INSERT INTO approval_events (request_id,event_type) VALUES (1,'reconciliation_required')");
      const [columns] = await pool.query<any[]>("SHOW FULL COLUMNS FROM approval_events LIKE 'event_type'");
      expect(columns[0]).toMatchObject({ Comment: '事件类型', Collation: 'utf8mb4_unicode_ci', Null: 'NO' });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await seedApprovalActorsAndInstance();
      await pool.query('CREATE TABLE IF NOT EXISTS target_counter (n INT NOT NULL)');
      await pool.query('INSERT INTO target_counter VALUES (0)');
    }
  }, 120_000);

  it.each(['onClaimed', 'onExecutionStarted'])('terminates %s failure without target writes', async hook => {
    expect((await review({ [hook]: async () => { throw new Error('hook failed'); } })).success).toBe(false);
    expect(await state()).toMatchObject({ status: 'execution_failed', writes: 0, execution_result: { executionState: 'not_started' } });
    expect(executeSql).not.toHaveBeenCalled();
  });

  it('terminates a confirmed pre-send driver rejection without target writes', async () => {
    executeSql.mockResolvedValue({ success: false, executionState: 'not_started', retryable: false });
    await review();
    expect(await state()).toMatchObject({ status: 'execution_failed', writes: 0 });
  });

  it('retains a real committed mutation after response loss and forbids replay', async () => {
    executeSql.mockImplementation(async () => {
      await pool.query('UPDATE target_counter SET n=n+1');
      throw new Error('lost response after commit');
    });
    await review();
    await review();
    expect(await state()).toMatchObject({ status: 'executing', writes: 1, execution_result: { executionState: 'unknown', retryable: false } });
    expect((await approvalService.getApprovalEvents(requestId)).map(e => e.event_type)).toContain('reconciliation_required');
    expect((await approvalService.getProcessedRequests(50, [7])).map(r => r.id)).toContain(requestId);
    expect(await approvalService.getProcessedRequests(50, [8])).toEqual([]);
    expect(await approvalService.getProcessedRequests(50, [])).toEqual([]);
  });

  it('executes exactly once under simultaneous real SQL compare-and-swap claims', async () => {
    const results = await Promise.all([review(), review()]);
    expect(results.filter(r => r.success)).toHaveLength(1);
    expect(await state()).toMatchObject({ status: 'executed', writes: 1 });
    expect(executeSql).toHaveBeenCalledTimes(1);
  });

  it('preserves executing and diagnostic event when terminal persistence fails', async () => {
    await pool.query("CREATE TRIGGER reject_outcome BEFORE UPDATE ON approval_requests FOR EACH ROW BEGIN IF NEW.status IN ('executed','execution_failed') THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='outcome write rejected'; END IF; END");
    try {
      const outcome = await review();
      expect(outcome).toMatchObject({
        success: true,
        auditStatus: 'failed',
        execution_result: {
          executionState: 'succeeded',
          auditStatus: 'failed',
          reconciliationRequired: true,
          stage: 'outcome_persistence',
          observedResult: { success: true },
        },
      });
      expect(await state()).toMatchObject({
        status: 'executing',
        writes: 1,
        execution_result: { executionState: 'succeeded', auditStatus: 'failed', reconciliationRequired: true },
      });
      expect((await approvalService.getApprovalEvents(requestId)).map(e => e.event_type)).toContain('reconciliation_required');
      await review();
      expect(executeSql).toHaveBeenCalledTimes(1);
    } finally {
      await pool.query('DROP TRIGGER reject_outcome');
    }
  });
});
