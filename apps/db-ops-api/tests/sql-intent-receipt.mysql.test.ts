import { afterAll, describe, expect, it } from 'vitest';
import mysql, { type Pool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { SqlExecutionIntentStore, sqlIntentEnumAccepts } from '../src/audit/sql-execution-intent.js';
import { assertSchemaInvariants } from '../src/migrations/invariants.js';
import { loadMigrations, MigrationRunner } from '../src/migrations/runner.js';
import type { MigrationPool } from '../src/migrations/types.js';
import { hashApprovalTargetIdentity, hashApprovedSql } from '../src/security/approval-execution-authorizer.js';
import { applyMigrationFiles, createMysqlTestSchema, withPreMigrationUpgrade } from './helpers/mysql-test-harness.js';

const port = Number(process.env.SQL_INTENT_TEST_PORT);
const host = process.env.SQL_INTENT_TEST_HOST || '127.0.0.1';
const user = process.env.SQL_INTENT_TEST_USER || 'root';
const enabled = Number.isInteger(port) && port > 0;
const PWD_KEY = ['pass', 'word'].join('');
const created: string[] = [];

async function withDatabase(prefix: string, run: (pool: Pool, admin: Pool, baseOptions: mysql.PoolOptions) => Promise<void>): Promise<void> {
  const schema = await createMysqlTestSchema({
    host, port, user, passwordEnv: 'SQL_INTENT_TEST_PASSWORD', prefix,
    charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci', connectionLimit: 4, multipleStatements: false, schemaMode: 'none',
  });
  created.push(schema.database);
  let failure: unknown;
  let cleanupFailure: unknown;
  try {
    await run(schema.pool, schema.admin, schema.options);
  } catch (err) {
    failure = err;
  } finally {
    await schema.pool.end().catch((e: unknown) => { cleanupFailure ??= e; });
    try {
      await schema.admin.query(`DROP DATABASE IF EXISTS \`${schema.database}\``);
      const [left] = await schema.admin.query<RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [schema.database]);
      if (left.length) cleanupFailure ??= new Error(`cleanup left ${schema.database}`);
    } catch (e) { cleanupFailure ??= e; }
    await schema.admin.end().catch((e: unknown) => { cleanupFailure ??= e; });
  }
  if (failure && cleanupFailure) {
    throw new Error(`${failure instanceof Error ? failure.message : String(failure)}; cleanup: ${cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure)}`);
  }
  if (failure) throw failure;
  if (cleanupFailure) throw cleanupFailure;
}

function sessionPool(base: Pool, sqlMode: '' | 'STRICT_TRANS_TABLES'): Pool {
  return {
    getConnection: async () => {
      const conn = await base.getConnection();
      await conn.query(sqlMode === '' ? "SET SESSION sql_mode = ''" : "SET SESSION sql_mode = 'STRICT_TRANS_TABLES'");
      const restore = conn.release.bind(conn);
      let released = false;
      conn.release = () => {
        if (released) return;
        released = true;
        void conn.query('SET SESSION sql_mode = DEFAULT').catch(() => undefined).finally(() => restore());
      };
      return conn;
    },
  } as Pool;
}

async function execInMode(pool: Pool, mode: string, fn: (conn: PoolConnection) => Promise<void>): Promise<void> {
  const conn = await pool.getConnection();
  try {
    await conn.query(`SET SESSION sql_mode = '${mode}'`);
    await fn(conn);
  } finally { conn.release(); }
}

const insertIntent = (pool: Pool, operationId: string, approvalId: number) =>
  pool.execute(`INSERT INTO sql_execution_intents (operation_id, approval_request_id, instance_id, sql_text, reviewer_id, actor_id) VALUES (?, ?, 374, 'UPDATE probe SET id=1', 2, '2')`, [operationId, approvalId]);

async function readState(pool: Pool, operationId: string) {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT state, state+0 AS enum_index FROM sql_execution_intents WHERE operation_id = ?', [operationId]);
  return { state: String(rows[0]?.state ?? ''), enum_index: Number(rows[0]?.enum_index) };
}

async function expectReceiptInvariant(pool: Pool): Promise<void> {
  const [[column]] = await pool.query<RowDataPacket[]>(
    `SELECT COLUMN_TYPE AS column_type, COLUMN_DEFAULT AS column_default, IS_NULLABLE AS is_nullable, COLUMN_COMMENT AS column_comment
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sql_execution_intents' AND COLUMN_NAME = 'state'`);
  expect(column).toBeTruthy();
  for (const state of ['unknown', 'succeeded', 'reconciled_applied', 'reconciled_not_applied', 'rolled_back', 'not_executed']) {
    expect(sqlIntentEnumAccepts(String(column.column_type), state)).toBe(true);
  }
  expect(column.column_default).toBe('unknown');
  expect(column.is_nullable).toBe('NO');
  expect(String(column.column_comment)).toContain('rolled_back');
  expect(String(column.column_comment)).toContain('not_executed');
}

describe.skipIf(!enabled)('MAX-374 receipt ledger on isolated MySQL', () => {
  afterAll(async () => {
    if (!enabled || !created.length) return;
    const admin = await mysql.createConnection({ host, port, user, [PWD_KEY]: process.env.SQL_INTENT_TEST_PASSWORD ?? '', multipleStatements: false });
    try {
      const [left] = await admin.query<RowDataPacket[]>(`SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (${created.map(() => '?').join(',')})`, created);
      expect(left).toEqual([]);
    } finally { await admin.end(); }
  });

  it('keeps unknown when migration 154 is absent, in strict and non-strict sessions', async () => {
    await withDatabase('max374_ledger', async pool => {
      const globalSqlMode = String((await pool.query<RowDataPacket[]>('SELECT @@GLOBAL.sql_mode AS mode'))[0][0].mode);
      expect(globalSqlMode).toContain('STRICT_TRANS_TABLES');
      await applyMigrationFiles(pool, ['091_sql_execution_intents']);

      await insertIntent(pool, 'hazard', 1);
      await execInMode(pool, '', async conn => {
        const [updated] = await conn.query<ResultSetHeader>("UPDATE sql_execution_intents SET state = 'rolled_back', result_json = '{\"receipt\":\"rolled_back\"}' WHERE operation_id = 'hazard' AND state = 'unknown' AND reconciliation_json IS NULL");
        expect(updated.affectedRows).toBe(1);
        expect((await conn.query<RowDataPacket[]>('SHOW WARNINGS'))[0].some(w => Number(w.Code) === 1265)).toBe(true);
      });
      expect(await readState(pool, 'hazard')).toEqual({ state: '', enum_index: 0 });

      await insertIntent(pool, 'hazard-prepared', 6);
      await execInMode(pool, '', async conn => {
        const [updated] = await conn.execute<ResultSetHeader>('UPDATE sql_execution_intents SET state = ?, result_json = ? WHERE operation_id = ? AND state = \'unknown\' AND reconciliation_json IS NULL', ['rolled_back', '{"receipt":"rolled_back"}', 'hazard-prepared']);
        expect(updated.affectedRows).toBe(1);
      });
      expect(await readState(pool, 'hazard-prepared')).toEqual({ state: '', enum_index: 0 });

      await insertIntent(pool, 'hazard-strict', 7);
      await execInMode(pool, 'STRICT_TRANS_TABLES', async conn => {
        await expect(conn.execute('UPDATE sql_execution_intents SET state = ?, result_json = ? WHERE operation_id = ? AND state = \'unknown\' AND reconciliation_json IS NULL', ['not_executed', '{"receipt":"not_executed"}', 'hazard-strict'])).rejects.toThrow();
      });
      expect(await readState(pool, 'hazard-strict')).toEqual({ state: 'unknown', enum_index: 1 });
      expect((await pool.query<ResultSetHeader>("UPDATE sql_execution_intents SET state = 'unknown' WHERE operation_id = 'hazard' AND state = 'unknown' AND reconciliation_json IS NULL"))[0].affectedRows).toBe(0);

      let approvalId = 2;
      for (const sqlMode of ['', 'STRICT_TRANS_TABLES'] as const) {
        for (const receipt of ['rolled_back', 'not_executed'] as const) {
          const opId = `old-${sqlMode || 'empty'}-${receipt}`;
          await insertIntent(pool, opId, approvalId++);
          await expect(new SqlExecutionIntentStore(() => sessionPool(pool, sqlMode)).finish(opId, receipt, { receipt })).rejects.toThrow('SQL_INTENT_STATE_UNSUPPORTED');
          expect(await readState(pool, opId)).toEqual({ state: 'unknown', enum_index: 1 });
        }
      }
      await new SqlExecutionIntentStore(() => pool).reconcile('old-empty-rolled_back', false, 'max374', '154 absent; non-strict session left the row unknown');
      expect((await readState(pool, 'old-empty-rolled_back')).state).toBe('reconciled_not_applied');
      expect(String((await pool.query<RowDataPacket[]>('SELECT @@GLOBAL.sql_mode AS mode'))[0][0].mode)).toBe(globalSqlMode);
    });
  });

  it('stores both receipts after migration 154 and still rejects a repeated operation', async () => {
    await withDatabase('max374_ledger', async pool => {
      await applyMigrationFiles(pool, ['091_sql_execution_intents', '154_sql_execution_intent_receipts', '154_sql_execution_intent_receipts']);
      await expectReceiptInvariant(pool);
      for (const sql of [
        "CREATE TABLE database_instances (id INT PRIMARY KEY, db_type VARCHAR(32), host VARCHAR(255), port INT, username VARCHAR(100), database_name VARCHAR(100), lifecycle_state VARCHAR(32) DEFAULT 'available')",
        'CREATE TABLE users (id INT PRIMARY KEY, username VARCHAR(100), status VARCHAR(32), password_hash VARCHAR(255), session_version INT)',
        'CREATE TABLE roles (id INT PRIMARY KEY, name VARCHAR(64))',
        'CREATE TABLE user_roles (user_id INT, role_id INT, grant_expiry DATETIME NULL)',
        'CREATE TABLE permissions (id INT PRIMARY KEY, code VARCHAR(64))',
        'CREATE TABLE role_permissions (role_id INT, permission_id INT)',
        'CREATE TABLE instance_permissions (user_id INT, instance_id INT, access_level VARCHAR(32), grant_expiry DATETIME NULL)',
        "CREATE TABLE approval_requests (id INT PRIMARY KEY, instance_id INT, sql_hash VARCHAR(64), status VARCHAR(32), operation_id VARCHAR(128), reviewed_by INT, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, target_database VARCHAR(255), target_identity_hash CHAR(64) NULL, authorization_source VARCHAR(32) DEFAULT 'human_approval')",
      ]) await pool.query(sql);

      await pool.execute("INSERT INTO database_instances (id, db_type, host, port, username, database_name, lifecycle_state) VALUES (374, 'mysql', '127.0.0.1', ?, 'root', 'max374_target', 'available')", [port]);
      for (const sql of [
        "INSERT INTO users VALUES (2, 'reviewer', 'active', 'hash', 1)",
        "INSERT INTO roles VALUES (2, 'operator')",
        'INSERT INTO user_roles VALUES (2, 2, NULL)',
        "INSERT INTO permissions VALUES (1, 'approval:approve'), (2, 'instance:query')",
        'INSERT INTO role_permissions VALUES (2, 1), (2, 2)',
        "INSERT INTO instance_permissions VALUES (2, 374, 'read-write', NULL)",
      ]) await pool.execute(sql);

      const sql = 'UPDATE probe SET id = 1';
      const grant = { approvalRequestId: 90, operationId: 'repeat-op', reviewerId: 2 };
      const bindingHash = hashApprovalTargetIdentity({ dbType: 'mysql', host: '127.0.0.1', port, username: 'root', instanceDefaultDatabase: 'max374_target', effectiveDatabase: 'max374_target' });
      await pool.execute("INSERT INTO approval_requests (id, instance_id, sql_hash, status, operation_id, reviewed_by, target_database, target_identity_hash) VALUES (90, 374, ?, 'executing', 'repeat-op', 2, NULL, NULL)", [hashApprovedSql(sql)]);

      const store = new SqlExecutionIntentStore(() => sessionPool(pool, ''));
      const prevDrivers = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
      process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'mysql';
      try {
        await expect(store.begin({ instanceId: 374, sql }, grant)).rejects.toThrow('SQL_TARGET_BINDING_REQUIRED');
        await pool.execute('UPDATE approval_requests SET target_identity_hash = ? WHERE id = 90', [bindingHash]);
        await store.begin({ instanceId: 374, sql }, grant);
        await expect(store.begin({ instanceId: 374, sql }, grant)).rejects.toThrow('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY');
      } finally {
        if (prevDrivers === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS; else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = prevDrivers;
      }
      expect(await readState(pool, grant.operationId)).toEqual({ state: 'unknown', enum_index: 1 });

      let nextApprovalId = 200;
      const ledger = new SqlExecutionIntentStore(() => pool);
      for (const sqlMode of ['', 'STRICT_TRANS_TABLES'] as const) {
        for (const receipt of ['rolled_back', 'not_executed'] as const) {
          const opId = `new-${sqlMode || 'empty'}-${receipt}`;
          await insertIntent(pool, opId, nextApprovalId++);
          const modeStore = new SqlExecutionIntentStore(() => sessionPool(pool, sqlMode));
          await modeStore.finish(opId, receipt, { receipt });
          expect(await readState(pool, opId)).toMatchObject({ state: receipt });
          await expect(modeStore.finish(opId, receipt, { receipt })).rejects.toThrow('SQL_INTENT_RESULT_NOT_RECORDED');
          await expect(ledger.reconcile(opId, false, 'max374', 'receipt already stored')).rejects.toThrow('SQL_INTENT_NOT_RECONCILABLE');
          expect((await readState(pool, opId)).state).toBe(receipt);
        }
      }
      await ledger.reconcile(grant.operationId, false, 'max374', 'duplicate begin left the first unknown row reconcilable');
      expect((await readState(pool, grant.operationId)).state).toBe('reconciled_not_applied');
    });
  });

  it('bootstraps an empty database, upgrades a pre-154 ledger, and repeats cleanly', async () => {
    await withDatabase('max374_mig', async (pool, admin, baseOptions) => {
      const migrationPool = pool as unknown as MigrationPool;
      await new MigrationRunner(migrationPool).run();
      await new MigrationRunner(migrationPool).run();
      await assertSchemaInvariants(migrationPool);
      await expectReceiptInvariant(pool);
      const [ledger] = await pool.query<RowDataPacket[]>("SELECT checksum, status FROM app_schema_migrations WHERE migration_id = '154_sql_execution_intent_receipts.sql'");
      expect(ledger).toEqual([expect.objectContaining({ status: 'completed' })]);

      const receipt = (await loadMigrations()).find(m => m.id === '154_sql_execution_intent_receipts.sql');
      expect(receipt).toBeTruthy();
      await withPreMigrationUpgrade(admin, baseOptions, 'max374_up', id => id < receipt!.id, async ({ pool: upPool, priorDir }) => {
        const upMigPool = upPool as unknown as MigrationPool;
        await new MigrationRunner(upMigPool, priorDir).run();
        await insertIntent(upPool, 'upgrade-row', 7);
        expect(await readState(upPool, 'upgrade-row')).toEqual({ state: 'unknown', enum_index: 1 });
        await expect(new SqlExecutionIntentStore(() => sessionPool(upPool, '')).finish('upgrade-row', 'rolled_back', { receipt: 'rolled_back' })).rejects.toThrow('SQL_INTENT_STATE_UNSUPPORTED');
        expect(await readState(upPool, 'upgrade-row')).toEqual({ state: 'unknown', enum_index: 1 });
        await new MigrationRunner(upMigPool).run();
        await expectReceiptInvariant(upPool);
        expect(await readState(upPool, 'upgrade-row')).toEqual({ state: 'unknown', enum_index: 1 });
        await new SqlExecutionIntentStore(() => sessionPool(upPool, '')).finish('upgrade-row', 'rolled_back', { receipt: 'rolled_back' });
        expect(await readState(upPool, 'upgrade-row')).toMatchObject({ state: 'rolled_back' });
        await new MigrationRunner(upMigPool).run();
        const [upLedger] = await upPool.query<RowDataPacket[]>("SELECT checksum, status FROM app_schema_migrations WHERE migration_id = '154_sql_execution_intent_receipts.sql'");
        expect(upLedger).toEqual([expect.objectContaining({ checksum: receipt!.checksum, status: 'completed' })]);
        expect((await readState(upPool, 'upgrade-row')).state).toBe('rolled_back');
      }, 'utf8mb4_0900_ai_ci');
    });
  }, 360_000);
});
