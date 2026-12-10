/**
 * Unit tests for ConsistencyChecker — verifies checkSafe wrapping,
 * notification closure, overview caching, and response shape for key check methods.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Shared mock state ───────────────────────────────────
const mockExecute = vi.fn();
const mockGetConnection = vi.fn();
const mockRelease = vi.fn();
const mockDestroy = vi.fn();
const poolState = vi.hoisted(() => ({ available: true }));

vi.mock('./db-connection', () => ({
  dbConnection: {
    getPool: () => poolState.available ? ({ getConnection: mockGetConnection }) : null,
    isConnected: () => true,
  },
}));

import { ConsistencyChecker } from './consistency-checker';

describe('ConsistencyChecker', () => {
  let checker: ConsistencyChecker;

  beforeEach(() => {
    checker = new ConsistencyChecker();
    vi.clearAllMocks();
    mockGetConnection.mockReset().mockResolvedValue({ execute: mockExecute, release: mockRelease, destroy: mockDestroy });
    poolState.available = true;
  });

  // ── checkSafe wrapper ─────────────────────────────────

  describe('_checkSafe', () => {
    it('returns the check result when fn succeeds', async () => {
      const check: any = { id: 'test', label: 'Test', category: 'test', status: 'pass', severity: 'info', summary: 'ok' };
      const result = await checker._checkSafe(() => Promise.resolve(check), 'test', 'Test', 'test');
      expect(result).toEqual(check);
    });

    it('catches errors and returns fail without throwing', async () => {
      const result = await checker._checkSafe(() => Promise.reject(new Error('Connection refused')), 'test_crash', '崩溃测试', 'test');
      expect(result.id).toBe('test_crash');
      expect(result.status).toBe('fail');
      expect(result.severity).toBe('critical');
      expect(result.summary).toContain('Connection refused');
    });
  });

  describe('resourceHealthTruth', () => {
    it('keeps four unhealthy instances visible in the managed-resource denominator', async () => {
      mockExecute.mockResolvedValueOnce([[
        { id: 1, health_status: 'healthy', latest_metric: new Date() },
        { id: 2, health_status: 'critical', latest_metric: new Date() },
        { id: 3, health_status: 'critical', latest_metric: new Date() },
        { id: 4, health_status: 'critical', latest_metric: new Date() },
        { id: 5, health_status: 'critical', latest_metric: new Date() },
      ], []]);
      mockExecute.mockResolvedValueOnce([[], []]);
      const result = await checker.resourceHealthTruth();
      expect(result.overall).toBe('critical');
      expect(result.managedAvailability).toMatchObject({ numerator: 1, denominator: 5 });
    });

    it('marks per-resource stale metrics degraded even when the resource is healthy', async () => {
      mockExecute.mockResolvedValueOnce([[
        { id: 1, health_status: 'healthy', latest_metric: new Date(Date.now() - 11 * 60_000) },
      ], []]);
      mockExecute.mockResolvedValueOnce([[], []]);
      const result = await checker.resourceHealthTruth();
      expect(result.dataFreshness).toMatchObject({ status: 'critical', numerator: 0, denominator: 1 });
      expect(result.overall).toBe('critical');
    });

    it('uses the same inclusive freshness cutoff for both resource types', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const cutoff = new Date(now - 10 * 60_000);
      mockExecute.mockResolvedValueOnce([[{ id: 1, health_status: 'healthy', latest_metric: cutoff }], []]);
      mockExecute.mockResolvedValueOnce([[{ id: 2, status: 'online', latest_metric: new Date(cutoff.getTime() - 1) }], []]);
      try {
        const result = await checker.resourceHealthTruth();
        expect(result.dataFreshness).toMatchObject({
          status: 'degraded', numerator: 1, denominator: 2, failedRefs: [{ type: 'server', id: 2 }],
        });
        for (const [sql, values] of mockExecute.mock.calls.slice(0, 2)) {
          expect(sql).toContain('AND p.observed_at >= ?');
          expect(values).toEqual([cutoff]);
        }
      } finally {
        clock.mockRestore();
      }
    });
  });

  describe('_checkMetricsFreshness', () => {
    it('uses the exact recent maximum directly and computes age from the captured time', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValue(now + 2_000);
      mockExecute.mockResolvedValueOnce([[{ latest: new Date(now - 60 * 60_000) }], []]);
      try {
        expect(await checker._checkMetricsFreshness()).toMatchObject({
          status: 'warn', summary: '最新指标 60 分钟前（超过 10 分钟阈值）',
        });
        expect(mockExecute).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('AND p.observed_at >= ?'), [new Date(now - 60 * 60_000)],
        );
      } finally {
        clock.mockRestore();
      }
    });

    it('reads history when the recent window is empty and preserves the exact stale age', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      mockExecute.mockResolvedValueOnce([[{ latest: null }], []]);
      mockExecute.mockResolvedValueOnce([[{ latest: new Date(now - 70 * 60_000) }], []]);
      try {
        expect(await checker._checkMetricsFreshness()).toMatchObject({
          status: 'fail', severity: 'major', summary: '最新指标 1.2 小时前',
        });
        expect(mockExecute).toHaveBeenCalledTimes(2);
        expect(mockExecute.mock.calls[0]).toEqual([
          expect.stringContaining('AND p.observed_at >= ?'), [new Date(now - 60 * 60_000)],
        ]);
        expect(mockExecute.mock.calls[1]).toEqual([
          expect.not.stringContaining('AND p.observed_at >= ?'), [],
        ]);
      } finally {
        clock.mockRestore();
      }
    });
  });

  // ── runAllChecks ──────────────────────────────────────

  describe('runAllChecks', () => {
    beforeEach(() => {
      // Default mock: all queries resolve to empty results for deterministic tests
      mockExecute.mockResolvedValue([[], []]);
    });

    it('returns ConsistencyResponse with timestamp, summary, checks, readiness', async () => {
      const result = await checker.runAllChecks();
      expect(result).toHaveProperty('timestamp');
      expect(result).toHaveProperty('summary');
      expect(result).toHaveProperty('checks');
      expect(result).toHaveProperty('readiness');
      expect(result.checks.length).toBe(10);
      expect(result.summary.total).toBe(10);
      const { pass, warn, fail, deferred } = result.summary;
      expect(pass + warn + fail + deferred).toBe(10);
    });

    it('each check has required fields', async () => {
      const result = await checker.runAllChecks();
      for (const check of result.checks) {
        expect(check).toHaveProperty('id');
        expect(check).toHaveProperty('label');
        expect(check).toHaveProperty('category');
        expect(check).toHaveProperty('status');
        expect(check).toHaveProperty('severity');
        expect(check).toHaveProperty('summary');
        expect(['pass', 'warn', 'fail', 'deferred']).toContain(check.status);
        expect(['info', 'minor', 'major', 'critical']).toContain(check.severity);
      }
    });
  });

  // ── _checkNotificationClosure ─────────────────────────

  describe('_checkNotificationClosure', () => {
    it('passes when persisted notification delivery has no open closure issue', async () => {
      mockExecute.mockResolvedValue([[{
        enabled_channels: 1,
        invalid_channels: 0,
        stuck_jobs: 0,
        dead_letter_jobs: 0,
        stale_attempts: 0,
        unpersisted_sent: 0,
      }], []]);

      const result = await checker._checkNotificationClosure();
      expect(result.id).toBe('notification_closure');
      expect(result.status).toBe('pass');
      expect(result.category).toBe('notification');
      expect(result.severity).toBe('info');
      expect(result.summary).toContain('闭环正常');
    });

    it('checks report delivery and preserves legacy history without treating it as a live failure after cutover', async () => {
      vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', 'true');
      const clean = { enabled_channels: 1, invalid_channels: 0, stuck_jobs: 0, dead_letter_jobs: 0, stale_attempts: 0, unpersisted_sent: 1 };
      mockExecute.mockResolvedValueOnce([[clean], []]);
      mockExecute.mockResolvedValueOnce([[{ ...clean, dead_letter_jobs: 1 }], []]);
      try {
        expect(await checker._checkNotificationClosure()).toMatchObject({
          label: '业务通知闭环完成性', status: 'pass', details: { unpersisted_sent: 1 },
        });
        expect(mockExecute.mock.calls[0][0]).toContain("WHERE job_type = 'report.notify'");
        expect(mockExecute.mock.calls[0][0]).not.toContain("WHERE status = 'started' AND finished_at IS NULL AND created_at < NOW() - INTERVAL 5 MINUTE)\n          + ");
        expect(await checker._checkNotificationClosure()).toMatchObject({
          status: 'fail', severity: 'critical', details: { dead_letter_jobs: 1 },
        });
      } finally { vi.unstubAllEnvs(); }
    });

    it('fails when delivery jobs or persisted results are not closed', async () => {
      mockExecute.mockResolvedValue([[{
        enabled_channels: 1,
        invalid_channels: 0,
        stuck_jobs: 2,
        dead_letter_jobs: 1,
        stale_attempts: 1,
        unpersisted_sent: 1,
      }], []]);

      const result = await checker._checkNotificationClosure();
      expect(result.status).toBe('fail');
      expect(result.severity).toBe('critical');
      expect(result.details).toMatchObject({ stuck_jobs: 2, dead_letter_jobs: 1, stale_attempts: 1, unpersisted_sent: 1 });
      expect(result.recommendation).toContain('死信');
    });
  });

  describe('MAX-2 resource observation failures', () => {
    for (const failedSql of ['FROM database_instances di', 'FROM servers s']) {
      it(`preserves diagnostics when ${failedSql} fails and recovers on refresh/expiry`, async () => {
        let failing = true;
        mockExecute.mockImplementation(async (sql: string) => {
          if (failing && sql.includes(failedSql)) throw new Error('private SQL detail');
          if (sql.includes('FROM database_instances di') && sql.includes('latest_metric')) {
            return [[{ id: 1, health_status: 'healthy', latest_metric: new Date() }], []];
          }
          return [[], []];
        });
        const first = await checker.healthOverview();
        expect(first.checks).toHaveLength(10);
        expect(first.summary.total).toBe(10);
        expect(first.truth.managedAvailability).toMatchObject({
          status: 'unknown', numerator: 0, denominator: 0, reason: 'resource_health_query_failed',
        });
        expect(first.truth.dataFreshness.status).toBe('unknown');
        expect(first.truth.workflow.status).toBe('healthy');
        expect(JSON.stringify(first.truth)).not.toContain('private SQL detail');
        expect(await checker.healthOverview()).toBe(first);
        failing = false;
        const recovered = await checker.healthOverview(true);
        expect(recovered.truth.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
        failing = true;
        await checker.healthOverview(true);
        failing = false;
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10_001);
        try {
          expect((await checker.healthOverview()).truth.managedAvailability.status).toBe('healthy');
        } finally { clock.mockRestore(); }
      });
    }

    it('returns all failed checks and unknown resource counts without a pool', async () => {
      poolState.available = false;
      const result = await checker.healthOverview();
      expect(result.summary.fail).toBe(10);
      expect(result.readiness.db_reachable).toBe(false);
      expect(result.truth.managedAvailability).toMatchObject({
        status: 'unknown', numerator: 0, denominator: 0, reason: 'database_pool_unavailable',
      });
      expect(result.truth.workflow.status).toBe('unknown');
    });

    it('keeps successful checks when another consistency check fails', async () => {
      mockExecute.mockResolvedValue([[], []]);
      vi.spyOn(checker, '_checkInstanceCountMatch').mockRejectedValue(new Error('single check failed'));
      vi.spyOn(checker, '_checkCapacitySumMatch').mockResolvedValue({
        id: 'capacity_sum_match', label: 'capacity', category: 'capacity', status: 'pass', severity: 'info', summary: 'ok',
      });
      const result = await checker.healthOverview();
      expect(result.checks.find(c => c.id === 'instance_count_match')?.status).toBe('fail');
      expect(result.checks.find(c => c.id === 'capacity_sum_match')?.status).toBe('pass');
      expect(result.truth).toBeDefined();
    });
  });

  describe('healthOverview', () => {
    it('finishes a shared partial snapshot when a diagnostic query stops responding and recovers on refresh', async () => {
      vi.useFakeTimers();
      let completeRead!: () => void;
      const stuck = new Promise<[unknown[], unknown[]]>(resolve => {
        completeRead = () => resolve([[], []]);
      });
      let unhealthy = true;
      mockExecute.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM database_instances di') && sql.includes('latest_metric')) {
          if (unhealthy) return stuck;
          return [[{ id: 1, health_status: 'healthy', latest_metric: new Date() }], []];
        }
        return [[], []];
      });
      vi.spyOn(checker, '_checkReadiness').mockResolvedValue({
        db_connected: true, db_reachable: true, llm_provider: false, cron_running: false, agent_engine: false,
      });
      const overview = checker.healthOverview();
      const concurrent = checker.healthOverview(true);
      let finished = false;
      void overview.then(() => { finished = true; });
      try {
        await vi.advanceTimersByTimeAsync(6_000);
        expect(finished).toBe(true);
        const snapshot = await overview;
        expect(await concurrent).toBe(snapshot);
        expect(snapshot.summary.total).toBe(10);
        expect(snapshot.readiness.db_reachable).toBe(true);
        expect(snapshot.truth.managedAvailability).toMatchObject({
          status: 'unknown', reason: 'resource_health_query_failed',
        });
        expect(mockDestroy).toHaveBeenCalledTimes(1);
        expect(mockRelease).toHaveBeenCalledTimes(mockGetConnection.mock.calls.length - 1);
        unhealthy = false;
        expect((await checker.healthOverview(true)).truth.managedAvailability).toMatchObject({
          status: 'healthy', numerator: 1, denominator: 1,
        });
      } finally {
        completeRead();
        await overview;
        vi.useRealTimers();
      }
    });

    it('releases a connection acquired after queue timeout without starting its query', async () => {
      vi.useFakeTimers();
      let grant!: () => void;
      const lateConnection = new Promise(resolve => {
        grant = () => resolve({ execute: mockExecute, release: mockRelease, destroy: mockDestroy });
      });
      mockGetConnection.mockImplementationOnce(() => lateConnection);
      const check = expect(checker._checkInstanceCountMatch()).rejects.toThrow('数据库检查超时');
      try {
        await vi.advanceTimersByTimeAsync(2_100);
        await check;
        grant();
        await lateConnection;
        expect(mockExecute).not.toHaveBeenCalled();
        expect(mockRelease).toHaveBeenCalledTimes(1);
        expect(mockDestroy).not.toHaveBeenCalled();
      } finally {
        grant();
        vi.useRealTimers();
      }
    });

    it('coalesces and caches consistency and resource-health queries', async () => {
      const consistency = { timestamp: '2026-08-06T00:00:00.000Z', summary: { pass: 1, warn: 0, fail: 0, deferred: 0, total: 1 }, checks: [], readiness: {} } as any;
      const truth = { overall: 'healthy' } as any;
      const runAllChecks = vi.spyOn(checker, 'runAllChecks').mockResolvedValue(consistency);
      const resourceHealthTruth = vi.spyOn(checker, 'resourceHealthTruth').mockResolvedValue(truth);

      const [first, second] = await Promise.all([checker.healthOverview(), checker.healthOverview()]);
      const cached = await checker.healthOverview();

      expect(first).toEqual({ ...consistency, truth });
      expect(second).toBe(first);
      expect(cached).toBe(first);
      expect(runAllChecks).toHaveBeenCalledTimes(1);
      expect(resourceHealthTruth).toHaveBeenCalledTimes(1);
    });

    it('bypasses the cache on forced refresh', async () => {
      vi.spyOn(checker, 'runAllChecks').mockResolvedValue({ timestamp: '', summary: {}, checks: [], readiness: {} } as any);
      vi.spyOn(checker, 'resourceHealthTruth').mockResolvedValue({ overall: 'healthy' } as any);

      await checker.healthOverview();
      await checker.healthOverview(true);

      expect(checker.runAllChecks).toHaveBeenCalledTimes(2);
      expect(checker.resourceHealthTruth).toHaveBeenCalledTimes(2);
    });
  });

  // ── _checkInstanceCountMatch ──────────────────────────

  describe('_checkInstanceCountMatch', () => {
    it('returns pass when active instances exist', async () => {
      mockExecute.mockResolvedValue([[{ active_count: 5, total_data_size: 100 }], []]);
      const result = await checker._checkInstanceCountMatch();
      expect(result.status).toBe('pass');
      expect(result.summary).toContain('5');
    });

    it('returns fail when no active instances', async () => {
      mockExecute.mockResolvedValue([[{ active_count: 0, total_data_size: 0 }], []]);
      const result = await checker._checkInstanceCountMatch();
      expect(result.status).toBe('fail');
      expect(result.severity).toBe('critical');
    });
  });

  describe('_checkCapacitySumMatch', () => {
    it('checks every managed instance, including inactive instances shown in instance management', async () => {
      mockExecute
        .mockResolvedValueOnce([[{ inst_total: 2.71 }], []])
        .mockResolvedValueOnce([[
          { id: 1, name: 'active-db', inst_size: 0.86, cap_size: 0.86, cap_ts: new Date() },
          { id: 2, name: 'inactive-db', inst_size: 1.85, cap_size: 1.85, cap_ts: new Date() },
        ], []]);

      const result = await checker._checkCapacitySumMatch();

      expect(result.status).toBe('pass');
      expect(mockExecute.mock.calls[0][0]).not.toContain('WHERE status =');
      expect(mockExecute.mock.calls[1][0]).not.toContain("WHERE di.status = 'active'");
    });

    it('warns when a sub-gigabyte difference exceeds stored capacity precision', async () => {
      mockExecute
        .mockResolvedValueOnce([[{ inst_total: 0.86 }], []])
        .mockResolvedValueOnce([[
          { id: 1, name: 'mysql3306', inst_size: 0.86, cap_size: 0.4, cap_ts: new Date() },
        ], []]);

      const result = await checker._checkCapacitySumMatch();

      expect(result.status).toBe('warn');
      expect(result.summary).toContain('不一致');
    });

    it('warns when a zero-sized managed instance has no capacity collection record', async () => {
      mockExecute
        .mockResolvedValueOnce([[{ inst_total: 0 }], []])
        .mockResolvedValueOnce([[
          { id: 1, name: 'new-db', inst_size: 0, cap_size: -1, cap_ts: null },
        ], []]);

      const result = await checker._checkCapacitySumMatch();

      expect(result.status).toBe('warn');
      expect(result.details).toEqual([
        expect.objectContaining({ id: 1, name: 'new-db', cap_size: -1 }),
      ]);
    });
  });

  // ── _checkAlertRuleMetricRefs ─────────────────────────

  describe('_checkAlertRuleMetricRefs', () => {
    it.each(['instance', 'server', 'network_device'])('MAX-8: retains %s metric identity in aggregate failure details', async (target_type) => {
      const invalid = { id: 42, name: 'broken', target_type, metric_name: 'missing_metric' };
      mockExecute.mockImplementation(async (sql: string) => [sql.includes('FROM alert_rules ar') ? [invalid] : [], []]);
      const snapshot = await checker.runAllChecks();
      expect(snapshot.checks.find(check => check.id === 'alert_rule_metric_refs')).toMatchObject({
        status: 'fail', severity: 'major', summary: '1 条告警规则引用了无效指标', details: [invalid],
      });
    });

    it('returns pass when no orphan refs', async () => {
      mockExecute.mockResolvedValue([[], []]);
      const result = await checker._checkAlertRuleMetricRefs();
      expect(result.status).toBe('pass');
    });

    it('returns fail when orphan refs exist', async () => {
      mockExecute.mockResolvedValue([[{ id: 1, name: 'broken', metric_name: 'missing_metric' }], []]);
      const result = await checker._checkAlertRuleMetricRefs();
      expect(result.status).toBe('fail');
      expect(result.summary).toContain('1');
    });
  });

  describe('_checkApprovalEventIntegrity', () => {
    it('reports incomplete approval evidence through the full checker entry', async () => {
      mockExecute.mockImplementation(async (sql: string) => [
        sql.includes('ar.id FROM approval_requests ar') ? [{ id: 17 }] : [], [],
      ]);
      const result = await checker.runAllChecks();
      expect(result.checks.find(check => check.id === 'approval_event_integrity')).toMatchObject({
        status: 'fail', severity: 'major', details: { orphaned_approvals: [{ id: 17 }] },
      });
      expect(result.summary.fail).toBeGreaterThan(0);
    });

    it('preserves the stale pending warning when no terminal evidence is missing', async () => {
      mockExecute.mockResolvedValueOnce([[], []]).mockResolvedValueOnce([[{ id: 18, created_at: '2020-01-01' }], []]);
      expect(await checker._checkApprovalEventIntegrity()).toMatchObject({
        status: 'warn', severity: 'minor', details: { orphaned_approvals: [], old_pending: [{ id: 18, created_at: '2020-01-01' }] },
      });
    });
  });

  // ── Error isolation ───────────────────────────────────

  describe('error isolation', () => {
    it('_checkSafe catches errors and returns structured fail', async () => {
      const result = await checker._checkSafe(() => Promise.reject(new Error('Boom')), 'crash', '崩溃', 'test');
      expect(result.status).toBe('fail');
      expect(result.severity).toBe('critical');
    });

    it('runAllChecks completes all 10 even when one check method throws', async () => {
      mockExecute.mockResolvedValue([[], []]);
      const original = checker._checkInstanceCountMatch;
      checker._checkInstanceCountMatch = () => Promise.reject(new Error('DB error'));
      try {
        const result = await checker.runAllChecks();
        expect(result.checks.length).toBe(10);
        const failedCheck = result.checks.find((c) => c.id === 'instance_count_match');
        expect(failedCheck).toBeDefined();
        expect(failedCheck!.status).toBe('fail');
        expect(failedCheck!.summary).toContain('DB error');
      } finally {
        checker._checkInstanceCountMatch = original;
      }
    });
  });
});
