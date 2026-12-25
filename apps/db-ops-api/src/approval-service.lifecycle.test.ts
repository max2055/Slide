import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestActor } from '../tests/helpers/index.js';

const { pool, executeSql } = vi.hoisted(() => ({ pool: { execute: vi.fn(), query: vi.fn() }, executeSql: vi.fn() }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => pool } }));
vi.mock('./sql-executor', () => ({ sqlExecutor: { executeSql } }));
vi.mock('./llm-service', () => ({ llmService: {} }));

import { approvalService } from './approval-service.js';
import { actorContextService } from './auth/actor-context.js';
import { hashApprovalTargetIdentity } from './security/approval-execution-authorizer.js';

const DEFAULT_INSTANCE = { db_type: 'mysql', host: '127.0.0.1', port: 3306, username: 'root', database_name: 'lifecycle_db', lifecycle_state: 'available' };
const DEFAULT_TARGET_HASH = hashApprovalTargetIdentity({
  dbType: DEFAULT_INSTANCE.db_type, host: DEFAULT_INSTANCE.host, port: DEFAULT_INSTANCE.port,
  username: DEFAULT_INSTANCE.username, instanceDefaultDatabase: DEFAULT_INSTANCE.database_name, effectiveDatabase: DEFAULT_INSTANCE.database_name,
});

describe('SQL approval exception settlement', () => {
  const prevWriteDrivers = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
  let row: any, events: Array<{ type: string; data: any }>, failSettlement: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'mysql';
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(createTestActor({ userId: 3, username: 'reviewer', roles: ['admin'], permissions: ['approval:approve', 'instance:query'], instanceScopes: { 7: 'read-write' }, requestId: 'lifecycle-req' }));
    row = { id: 1, instance_id: 7, status: 'pending', sql_text: 'UPDATE x SET y=1', operation_id: 'op-1', target_database: DEFAULT_INSTANCE.database_name, target_identity_hash: DEFAULT_TARGET_HASH };
    events = []; failSettlement = false;
    pool.execute.mockImplementation(async (sql: string, values: any[]) => {
      if (sql.startsWith('SELECT')) return [[row.status === 'pending' ? { ...row } : undefined].filter(Boolean)];
      if (sql.includes('INSERT INTO approval_events')) { events.push({ type: values[1], data: JSON.parse(values[2]) }); return [{ affectedRows: 1 }]; }
      if (failSettlement && sql.includes('execution_result')) throw new Error('store unavailable');
      if (sql.includes('SET execution_result')) row.execution_result = JSON.parse(values[0]);
      else {
        if (sql.includes('AND status = ?') && row.status !== values.at(-1)) return [{ affectedRows: 0 }];
        row.status = values[0];
        if (sql.includes('execution_result')) row.execution_result = JSON.parse(values[sql.includes('rollback_info') ? 3 : 1]);
      }
      return [{ affectedRows: 1 }];
    });
    pool.query.mockImplementation(async (sql: string) => sql.includes('FROM database_instances') ? [[{ ...DEFAULT_INSTANCE }]] : [[...(sql.includes(`'${row.status}'`) ? [{ ...row }] : [])]]);
    executeSql.mockResolvedValue({ success: true, executionState: 'succeeded' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prevWriteDrivers === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = prevWriteDrivers;
  });
  const review = (lifecycle = {}) => approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 3 }, lifecycle);

  it.each(['onClaimed', 'onExecutionStarted'] as const)('settles %s failure as definitely not started', async hook => {
    const res = await review({ [hook]: async () => { throw new Error('lifecycle unavailable'); } });
    expect([res.success, executeSql.mock.calls.length, row.status, events.some(e => e.type === 'execution_failed')]).toEqual([false, 0, 'execution_failed', true]);
    expect(row.execution_result).toMatchObject({ executionState: 'not_started', retryable: false });
  });

  it.each(['throw', 'unknown'] as const)('keeps %s executor outcomes claimed for reconciliation and refuses replay', async kind => {
    if (kind === 'throw') executeSql.mockRejectedValue(new Error('connection dropped after send'));
    else executeSql.mockResolvedValue({ success: false, executionState: 'unknown', retryable: false });
    const onCompleted = vi.fn(), res = await review({ onCompleted });
    expect([row.status, row.execution_result.executionState, events.some(e => e.type === 'reconciliation_required'), onCompleted.mock.calls.length]).toEqual(['executing', 'unknown', true, 0]);
    expect(res.execution_result).toMatchObject({ executionState: 'unknown', retryable: false });
    await review(); expect(executeSql).toHaveBeenCalledTimes(1);
  });

  it('honors pre-send rejection, settlement/completion/ack failures, pre-start write failures, concurrency, and executing scopes', async () => {
    executeSql.mockResolvedValueOnce({ success: false, executionState: 'not_started', retryable: false, error: 'intent rejected' });
    expect([(await review()).success, row.status, row.execution_result.executionState]).toEqual([false, 'execution_failed', 'not_started']);

    // Settlement failure preserves target success + reconciliation
    row.status = 'pending'; events = []; executeSql.mockClear();
    executeSql.mockImplementationOnce(async () => { failSettlement = true; return { success: true, executionState: 'succeeded' }; });
    const onCompleted = vi.fn(), rSettle = await review({ onCompleted });
    expect(rSettle).toMatchObject({ success: true, auditStatus: 'failed', execution_result: { success: true, executionState: 'succeeded', auditStatus: 'failed', reconciliationRequired: true, retryable: false, persistenceError: 'store unavailable' } });
    expect([row.status, events.some(e => e.type === 'reconciliation_required')]).toEqual(['executing', true]);
    expect(onCompleted).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ success: true, auditStatus: 'failed', auditError: 'store unavailable' }), true);
    await review(); expect(executeSql).toHaveBeenCalledTimes(1);

    // Completion lifecycle failure preserves executed
    row.status = 'pending'; events = []; failSettlement = false; executeSql.mockResolvedValue({ success: true, executionState: 'succeeded' });
    const rComp = await review({ onCompleted: async () => { throw new Error('completion unavailable'); } });
    expect([row.status, events.some(e => e.type === 'reconciliation_required')]).toEqual(['executed', true]);
    expect(rComp).toMatchObject({ success: true, auditStatus: 'failed', execution_result: { success: true, executionState: 'succeeded', auditStatus: 'failed', reconciliationRequired: true, retryable: false, stage: 'operation_completion' } });

    // Lost storage ack after commit does not downgrade to unknown
    row.status = 'pending'; executeSql.mockClear();
    const origExec = pool.execute.getMockImplementation()!;
    pool.execute.mockImplementation(async (s: string, v: any[]) => { const out = await origExec(s, v); if (s.includes('rollback_info')) throw new Error('lost storage acknowledgement'); return out; });
    const rAck = await review();
    expect([row.status, executeSql.mock.calls.length]).toEqual(['executed', 1]);
    expect(rAck).toMatchObject({ success: true, auditStatus: 'failed', execution_result: { success: true, executionState: 'succeeded', auditStatus: 'failed', reconciliationRequired: true, retryable: false, observedResult: { success: true } } });
    await review(); expect(executeSql).toHaveBeenCalledTimes(1);

    // Pre-start failure when terminal write also fails
    pool.execute.mockImplementation(origExec); row.status = 'pending'; events = []; failSettlement = true; executeSql.mockClear();
    const rPre = await review({ onExecutionStarted: async () => { throw new Error('start unavailable'); } });
    expect([row.status, executeSql.mock.calls.length, events.some(e => e.type === 'reconciliation_required')]).toEqual(['executing', 0, true]);
    expect(rPre.execution_result).toMatchObject({ executionState: 'not_started', retryable: false, persistenceError: 'store unavailable' });

    // Concurrency & getProcessedRequests instance scopes
    row.status = 'pending'; failSettlement = false; executeSql.mockClear();
    await Promise.all([review(), review()]);
    expect([executeSql.mock.calls.length, row.status]).toEqual([1, 'executed']);
    row.status = 'executing';
    expect(await approvalService.getProcessedRequests(50, [7])).toHaveLength(1);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('instance_id IN (?)'), [7, 50]);
    await approvalService.getProcessedRequests(50, []);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('AND 1 = 0'), [50]);
  });

  it.each(['status-update-failure', 'executed-event-failure'] as const)(
    'surfaces auditStatus=failed and writes reconciliation_required on policy low-risk write %s (Round-5 P1 #5)', async mode => {
      let insertedId = 90, statusFailed = false, evFailed = false, persistedRes: any = null, persistedStatus = 'executing';
      const recEvs: Array<{ type: string; data: any }> = [];
      pool.execute.mockImplementation(async (sql: string, values: any[]) => {
        if (sql.includes('INSERT INTO approval_requests')) return [{ insertId: ++insertedId, affectedRows: 1 }];
        if (sql.includes('INSERT INTO approval_events')) {
          if (mode === 'executed-event-failure' && values[1] === 'executed' && !evFailed) { evFailed = true; throw new Error('synthetic executed event write failure'); }
          recEvs.push({ type: values[1], data: JSON.parse(values[2]) }); return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE approval_requests SET status = ?')) {
          if (mode === 'status-update-failure' && values[0] === 'executed' && !statusFailed) { statusFailed = true; throw new Error('synthetic status update failure'); }
          persistedStatus = values[0]; persistedRes = JSON.parse(values[1]); return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE approval_requests SET execution_result = ?')) persistedRes = JSON.parse(values[0]);
        return [{ affectedRows: 1 }];
      });
      executeSql.mockResolvedValue({ success: true, executionState: 'succeeded', rowCount: 1, duration_ms: 4 });
      const out = await approvalService.executePolicyAuthorizedWrite({ instance_id: 7, db_type: 'mysql', sql_text: 'INSERT INTO entries (category) VALUES (42)', actor_id: 3, username: 'reviewer', target_database: DEFAULT_INSTANCE.database_name, operation_id: `op-policy-${mode}` });
      expect([executeSql.mock.calls.length, Boolean(out.auditError)]).toEqual([1, true]);
      expect(out).toMatchObject({ success: true, auditStatus: 'failed', authorization_source: 'policy_low_risk', execution_result: { success: true, executionState: 'succeeded', auditStatus: 'failed', reconciliationRequired: true } });
      expect(persistedRes).toMatchObject({ auditStatus: 'failed', reconciliationRequired: true });
      expect(recEvs.map(e => e.type)).toEqual(expect.arrayContaining(['policy_authorized', 'reconciliation_required']));
      if (mode === 'executed-event-failure') expect(persistedStatus).toBe('executed');
    },
  );
});
