import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { createTestActor } from '../tests/helpers/index.js';
import {
  hashApprovalTargetIdentity, resolveEffectiveTargetDatabase, targetDatabaseMatches,
} from './security/approval-execution-authorizer.js';
import { actorContextService } from './auth/actor-context.js';

const { mockPool } = vi.hoisted(() => ({ mockPool: { execute: vi.fn(), query: vi.fn() } }));

vi.mock('./db-connection', () => ({ dbConnection: { getPool: vi.fn(() => mockPool) } }));
vi.mock('./sql-executor', () => ({ sqlExecutor: { executeSql: vi.fn() } }));
vi.mock('./llm-service', () => ({ llmService: { chatWithTracking: vi.fn() } }));

import { approvalService, evaluateSqlWritePolicy } from './approval-service.js';
import { databaseService } from './database-service.js';
import { sqlExecutor } from './sql-executor.js';
import { llmService } from './llm-service.js';

const DEFAULT_INSTANCE_ROW = {
  id: 1, db_type: 'mysql', host: '127.0.0.1', port: 3306, username: 'dba', database_name: 'app', lifecycle_state: 'available',
};
const DEFAULT_TARGET_HASH = hashApprovalTargetIdentity({
  dbType: DEFAULT_INSTANCE_ROW.db_type, host: DEFAULT_INSTANCE_ROW.host, port: DEFAULT_INSTANCE_ROW.port,
  username: DEFAULT_INSTANCE_ROW.username, instanceDefaultDatabase: DEFAULT_INSTANCE_ROW.database_name,
  effectiveDatabase: DEFAULT_INSTANCE_ROW.database_name,
});

const mkPending = (id = 1, ov: Record<string, unknown> = {}) => ({
  id, instance_id: 1, sql_text: 'SELECT 1', status: 'pending', target_identity_hash: DEFAULT_TARGET_HASH, ...ov,
});

describe('ApprovalService', () => {
  const prevDrivers = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;

  beforeEach(() => {
    process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'mysql';
    mockPool.execute.mockReset().mockResolvedValue([{}, null] as any);
    mockPool.query.mockReset().mockResolvedValue([[DEFAULT_INSTANCE_ROW], null] as any);
    vi.mocked(sqlExecutor.executeSql).mockReset();
    vi.mocked(llmService.chatWithTracking).mockReset();
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(createTestActor({
      userId: 1, username: 'dba', roles: ['admin'], permissions: ['approval:approve', 'instance:query'],
      instanceScopes: { 1: 'read-write' }, requestId: 'unit-test',
    }));
  });

  afterEach(() => {
    if (prevDrivers === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = prevDrivers;
    vi.restoreAllMocks();
  });

  it('rejects execute_after_approve before claiming a pending request when persistent connections are disabled', async () => {
    const disabled = vi.spyOn(databaseService, 'isPersistentConnectionsDisabled').mockReturnValue(true);
    const onClaimed = vi.fn();
    try {
      expect(await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 9, execute_after_approve: true }, { onClaimed }))
        .toEqual({ success: false, error: 'DATABASE_INVESTIGATION_ONLY' });
      expect(mockPool.execute).not.toHaveBeenCalled();
      expect(onClaimed).not.toHaveBeenCalled();
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
    } finally { disabled.mockRestore(); }
  });

  it('keeps uncertain mutations executing and does not announce lifecycle failure', async () => {
    mockPool.execute.mockResolvedValueOnce([[mkPending(1, { sql_text: 'DELETE FROM x', operation_id: 'op' })]]).mockResolvedValue([{}, null]);
    const outcome = { success: false, executionState: 'unknown', retryable: false, operationId: 'op', error: 'do not retry' };
    vi.mocked(sqlExecutor.executeSql).mockResolvedValue(outcome as any);
    const onCompleted = vi.fn();
    await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 1 }, { onCompleted });
    expect(onCompleted).not.toHaveBeenCalled();
    expect(mockPool.execute.mock.calls.some(([, values]) => values?.[0] === 'execution_failed')).toBe(false);
    expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('SET execution_result'), [JSON.stringify(outcome), 1]);
  });

  describe('writeEvent', () => {
    it('Test 1: should insert into approval_events with correct parameterized values', async () => {
      await (approvalService as any).writeEvent(1, 'submitted', { key: 'val' }, 42);
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), [1, 'submitted', JSON.stringify({ key: 'val' }), 42]);
    });
  });

  describe('getApprovalEvents', () => {
    it('Test 2: should return events ordered by created_at ASC with parsed event_data', async () => {
      mockPool.execute.mockResolvedValue([[
        { id: 1, request_id: 1, event_type: 'submitted', event_data: null, created_at: '2024-01-01T00:00:00Z' },
        { id: 2, request_id: 1, event_type: 'approved', event_data: '{"key":"val"}', created_at: '2024-01-02T00:00:00Z' },
      ], null] as any);
      const result = await (approvalService as any).getApprovalEvents(1);
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('ORDER BY created_at ASC'), [1]);
      expect(result).toHaveLength(2);
      expect(typeof result[1].event_data).toBe('object');
      expect(result[1].event_data).toEqual({ key: 'val' });
    });
  });

  describe('reviewRequest - execute_after_approve', () => {
    it('Test 3: should skip sql execution when execute_after_approve is false, set status to approved only', async () => {
      mockPool.execute.mockResolvedValueOnce([[{ id: 1, instance_id: 1, sql_text: 'SELECT 1', status: 'pending' }]] as any);
      const result = await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 1, execute_after_approve: false });
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
      expect(result.success).toBe(true);
    });

    it('Test 4: should execute sql when execute_after_approve is true (default)', async () => {
      mockPool.execute.mockResolvedValueOnce([[mkPending(1)]] as any);
      vi.mocked(sqlExecutor.executeSql).mockResolvedValue({ success: true, rowsAffected: 5, duration: 100 } as any);
      const result = await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 1 });
      expect(sqlExecutor.executeSql).toHaveBeenCalledWith(1, 'SELECT 1', expect.objectContaining({
        approvalGrant: expect.objectContaining({ approvalRequestId: 1, reviewerId: 1 }),
      }));
      expect(result.success).toBe(true);
    });
  });

  describe('reviewRequest - event writing', () => {
    it('advances the operation lifecycle before invoking the SQL driver', async () => {
      mockPool.execute.mockResolvedValueOnce([[mkPending(1, { sql_text: 'UPDATE x SET y = 1', operation_id: 'operation-1' })]] as any);
      vi.mocked(sqlExecutor.executeSql).mockResolvedValue({ success: true } as any);
      const steps: string[] = [];
      await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 2 }, {
        onClaimed: async () => { steps.push('claimed'); },
        onExecutionStarted: async () => { steps.push('running'); },
        onCompleted: async () => { steps.push('completed'); },
      });
      expect(steps).toEqual(['claimed', 'running', 'completed']);
      expect(sqlExecutor.executeSql).toHaveBeenCalled();
    });

    it('rejects a competing claim before calling the SQL driver', async () => {
      mockPool.execute.mockResolvedValueOnce([[mkPending(1, { sql_text: 'UPDATE x SET y = 1' })]] as any).mockResolvedValueOnce([{ affectedRows: 0 }, null] as any);
      expect(await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 2 })).toEqual({ success: false, error: '审批请求不存在或已被认领' });
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
    });

    it('Test 5: should write approved and executed events to approval_events after approve+execute', async () => {
      mockPool.execute.mockResolvedValueOnce([[mkPending(1)]] as any);
      vi.mocked(sqlExecutor.executeSql).mockResolvedValue({ success: true, rowsAffected: 5, duration: 100 } as any);
      await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 1 });
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), expect.arrayContaining([1, 'approved']));
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), expect.arrayContaining([1, 'executed']));
    });

    it('Test 5b: should write rejected event to approval_events after reject, with review_notes', async () => {
      mockPool.execute.mockResolvedValueOnce([[{ id: 1, instance_id: 1, sql_text: 'SELECT 1', status: 'pending' }]] as any);
      await approvalService.reviewRequest(1, { action: 'reject', reviewed_by: 1, notes: 'Not safe' });
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('UPDATE approval_requests'), ['rejected', 1, 'Not safe', 1, 'pending']);
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), expect.arrayContaining([1, 'rejected']));
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
    });
  });

  describe('batchReview', () => {
    it('Test 6: should process all items sequentially and return per-item results', async () => {
      mockPool.execute
        .mockResolvedValueOnce([[mkPending(1)]] as any)
        .mockResolvedValueOnce([{}, null] as any).mockResolvedValueOnce([{}, null] as any)
        .mockResolvedValueOnce([{}, null] as any).mockResolvedValueOnce([{}, null] as any).mockResolvedValueOnce([{}, null] as any)
        .mockResolvedValueOnce([[{ id: 2, instance_id: 1, sql_text: 'SELECT 2', status: 'pending' }]] as any);
      vi.mocked(sqlExecutor.executeSql).mockResolvedValueOnce({ success: true, rowsAffected: 1, duration: 10 } as any);
      const results = await (approvalService as any).batchReview({
        items: [{ id: 1, action: 'approve', execute_after_approve: true }, { id: 2, action: 'reject', execute_after_approve: false }],
        reviewed_by: 1, notes: 'Batch review',
      });
      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(true);
    });

    it('Test 7: one failure should not block subsequent items (try/catch isolation)', async () => {
      mockPool.execute.mockRejectedValueOnce(new Error('DB connection lost'))
        .mockResolvedValueOnce([[{ id: 2, instance_id: 1, sql_text: 'SELECT 2', status: 'pending' }]] as any);
      const results = await (approvalService as any).batchReview({
        items: [{ id: 1, action: 'approve', execute_after_approve: true }, { id: 2, action: 'approve', execute_after_approve: false }],
        reviewed_by: 1, notes: 'Batch review',
      });
      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(false);
      expect(results[0].error).toBeDefined();
      expect(results[1].success).toBe(true);
    });
  });

  describe('submitForApproval - risk level validation (MAX-341 / #489 + 2026-12-13 P0 non-downgrade floor)', () => {
    const cases: Array<[unknown, string]> = [
      ['low', 'high'], ['medium', 'high'], ['high', 'high'], ['critical', 'critical'],
      ['LOW', 'high'], ['Medium', 'high'], ['HiGh', 'high'], ['CRITICAL', 'critical'],
      ['  high\n', 'high'], ['', 'high'], ['   ', 'high'], [null, 'high'], [undefined, 'high'],
      [[], 'high'], [['low'], 'high'], [{ risk_level: 'low' }, 'high'], [{}, 'high'],
      [true, 'high'], [false, 'high'], [0, 'high'], [1, 'high'], ['unexpected_fixture', 'high'], ['toString', 'high'],
    ];

    it.each(cases)('persists risk %j as %s and keeps the request pending', async (input, expected) => {
      const recommendation = { risk_level: input, recommendation: 'reject', reasoning: 'fixture' };
      vi.mocked(llmService.chatWithTracking).mockResolvedValue({ content: JSON.stringify(recommendation) } as any);
      mockPool.execute.mockResolvedValueOnce([{ insertId: 5 }, null]);
      const result = await approvalService.submitForApproval({ instance_id: 1, sql_text: 'DROP TABLE users', submitted_by: 2 });
      expect(result).toMatchObject({ request_id: 5, requires_approval: true, risk_level: expected });
      expect(mockPool.execute).toHaveBeenCalledWith(
        expect.stringContaining("VALUES (?, ?, ?, ?, ?, 'pending'"),
        [1, 'DROP TABLE users', expect.any(String), expected, JSON.stringify(recommendation), 2, DEFAULT_INSTANCE_ROW.database_name, DEFAULT_TARGET_HASH, null],
      );
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), [5, 'submitted', '{}', 2]);
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), [5, 'ai_reviewed', JSON.stringify({ risk_level: expected, recommendation: 'reject', reasoning: 'fixture' }), 2]);
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
    });

    it('treats unclassified/unsupported statements like VACUUM as high risk (never auto-low)', async () => {
      vi.mocked(llmService.chatWithTracking).mockResolvedValue({ content: '{"risk_level":{"value":"critical"}}' } as any);
      mockPool.execute.mockResolvedValueOnce([{ insertId: 5 }, null]);
      expect(await approvalService.submitForApproval({ instance_id: 1, sql_text: 'VACUUM' })).toMatchObject({ request_id: 5, requires_approval: true, risk_level: 'high' });
    });

    it('keeps plain reads automatically approved without calling the model or database', async () => {
      expect(await approvalService.submitForApproval({ instance_id: 1, sql_text: 'SELECT 1' })).toEqual({ requires_approval: false, auto_approved: true, risk_level: 'low' });
      expect(llmService.chatWithTracking).not.toHaveBeenCalled();
      expect(mockPool.execute).not.toHaveBeenCalled();
    });
  });

  describe('submitForApproval - event writing', () => {
    beforeEach(() => {
      vi.spyOn(crypto, 'createHash').mockReturnValue({ update: vi.fn().mockReturnThis(), digest: vi.fn().mockReturnValue('mockedhash') } as any);
    });

    it('Test 9: should write submitted event after INSERT INTO approval_requests when requestId is available', async () => {
      mockPool.execute.mockResolvedValueOnce([{ insertId: 5 }, null] as any);
      vi.mocked(llmService.chatWithTracking).mockResolvedValue(null as any);
      await approvalService.submitForApproval({ instance_id: 1, sql_text: 'DROP TABLE users', submitted_by: 1 });
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), [5, 'submitted', '{}', 1]);
    });

    it('Test 10: should write ai_reviewed event when AI recommendation exists', async () => {
      mockPool.execute.mockResolvedValueOnce([{ insertId: 5 }, null] as any);
      vi.mocked(llmService.chatWithTracking).mockResolvedValue({ content: '{"risk_level":"critical","recommendation":"reject","reasoning":"Dangerous DROP"}' } as any);
      await approvalService.submitForApproval({ instance_id: 1, sql_text: 'DROP TABLE users', submitted_by: 1 });
      expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_events'), expect.arrayContaining([5, 'ai_reviewed']));
    });

    it.each([['low', 'high'], ['medium', 'high'], ['invalid-level', 'high'], [undefined, 'high'], ['critical', 'critical']])(
      'P0: deterministic high-risk SQL never downgrades when LLM returns %s (expected %s)',
      async (modelLevel, expectedRisk) => {
        mockPool.execute.mockResolvedValueOnce([{ insertId: 9 }, null] as any);
        vi.mocked(llmService.chatWithTracking).mockResolvedValue(
          modelLevel === undefined ? null as any : { content: JSON.stringify({ risk_level: modelLevel, recommendation: 'approve', reasoning: 'test' }) } as any,
        );
        const res = await approvalService.submitForApproval({ instance_id: 1, sql_text: 'DELETE FROM orders', submitted_by: 1 });
        expect(res).toMatchObject({ requires_approval: true, risk_level: expectedRisk });
        expect(mockPool.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO approval_requests'), expect.arrayContaining([expectedRisk]));
      },
    );

    it('P0: keeps deterministic high-risk floor when LLM throws/times out', async () => {
      mockPool.execute.mockResolvedValueOnce([{ insertId: 10 }, null] as any);
      vi.mocked(llmService.chatWithTracking).mockRejectedValue(new Error('LLM timeout'));
      expect(await approvalService.submitForApproval({ instance_id: 1, sql_text: 'DROP TABLE audit_logs', submitted_by: 1 })).toMatchObject({ requires_approval: true, risk_level: 'high' });
    });

    it('P0-A/B/C: fails closed when restrictive driver override disables writes, metadata query fails, binding is missing, or permission is revoked post-claim', async () => {
      process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = 'none';
      mockPool.execute.mockResolvedValueOnce([[mkPending(1, { sql_text: 'UPDATE x SET y = 1' })]] as any);
      expect(await approvalService.reviewRequest(1, { action: 'approve', reviewed_by: 1, execute_after_approve: true })).toMatchObject({ success: false, error: 'SQL_WORKBENCH_WRITE_DISABLED' });
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();

      delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
      mockPool.query.mockRejectedValueOnce(new Error('db metadata unavailable'));
      await expect(approvalService.submitForApproval({ instance_id: 1, sql_text: 'UPDATE x SET y = 1', submitted_by: 1 })).rejects.toThrow('SQL_TARGET_IDENTITY_UNAVAILABLE');

      mockPool.query.mockResolvedValue([[DEFAULT_INSTANCE_ROW], null] as any);
      mockPool.execute.mockResolvedValueOnce([[mkPending(2, { sql_text: 'UPDATE x SET y = 1', target_identity_hash: null })]] as any);
      expect(await approvalService.reviewRequest(2, { action: 'approve', reviewed_by: 1, execute_after_approve: true })).toMatchObject({ success: false, error: 'SQL_TARGET_BINDING_REQUIRED' });
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();

      mockPool.execute.mockResolvedValueOnce([[mkPending(3, { sql_text: 'UPDATE x SET y = 1' })]] as any).mockResolvedValue([{}, null] as any);
      let readOnlyNow = false;
      vi.mocked(actorContextService.loadActiveActor).mockImplementation(async () => createTestActor({
        userId: 1, username: 'dba', roles: ['operator'], permissions: ['approval:approve', 'instance:query'],
        instanceScopes: { 1: readOnlyNow ? 'read-only' : 'read-write' }, requestId: 'unit-test',
      }));
      expect(await approvalService.reviewRequest(3, { action: 'approve', reviewed_by: 1, execute_after_approve: true }, { onExecutionStarted: async () => { readOnlyNow = true; } })).toMatchObject({ success: false, error: 'INSTANCE_SCOPE_REVOKED' });
      expect(sqlExecutor.executeSql).not.toHaveBeenCalled();

      for (const [db, opId] of [['other_db', 'op-mismatch'], ['Test_DB', 'op-case-mismatch']] as const) {
        expect(await approvalService.executePolicyAuthorizedWrite({
          instance_id: 1, db_type: 'mysql', sql_text: `INSERT INTO ${db}.tickets (id) VALUES (5)`,
          actor_id: 1, username: 'dba', target_database: 'test_db', operation_id: opId,
        })).toMatchObject({ success: false, error: 'SQL_TARGET_DATABASE_MISMATCH', execution_result: { executionState: 'not_started' } });
        await expect(approvalService.submitForApproval({ instance_id: 1, sql_text: `UPDATE ${db}.tickets SET archived = 1`, submitted_by: 1, target_database: 'test_db' })).rejects.toThrow('SQL_TARGET_DATABASE_MISMATCH');
      }

      let currentDb = 'test_db';
      mockPool.query.mockImplementation(async () => [[{ ...DEFAULT_INSTANCE_ROW, database_name: currentDb }], null] as any);
      vi.mocked(llmService.chatWithTracking).mockImplementationOnce(async () => { currentDb = 'drifted_db'; return { content: '{"risk_level":"high"}' } as any; });
      await expect(approvalService.submitForApproval({ instance_id: 1, sql_text: 'UPDATE tickets SET archived = 1', submitted_by: 1 })).rejects.toThrow('SQL_TARGET_IDENTITY_DRIFT');

      expect(resolveEffectiveTargetDatabase('oracle', 'orcl', 'slide_user', undefined)).toBe('SLIDE_USER');
      expect(resolveEffectiveTargetDatabase('oracle', 'orcl', 'slide_user', 'APP_SCHEMA')).toBe('APP_SCHEMA');
      expect(targetDatabaseMatches('oracle', 'slide_user', 'SLIDE_USER')).toBe(true);
      expect(targetDatabaseMatches('mysql', 'review_a', 'Review_A')).toBe(false);

      expect(evaluateSqlWritePolicy("INSERT INTO public.tickets (id, note) VALUES (1, 'ok')", 'postgresql', 'postgres')).toMatchObject({ eligibleLowRiskPolicy: true, deterministicRisk: 'low' });
      expect(evaluateSqlWritePolicy("INSERT INTO other_db.public.tickets (id, note) VALUES (1, 'ok')", 'postgresql', 'postgres')).toMatchObject({ eligibleLowRiskPolicy: false, reason: 'QUALIFIED_TARGET_DATABASE_MISMATCH' });
    });
  });
});
