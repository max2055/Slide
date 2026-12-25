import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../tests/helpers/index.js';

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

const grant = { approvalRequestId: 284, reviewerId: 2, operationId: 'oracle-op-1' };
function oracleSession() {
  const events: string[] = [];
  const session = {
    callTimeout: 0,
    execute: vi.fn(async (sql: string) => { events.push(`execute:${sql}`); return sql.startsWith('SELECT') ? { rows: [[1]], metaData: [{ name: 'ID' }] } : { rowsAffected: 1, rows: [] }; }),
    commit: vi.fn(async () => { events.push('commit'); }),
    rollback: vi.fn(async () => { events.push('rollback'); }),
    close: vi.fn(async () => { events.push('close'); }),
  };
  return { session, events };
}
const bindPooled = (session: any) => {
  const pool = { getConnection: vi.fn(async () => session) };
  mocks.getConnection.mockReturnValue({ id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: pool });
  return pool;
};

describe('Oracle DML commit boundary (MAX-361)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureConnectionAlive.mockResolvedValue(true); mocks.authorizeApproval.mockResolvedValue(true);
    mocks.recordSecurityEvent.mockResolvedValue(undefined); mocks.beginIntent.mockResolvedValue(undefined);
    mocks.finishIntent.mockResolvedValue(undefined); mocks.auditSql.mockResolvedValue(undefined);
  });

  it('commits pooled UPDATE before recording succeeded, keeps commit/rollback failures unknown, and blocks replay', async () => {
    const s1 = oracleSession(), gate = createDeferred();
    s1.session.commit.mockImplementation(async () => { s1.events.push('commit'); await gate.promise; });
    bindPooled(s1.session);
    const upd = "UPDATE SLIDE_MAX361_DML SET NOTE = 'after' WHERE ID = 1";
    const pend = sqlExecutor.executeSql(361, upd, { approvalGrant: grant });
    await vi.waitUntil(() => s1.events.includes('commit'));
    expect([mocks.finishIntent.mock.calls.length, mocks.auditSql.mock.calls.length]).toEqual([0, 0]);
    gate.resolve();
    expect(await pend).toMatchObject({ success: true, rowCount: 1, executionState: 'succeeded', operationId: grant.operationId, retryable: false });
    expect([s1.events, s1.session.callTimeout]).toEqual([[`execute:${upd}`, 'commit', 'close'], 0]);
    expect(s1.session.execute).toHaveBeenCalledWith(upd, [], { maxRows: 0, autoCommit: false });
    expect(mocks.auditSql).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', dbType: 'oracle', rowCount: 1 }));
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'succeeded', expect.objectContaining({ targetAcknowledged: true }));

    // Commit failure -> unknown, rollback+close, no replay
    vi.clearAllMocks(); mocks.ensureConnectionAlive.mockResolvedValue(true); mocks.authorizeApproval.mockResolvedValue(true);
    const s2 = oracleSession(), pool2 = bindPooled(s2.session);
    s2.session.commit.mockImplementation(async () => { s2.events.push('commit'); throw Object.assign(new Error('ORA-03113: end-of-file on communication channel'), { errorNum: 3113 }); });
    const r2 = await sqlExecutor.executeSql(361, 'DELETE FROM SLIDE_MAX361_DML WHERE ID = 1', { approvalGrant: grant });
    expect([s2.session.execute.mock.calls.length, s2.events, mocks.auditSql.mock.calls.length]).toEqual([1, ['execute:DELETE FROM SLIDE_MAX361_DML WHERE ID = 1', 'commit', 'rollback', 'close'], 0]);
    expect(r2).toMatchObject({ success: false, executionState: 'unknown', retryable: false, operationId: grant.operationId, error: expect.stringContaining('SQL_OUTCOME_REQUIRES_RECONCILIATION') });
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'unknown', expect.objectContaining({ targetAcknowledged: false, error: 'SQL_EXECUTION_OR_AUDIT_FAILED' }));
    mocks.beginIntent.mockRejectedValueOnce(new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY'));
    expect(await sqlExecutor.executeSql(361, 'DELETE FROM SLIDE_MAX361_DML WHERE ID = 1', { approvalGrant: grant })).toMatchObject({ executionState: 'unknown', retryable: false });
    expect([pool2.getConnection.mock.calls.length, s2.session.execute.mock.calls.length]).toEqual([1, 1]);

    // Rollback failure -> unknown & still closed
    vi.clearAllMocks(); mocks.ensureConnectionAlive.mockResolvedValue(true); mocks.authorizeApproval.mockResolvedValue(true);
    const s3 = oracleSession(); bindPooled(s3.session);
    s3.session.execute.mockImplementation(async (sql: string) => { s3.events.push(`execute:${sql}`); throw Object.assign(new Error('NJS-500: broken'), { code: 'NJS-500' }); });
    s3.session.rollback.mockImplementationOnce(async () => { s3.events.push('rollback'); throw new Error('NJS-500: rollback lost'); });
    const r3 = await sqlExecutor.executeSql(361, "INSERT INTO SLIDE_MAX361_DML (ID, NOTE) VALUES (2, 'x')", { approvalGrant: grant });
    expect([s3.session.commit.mock.calls.length, s3.events, r3]).toEqual([0, ["execute:INSERT INTO SLIDE_MAX361_DML (ID, NOTE) VALUES (2, 'x')", 'rollback', 'close'], expect.objectContaining({ success: false, executionState: 'unknown', retryable: false })]);
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'unknown', expect.any(Object));
  });

  it('marks statement failure rolled_back requiring fresh approval (#1018), handles read-only transactions, and covers persistent/DDL/schema boundaries', async () => {
    const s1 = oracleSession(); bindPooled(s1.session);
    const sql = "UPDATE SLIDE_MAX361_DML SET NOTE = 'reject' WHERE ID = 1", err = new Error('ORA-02290: check constraint violated');
    s1.session.execute.mockImplementationOnce(async () => { s1.events.push(`execute:${sql}`); throw err; });
    expect(await sqlExecutor.executeSql(361, sql, { approvalGrant: grant })).toMatchObject({ success: false, executionState: 'rolled_back', operationId: grant.operationId, retryable: true, error: err.message });
    expect(s1.events).toEqual([`execute:${sql}`, 'rollback', 'close']);
    expect(mocks.finishIntent).toHaveBeenCalledExactlyOnceWith(grant.operationId, 'rolled_back', { targetAcknowledged: false, receipt: 'rolled_back' });
    expect(mocks.auditSql).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', errorMessage: err.message }));

    mocks.beginIntent.mockRejectedValueOnce(new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY'));
    expect(await sqlExecutor.executeSql(361, sql, { approvalGrant: grant })).toMatchObject({ success: false, retryable: false });
    expect(await sqlExecutor.executeSql(361, sql)).toMatchObject({ success: false, error: expect.stringContaining('SQL_APPROVAL_REQUIRED') });
    expect(s1.session.execute).toHaveBeenCalledOnce();
    const newGrant = { approvalRequestId: 285, reviewerId: grant.reviewerId, operationId: 'oracle-op-2' };
    expect(await sqlExecutor.executeSql(361, sql, { approvalGrant: newGrant })).toMatchObject({ success: true, executionState: 'succeeded', operationId: newGrant.operationId });
    expect(mocks.authorizeApproval).toHaveBeenLastCalledWith(expect.anything(), newGrant, expect.objectContaining({ instanceId: 361, sql }));

    // Read-only SELECT success & failure
    vi.clearAllMocks(); mocks.ensureConnectionAlive.mockResolvedValue(true);
    const sRo = oracleSession(); bindPooled(sRo.session);
    const sel = await sqlExecutor.executeSql(361, 'SELECT ID FROM SLIDE_MAX361_DML WHERE ID = 1');
    expect([sRo.events, sRo.session.commit.mock.calls.length, sel.success, sel.rowCount, sel.executionState, mocks.beginIntent.mock.calls.length]).toEqual([['execute:SET TRANSACTION READ ONLY', 'execute:SELECT ID FROM SLIDE_MAX361_DML WHERE ID = 1', 'rollback', 'close'], 0, true, 1, undefined, 0]);
    const sRoFail = oracleSession(); bindPooled(sRoFail.session);
    sRoFail.session.execute.mockImplementation(async (q: string) => { sRoFail.events.push(`execute:${q}`); if (q.startsWith('SELECT')) throw new Error('ORA-00942: table or view does not exist'); return { rowsAffected: 0, rows: [] }; });
    const roErr = await sqlExecutor.executeSql(361, 'SELECT ID FROM MISSING_MAX361');
    expect([sRoFail.events, roErr.success, roErr.executionState]).toEqual([['execute:SET TRANSACTION READ ONLY', 'execute:SELECT ID FROM MISSING_MAX361', 'rollback', 'close'], false, undefined]);

    // Persistent DDL (implicit commit), failed DDL (unknown vs ORA-01031 not_executed), persistent DML, and ALTER SESSION schema switch (S3-ORA-03)
    vi.clearAllMocks(); mocks.ensureConnectionAlive.mockResolvedValue(true); mocks.authorizeApproval.mockResolvedValue(true);
    const sPers = oracleSession();
    mocks.getConnection.mockReturnValue({ id: 361, name: 'oracle', db_type: 'oracle', config: { user: 'slide_user', database: 'orcl' }, oracleConnection: sPers.session, oraclePool: null });
    expect(await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_MAX361_DDL (ID INT)', { approvalGrant: grant })).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
    expect([sPers.events, sPers.session.commit.mock.calls.length, sPers.session.rollback.mock.calls.length, sPers.session.close.mock.calls.length]).toEqual([['execute:CREATE TABLE SLIDE_MAX361_DDL (ID INT)'], 0, 0, 0]);

    sPers.session.execute.mockRejectedValueOnce(new Error('ORA-00955: name already used'));
    expect(await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_MAX361_DDL (ID INT)', { approvalGrant: grant })).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    sPers.session.execute.mockRejectedValueOnce(Object.assign(new Error('ORA-01031: insufficient privileges'), { errorNum: 1031, code: 'ORA-01031' }));
    expect(await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_DENIED (ID NUMBER)', { approvalGrant: { ...grant, operationId: 'ora-ddl-1031' } })).toMatchObject({ success: false, executionState: 'not_executed', retryable: true, error: expect.stringContaining('ORA-01031') });
    sPers.session.execute.mockRejectedValueOnce(Object.assign(new Error('ORA-03113: eof'), { errorNum: 3113, code: 'ORA-03113' }));
    expect(await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_LOST (ID NUMBER)', { approvalGrant: { ...grant, operationId: 'ora-ddl-3113' } })).toMatchObject({ success: false, executionState: 'unknown', retryable: false });

    sPers.events.length = 0;
    expect((await sqlExecutor.executeSql(361, "UPDATE SLIDE_MAX361_DML SET NOTE = 'direct' WHERE ID = 1", { approvalGrant: grant })).executionState).toBe('succeeded');
    expect([sPers.events, sPers.session.close.mock.calls.length]).toEqual([["execute:UPDATE SLIDE_MAX361_DML SET NOTE = 'direct' WHERE ID = 1", 'commit'], 0]);

    sPers.events.length = 0;
    sPers.session.execute.mockImplementation((async (q: string) => {
      sPers.events.push(`execute:${q}`);
      if (q.startsWith('ALTER SESSION')) throw Object.assign(new Error('ORA-01435: user does not exist'), { errorNum: 1435, code: 'ORA-01435' });
      return q.includes('CURRENT_SCHEMA') ? { rows: [['SLIDE_USER']] } : { rowsAffected: 1, rows: [] };
    }) as any);
    expect(await sqlExecutor.executeSql(361, "UPDATE SLIDE_MAX361_DML SET NOTE = 'x' WHERE ID = 1", { database: 'MISSING_SCHEMA', approvalGrant: { ...grant, operationId: 'ora-bad-schema' } })).toMatchObject({ success: false, executionState: 'not_executed', retryable: true, error: expect.stringContaining('ORA-01435') });
    expect(mocks.finishIntent).toHaveBeenCalledWith('ora-bad-schema', 'not_executed', expect.any(Object));
    sPers.events.length = 0;
    expect(await sqlExecutor.executeSql(361, "UPDATE SLIDE_MAX361_DML SET NOTE = 'ok' WHERE ID = 1", { database: 'slide_user', approvalGrant: { ...grant, operationId: 'ora-same-schema' } })).toMatchObject({ success: true, executionState: 'succeeded' });
    expect(sPers.events.some(e => e.includes('ALTER SESSION'))).toBe(false);
  });
});
