import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureConnectionAlive: vi.fn(), getConnection: vi.fn(), auditSql: vi.fn(),
  authorizeApproval: vi.fn(), beginIntent: vi.fn(), finishIntent: vi.fn(),
}));
vi.mock('./database-service', () => ({ databaseService: { ensureConnectionAlive: mocks.ensureConnectionAlive, getConnection: mocks.getConnection } }));
vi.mock('./audit/audit-log', () => ({ auditLogManager: { logSqlExecution: mocks.auditSql } }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: vi.fn(() => ({})) } }));
vi.mock('./security/approval-execution-authorizer', () => ({ authorizeApprovedSqlExecution: mocks.authorizeApproval }));
vi.mock('./security/security-event-service', () => ({ securityEventService: { record: vi.fn() } }));
vi.mock('./audit/sql-execution-intent.js', () => ({ sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent } }));

import { sqlExecutor } from './sql-executor.js';

const grant = { approvalRequestId: 374, reviewerId: 2, operationId: 'max374-op' };
const update = "UPDATE probe SET note = 'next' WHERE id = 1";
function pgDouble(fail?: (sql: string) => Error | undefined) {
  const calls: string[] = [];
  const client = {
    calls, escapeIdentifier: (v: string) => `"${v.replace(/"/g, '""')}"`,
    query: vi.fn(async (sql: string) => {
      calls.push(sql); const err = fail?.(sql); if (err) throw err;
      if (sql.startsWith('SELECT')) return { rows: [{ id: 1 }], fields: [{ name: 'id' }] };
      return sql === update ? { rows: [], fields: [], rowCount: 1 } : { rows: [], fields: [] };
    }),
  };
  mocks.getConnection.mockReturnValue({ id: 374, name: 'pg', db_type: 'postgresql', pgClient: client });
  return client;
}
const run = (sql = update, operationId = grant.operationId) => sqlExecutor.executeSql(374, sql, { approvalGrant: { ...grant, operationId } });

describe('MAX-374 mutation outcome receipts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureConnectionAlive.mockResolvedValue(true); mocks.authorizeApproval.mockResolvedValue(true);
    mocks.beginIntent.mockResolvedValue(undefined); mocks.finishIntent.mockResolvedValue(undefined); mocks.auditSql.mockResolvedValue(undefined);
  });

  it('reports PG commit, rolled_back, no-replay, not_executed, audit-fail, and lost-receipt outcomes accurately', async () => {
    const cOk = pgDouble();
    expect(await run()).toMatchObject({ success: true, rowCount: 1, rows: [], executionState: 'succeeded' });
    expect(cOk.calls.at(-1)).toBe('COMMIT');
    expect(mocks.auditSql).toHaveBeenCalledWith(expect.objectContaining({ rowCount: 1 }));

    // Statement failure -> rolled_back, and duplicate grant cannot replay
    mocks.finishIntent.mockClear();
    const cRb = pgDouble(s => s.startsWith('UPDATE') ? new Error('duplicate key value violates unique constraint') : undefined);
    const rRb = await run();
    expect([cRb.calls, rRb.error?.includes('SQL_OUTCOME_REQUIRES_RECONCILIATION')]).toEqual([['BEGIN', 'SET LOCAL statement_timeout = 15000', update, 'ROLLBACK'], false]);
    expect(rRb).toMatchObject({ success: false, executionState: 'rolled_back', retryable: true, operationId: grant.operationId, error: 'duplicate key value violates unique constraint' });
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'rolled_back', { targetAcknowledged: false, receipt: 'rolled_back' });
    expect(mocks.finishIntent).not.toHaveBeenCalledWith(grant.operationId, 'unknown', expect.anything());
    mocks.beginIntent.mockRejectedValueOnce(new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY'));
    expect(await run()).toMatchObject({ executionState: 'unknown', retryable: false });
    expect(cRb.query.mock.calls.filter(([s]) => s.startsWith('UPDATE'))).toHaveLength(1);

    // Pre-statement failure (SET LOCAL / BEGIN) -> not_executed
    const cSet = pgDouble(s => s.startsWith('SET LOCAL') ? new Error('cannot set statement_timeout') : undefined);
    expect([cSet.calls, await run()]).toEqual([['BEGIN', 'SET LOCAL statement_timeout = 15000', 'ROLLBACK'], expect.objectContaining({ success: false, executionState: 'not_executed', retryable: true, error: 'cannot set statement_timeout' })]);
    expect(mocks.finishIntent).toHaveBeenLastCalledWith(grant.operationId, 'not_executed', expect.objectContaining({ receipt: 'not_executed' }));
    const cBeg = pgDouble(s => s === 'BEGIN' ? new Error('connection refused') : undefined);
    expect([await run(), cBeg.calls]).toEqual([expect.objectContaining({ executionState: 'not_executed', retryable: true, error: 'connection refused' }), ['BEGIN']]);

    // Missing ROLLBACK receipt & unacknowledged COMMIT -> unknown
    const cNoRb = pgDouble(s => s.startsWith('UPDATE') ? new Error('statement canceled') : s === 'ROLLBACK' ? new Error('EPIPE') : undefined);
    expect(await run()).toMatchObject({ success: false, executionState: 'unknown', retryable: false, error: expect.stringContaining('SQL_OUTCOME_REQUIRES_RECONCILIATION') });
    expect(cNoRb.calls).toContain('ROLLBACK');
    expect(mocks.finishIntent).toHaveBeenLastCalledWith(grant.operationId, 'unknown', expect.objectContaining({ targetAcknowledged: false, error: 'SQL_EXECUTION_OR_AUDIT_FAILED' }));

    const cCom = pgDouble(s => s === 'COMMIT' ? new Error('rollback the current transaction') : undefined);
    const rCom = await run();
    expect([cCom.calls, rCom.error?.includes('do not retry')]).toEqual([['BEGIN', 'SET LOCAL statement_timeout = 15000', update, 'COMMIT', 'ROLLBACK'], true]);
    expect(rCom).toMatchObject({ success: false, executionState: 'unknown', retryable: false });

    // Audit failure preserves succeeded; finishIntent failure falls back to unknown
    pgDouble(); mocks.auditSql.mockRejectedValueOnce(new Error('audit store closed'));
    expect(await run()).toMatchObject({ success: true, executionState: 'succeeded', retryable: false, auditStatus: 'failed', auditError: 'AUDIT_LOG_FAILED' });
    expect(mocks.finishIntent).toHaveBeenLastCalledWith(grant.operationId, 'succeeded', expect.objectContaining({ targetAcknowledged: true, auditStatus: 'failed', auditError: 'AUDIT_LOG_FAILED' }));

    pgDouble(s => s.startsWith('UPDATE') ? new Error('duplicate key') : undefined);
    mocks.finishIntent.mockRejectedValue(new Error('control down'));
    expect(await run()).toMatchObject({ executionState: 'unknown', retryable: false });
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'rolled_back', expect.anything());
    expect(mocks.finishIntent).toHaveBeenCalledWith(grant.operationId, 'unknown', expect.objectContaining({ error: 'SQL_RECEIPT_NOT_RECORDED' }));

    // MySQL statement error stays unknown
    mocks.finishIntent.mockResolvedValue(undefined);
    const release = vi.fn(), myQ = vi.fn(async (s: string) => { if (String(s).startsWith('DELETE')) throw Object.assign(new Error('table missing and was rolled back'), { code: 'ER_NO_SUCH_TABLE', errno: 1146, sqlState: '42S02' }); return [[], []]; });
    mocks.getConnection.mockReturnValue({ id: 374, name: 'mysql', db_type: 'mysql', pool: { getConnection: vi.fn(async () => ({ query: myQ, release, threadId: 7 })) } });
    expect([await run('DELETE FROM missing_max374'), release.mock.calls.length]).toEqual([expect.objectContaining({ success: false, executionState: 'unknown', retryable: false }), 1]);
  });
});
