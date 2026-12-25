import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../tests/helpers/index.js';
import type { HertzBeatBinding } from './monitoring/hertzbeat/bindings.js';
import type { HertzBeatConnection } from './monitoring/hertzbeat/transport.js';

const mockExecute = vi.fn(), mockGetConnection = vi.fn(), mockRelease = vi.fn(), mockDestroy = vi.fn();
const poolState = vi.hoisted(() => ({ available: true }));

vi.mock('./db-connection', () => ({
  dbConnection: { getPool: () => (poolState.available ? { getConnection: mockGetConnection } : null), isConnected: () => true },
}));

import { ConsistencyChecker } from './consistency-checker';

const fixtureConnection: HertzBeatConnection = { sourceId: 'hb-main', origin: 'http://127.0.0.1:18080', token: () => 'fixture-token' };

const makeBinding = (kind: 'instance' | 'server', id: number, monitorId = 100 + id): HertzBeatBinding => {
  const port = kind === 'instance' ? 3306 : 22;
  return {
    sourceId: fixtureConnection.sourceId, resourceKind: kind, resourceId: id, resourceHost: `10.0.0.${id}`, resourcePort: port,
    app: kind === 'instance' ? 'mysql' : 'linux', monitorId, monitorRevision: '2026-12-15T00:00:00Z',
    verifiedFromMs: 1_700_000_000_000, monitorHost: `10.0.0.${id}`, monitorPort: port, monitorInstance: `10.0.0.${id}:${port}`,
  };
};

const mkHbChecker = (opts: ConstructorParameters<typeof ConsistencyChecker>[0] = {}) => new ConsistencyChecker({
  readConnection: () => fixtureConnection, readBindings: async () => [makeBinding('instance', 1)], endpointMatches: async () => true,
  readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: Date.now() }), ...opts,
});

const mkFreshSync = (now = Date.now()) => ({ upstreamStatus: 'fresh', scanStatus: 'complete', lastSuccessAt: now - 5_000, lastCompleteAt: now - 5_000, lastCheckedAt: now - 5_000, observedAt: now });
const mockFleet = (instIds: number[], srvIds: number[] = [], failed = 0) => mockExecute
  .mockResolvedValueOnce([instIds.map(id => ({ id })), []]).mockResolvedValueOnce([srvIds.map(id => ({ id })), []]).mockResolvedValueOnce([[{ failed }], []]);

describe('ConsistencyChecker', () => {
  let checker: ConsistencyChecker;

  beforeEach(() => {
    checker = new ConsistencyChecker({ readConnection: () => undefined, readStaticBindings: () => [] });
    vi.clearAllMocks();
    mockGetConnection.mockReset().mockResolvedValue({ execute: mockExecute, release: mockRelease, destroy: mockDestroy });
    poolState.available = true;
  });

  describe('_checkSafe', () => {
    it('returns the check result when fn succeeds', async () => {
      const check: any = { id: 'test', label: 'Test', category: 'test', status: 'pass', severity: 'info', summary: 'ok' };
      expect(await checker._checkSafe(() => Promise.resolve(check), 'test', 'Test', 'test')).toEqual(check);
    });

    it('catches errors and returns fail without throwing', async () => {
      const result = await checker._checkSafe(() => Promise.reject(new Error('Connection refused')), 'test_crash', '崩溃测试', 'test');
      expect(result).toMatchObject({ id: 'test_crash', status: 'fail', severity: 'critical' }); expect(result.summary).toContain('Connection refused');
    });
  });

  describe('resourceHealthTruth (HertzBeat)', () => {
    it('reports honest unknown when HertzBeat is not configured instead of faking healthy', async () => {
      mockFleet([1], [2]);
      const result = await checker.resourceHealthTruth();
      expect(result.managedAvailability).toMatchObject({ status: 'unknown', numerator: 0, denominator: 2, reason: 'hertzbeat_not_configured', failedRefs: [{ type: 'instance', id: 1 }, { type: 'server', id: 2 }] });
      expect(result.dataFreshness).toMatchObject({ status: 'unknown', numerator: 0, denominator: 2, reason: 'hertzbeat_not_configured' });
      expect(result.overall).toBe('unknown');
    });

    it('keeps four down instances visible in the managed-resource denominator', async () => {
      const hbChecker = mkHbChecker({
        readBindings: async () => [1, 2, 3, 4, 5].map(id => makeBinding('instance', id)),
        readMonitoringSummary: async (_c, b) => ({ task: b.resourceId === 1 ? 'up' : 'down', sample: 'fresh', sampleAt: Date.now() - 10_000 }),
      });
      mockFleet([1, 2, 3, 4, 5]);
      const result = await hbChecker.resourceHealthTruth();
      expect(result.overall).toBe('critical');
      expect(result.managedAvailability).toMatchObject({ status: 'critical', numerator: 1, denominator: 5, reason: 'managed_resource_unavailable' });
      expect(result.dataFreshness).toMatchObject({ status: 'healthy', numerator: 5, denominator: 5 });
    });

    it('marks per-resource stale HertzBeat samples critical even when monitor task is up', async () => {
      mockFleet([1]);
      const result = await mkHbChecker({ readMonitoringSummary: async () => ({ task: 'up', sample: 'stale', sampleAt: Date.now() - 11 * 60_000 }) }).resourceHealthTruth();
      expect(result.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
      expect(result.dataFreshness).toMatchObject({ status: 'critical', numerator: 0, denominator: 1, reason: 'required_metric_stale_or_missing' });
      expect(result.overall).toBe('critical');
    });

    it('distinguishes unbound resources and unreachable HertzBeat monitors honestly', async () => {
      mockFleet([1]);
      const unbound = await mkHbChecker({ readBindings: async () => [] }).resourceHealthTruth();
      expect(unbound.managedAvailability).toMatchObject({ status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitor_unbound' });
      expect(unbound.dataFreshness).toMatchObject({ status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitor_unbound' });
      mockFleet([1]);
      const unreachable = await mkHbChecker({ readMonitoringSummary: async () => { throw new Error('HERTZBEAT_READ_UNAVAILABLE'); } }).resourceHealthTruth();
      expect(unreachable.managedAvailability).toMatchObject({ status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitoring_unavailable' });
      expect(unreachable.dataFreshness).toMatchObject({ status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitoring_unavailable' });
    });

    it('marks mixed fresh/unbound fleet degraded with exact failedRefs', async () => {
      mockFleet([1], [2]);
      const result = await mkHbChecker().resourceHealthTruth();
      expect(result.managedAvailability).toMatchObject({ status: 'degraded', numerator: 1, denominator: 2, failedRefs: [{ type: 'server', id: 2 }] });
      expect(result.dataFreshness).toMatchObject({ status: 'degraded', numerator: 1, denominator: 2, failedRefs: [{ type: 'server', id: 2 }] });
    });
  });

  describe('_checkMetricsFreshness (HertzBeat)', () => {
    it('warns honestly when HertzBeat is unconfigured or has no bindings', async () => {
      expect(await checker._checkMetricsFreshness()).toMatchObject({ id: 'metrics_freshness', status: 'warn', severity: 'minor' });
      expect(await mkHbChecker({ readBindings: async () => [] })._checkMetricsFreshness()).toMatchObject({ id: 'metrics_freshness', status: 'warn', severity: 'minor' });
    });

    it('passes when all bound HertzBeat monitors report fresh samples', async () => {
      const now = 1_700_000_120_000;
      const result = await mkHbChecker({ now: () => now, readBindings: async () => [makeBinding('instance', 1), makeBinding('server', 2)], readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: now - 120_000 }) })._checkMetricsFreshness();
      expect(result).toMatchObject({ status: 'pass', severity: 'info' }); expect(result.summary).toContain('2/2'); expect(result.summary).toContain('2.0 分钟前');
    });

    it('warns on partial freshness and fails when all bindings are stale or unreachable', async () => {
      const partial = mkHbChecker({
        readBindings: async () => [makeBinding('instance', 1), makeBinding('server', 2)],
        readMonitoringSummary: async (_c, b) => (b.resourceId === 1 ? { task: 'up', sample: 'fresh', sampleAt: Date.now() - 30_000 } : { task: 'down', sample: 'stale', sampleAt: Date.now() - 600_000 }),
      });
      expect(await partial._checkMetricsFreshness()).toMatchObject({ status: 'warn', severity: 'minor' });
      expect(await mkHbChecker({ readMonitoringSummary: async () => { throw new Error('timeout'); } })._checkMetricsFreshness()).toMatchObject({ status: 'fail', severity: 'major' });
    });
  });

  describe('_checkHertzBeatBindingIntegrity', () => {
    it('passes when 188 resource-table bindings are consistent', async () => {
      mockExecute.mockResolvedValueOnce([[{ id: 1, lifecycle_state: 'available', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 101, hertzbeat_app: 'mysql' }], []])
        .mockResolvedValueOnce([[{ id: 2, lifecycle_state: 'available', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 102, hertzbeat_app: 'linux' }], []]).mockResolvedValueOnce([[], []]);
      expect(await checker._checkHertzBeatBindingIntegrity()).toMatchObject({ id: 'hertzbeat_binding_integrity', status: 'pass', severity: 'info' });
    });

    it('warns on stuck creating or degraded bindings and fails on broken or orphaned bindings', async () => {
      mockExecute.mockResolvedValueOnce([[{ id: 1, lifecycle_state: 'available', hertzbeat_sync_status: 'creating', hertzbeat_monitor_id: null, hertzbeat_app: null }], []]).mockResolvedValueOnce([[], []]).mockResolvedValueOnce([[], []]);
      expect(await checker._checkHertzBeatBindingIntegrity()).toMatchObject({ status: 'warn', severity: 'minor' });

      mockExecute.mockResolvedValueOnce([[{ id: 2, lifecycle_state: 'available', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: null, hertzbeat_app: 'mysql' }], []])
        .mockResolvedValueOnce([[{ id: 9, lifecycle_state: 'deleted', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 109, hertzbeat_app: 'linux' }], []]).mockResolvedValueOnce([[], []]);
      expect(await checker._checkHertzBeatBindingIntegrity()).toMatchObject({
        status: 'fail', severity: 'major',
        details: { broken_active: [{ kind: 'instance', id: 2, monitor_id: null, app: 'mysql' }], orphaned: [{ kind: 'server', id: 9, state: 'synced', lifecycle_state: 'deleted' }] },
      });
    });
  });

  describe('_checkHertzBeatAlertSync', () => {
    it('reports unconfigured, fresh, stale, and unavailable alert sync states honestly', async () => {
      expect(await checker._checkHertzBeatAlertSync()).toMatchObject({ id: 'hertzbeat_alert_sync', status: 'warn', severity: 'minor' });
      const now = 1_700_000_000_000;
      for (const [sync, expected] of [
        [mkFreshSync(now), { status: 'pass', severity: 'info' }],
        [{ upstreamStatus: 'stale', scanStatus: 'incomplete', lastSuccessAt: now - 600_000, lastCompleteAt: null, lastCheckedAt: now - 600_000, observedAt: now }, { status: 'warn', severity: 'minor' }],
        [{ upstreamStatus: 'unavailable', scanStatus: 'unavailable', lastSuccessAt: null, lastCompleteAt: null, lastCheckedAt: now - 1_000, observedAt: now }, { status: 'fail', severity: 'major' }],
      ] as const) expect(await mkHbChecker({ now: () => now, readAlertSync: async () => sync as any })._checkHertzBeatAlertSync()).toMatchObject(expected);
    });
  });

  describe('runAllChecks & runPlatformChecks', () => {
    beforeEach(() => { mockExecute.mockResolvedValue([[], []]); });

    it('returns ConsistencyResponse with 9 live checks and zero legacy monitoring table queries', async () => {
      const result = await checker.runAllChecks();
      for (const k of ['timestamp', 'summary', 'checks', 'readiness']) expect(result).toHaveProperty(k);
      expect(result.checks.length).toBe(9); expect(result.summary.total).toBe(9);
      const { pass, warn, fail, deferred } = result.summary; expect(pass + warn + fail + deferred).toBe(9);
      const allSql = mockExecute.mock.calls.map(([sql]) => String(sql)).join('\n');
      for (const dead of ['metric_rollout', 'metric_policy_bindings', 'metric_publications', 'metric_observations', 'capacity_history', 'alert_rules', 'alert_events']) expect(allSql).not.toContain(dead);
    });

    it('each check has required fields', async () => {
      for (const check of (await checker.runAllChecks()).checks) {
        for (const k of ['id', 'label', 'category', 'status', 'severity', 'summary']) expect(check).toHaveProperty(k);
        expect(['pass', 'warn', 'fail', 'deferred']).toContain(check.status); expect(['info', 'minor', 'major', 'critical']).toContain(check.severity);
      }
    });

    it('runPlatformChecks returns PlatformSelfCheck-compatible checks without details', async () => {
      const result = await checker.runPlatformChecks();
      expect(result.checkedAt).toEqual(expect.any(String)); expect(result.checks.length).toBe(7);
      expect(result.checks.map(c => c.id)).toContain('hertzbeat_binding_integrity');
      for (const check of result.checks) expect(check).not.toHaveProperty('details');
    });
  });

  describe('_checkNotificationClosure', () => {
    const clean = { enabled_channels: 1, invalid_channels: 0, stuck_jobs: 0, dead_letter_jobs: 0, stale_attempts: 0, unpersisted_sent: 0 };

    it('passes when persisted notification delivery has no open closure issue', async () => {
      mockExecute.mockResolvedValue([[clean], []]);
      const result = await checker._checkNotificationClosure();
      expect(result).toMatchObject({ id: 'notification_closure', status: 'pass', category: 'notification', severity: 'info' }); expect(result.summary).toContain('闭环正常');
    });

    it('checks report delivery and preserves legacy history without treating it as a live failure', async () => {
      mockExecute.mockResolvedValueOnce([[{ ...clean, unpersisted_sent: 1 }], []]).mockResolvedValueOnce([[{ ...clean, unpersisted_sent: 1, dead_letter_jobs: 1 }], []]);
      expect(await checker._checkNotificationClosure()).toMatchObject({ label: '业务通知闭环完成性', status: 'pass', details: { unpersisted_sent: 1 } });
      expect(mockExecute.mock.calls[0][0]).toContain("WHERE job_type = 'report.notify'");
      expect(await checker._checkNotificationClosure()).toMatchObject({ status: 'fail', severity: 'critical', details: { dead_letter_jobs: 1 } });
    });

    it('fails when delivery jobs or persisted results are not closed', async () => {
      mockExecute.mockResolvedValue([[{ ...clean, stuck_jobs: 2, dead_letter_jobs: 1, stale_attempts: 1, unpersisted_sent: 1 }], []]);
      const result = await checker._checkNotificationClosure();
      expect(result).toMatchObject({ status: 'fail', severity: 'critical', details: { stuck_jobs: 2, dead_letter_jobs: 1, stale_attempts: 1, unpersisted_sent: 1 } });
      expect(result.recommendation).toContain('死信');
    });
  });

  describe('MAX-2 resource observation failures', () => {
    it.each(['FROM database_instances di', 'FROM servers s'])('preserves diagnostics when %s fails and recovers on refresh/expiry', async (failedSql) => {
      let nowMs = 1_700_000_000_000, failing = true;
      const hbChecker = mkHbChecker({ now: () => nowMs, readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: nowMs - 10_000 }), readAlertSync: async () => mkFreshSync(nowMs) as any });
      mockExecute.mockImplementation(async (sql: string) => { if (failing && sql.includes(failedSql)) throw new Error('private SQL detail'); return sql.includes('FROM database_instances di') ? [[{ id: 1 }], []] : [[], []]; });
      const first = await hbChecker.healthOverview();
      expect(first.checks).toHaveLength(9); expect(first.summary.total).toBe(9);
      expect(first.truth.managedAvailability).toMatchObject({ status: 'unknown', numerator: 0, denominator: 0, reason: 'resource_health_query_failed' });
      expect(first.truth.dataFreshness.status).toBe('unknown'); expect(first.truth.workflow.status).toBe('healthy');
      expect(JSON.stringify(first.truth)).not.toContain('private SQL detail'); expect(await hbChecker.healthOverview()).toBe(first);
      failing = false; expect((await hbChecker.healthOverview(true)).truth.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
      failing = true; await hbChecker.healthOverview(true); failing = false; nowMs += 10_001;
      expect((await hbChecker.healthOverview()).truth.managedAvailability.status).toBe('healthy');
    });

    it('returns all failed checks and unknown resource counts without a pool', async () => {
      poolState.available = false;
      const result = await checker.healthOverview();
      expect(result.summary.fail).toBe(9); expect(result.readiness.db_reachable).toBe(false);
      expect(result.truth.managedAvailability).toMatchObject({ status: 'unknown', numerator: 0, denominator: 0, reason: 'database_pool_unavailable' });
      expect(result.truth.workflow.status).toBe('unknown');
    });

    it('keeps successful checks when another consistency check fails', async () => {
      mockExecute.mockResolvedValue([[], []]);
      vi.spyOn(checker, '_checkInstanceCountMatch').mockRejectedValue(new Error('single check failed'));
      vi.spyOn(checker, '_checkHertzBeatBindingIntegrity').mockResolvedValue({ id: 'hertzbeat_binding_integrity', label: 'binding', category: 'platform', status: 'pass', severity: 'info', summary: 'ok' });
      const result = await checker.healthOverview();
      expect(result.checks.find(c => c.id === 'instance_count_match')?.status).toBe('fail');
      expect(result.checks.find(c => c.id === 'hertzbeat_binding_integrity')?.status).toBe('pass'); expect(result.truth).toBeDefined();
    });
  });

  describe('healthOverview', () => {
    it('finishes a shared partial snapshot when a diagnostic query stops responding and recovers on refresh', async () => {
      vi.useFakeTimers();
      const hbChecker = mkHbChecker({ readAlertSync: async () => mkFreshSync() as any }), stuck = createDeferred<[unknown[], unknown[]]>();
      let unhealthy = true, finished = false;
      mockExecute.mockImplementation(async (sql: string) => (sql.includes('FROM database_instances di') ? (unhealthy ? stuck.promise : [[{ id: 1 }], []]) : [[], []]));
      vi.spyOn(hbChecker, '_checkReadiness').mockResolvedValue({ db_connected: true, db_reachable: true, llm_provider: false, cron_running: false, agent_engine: false });
      const overview = hbChecker.healthOverview(), concurrent = hbChecker.healthOverview(true);
      void overview.then(() => { finished = true; });
      try {
        await vi.advanceTimersByTimeAsync(6_000); expect(finished).toBe(true);
        const snapshot = await overview; expect(await concurrent).toBe(snapshot);
        expect(snapshot.summary.total).toBe(9); expect(snapshot.readiness.db_reachable).toBe(true);
        expect(snapshot.truth.managedAvailability).toMatchObject({ status: 'unknown', reason: 'resource_health_query_failed' });
        expect(mockDestroy).toHaveBeenCalledTimes(1); expect(mockRelease).toHaveBeenCalledTimes(mockGetConnection.mock.calls.length - 1);
        unhealthy = false; expect((await hbChecker.healthOverview(true)).truth.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
      } finally { stuck.resolve([[], []]); await overview; vi.useRealTimers(); }
    });

    it('releases a connection acquired after queue timeout without starting its query', async () => {
      vi.useFakeTimers();
      const late = createDeferred<unknown>(); mockGetConnection.mockImplementationOnce(() => late.promise);
      const check = expect(checker._checkInstanceCountMatch()).rejects.toThrow('数据库检查超时');
      try {
        await vi.advanceTimersByTimeAsync(2_100); await check;
        late.resolve({ execute: mockExecute, release: mockRelease, destroy: mockDestroy }); await late.promise;
        expect(mockExecute).not.toHaveBeenCalled(); expect(mockRelease).toHaveBeenCalledTimes(1); expect(mockDestroy).not.toHaveBeenCalled();
      } finally { late.resolve({ execute: mockExecute, release: mockRelease, destroy: mockDestroy }); vi.useRealTimers(); }
    });

    it('coalesces and caches consistency and resource-health queries', async () => {
      const consistency = { timestamp: '2026-08-06T00:00:00.000Z', summary: { pass: 1, warn: 0, fail: 0, deferred: 0, total: 1 }, checks: [], readiness: {} } as any, truth = { overall: 'healthy' } as any;
      const runAllChecks = vi.spyOn(checker, 'runAllChecks').mockResolvedValue(consistency), resourceHealthTruth = vi.spyOn(checker, 'resourceHealthTruth').mockResolvedValue(truth);
      const [first, second] = await Promise.all([checker.healthOverview(), checker.healthOverview()]);
      expect(first).toEqual({ ...consistency, truth }); expect(second).toBe(first); expect(await checker.healthOverview()).toBe(first);
      expect(runAllChecks).toHaveBeenCalledTimes(1); expect(resourceHealthTruth).toHaveBeenCalledTimes(1);
    });

    it('bypasses the cache on forced refresh', async () => {
      vi.spyOn(checker, 'runAllChecks').mockResolvedValue({ timestamp: '', summary: {}, checks: [], readiness: {} } as any);
      vi.spyOn(checker, 'resourceHealthTruth').mockResolvedValue({ overall: 'healthy' } as any);
      await checker.healthOverview(); await checker.healthOverview(true);
      expect(checker.runAllChecks).toHaveBeenCalledTimes(2); expect(checker.resourceHealthTruth).toHaveBeenCalledTimes(2);
    });
  });

  describe('_checkInstanceCountMatch', () => {
    it('returns pass when active instances exist without reading data_size_gb', async () => {
      mockExecute.mockResolvedValue([[{ active_count: 5 }], []]);
      const result = await checker._checkInstanceCountMatch();
      expect(result.status).toBe('pass'); expect(result.summary).toContain('5'); expect(mockExecute.mock.calls[0][0]).not.toContain('data_size_gb');
    });

    it('returns fail when no active instances', async () => {
      mockExecute.mockResolvedValue([[{ active_count: 0 }], []]);
      expect(await checker._checkInstanceCountMatch()).toMatchObject({ status: 'fail', severity: 'critical' });
    });
  });

  describe('_checkApprovalEventIntegrity', () => {
    it('reports incomplete approval evidence through the full checker entry', async () => {
      mockExecute.mockImplementation(async (sql: string) => [sql.includes('ar.id FROM approval_requests ar') ? [{ id: 17 }] : [], []]);
      const result = await checker.runAllChecks();
      expect(result.checks.find(c => c.id === 'approval_event_integrity')).toMatchObject({ status: 'fail', severity: 'major', details: { orphaned_approvals: [{ id: 17 }] } });
      expect(result.summary.fail).toBeGreaterThan(0);
    });

    it('preserves the stale pending warning when no terminal evidence is missing', async () => {
      mockExecute.mockResolvedValueOnce([[], []]).mockResolvedValueOnce([[{ id: 18, created_at: '2020-01-01' }], []]);
      expect(await checker._checkApprovalEventIntegrity()).toMatchObject({ status: 'warn', severity: 'minor', details: { orphaned_approvals: [], old_pending: [{ id: 18, created_at: '2020-01-01' }] } });
    });
  });

  describe('error isolation', () => {
    it('_checkSafe catches errors and returns structured fail', async () => {
      expect(await checker._checkSafe(() => Promise.reject(new Error('Boom')), 'crash', '崩溃', 'test')).toMatchObject({ status: 'fail', severity: 'critical' });
    });

    it('runAllChecks completes all 9 checks even when one check method throws', async () => {
      mockExecute.mockResolvedValue([[], []]);
      const original = checker._checkInstanceCountMatch; checker._checkInstanceCountMatch = () => Promise.reject(new Error('DB error'));
      try {
        const result = await checker.runAllChecks();
        expect(result.checks.length).toBe(9);
        const failedCheck = result.checks.find(c => c.id === 'instance_count_match');
        expect(failedCheck).toBeDefined(); expect(failedCheck!.status).toBe('fail'); expect(failedCheck!.summary).toContain('DB error');
      } finally { checker._checkInstanceCountMatch = original; }
    });
  });
});
