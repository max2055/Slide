import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { pool, executeSql } = vi.hoisted(() => ({
  pool: { execute: vi.fn(), query: vi.fn() }, executeSql: vi.fn(),
}));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => pool } }));
vi.mock('./sql-executor', () => ({ sqlExecutor: { executeSql } }));
vi.mock('./llm-service', () => ({ llmService: {} }));
import { approvalService } from './approval-service.js';
import { actorContextService } from './auth/actor-context.js';
import { hashApprovalTargetIdentity } from './security/approval-execution-authorizer.js';

const DEFAULT_INSTANCE = {
  db_type: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  username: 'root',
  database_name: 'lifecycle_db',
  lifecycle_state: 'available',
};
const DEFAULT_TARGET_HASH = hashApprovalTargetIdentity({
  dbType: DEFAULT_INSTANCE.db_type,
  host: DEFAULT_INSTANCE.host,
  port: DEFAULT_INSTANCE.port,
  username: DEFAULT_INSTANCE.username,
  instanceDefaultDatabase: DEFAULT_INSTANCE.database_name,
  effectiveDatabase: DEFAULT_INSTANCE.database_name,
});

// #314 / MAX-334: exercise the real service against a stateful CAS store.
describe('SQL approval exception settlement', () => {
  const prevWriteDrivers = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
  let row: any;
  let events: Array<{ type: string; data: any }>;
  let failSettlement: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'mysql';
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue({
      userId: 3,
      username: 'reviewer',
      roles: ['admin'],
      permissions: ['approval:approve', 'instance:query'],
      instanceScopes: { 7: 'read-write' },
      sessionVersion: 1,
      requestId: 'lifecycle-req',
      principalKind: 'user',
    } as any);
    row = {
      id: 1,
      instance_id: 7,
      status: 'pending',
      sql_text: 'UPDATE x SET y=1',
      operation_id: 'op-1',
      target_database: DEFAULT_INSTANCE.database_name,
      target_identity_hash: DEFAULT_TARGET_HASH,
    };
    events = [];
    failSettlement = false;
    pool.execute.mockImplementation(async (sql: string, values: any[]) => {
      if (sql.startsWith('SELECT')) return [[row.status === 'pending' ? { ...row } : undefined].filter(Boolean)];
      if (sql.includes('INSERT INTO approval_events')) {
        events.push({ type: values[1], data: JSON.parse(values[2]) });
        return [{ affectedRows: 1 }];
      }
      if (failSettlement && sql.includes('execution_result')) throw new Error('store unavailable');
      if (sql.includes('SET execution_result')) row.execution_result = JSON.parse(values[0]);
      else {
        if (sql.includes('AND status = ?') && row.status !== values.at(-1)) return [{ affectedRows: 0 }];
        row.status = values[0];
        if (sql.includes('execution_result')) row.execution_result = JSON.parse(values[sql.includes('rollback_info') ? 3 : 1]);
      }
      return [{ affectedRows: 1 }];
    });
    pool.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM database_instances')) return [[{ ...DEFAULT_INSTANCE }]];
      return [[...(sql.includes(`'${row.status}'`) ? [{ ...row }] : [])]];
    });
    executeSql.mockResolvedValue({ success: true, executionState: 'succeeded' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prevWriteDrivers === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = prevWriteDrivers;
  });
  const review = (lifecycle = {}) => approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 3 }, lifecycle);

  it.each(['onClaimed', 'onExecutionStarted'])('settles %s failure as definitely not started', async hook => {
    const result = await review({ [hook]: async () => { throw new Error('lifecycle unavailable'); } });
    expect(result.success).toBe(false);
    expect(executeSql).not.toHaveBeenCalled();
    expect(row.status).toBe('execution_failed');
    expect(row.execution_result).toMatchObject({ executionState: 'not_started', retryable: false });
    expect(events.some(event => event.type === 'execution_failed')).toBe(true);
  });

  it('honors an executor-confirmed pre-send rejection', async () => {
    executeSql.mockResolvedValue({ success: false, executionState: 'not_started', retryable: false, error: 'intent rejected' });
    expect((await review()).success).toBe(false);
    expect(row.status).toBe('execution_failed');
    expect(row.execution_result.executionState).toBe('not_started');
  });

  it.each(['throw', 'unknown'])('keeps %s executor outcomes claimed for reconciliation and refuses replay', async kind => {
    if (kind === 'throw') executeSql.mockRejectedValue(new Error('connection dropped after send'));
    else executeSql.mockResolvedValue({ success: false, executionState: 'unknown', retryable: false });
    const onCompleted = vi.fn();
    const result = await review({ onCompleted });
    expect(result.execution_result).toMatchObject({ executionState: 'unknown', retryable: false });
    expect(row.status).toBe('executing');
    expect(row.execution_result.executionState).toBe('unknown');
    expect(events.some(event => event.type === 'reconciliation_required')).toBe(true);
    expect(onCompleted).not.toHaveBeenCalled();
    await review();
    expect(executeSql).toHaveBeenCalledTimes(1);
  });

  it('preserves confirmed target success with audit reconciliation evidence when outcome persistence fails', async () => {
    executeSql.mockImplementation(async () => {
      failSettlement = true;
      return { success: true, executionState: 'succeeded' };
    });
    const onCompleted = vi.fn();
    const result = await review({ onCompleted });
    expect(result).toMatchObject({
      success: true,
      auditStatus: 'failed',
      execution_result: {
        success: true,
        executionState: 'succeeded',
        auditStatus: 'failed',
        reconciliationRequired: true,
        retryable: false,
        persistenceError: 'store unavailable',
      },
    });
    expect(row.status).toBe('executing');
    expect(events.some(event => event.type === 'reconciliation_required')).toBe(true);
    expect(onCompleted).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ success: true, auditStatus: 'failed', auditError: 'store unavailable' }),
      true,
    );
    await review();
    expect(executeSql).toHaveBeenCalledTimes(1);
  });

  it('does not rewrite executed SQL as failed when completion lifecycle fails', async () => {
    const result = await review({ onCompleted: async () => { throw new Error('completion unavailable'); } });
    expect(row.status).toBe('executed');
    expect(result).toMatchObject({
      success: true,
      auditStatus: 'failed',
      execution_result: {
        success: true,
        executionState: 'succeeded',
        auditStatus: 'failed',
        reconciliationRequired: true,
        retryable: false,
        stage: 'operation_completion',
      },
    });
    expect(events.some(event => event.type === 'reconciliation_required')).toBe(true);
  });

  it('preserves a committed terminal write whose acknowledgement was lost without downgrading to unknown', async () => {
    const persist = pool.execute.getMockImplementation()!;
    pool.execute.mockImplementation(async (sql: string, values: any[]) => {
      const result = await persist(sql, values);
      if (sql.includes('rollback_info')) throw new Error('lost storage acknowledgement');
      return result;
    });
    const result = await review();
    expect(row.status).toBe('executed');
    expect(result).toMatchObject({
      success: true,
      auditStatus: 'failed',
      execution_result: {
        success: true,
        executionState: 'succeeded',
        auditStatus: 'failed',
        reconciliationRequired: true,
        retryable: false,
        observedResult: { success: true },
      },
    });
    await review();
    expect(executeSql).toHaveBeenCalledTimes(1);
  });

  it('reports a pre-start failure even when its terminal write fails', async () => {
    failSettlement = true;
    const result = await review({ onExecutionStarted: async () => { throw new Error('start unavailable'); } });
    expect(result.execution_result).toMatchObject({ executionState: 'not_started', retryable: false, persistenceError: 'store unavailable' });
    expect(row.status).toBe('executing');
    expect(executeSql).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'reconciliation_required')).toBe(true);
  });

  it('allows only one concurrent reviewer to execute SQL', async () => {
    await Promise.all([review(), review()]);
    expect(executeSql).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('executed');
  });

  it('lists executing records for diagnosis while preserving instance scope', async () => {
    row.status = 'executing';
    expect(await approvalService.getProcessedRequests(50, [7])).toHaveLength(1);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('instance_id IN (?)'), [7, 50]);
    await approvalService.getProcessedRequests(50, []);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('AND 1 = 0'), [50]);
  });

  it.each(['status-update-failure', 'executed-event-failure'] as const)(
    'surfaces auditStatus=failed and writes reconciliation_required on policy low-risk write %s (Round-5 P1 #5)',
    async mode => {
      let insertedId = 90;
      let statusFailedOnce = false;
      let eventFailedOnce = false;
      const recordedEvents: Array<{ type: string; data: any }> = [];
      let persistedExecResult: any = null;
      let persistedStatus = 'executing';
      pool.execute.mockImplementation(async (sql: string, values: any[]) => {
        if (sql.includes('INSERT INTO approval_requests')) {
          return [{ insertId: ++insertedId, affectedRows: 1 }];
        }
        if (sql.includes('INSERT INTO approval_events')) {
          if (mode === 'executed-event-failure' && values[1] === 'executed' && !eventFailedOnce) {
            eventFailedOnce = true;
            throw new Error('synthetic executed event write failure');
          }
          recordedEvents.push({ type: values[1], data: JSON.parse(values[2]) });
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE approval_requests SET status = ?')) {
          if (mode === 'status-update-failure' && values[0] === 'executed' && !statusFailedOnce) {
            statusFailedOnce = true;
            throw new Error('synthetic status update failure');
          }
          persistedStatus = values[0];
          persistedExecResult = JSON.parse(values[1]);
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE approval_requests SET execution_result = ?')) {
          persistedExecResult = JSON.parse(values[0]);
          return [{ affectedRows: 1 }];
        }
        return [{ affectedRows: 1 }];
      });
      executeSql.mockResolvedValue({ success: true, executionState: 'succeeded', rowCount: 1, duration_ms: 4 });

      const outcome = await approvalService.executePolicyAuthorizedWrite({
        instance_id: 7,
        db_type: 'mysql',
        sql_text: 'INSERT INTO entries (category) VALUES (42)',
        actor_id: 3,
        username: 'reviewer',
        target_database: DEFAULT_INSTANCE.database_name,
        operation_id: `op-policy-${mode}`,
      });

      // Committed target write is preserved exactly once without downgrading to unknown or replaying.
      expect(executeSql).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        success: true,
        auditStatus: 'failed',
        authorization_source: 'policy_low_risk',
        execution_result: {
          success: true,
          executionState: 'succeeded',
          auditStatus: 'failed',
          reconciliationRequired: true,
        },
      });
      expect(outcome.auditError).toBeTruthy();
      expect(persistedExecResult).toMatchObject({ auditStatus: 'failed', reconciliationRequired: true });
      expect(recordedEvents.map(e => e.type)).toContain('policy_authorized');
      expect(recordedEvents.map(e => e.type)).toContain('reconciliation_required');
      if (mode === 'executed-event-failure') {
        expect(persistedStatus).toBe('executed');
      }
    },
  );
});
