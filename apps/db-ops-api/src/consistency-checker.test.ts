/**
 * Unit tests for ConsistencyChecker — verifies checkSafe wrapping,
 * HertzBeat-backed resourceHealthTruth, binding/freshness/alert-sync checks,
 * notification closure, overview caching, and response shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HertzBeatBinding } from './monitoring/hertzbeat/bindings.js';
import type { HertzBeatConnection } from './monitoring/hertzbeat/transport.js';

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

const fixtureConnection: HertzBeatConnection = {
  sourceId: 'hb-main',
  origin: 'http://127.0.0.1:18080',
  token: () => 'fixture-token',
};

function makeBinding(kind: 'instance' | 'server', id: number, monitorId = 100 + id): HertzBeatBinding {
  return {
    sourceId: fixtureConnection.sourceId,
    resourceKind: kind,
    resourceId: id,
    resourceHost: `10.0.0.${id}`,
    resourcePort: kind === 'instance' ? 3306 : 22,
    app: kind === 'instance' ? 'mysql' : 'linux',
    monitorId,
    monitorRevision: '2026-12-15T00:00:00Z',
    verifiedFromMs: 1_700_000_000_000,
    monitorHost: `10.0.0.${id}`,
    monitorPort: kind === 'instance' ? 3306 : 22,
    monitorInstance: `10.0.0.${id}:${kind === 'instance' ? 3306 : 22}`,
  };
}

describe('ConsistencyChecker', () => {
  let checker: ConsistencyChecker;

  beforeEach(() => {
    checker = new ConsistencyChecker({
      readConnection: () => undefined,
      readStaticBindings: () => [],
    });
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

  describe('resourceHealthTruth (HertzBeat)', () => {
    it('reports honest unknown when HertzBeat is not configured instead of faking healthy', async () => {
      mockExecute
        .mockResolvedValueOnce([[{ id: 1 }], []])
        .mockResolvedValueOnce([[{ id: 2 }], []])
        .mockResolvedValueOnce([[{ failed: 0 }], []]);
      const result = await checker.resourceHealthTruth();
      expect(result.managedAvailability).toMatchObject({
        status: 'unknown',
        numerator: 0,
        denominator: 2,
        reason: 'hertzbeat_not_configured',
        failedRefs: [{ type: 'instance', id: 1 }, { type: 'server', id: 2 }],
      });
      expect(result.dataFreshness).toMatchObject({
        status: 'unknown',
        numerator: 0,
        denominator: 2,
        reason: 'hertzbeat_not_configured',
      });
      expect(result.overall).toBe('unknown');
    });

    it('keeps four down instances visible in the managed-resource denominator', async () => {
      const bindings = [1, 2, 3, 4, 5].map(id => makeBinding('instance', id));
      const hbChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => bindings,
        endpointMatches: async () => true,
        readMonitoringSummary: async (_conn, binding) => ({
          task: binding.resourceId === 1 ? 'up' : 'down',
          sample: 'fresh',
          sampleAt: Date.now() - 10_000,
        }),
      });
      mockExecute
        .mockResolvedValueOnce([[{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([[{ failed: 0 }], []]);

      const result = await hbChecker.resourceHealthTruth();
      expect(result.overall).toBe('critical');
      expect(result.managedAvailability).toMatchObject({
        status: 'critical', numerator: 1, denominator: 5, reason: 'managed_resource_unavailable',
      });
      expect(result.dataFreshness).toMatchObject({ status: 'healthy', numerator: 5, denominator: 5 });
    });

    it('marks per-resource stale HertzBeat samples critical even when monitor task is up', async () => {
      const hbChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1)],
        endpointMatches: async () => true,
        readMonitoringSummary: async () => ({
          task: 'up', sample: 'stale', sampleAt: Date.now() - 11 * 60_000,
        }),
      });
      mockExecute
        .mockResolvedValueOnce([[{ id: 1 }], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([[{ failed: 0 }], []]);

      const result = await hbChecker.resourceHealthTruth();
      expect(result.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
      expect(result.dataFreshness).toMatchObject({
        status: 'critical', numerator: 0, denominator: 1, reason: 'required_metric_stale_or_missing',
      });
      expect(result.overall).toBe('critical');
    });

    it('distinguishes unbound resources and unreachable HertzBeat monitors honestly', async () => {
      const unboundChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [],
        endpointMatches: async () => true,
        readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: Date.now() }),
      });
      mockExecute
        .mockResolvedValueOnce([[{ id: 1 }], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([[{ failed: 0 }], []]);
      const unbound = await unboundChecker.resourceHealthTruth();
      expect(unbound.managedAvailability).toMatchObject({
        status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitor_unbound',
      });
      expect(unbound.dataFreshness).toMatchObject({
        status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitor_unbound',
      });

      const unreachableChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1)],
        endpointMatches: async () => true,
        readMonitoringSummary: async () => { throw new Error('HERTZBEAT_READ_UNAVAILABLE'); },
      });
      mockExecute
        .mockResolvedValueOnce([[{ id: 1 }], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([[{ failed: 0 }], []]);
      const unreachable = await unreachableChecker.resourceHealthTruth();
      expect(unreachable.managedAvailability).toMatchObject({
        status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitoring_unavailable',
      });
      expect(unreachable.dataFreshness).toMatchObject({
        status: 'unknown', numerator: 0, denominator: 1, reason: 'hertzbeat_monitoring_unavailable',
      });
    });

    it('marks mixed fresh/unbound fleet degraded with exact failedRefs', async () => {
      const hbChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1)],
        endpointMatches: async () => true,
        readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: Date.now() }),
      });
      mockExecute
        .mockResolvedValueOnce([[{ id: 1 }], []])
        .mockResolvedValueOnce([[{ id: 2 }], []])
        .mockResolvedValueOnce([[{ failed: 0 }], []]);
      const result = await hbChecker.resourceHealthTruth();
      expect(result.managedAvailability).toMatchObject({
        status: 'degraded', numerator: 1, denominator: 2, failedRefs: [{ type: 'server', id: 2 }],
      });
      expect(result.dataFreshness).toMatchObject({
        status: 'degraded', numerator: 1, denominator: 2, failedRefs: [{ type: 'server', id: 2 }],
      });
    });
  });

  describe('_checkMetricsFreshness (HertzBeat)', () => {
    it('warns honestly when HertzBeat is unconfigured or has no bindings', async () => {
      expect(await checker._checkMetricsFreshness()).toMatchObject({
        id: 'metrics_freshness', status: 'warn', severity: 'minor',
      });
      const noBindings = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [],
      });
      expect(await noBindings._checkMetricsFreshness()).toMatchObject({
        id: 'metrics_freshness', status: 'warn', severity: 'minor',
      });
    });

    it('passes when all bound HertzBeat monitors report fresh samples', async () => {
      const now = 1_700_000_120_000;
      const hbChecker = new ConsistencyChecker({
        now: () => now,
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1), makeBinding('server', 2)],
        readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: now - 120_000 }),
      });
      const result = await hbChecker._checkMetricsFreshness();
      expect(result).toMatchObject({ status: 'pass', severity: 'info' });
      expect(result.summary).toContain('2/2');
      expect(result.summary).toContain('2.0 分钟前');
    });

    it('warns on partial freshness and fails when all bindings are stale or unreachable', async () => {
      const partial = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1), makeBinding('server', 2)],
        readMonitoringSummary: async (_conn, binding) => binding.resourceId === 1
          ? { task: 'up', sample: 'fresh', sampleAt: Date.now() - 30_000 }
          : { task: 'down', sample: 'stale', sampleAt: Date.now() - 600_000 },
      });
      expect(await partial._checkMetricsFreshness()).toMatchObject({ status: 'warn', severity: 'minor' });

      const unreachable = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1)],
        readMonitoringSummary: async () => { throw new Error('timeout'); },
      });
      expect(await unreachable._checkMetricsFreshness()).toMatchObject({ status: 'fail', severity: 'major' });
    });
  });

  describe('_checkHertzBeatBindingIntegrity', () => {
    it('passes when managed and static bindings are consistent', async () => {
      const hbChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readStaticBindings: () => [makeBinding('server', 2)],
        endpointMatches: async () => true,
      });
      mockExecute.mockResolvedValueOnce([[
        { instance_id: 1, source_id: 'hb-main', state: 'active', monitor_id: 101, has_binding: 1, live_instance_id: 1, lifecycle_state: 'available' },
      ], []]);
      expect(await hbChecker._checkHertzBeatBindingIntegrity()).toMatchObject({
        id: 'hertzbeat_binding_integrity', status: 'pass', severity: 'info',
      });
    });

    it('warns on stuck creating/retiring managed monitors and fails on broken/orphaned/mismatched bindings', async () => {
      mockExecute.mockResolvedValueOnce([[
        { instance_id: 1, source_id: 'hb-main', state: 'creating', monitor_id: null, has_binding: 0, live_instance_id: 1, lifecycle_state: 'available' },
      ], []]);
      expect(await checker._checkHertzBeatBindingIntegrity()).toMatchObject({
        status: 'warn', severity: 'minor',
      });

      const hbChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readStaticBindings: () => [makeBinding('server', 9)],
        endpointMatches: async () => false,
      });
      mockExecute.mockResolvedValueOnce([[
        { instance_id: 2, source_id: 'hb-main', state: 'active', monitor_id: null, has_binding: 0, live_instance_id: null, lifecycle_state: null },
      ], []]);
      const failed = await hbChecker._checkHertzBeatBindingIntegrity();
      expect(failed).toMatchObject({ status: 'fail', severity: 'major' });
      expect(failed.details).toMatchObject({
        broken_active: [{ instance_id: 2, monitor_id: null, has_binding: false }],
        orphaned: [{ instance_id: 2, state: 'active', lifecycle_state: null }],
        mismatched_static: [{ resourceKind: 'server', resourceId: 9, monitorId: 109 }],
      });
    });
  });

  describe('_checkHertzBeatAlertSync', () => {
    it('reports unconfigured, fresh, stale, and unavailable alert sync states honestly', async () => {
      expect(await checker._checkHertzBeatAlertSync()).toMatchObject({
        id: 'hertzbeat_alert_sync', status: 'warn', severity: 'minor',
      });

      const now = 1_700_000_000_000;
      const freshChecker = new ConsistencyChecker({
        now: () => now,
        readConnection: () => fixtureConnection,
        readAlertSync: async () => ({
          upstreamStatus: 'fresh', scanStatus: 'complete', lastSuccessAt: now - 5_000,
          lastCompleteAt: now - 5_000, lastCheckedAt: now - 5_000, observedAt: now,
        }),
      });
      expect(await freshChecker._checkHertzBeatAlertSync()).toMatchObject({ status: 'pass', severity: 'info' });

      const staleChecker = new ConsistencyChecker({
        now: () => now,
        readConnection: () => fixtureConnection,
        readAlertSync: async () => ({
          upstreamStatus: 'stale', scanStatus: 'incomplete', lastSuccessAt: now - 600_000,
          lastCompleteAt: null, lastCheckedAt: now - 600_000, observedAt: now,
        }),
      });
      expect(await staleChecker._checkHertzBeatAlertSync()).toMatchObject({ status: 'warn', severity: 'minor' });

      const failedChecker = new ConsistencyChecker({
        now: () => now,
        readConnection: () => fixtureConnection,
        readAlertSync: async () => ({
          upstreamStatus: 'unavailable', scanStatus: 'unavailable', lastSuccessAt: null,
          lastCompleteAt: null, lastCheckedAt: now - 1_000, observedAt: now,
        }),
      });
      expect(await failedChecker._checkHertzBeatAlertSync()).toMatchObject({ status: 'fail', severity: 'major' });
    });
  });

  // ── runAllChecks & runPlatformChecks ──────────────────

  describe('runAllChecks & runPlatformChecks', () => {
    beforeEach(() => {
      mockExecute.mockResolvedValue([[], []]);
    });

    it('returns ConsistencyResponse with 9 live checks and zero legacy monitoring table queries', async () => {
      const result = await checker.runAllChecks();
      expect(result).toHaveProperty('timestamp');
      expect(result).toHaveProperty('summary');
      expect(result).toHaveProperty('checks');
      expect(result).toHaveProperty('readiness');
      expect(result.checks.length).toBe(9);
      expect(result.summary.total).toBe(9);
      const { pass, warn, fail, deferred } = result.summary;
      expect(pass + warn + fail + deferred).toBe(9);
      const allSql = mockExecute.mock.calls.map(([sql]) => String(sql)).join('\n');
      for (const deadTable of ['metric_rollout', 'metric_policy_bindings', 'metric_publications', 'metric_observations', 'capacity_history', 'alert_rules', 'alert_events']) {
        expect(allSql).not.toContain(deadTable);
      }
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

    it('runPlatformChecks returns PlatformSelfCheck-compatible checks without details', async () => {
      const result = await checker.runPlatformChecks();
      expect(result.checkedAt).toEqual(expect.any(String));
      expect(result.checks.length).toBe(7);
      expect(result.checks.map(c => c.id)).toContain('hertzbeat_binding_integrity');
      for (const check of result.checks) {
        expect(check).not.toHaveProperty('details');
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

    it('checks report delivery and preserves legacy history without treating it as a live failure', async () => {
      const clean = { enabled_channels: 1, invalid_channels: 0, stuck_jobs: 0, dead_letter_jobs: 0, stale_attempts: 0, unpersisted_sent: 1 };
      mockExecute.mockResolvedValueOnce([[clean], []]);
      mockExecute.mockResolvedValueOnce([[{ ...clean, dead_letter_jobs: 1 }], []]);
      expect(await checker._checkNotificationClosure()).toMatchObject({
        label: '业务通知闭环完成性', status: 'pass', details: { unpersisted_sent: 1 },
      });
      expect(mockExecute.mock.calls[0][0]).toContain("WHERE job_type = 'report.notify'");
      expect(await checker._checkNotificationClosure()).toMatchObject({
        status: 'fail', severity: 'critical', details: { dead_letter_jobs: 1 },
      });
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
        let nowMs = 1_700_000_000_000;
        const hbChecker = new ConsistencyChecker({
          now: () => nowMs,
          readConnection: () => fixtureConnection,
          readBindings: async () => [makeBinding('instance', 1)],
          endpointMatches: async () => true,
          readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: nowMs - 10_000 }),
          readAlertSync: async () => ({
            upstreamStatus: 'fresh', scanStatus: 'complete', lastSuccessAt: nowMs - 5_000,
            lastCompleteAt: nowMs - 5_000, lastCheckedAt: nowMs - 5_000, observedAt: nowMs,
          }),
        });
        let failing = true;
        mockExecute.mockImplementation(async (sql: string) => {
          if (failing && sql.includes(failedSql)) throw new Error('private SQL detail');
          if (sql.includes('FROM database_instances di')) {
            return [[{ id: 1 }], []];
          }
          return [[], []];
        });
        const first = await hbChecker.healthOverview();
        expect(first.checks).toHaveLength(9);
        expect(first.summary.total).toBe(9);
        expect(first.truth.managedAvailability).toMatchObject({
          status: 'unknown', numerator: 0, denominator: 0, reason: 'resource_health_query_failed',
        });
        expect(first.truth.dataFreshness.status).toBe('unknown');
        expect(first.truth.workflow.status).toBe('healthy');
        expect(JSON.stringify(first.truth)).not.toContain('private SQL detail');
        expect(await hbChecker.healthOverview()).toBe(first);
        failing = false;
        const recovered = await hbChecker.healthOverview(true);
        expect(recovered.truth.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
        failing = true;
        await hbChecker.healthOverview(true);
        failing = false;
        nowMs += 10_001;
        expect((await hbChecker.healthOverview()).truth.managedAvailability.status).toBe('healthy');
      });
    }

    it('returns all failed checks and unknown resource counts without a pool', async () => {
      poolState.available = false;
      const result = await checker.healthOverview();
      expect(result.summary.fail).toBe(9);
      expect(result.readiness.db_reachable).toBe(false);
      expect(result.truth.managedAvailability).toMatchObject({
        status: 'unknown', numerator: 0, denominator: 0, reason: 'database_pool_unavailable',
      });
      expect(result.truth.workflow.status).toBe('unknown');
    });

    it('keeps successful checks when another consistency check fails', async () => {
      mockExecute.mockResolvedValue([[], []]);
      vi.spyOn(checker, '_checkInstanceCountMatch').mockRejectedValue(new Error('single check failed'));
      vi.spyOn(checker, '_checkHertzBeatBindingIntegrity').mockResolvedValue({
        id: 'hertzbeat_binding_integrity', label: 'binding', category: 'platform', status: 'pass', severity: 'info', summary: 'ok',
      });
      const result = await checker.healthOverview();
      expect(result.checks.find(c => c.id === 'instance_count_match')?.status).toBe('fail');
      expect(result.checks.find(c => c.id === 'hertzbeat_binding_integrity')?.status).toBe('pass');
      expect(result.truth).toBeDefined();
    });
  });

  describe('healthOverview', () => {
    it('finishes a shared partial snapshot when a diagnostic query stops responding and recovers on refresh', async () => {
      vi.useFakeTimers();
      const hbChecker = new ConsistencyChecker({
        readConnection: () => fixtureConnection,
        readBindings: async () => [makeBinding('instance', 1)],
        endpointMatches: async () => true,
        readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: Date.now() }),
        readAlertSync: async () => ({
          upstreamStatus: 'fresh', scanStatus: 'complete', lastSuccessAt: Date.now(),
          lastCompleteAt: Date.now(), lastCheckedAt: Date.now(), observedAt: Date.now(),
        }),
      });
      let completeRead!: () => void;
      const stuck = new Promise<[unknown[], unknown[]]>(resolve => {
        completeRead = () => resolve([[], []]);
      });
      let unhealthy = true;
      mockExecute.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM database_instances di')) {
          if (unhealthy) return stuck;
          return [[{ id: 1 }], []];
        }
        return [[], []];
      });
      vi.spyOn(hbChecker, '_checkReadiness').mockResolvedValue({
        db_connected: true, db_reachable: true, llm_provider: false, cron_running: false, agent_engine: false,
      });
      const overview = hbChecker.healthOverview();
      const concurrent = hbChecker.healthOverview(true);
      let finished = false;
      void overview.then(() => { finished = true; });
      try {
        await vi.advanceTimersByTimeAsync(6_000);
        expect(finished).toBe(true);
        const snapshot = await overview;
        expect(await concurrent).toBe(snapshot);
        expect(snapshot.summary.total).toBe(9);
        expect(snapshot.readiness.db_reachable).toBe(true);
        expect(snapshot.truth.managedAvailability).toMatchObject({
          status: 'unknown', reason: 'resource_health_query_failed',
        });
        expect(mockDestroy).toHaveBeenCalledTimes(1);
        expect(mockRelease).toHaveBeenCalledTimes(mockGetConnection.mock.calls.length - 1);
        unhealthy = false;
        expect((await hbChecker.healthOverview(true)).truth.managedAvailability).toMatchObject({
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
    it('returns pass when active instances exist without reading data_size_gb', async () => {
      mockExecute.mockResolvedValue([[{ active_count: 5 }], []]);
      const result = await checker._checkInstanceCountMatch();
      expect(result.status).toBe('pass');
      expect(result.summary).toContain('5');
      expect(mockExecute.mock.calls[0][0]).not.toContain('data_size_gb');
    });

    it('returns fail when no active instances', async () => {
      mockExecute.mockResolvedValue([[{ active_count: 0 }], []]);
      const result = await checker._checkInstanceCountMatch();
      expect(result.status).toBe('fail');
      expect(result.severity).toBe('critical');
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

    it('runAllChecks completes all 9 checks even when one check method throws', async () => {
      mockExecute.mockResolvedValue([[], []]);
      const original = checker._checkInstanceCountMatch;
      checker._checkInstanceCountMatch = () => Promise.reject(new Error('DB error'));
      try {
        const result = await checker.runAllChecks();
        expect(result.checks.length).toBe(9);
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
