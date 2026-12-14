import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureConnectionAlive: vi.fn(),
  getConnection: vi.fn(),
  auditSql: vi.fn(),
  recordSecurityEvent: vi.fn(),
  authorizeApproval: vi.fn(),
  beginIntent: vi.fn(),
  finishIntent: vi.fn(),
}));

vi.mock('./database-service', () => ({
  databaseService: {
    ensureConnectionAlive: mocks.ensureConnectionAlive,
    getConnection: mocks.getConnection,
  },
}));

vi.mock('./audit/audit-log', () => ({
  auditLogManager: { logSqlExecution: mocks.auditSql },
}));

vi.mock('./db-connection', () => ({
  dbConnection: { getPool: vi.fn(() => ({})) },
}));

vi.mock('./security/approval-execution-authorizer', () => ({
  authorizeApprovedSqlExecution: mocks.authorizeApproval,
}));

vi.mock('./security/security-event-service', () => ({
  securityEventService: { record: mocks.recordSecurityEvent },
}));

vi.mock('./audit/sql-execution-intent.js', () => ({
  sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent },
}));

import { sqlExecutor } from './sql-executor.js';

const grant = { approvalRequestId: 284, reviewerId: 2, operationId: 'oracle-op-1' };

function oracleSession() {
  const events: string[] = [];
  const session = {
    callTimeout: 0,
    execute: vi.fn(async (sql: string) => {
      events.push(`execute:${sql}`);
      if (sql.startsWith('SELECT')) return { rows: [[1]], metaData: [{ name: 'ID' }] };
      return { rowsAffected: 1, rows: [] };
    }),
    commit: vi.fn(async () => { events.push('commit'); }),
    rollback: vi.fn(async () => { events.push('rollback'); }),
    close: vi.fn(async () => { events.push('close'); }),
  };
  return { session, events };
}

describe('Oracle DML commit boundary (MAX-361)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureConnectionAlive.mockResolvedValue(true);
    mocks.authorizeApproval.mockResolvedValue(true);
    mocks.recordSecurityEvent.mockResolvedValue(undefined);
    mocks.beginIntent.mockResolvedValue(undefined);
    mocks.finishIntent.mockResolvedValue(undefined);
    mocks.auditSql.mockResolvedValue(undefined);
  });

  it('records succeeded only after an approved UPDATE commits, then releases the pooled connection', async () => {
    const { session, events } = oracleSession();
    let releaseCommit: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    session.commit.mockImplementation(async () => { events.push('commit'); await gate; });
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: { getConnection: async () => session },
    });

    const pending = sqlExecutor.executeSql(361, "UPDATE SLIDE_MAX361_DML SET NOTE = 'after' WHERE ID = 1", { approvalGrant: grant });
    await vi.waitUntil(() => events.includes('commit'));
    expect(mocks.finishIntent).not.toHaveBeenCalled();
    expect(mocks.auditSql).not.toHaveBeenCalled();
    releaseCommit();
    const result = await pending;

    expect(events).toEqual([
      "execute:UPDATE SLIDE_MAX361_DML SET NOTE = 'after' WHERE ID = 1",
      'commit',
      'close',
    ]);
    expect(session.execute).toHaveBeenCalledWith(
      "UPDATE SLIDE_MAX361_DML SET NOTE = 'after' WHERE ID = 1",
      [],
      { maxRows: 0, autoCommit: false },
    );
    expect(result).toMatchObject({ success: true, rowCount: 1, executionState: 'succeeded', operationId: grant.operationId, retryable: false });
    expect(mocks.auditSql).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', dbType: 'oracle', rowCount: 1 }));
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'succeeded', expect.objectContaining({ targetAcknowledged: true }));
    expect(session.callTimeout).toBe(0);
  });

  it('keeps a commit failure unknown, releases the connection, and does not execute again', async () => {
    const { session, events } = oracleSession();
    session.commit.mockImplementation(async () => {
      events.push('commit');
      throw Object.assign(new Error('ORA-03113: end-of-file on communication channel'), { errorNum: 3113 });
    });
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: { getConnection: async () => session },
    });

    const result = await sqlExecutor.executeSql(361, 'DELETE FROM SLIDE_MAX361_DML WHERE ID = 1', { approvalGrant: grant });

    expect(session.execute).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['execute:DELETE FROM SLIDE_MAX361_DML WHERE ID = 1', 'commit', 'rollback', 'close']);
    expect(result).toMatchObject({
      success: false,
      executionState: 'unknown',
      retryable: false,
      operationId: grant.operationId,
      error: expect.stringContaining('SQL_OUTCOME_REQUIRES_RECONCILIATION'),
    });
    expect(mocks.auditSql).not.toHaveBeenCalled();
    expect(mocks.finishIntent).toHaveBeenCalledWith(
      grant.operationId, 'unknown', expect.objectContaining({ targetAcknowledged: false, error: 'SQL_EXECUTION_OR_AUDIT_FAILED' }),
    );
  });

  it('records a statement failure as rolled back and requires a fresh approval for another execution (#1018)', async () => {
    const { session, events } = oracleSession();
    const sql = "UPDATE SLIDE_MAX361_DML SET NOTE = 'reject' WHERE ID = 1";
    const error = new Error('ORA-02290: check constraint violated');
    session.execute.mockImplementationOnce(async () => {
      events.push(`execute:${sql}`);
      throw error;
    });
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: { getConnection: async () => session },
    });

    const first = await sqlExecutor.executeSql(361, sql, { approvalGrant: grant });

    expect(events).toEqual([`execute:${sql}`, 'rollback', 'close']);
    expect(first).toMatchObject({
      success: false, executionState: 'rolled_back', operationId: grant.operationId, retryable: true, error: error.message,
    });
    expect(mocks.finishIntent).toHaveBeenCalledExactlyOnceWith(grant.operationId, 'rolled_back', {
      targetAcknowledged: false, receipt: 'rolled_back',
    });
    expect(mocks.auditSql).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', errorMessage: error.message }));

    mocks.beginIntent.mockRejectedValueOnce(new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY'));
    const repeated = await sqlExecutor.executeSql(361, sql, { approvalGrant: grant });
    const unapproved = await sqlExecutor.executeSql(361, sql);
    expect(repeated).toMatchObject({ success: false, retryable: false });
    expect(unapproved).toMatchObject({ success: false, error: expect.stringContaining('SQL_APPROVAL_REQUIRED') });
    expect(session.execute).toHaveBeenCalledOnce();

    const newGrant = { approvalRequestId: 285, reviewerId: grant.reviewerId, operationId: 'oracle-op-2' };
    const fresh = await sqlExecutor.executeSql(361, sql, { approvalGrant: newGrant });
    expect(mocks.authorizeApproval).toHaveBeenLastCalledWith(
      expect.anything(),
      newGrant,
      expect.objectContaining({ instanceId: 361, sql }),
    );
    expect(fresh).toMatchObject({ success: true, executionState: 'succeeded', operationId: newGrant.operationId });
    expect(session.execute).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed rollback unknown and still closes the session', async () => {
    const { session, events } = oracleSession();
    session.execute.mockImplementation(async (sql: string) => {
      events.push(`execute:${sql}`);
      throw Object.assign(new Error('NJS-500: connection to the Oracle Database was broken'), { code: 'NJS-500' });
    });
    session.rollback.mockImplementationOnce(async () => {
      events.push('rollback');
      throw new Error('NJS-500: rollback acknowledgement unavailable');
    });
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: { getConnection: async () => session },
    });

    const result = await sqlExecutor.executeSql(361, 'INSERT INTO SLIDE_MAX361_DML (ID, NOTE) VALUES (2, \'x\')', { approvalGrant: grant });

    expect(session.commit).not.toHaveBeenCalled();
    expect(events).toEqual([
      "execute:INSERT INTO SLIDE_MAX361_DML (ID, NOTE) VALUES (2, 'x')",
      'rollback',
      'close',
    ]);
    expect(result).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'unknown', expect.any(Object));
  });

  it('does not retry when the same operation is already recorded after an unknown commit', async () => {
    const { session } = oracleSession();
    session.commit.mockRejectedValue(new Error('ORA-03113: end-of-file on communication channel'));
    const pool = { getConnection: vi.fn(async () => session) };
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: pool,
    });

    const first = await sqlExecutor.executeSql(361, 'UPDATE SLIDE_MAX361_DML SET NOTE = \'lost\' WHERE ID = 1', { approvalGrant: grant });
    mocks.beginIntent.mockRejectedValue(new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY'));
    const second = await sqlExecutor.executeSql(361, 'UPDATE SLIDE_MAX361_DML SET NOTE = \'lost\' WHERE ID = 1', { approvalGrant: grant });

    expect(first).toMatchObject({ executionState: 'unknown', retryable: false });
    expect(second).toMatchObject({ executionState: 'unknown', retryable: false });
    expect(pool.getConnection).toHaveBeenCalledOnce();
    expect(session.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps a read-only Oracle transaction rolled back and releases it on both success and statement failure', async () => {
    const success = oracleSession();
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: { getConnection: async () => success.session },
    });
    const selected = await sqlExecutor.executeSql(361, 'SELECT ID FROM SLIDE_MAX361_DML WHERE ID = 1');
    expect(success.events).toEqual([
      'execute:SET TRANSACTION READ ONLY',
      'execute:SELECT ID FROM SLIDE_MAX361_DML WHERE ID = 1',
      'rollback',
      'close',
    ]);
    expect(success.session.commit).not.toHaveBeenCalled();
    expect(selected).toMatchObject({ success: true, rowCount: 1 });
    expect(selected.executionState).toBeUndefined();
    expect(mocks.beginIntent).not.toHaveBeenCalled();

    const failed = oracleSession();
    failed.session.execute.mockImplementation(async (sql: string) => {
      failed.events.push(`execute:${sql}`);
      if (sql.startsWith('SELECT')) throw new Error('ORA-00942: table or view does not exist');
      return { rowsAffected: 0, rows: [] };
    });
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: {}, oraclePool: { getConnection: async () => failed.session },
    });
    const errored = await sqlExecutor.executeSql(361, 'SELECT ID FROM MISSING_MAX361');
    expect(failed.events).toEqual([
      'execute:SET TRANSACTION READ ONLY',
      'execute:SELECT ID FROM MISSING_MAX361',
      'rollback',
      'close',
    ]);
    expect(errored).toMatchObject({ success: false, error: expect.stringContaining('ORA-00942') });
    expect(errored.executionState).toBeUndefined();
  });

  it('leaves Oracle DDL on its implicit commit and still records succeeded without commit()', async () => {
    const { session, events } = oracleSession();
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: session, oraclePool: null,
    });

    const result = await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_MAX361_DDL (ID INT)', { approvalGrant: grant });

    expect(events).toEqual(['execute:CREATE TABLE SLIDE_MAX361_DDL (ID INT)']);
    expect(session.commit).not.toHaveBeenCalled();
    expect(session.rollback).not.toHaveBeenCalled();
    expect(session.close).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
  });

  it('keeps failed Oracle DDL unknown without attempting transactional rollback', async () => {
    const { session } = oracleSession();
    session.execute.mockRejectedValueOnce(new Error('ORA-00955: name is already used by an existing object'));
    mocks.getConnection.mockReturnValue({ id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: session });

    const result = await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_MAX361_DDL (ID INT)', { approvalGrant: grant });

    expect(result).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    expect(session.commit).not.toHaveBeenCalled();
    expect(session.rollback).not.toHaveBeenCalled();
    expect(mocks.finishIntent).toHaveBeenCalledExactlyOnceWith(grant.operationId, 'unknown', expect.anything());
  });

  it('commits a write on the persistent session when the pool is absent and does not close that session', async () => {
    const { session, events } = oracleSession();
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: session, oraclePool: null,
    });

    const result = await sqlExecutor.executeSql(361, 'UPDATE SLIDE_MAX361_DML SET NOTE = \'direct\' WHERE ID = 1', { approvalGrant: grant });

    expect(events).toEqual(["execute:UPDATE SLIDE_MAX361_DML SET NOTE = 'direct' WHERE ID = 1", 'commit']);
    expect(session.close).not.toHaveBeenCalled();
    expect(result.executionState).toBe('succeeded');
  });

  it('records not_executed when ALTER SESSION fails before statement dispatch and skips redundant schema switch (S3-ORA-03)', async () => {
    const { session, events } = oracleSession();
    session.execute.mockImplementation((async (sql: string) => {
      events.push(`execute:${sql}`);
      if (sql.startsWith('ALTER SESSION')) {
        throw Object.assign(new Error('ORA-01435: user does not exist'), { errorNum: 1435, code: 'ORA-01435' });
      }
      if (sql.includes("CURRENT_SCHEMA")) return { rows: [['SLIDE_USER']] };
      return { rowsAffected: 1, rows: [] };
    }) as any);
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle', db_type: 'oracle', config: { user: 'slide_user', database: 'orcl' }, oracleConnection: session, oraclePool: null,
    });

    const invalidSchema = await sqlExecutor.executeSql(361, "UPDATE SLIDE_MAX361_DML SET NOTE = 'x' WHERE ID = 1", {
      database: 'MISSING_SCHEMA',
      approvalGrant: { ...grant, operationId: 'ora-bad-schema' },
    });
    expect(invalidSchema).toMatchObject({
      success: false,
      executionState: 'not_executed',
      retryable: true,
      error: expect.stringContaining('ORA-01435'),
    });
    expect(mocks.finishIntent).toHaveBeenCalledWith('ora-bad-schema', 'not_executed', expect.any(Object));

    events.length = 0;
    const sameSchema = await sqlExecutor.executeSql(361, "UPDATE SLIDE_MAX361_DML SET NOTE = 'ok' WHERE ID = 1", {
      database: 'slide_user',
      approvalGrant: { ...grant, operationId: 'ora-same-schema' },
    });
    expect(sameSchema).toMatchObject({ success: true, executionState: 'succeeded' });
    expect(events.some((e) => e.includes('ALTER SESSION'))).toBe(false);
  });

  it('surfaces deterministic Oracle server DDL rejections (ORA-01031) as not_executed while keeping transport/timeout errors unknown (S3-ORA-03)', async () => {
    const { session } = oracleSession();
    session.execute.mockRejectedValueOnce(
      Object.assign(new Error('ORA-01031: insufficient privileges'), { errorNum: 1031, code: 'ORA-01031' }),
    );
    mocks.getConnection.mockReturnValue({ id: 361, name: 'oracle', db_type: 'oracle', oracleConnection: session });

    const denied = await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_DENIED (ID NUMBER)', {
      approvalGrant: { ...grant, operationId: 'ora-ddl-1031' },
    });
    expect(denied).toMatchObject({
      success: false,
      executionState: 'not_executed',
      retryable: true,
      error: expect.stringContaining('ORA-01031'),
    });

    session.execute.mockRejectedValueOnce(
      Object.assign(new Error('ORA-03113: end-of-file on communication channel'), { errorNum: 3113, code: 'ORA-03113' }),
    );
    const lost = await sqlExecutor.executeSql(361, 'CREATE TABLE SLIDE_LOST (ID NUMBER)', {
      approvalGrant: { ...grant, operationId: 'ora-ddl-3113' },
    });
    expect(lost).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
  });
});
