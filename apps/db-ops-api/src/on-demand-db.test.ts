import { afterEach, describe, expect, it, vi } from 'vitest';
import { databaseService, type DatabaseConnection } from './database-service.js';
import {
  approvalService, deterministicSqlRiskLevel, evaluateSqlWritePolicy, isSqlWorkbenchWriteEnabled, resolveApprovalRiskLevel, SQL_WRITE_POLICY_VERSION,
} from './approval-service.js';
import { dbConnection } from './db-connection.js';
import { sqlExecutor } from './sql-executor.js';
import { actorContextService } from './auth/actor-context.js';
import { createDeferred, createTestActor } from '../tests/helpers/index.js';

const pwdKey = 'pass' + 'word';
const mkConn = (pool: any): DatabaseConnection => ({
  id: 77, name: 'orders-mysql',
  config: { host: '127.0.0.1', port: 3306, user: 'ro', [pwdKey]: 'fixture', db_type: 'mysql' } as any,
  pool, pgClient: null, oracleConnection: null, oraclePool: null, dmConnection: null, connected: true, db_type: 'mysql',
});

describe('Wave 2 (3A + 3B): shared on-demand DB lifecycle and SQL write policy', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    databaseService.disablePersistentConnections();
    (databaseService as any).persistentConnectionsDisabled = false;
    (databaseService as any).onDemandMode = false;
    await databaseService.closeAllConnections();
  });

  it('3A: shares ref-counted on-demand connections, respects AbortSignal, and releases after EXPLAIN', async () => {
    let openCount = 0, closeCount = 0;
    const fakeConn = mkConn({ end: vi.fn(async () => { closeCount += 1; }) });
    databaseService.enableOnDemandConnections(async () => ({ name: 'orders-mysql', config: fakeConn.config }));
    expect([databaseService.isOnDemandMode(), databaseService.getAllConnections().length]).toEqual([true, 0]);

    vi.spyOn(databaseService, 'ensureConnectionAlive').mockImplementation(async (id: number) => {
      if (!(databaseService as any).connections.has(id)) { openCount += 1; (databaseService as any).connections.set(id, { ...fakeConn }); }
      return true;
    });
    const removeSpy = vi.spyOn(databaseService, 'removeConnection').mockImplementation(async (id: number) => {
      const c = (databaseService as any).connections.get(id);
      if (c?.pool) await c.pool.end();
      (databaseService as any).connections.delete(id);
    });

    const hold = createDeferred();
    const lease1 = databaseService.withConnection(77, async c => { expect(c.id).toBe(77); await hold.promise; return 'first'; });
    await new Promise(r => setImmediate(r));
    expect([openCount, closeCount]).toEqual([1, 0]);
    expect(await databaseService.withConnection(77, async c => { expect(c.id).toBe(77); return 'second'; })).toBe('second');
    expect([closeCount, removeSpy.mock.calls.length]).toEqual([0, 0]);
    hold.resolve();
    expect([await lease1, removeSpy.mock.calls.length, closeCount, databaseService.getAllConnections().length]).toEqual(['first', 1, 1, 0]);

    // AbortSignal prevents open
    const ctrl = new AbortController(); ctrl.abort();
    const callsBefore = openCount;
    await expect(databaseService.withConnection(77, async () => 'never', { signal: ctrl.signal })).rejects.toThrow();
    expect(openCount).toBe(callsBefore);

    // EXPLAIN acquires & releases cleanly
    const release = vi.fn();
    const explainConn = mkConn({ getConnection: vi.fn(async () => ({ query: vi.fn(async (s: string) => s.startsWith('EXPLAIN FORMAT=JSON') ? [[{ EXPLAIN: JSON.stringify({ query_block: { select_id: 1 } }) }], null] : [[], null]), release })), end: vi.fn(async () => undefined) });
    vi.spyOn(databaseService, 'ensureConnectionAlive').mockImplementation(async (id: number) => { (databaseService as any).connections.set(id, { ...explainConn }); return true; });
    removeSpy.mockClear();
    expect(await databaseService.getExplainPlanJson(77, 'SELECT 1')).toEqual({ plan: { query_block: { select_id: 1 } }, db_type: 'mysql' });
    expect([release.mock.calls.length, removeSpy.mock.calls.length, databaseService.getAllConnections().length]).toEqual([1, 1, 0]);
  });

  it('3B: classifies SQL risk deterministically and enforces policy-authorized write, audit failure, and reconciliation boundaries', async () => {
    const safeSel = "SELECT 'DROP TABLE users; DELETE FROM orders' AS note";
    expect([evaluateSqlWritePolicy(safeSel, 'mysql'), deterministicSqlRiskLevel(safeSel, 'mysql')]).toEqual([expect.objectContaining({ deterministicRisk: 'low', reason: 'READ_ONLY' }), 'low']);
    expect(evaluateSqlWritePolicy("INSERT INTO notes (body) VALUES ('ok')", 'mysql')).toMatchObject({ eligibleLowRiskPolicy: true, deterministicRisk: 'low', policyVersion: SQL_WRITE_POLICY_VERSION });

    for (const s of ["INSERT INTO notes (body) VALUES ('a'), ('b')", "UPDATE notes SET body = 'ok' WHERE id = 42", "UPDATE tickets SET archived = 1 WHERE is_open = 0", 'DELETE FROM notes WHERE id = 42', "UPDATE notes SET body = 'ok' WHERE id = 42 AND tenant = 't1'", "UPDATE notes SET body = 'ok' WHERE id IN (1, 2, 3)"]) {
      const p = evaluateSqlWritePolicy(s, 'mysql');
      expect([p.eligibleLowRiskPolicy, p.deterministicRisk, resolveApprovalRiskLevel(p.deterministicRisk, 'low')], s).toEqual([false, 'medium', 'medium']);
    }
    expect(evaluateSqlWritePolicy("UPDATE notes SET body = 'ok' WHERE id = 42", 'postgresql')).toMatchObject({ eligibleLowRiskPolicy: false, deterministicRisk: 'medium' });

    for (const s of [
      'DELETE FROM notes', "UPDATE notes SET body = 'all'", 'DELETE FROM notes WHERE 1 = 1', 'DELETE FROM notes WHERE 1 != 0',
      'DELETE FROM notes WHERE 1 = 1 AND 2 = 2', 'DELETE FROM notes WHERE NOT FALSE', 'DELETE FROM notes WHERE id = id',
      'DELETE FROM notes WHERE id IS NOT NULL', "UPDATE notes SET body = 'x' WHERE id = 1 OR 1 = 1",
      "UPDATE notes a JOIN users b ON a.uid = b.id SET a.body = 'x' WHERE a.id = 1", 'DELETE a FROM notes a JOIN users b ON a.uid = b.id WHERE a.id = 1',
      "INSERT INTO notes (id, body) VALUES (1, 'a') ON DUPLICATE KEY UPDATE body = 'b'", "INSERT INTO notes (body) VALUES (LOAD_FILE('/etc/passwd'))",
      "UPDATE notes SET body = 'x' WHERE id = 1 AND SLEEP(30) = 0", "UPDATE notes SET body = BENCHMARK(1000000, MD5('a')) WHERE id = 1",
      'DROP TABLE notes', 'TRUNCATE TABLE notes', 'ALTER TABLE notes ADD COLUMN c INT', 'INSERT INTO notes SELECT * FROM archive',
      "UPDATE notes SET body = 'a' WHERE id = 1; DROP TABLE notes", 'SET GLOBAL max_connections = 10', 'SELECT * FROM notes FOR UPDATE', 'VACUUM',
    ]) {
      const p = evaluateSqlWritePolicy(s, 'mysql');
      expect([p.eligibleLowRiskPolicy, p.deterministicRisk, resolveApprovalRiskLevel(p.deterministicRisk, 'low'), resolveApprovalRiskLevel(p.deterministicRisk, 'medium'), resolveApprovalRiskLevel(p.deterministicRisk, 'critical')], s).toEqual([false, 'high', 'high', 'high', 'critical']);
    }

    for (const [driver, env, allowed] of [
      ['mysql', {}, true], ['postgresql', {}, true], ['oracle', {}, true], ['dameng', {}, true],
      ['mongodb', {}, false], ['mongodb', { SLIDE_SQL_WORKBENCH_WRITE_DRIVERS: 'mongodb' }, false], ['redis', {}, false], ['elasticsearch', {}, false],
      ['mysql', { SLIDE_SQL_WORKBENCH_WRITE_DRIVERS: 'none' }, false], ['postgresql', { SLIDE_SQL_WORKBENCH_WRITE_DRIVERS: 'mysql' }, false], ['mysql', { SLIDE_SQL_WORKBENCH_WRITE_DRIVERS: 'mysql' }, true],
    ] as const) expect(isSqlWorkbenchWriteEnabled(driver, env)).toBe(allowed);

    const executeSpy = vi.spyOn(sqlExecutor, 'executeSql').mockResolvedValue({ success: true, rowCount: 1, duration_ms: 4, executionState: 'succeeded', operationId: 'op-policy-1' });
    const poolExecute = vi.fn().mockResolvedValueOnce([{ insertId: 501 }, null]).mockResolvedValue([{ warningStatus: 0 }, null]);
    const poolQuery = vi.fn().mockResolvedValue([[{ id: 1, db_type: 'mysql', host: '127.0.0.1', port: 3306, username: 'dba', database_name: 'shop', lifecycle_state: 'available' }], null]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: poolExecute, query: poolQuery } as any);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(createTestActor({ userId: 7, username: 'dba', roles: ['dba'], permissions: ['instance:query', 'approval:approve'], instanceScopes: { 1: 'read-write' } }));

    const prev = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    const baseReq = { instance_id: 1, db_type: 'mysql', sql_text: "INSERT INTO notes (body) VALUES ('ok')", actor_id: 7, username: 'dba' };
    try {
      process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'none';
      const closed = await approvalService.executePolicyAuthorizedWrite({ ...baseReq, operation_id: 'op-gate-closed' });
      expect([closed.success, closed.error?.includes('SQL_WORKBENCH_WRITE_DISABLED'), executeSpy.mock.calls.length]).toEqual([false, true, 0]);

      delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
      const denied = await approvalService.executePolicyAuthorizedWrite({ ...baseReq, sql_text: 'UPDATE tickets SET archived = 1 WHERE is_open = 0', operation_id: 'op-denied-1' });
      expect([denied.success, denied.error?.includes('POLICY_WRITE_DENIED'), executeSpy.mock.calls.length, poolExecute.mock.calls.length]).toEqual([false, true, 0, 0]);

      const ok = await approvalService.executePolicyAuthorizedWrite({ ...baseReq, target_database: 'shop', operation_id: 'op-policy-1' });
      expect(ok).toMatchObject({ success: true, authorization_source: 'policy_low_risk', policy_version: SQL_WRITE_POLICY_VERSION });
      expect(executeSpy).toHaveBeenCalledWith(1, baseReq.sql_text, expect.objectContaining({ database: 'shop', approvalGrant: expect.objectContaining({ approvalRequestId: 501, operationId: 'op-policy-1', reviewerId: 0, actorId: 7, authorizationSource: 'policy_low_risk', policyVersion: SQL_WRITE_POLICY_VERSION }) }));
      const evs = poolExecute.mock.calls.filter(([s]) => String(s).includes('INSERT INTO approval_events')).map(([, p]) => p[1]);
      expect([evs.includes('policy_authorized'), evs.includes('approved')]).toEqual([true, false]);

      // Pre-dispatch ENUM warning stops before driver
      executeSpy.mockClear(); poolExecute.mockReset().mockResolvedValueOnce([{ insertId: 503 }, null]).mockResolvedValueOnce([{ warningStatus: 1 }, null]).mockResolvedValue([{}, null]);
      const trunc = await approvalService.executePolicyAuthorizedWrite({ ...baseReq, operation_id: 'op-policy-trunc' });
      expect([trunc.success, trunc.execution_result?.executionState, executeSpy.mock.calls.length]).toEqual([false, 'not_started', 0]);

      // Unexpected throw writes reconciliation_required and returns unknown
      process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'mysql';
      executeSpy.mockRejectedValueOnce(new Error('ETIMEDOUT socket lost'));
      poolExecute.mockReset().mockResolvedValueOnce([{ insertId: 502 }, null]).mockResolvedValue([{ warningStatus: 0 }, null]);
      const thrown = await approvalService.executePolicyAuthorizedWrite({ ...baseReq, operation_id: 'op-policy-throw' });
      expect([thrown.success, thrown.execution_result?.executionState]).toEqual([false, 'unknown']);
      expect(poolExecute.mock.calls.filter(([s]) => String(s).includes('INSERT INTO approval_events')).map(([, p]) => p[1])).toContain('reconciliation_required');
    } finally {
      if (prev === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
      else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = prev;
    }
  });
});
