import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureConnectionAlive: vi.fn(), getConnection: vi.fn(), auditSql: vi.fn(), recordSecurityEvent: vi.fn(),
  authorizeApproval: vi.fn(), beginIntent: vi.fn(), finishIntent: vi.fn(),
}));
vi.mock('./database-service', () => ({ databaseService: { ensureConnectionAlive: mocks.ensureConnectionAlive, getConnection: mocks.getConnection } }));
vi.mock('./audit/audit-log', () => ({ auditLogManager: { logSqlExecution: mocks.auditSql } }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: vi.fn(() => ({})) } }));
vi.mock('./security/approval-execution-authorizer', () => ({ authorizeApprovedSqlExecution: mocks.authorizeApproval }));
vi.mock('./security/security-event-service', () => ({ securityEventService: { record: mocks.recordSecurityEvent } }));
vi.mock('./audit/sql-execution-intent.js', () => ({ sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent } }));

import { sqlExecutor } from './sql-executor.js';

describe('SqlExecutor security controls and durable mutation boundary', () => {
  const grant = { approvalRequestId: 1, reviewerId: 2, operationId: 'operation-1' };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureConnectionAlive.mockResolvedValue(true); mocks.authorizeApproval.mockResolvedValue(false);
    mocks.recordSecurityEvent.mockResolvedValue(undefined); mocks.beginIntent.mockResolvedValue(undefined);
    mocks.finishIntent.mockResolvedValue(undefined); mocks.auditSql.mockResolvedValue(undefined);
  });

  it('enforces PG/MySQL read-only limits, catalog isolation, dialect checks, timeout clamping, and unsafe-SQL rejection', async () => {
    const rows = Array.from({ length: 1001 }, (_, id) => ({ id }));
    const pgQ = vi.fn(async (s: string) => /^SELECT \* FROM \(/.test(s) ? { rows, fields: [{ name: 'id' }] } : { rows: [], fields: [] });
    mocks.getConnection.mockReturnValue({ id: 7, name: 'pg', db_type: 'postgresql', pgClient: { query: pgQ } });
    const rPg = await sqlExecutor.executeSql(7, 'SELECT id FROM users');
    expect([pgQ.mock.calls.map(([s]) => s), rPg.rows?.length]).toEqual([['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 15000', 'SELECT * FROM (SELECT id FROM users) AS slide_read_limit LIMIT 1001', 'COMMIT'], 1000]);
    expect(rPg).toMatchObject({ success: true, rowCount: 1000, truncated: true });

    const myConn = { query: vi.fn(async (s: string) => s === 'SELECT id FROM users' ? [rows, [{ name: 'id' }]] : [[], []]), release: vi.fn() };
    const myPool = { getConnection: vi.fn(async () => myConn), query: vi.fn() };
    mocks.getConnection.mockReturnValue({ id: 8, name: 'mysql', db_type: 'mysql', pool: myPool });
    const rMy = await sqlExecutor.executeSql(8, 'SELECT id FROM users');
    expect([myPool.getConnection.mock.calls.length, myConn.release.mock.calls.length, myConn.query.mock.calls.map(([s]) => s)]).toEqual([1, 1, ['SET SESSION max_execution_time = 15000', 'SET SESSION sql_select_limit = 1001', 'START TRANSACTION READ ONLY', 'SELECT id FROM users', 'COMMIT', 'SET SESSION max_execution_time = 0', 'SET SESSION sql_select_limit = DEFAULT']]);
    expect(rMy).toMatchObject({ success: true, rowCount: 1000, truncated: true });

    for (const { database, restore } of [{ database: undefined, restore: undefined }, { database: 'saved_catalog', restore: 'USE `saved_catalog`' }]) {
      const c = { query: vi.fn(async (s: string) => s === 'SELECT id FROM marker' ? [[{ id: 1 }], []] : [[], []]), release: vi.fn(), destroy: vi.fn() };
      mocks.getConnection.mockReturnValue({ id: 8, name: 'mysql', db_type: 'mysql', pool: { getConnection: vi.fn(async () => c) }, config: { database } });
      expect(await sqlExecutor.executeSql(8, 'SELECT id FROM marker', { database: 'selected_catalog' })).toMatchObject({ success: true, rows: [{ id: 1 }] });
      const cmds = c.query.mock.calls.map(([s]) => s);
      expect(cmds).toContain('USE `selected_catalog`');
      expect(restore ? [cmds.at(-1), c.release.mock.calls.length, c.destroy.mock.calls.length] : [c.destroy.mock.calls.length, c.release.mock.calls.length]).toEqual(restore ? [restore, 1, 0] : [1, 0]);
    }

    const qDial = vi.fn();
    mocks.getConnection.mockReturnValueOnce({ id: 8, name: 'before', db_type: 'mysql' }).mockReturnValueOnce({ id: 8, name: 'after', db_type: 'postgresql', pgClient: { query: qDial } });
    expect([await sqlExecutor.executeSql(8, 'SELECT 1', { database: 'selected_catalog', requiredDbType: 'mysql' }), qDial.mock.calls.length]).toEqual([{ success: false, error: 'SQL_TARGET_DB_TYPE_CHANGED' }, 0]);

    const qClamp = vi.fn(async () => ({ rows: [{ value: 1 }], fields: [{ name: 'value' }] }));
    mocks.getConnection.mockReturnValue({ id: 9, name: 'pg', db_type: 'postgresql', pgClient: { query: qClamp } });
    await sqlExecutor.executeSql(9, 'SELECT 1 AS value', { timeoutMs: 999_999 });
    expect(qClamp).toHaveBeenCalledWith('SET LOCAL statement_timeout = 30000');

    mocks.authorizeApproval.mockResolvedValue(true);
    const qUnsafe = vi.fn();
    mocks.getConnection.mockReturnValue({ id: 10, name: 'pg', db_type: 'postgresql', pgClient: { query: qUnsafe } });
    for (const [sql, reason] of [['SELECT 1; DELETE FROM users', 'MULTI_STATEMENT'], ['SET search_path TO public', 'session'], ['BEGIN', 'transaction'], ['CALL dangerous_procedure()', 'procedure']] as const) {
      expect(await sqlExecutor.executeSql(10, sql, { approvalGrant: { approvalRequestId: 1, reviewerId: 2, operationId: 'bound-operation' } })).toMatchObject({ success: false, error: expect.stringContaining(reason) });
    }
    expect(qUnsafe).not.toHaveBeenCalled();
  });

  it('enforces durable intent before dispatch, handles duplicate/zero/audit/finish failures accurately', async () => {
    mocks.authorizeApproval.mockResolvedValue(true);
    const query = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    mocks.getConnection.mockReturnValue({ name: 'target', db_type: 'mysql', pool: { getConnection: vi.fn().mockResolvedValue({ query, release: vi.fn() }) } });

    mocks.beginIntent.mockRejectedValueOnce(new Error('CONTROL_UNAVAILABLE'));
    expect([(await sqlExecutor.executeSql(1, 'DELETE FROM users', { approvalGrant: grant })).success, query.mock.calls.length]).toEqual([false, 0]);

    mocks.beginIntent.mockRejectedValueOnce(new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY'));
    expect([await sqlExecutor.executeSql(1, 'DELETE FROM users', { approvalGrant: grant }), query.mock.calls.length]).toEqual([expect.objectContaining({ executionState: 'unknown', retryable: false }), 0]);

    expect(await sqlExecutor.executeSql(1, 'DELETE FROM users', { approvalGrant: grant })).toMatchObject({ success: true, rowCount: 1, rows: [], executionState: 'succeeded' });
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'succeeded', expect.objectContaining({ rowCount: 1 }));
    expect(mocks.auditSql).toHaveBeenCalledWith(expect.objectContaining({ rowCount: 1 }));
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('max_execution_time'));

    query.mockResolvedValue([{ affectedRows: 0 }, []]);
    expect(await sqlExecutor.executeSql(1, 'DELETE FROM users WHERE id = 1', { approvalGrant: grant })).toMatchObject({ success: true, rowCount: 0, rows: [] });
    expect(mocks.auditSql).toHaveBeenLastCalledWith(expect.objectContaining({ rowCount: 0 }));
    query.mockResolvedValue([{ affectedRows: 1 }, []]);

    mocks.auditSql.mockRejectedValueOnce(new Error('audit down'));
    expect(await sqlExecutor.executeSql(1, 'DELETE FROM users', { approvalGrant: grant })).toMatchObject({ success: true, executionState: 'succeeded', retryable: false, operationId: grant.operationId, auditStatus: 'failed', auditError: 'AUDIT_LOG_FAILED' });
    expect(mocks.finishIntent).toHaveBeenLastCalledWith(grant.operationId, 'succeeded', expect.objectContaining({ targetAcknowledged: true, auditStatus: 'failed', auditError: 'AUDIT_LOG_FAILED' }));

    mocks.finishIntent.mockRejectedValueOnce(new Error('control down'));
    expect(await sqlExecutor.executeSql(1, 'DELETE FROM users', { approvalGrant: grant })).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
  });
});
