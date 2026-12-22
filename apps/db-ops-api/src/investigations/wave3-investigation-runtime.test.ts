import { describe, expect, it, vi } from 'vitest';
import {
  COMPOSITE_INVESTIGATION_PROFILE,
  INVESTIGATION_PROFILES,
  MULTI_RESOURCE_INVESTIGATION_PROFILE,
  MYSQL_INVESTIGATION_PROFILE,
  OPS_CASE_PROFILE,
  POSTGRES_INVESTIGATION_PROFILE,
  investigationProfileHash,
  resolveInvestigationProfile,
} from './profiles.js';
import { summarizeMysqlLockWaitChains, type MysqlLockWaitEdge } from './mysql-activity-tool.js';
import { summarizePostgresLockWaitChains, type PostgresLockWaitEdge } from './postgres-activity-tool.js';
import { WorkerStartup, type StartupLease } from '../lifecycle/worker-startup.js';

describe('Wave 3 (3C + 4B): v5 composite profile, MySQL lock wait chains, and E4 real lease expiry', () => {
  it('preserves frozen v1-v4 profile hashes verbatim while exposing v5 composite profile', () => {
    expect(investigationProfileHash(INVESTIGATION_PROFILES.ops)).toBe('d96e02206b6fc4bc65198fec701fd64a220fcf796edfa3fc1aba6ba45956b2af');
    expect(investigationProfileHash(INVESTIGATION_PROFILES.system)).toBe('54659cfa87ca4ff207844711d4ea6809a5685a22d0f69e271247aea416e65da4');
    expect(investigationProfileHash(OPS_CASE_PROFILE)).toBe('2e3801c7dd70c478027b370212a613e1bcc8142e777ff0e06b6fe8d812a9c3c5');
    expect(investigationProfileHash(POSTGRES_INVESTIGATION_PROFILE)).toBe('74b6bb6523dfc1c9f4d674acd9dd3fc2b930184c96264d119946d3989d2ea6a5');
    expect(investigationProfileHash(MYSQL_INVESTIGATION_PROFILE)).toBe('8556c7aaa6d6e46cedee1e0640b7108478f0a8a0ba7455f934d17b1b718acb78');
    expect(investigationProfileHash(COMPOSITE_INVESTIGATION_PROFILE)).toBe('a6d6d5d7273c8616d6b40e9d9cbd8c77bc4860597bb209b6a06f41425629e27a');
    expect(resolveInvestigationProfile('ops', 2)).toBe(OPS_CASE_PROFILE);
    expect(resolveInvestigationProfile('ops', 3)).toBe(POSTGRES_INVESTIGATION_PROFILE);
    expect(resolveInvestigationProfile('ops', 4)).toBe(MYSQL_INVESTIGATION_PROFILE);

    const v5 = resolveInvestigationProfile('ops', 5);
    expect(v5).toBe(COMPOSITE_INVESTIGATION_PROFILE);
    expect(v5.readonly).toBe(true);
    expect(v5.toolAllowlist).toContain('search_case_references');
    expect(v5.toolAllowlist).toContain('read_postgres_activity');
    expect(v5.toolAllowlist).toContain('read_mysql_activity');
    // v1-v4 hashes stay isolated from v5
    expect(investigationProfileHash(v5)).not.toBe(investigationProfileHash(MYSQL_INVESTIGATION_PROFILE));
    expect(investigationProfileHash(v5)).not.toBe(investigationProfileHash(POSTGRES_INVESTIGATION_PROFILE));
    expect(() => resolveInvestigationProfile('system', 5)).toThrow();

    // v6 multi-resource profile extends v5 without altering v1-v5 hashes
    const v6 = resolveInvestigationProfile('ops', 6);
    expect(v6).toBe(MULTI_RESOURCE_INVESTIGATION_PROFILE);
    expect(v6.readonly).toBe(true);
    expect(v6.toolAllowlist).toContain('search_case_references');
    expect(v6.toolAllowlist).toContain('read_postgres_activity');
    expect(v6.toolAllowlist).toContain('read_mysql_activity');
    expect(v6.toolAllowlist).toContain('read_oracle_activity');
    expect(v6.toolAllowlist).toContain('read_dameng_activity');
    expect(v6.toolAllowlist).toContain('read_linux_diagnostics');
    expect(v6.toolAllowlist).toContain('read_network_device_status');
    expect(investigationProfileHash(v6)).not.toBe(investigationProfileHash(v5));
    expect(() => resolveInvestigationProfile('system', 6)).toThrow();
  });

  it('traces Sleep root blockers across chained InnoDB lock waits and flags cycles cleanly', () => {
    const chainEdges: MysqlLockWaitEdge[] = [
      {
        waiting_session_id: '202',
        waiting_trx_id: 'trx-202',
        waiting_state: 'updating',
        blocking_session_id: '201',
        blocking_trx_id: 'trx-201',
        blocking_command: 'Query',
        blocking_state: 'updating',
        blocking_trx_started: '2026-12-13T10:00:00.000Z',
        blocking_trx_age_seconds: 12,
        object_schema: 'shop',
        object_name: 'orders',
        index_name: 'PRIMARY',
        lock_type: 'RECORD',
        lock_mode: 'X,REC_NOT_GAP',
      },
      {
        waiting_session_id: '201',
        waiting_trx_id: 'trx-201',
        waiting_state: 'updating',
        blocking_session_id: '101',
        blocking_trx_id: 'trx-101',
        blocking_command: 'Sleep',
        blocking_state: null,
        blocking_trx_started: '2026-12-13T09:59:00.000Z',
        blocking_trx_age_seconds: 72,
        object_schema: 'shop',
        object_name: 'orders',
        index_name: 'PRIMARY',
        lock_type: 'RECORD',
        lock_mode: 'X,REC_NOT_GAP',
      },
    ];

    const summary = summarizeMysqlLockWaitChains(chainEdges, false);
    expect(summary.has_cycle).toBe(false);
    expect(summary.root_blockers).toHaveLength(1);
    expect(summary.root_blockers[0]).toMatchObject({
      session_id: '101',
      trx_id: 'trx-101',
      command: 'Sleep',
      blocked_session_count: 2,
      blocked_objects: ['shop.orders.PRIMARY'],
    });

    // Cyclic lock wait graph preserves uncertainty instead of inventing a single root
    const cyclicEdges: MysqlLockWaitEdge[] = [
      { ...chainEdges[0], waiting_trx_id: 'tA', blocking_trx_id: 'tB', waiting_session_id: '1', blocking_session_id: '2' },
      { ...chainEdges[0], waiting_trx_id: 'tB', blocking_trx_id: 'tA', waiting_session_id: '2', blocking_session_id: '1' },
    ];
    const cyclic = summarizeMysqlLockWaitChains(cyclicEdges, true);
    expect(cyclic.has_cycle).toBe(true);
    expect(cyclic.truncated).toBe(true);
    expect(cyclic.root_blockers).toHaveLength(0);
  });

  it('traces PostgreSQL idle in transaction root blockers across pg_blocking_pids chains with parity to MySQL', () => {
    const pgEdges: PostgresLockWaitEdge[] = [
      {
        waiting_pid: 202,
        waiting_state: 'active',
        waiting_wait_event_type: 'Lock',
        waiting_wait_event: 'transactionid',
        waiting_xact_age_seconds: 12,
        waiting_query_age_seconds: 12,
        waiting_application_name: 'orders-api',
        blocking_pid: 201,
        blocking_state: 'active',
        blocking_wait_event_type: 'Lock',
        blocking_wait_event: 'relation',
        blocking_xact_started: '2026-12-22T00:01:00.000Z',
        blocking_xact_age_seconds: 25,
        blocking_query_age_seconds: 24,
        blocking_application_name: 'orders-api',
        lock_type: 'transactionid',
        lock_mode: 'ShareLock',
      },
      {
        waiting_pid: 201,
        waiting_state: 'active',
        waiting_wait_event_type: 'Lock',
        waiting_wait_event: 'relation',
        waiting_xact_age_seconds: 25,
        waiting_query_age_seconds: 24,
        waiting_application_name: 'orders-api',
        blocking_pid: 101,
        blocking_state: 'idle in transaction',
        blocking_wait_event_type: 'Client',
        blocking_wait_event: 'ClientRead',
        blocking_xact_started: '2026-12-22T00:00:00.000Z',
        blocking_xact_age_seconds: 95,
        blocking_query_age_seconds: 90,
        blocking_application_name: 'migration-job',
        lock_type: 'relation',
        lock_mode: 'AccessExclusiveLock',
      },
    ];
    const summary = summarizePostgresLockWaitChains(pgEdges, false);
    expect(summary.has_cycle).toBe(false);
    expect(summary.graph_complete).toBe(true);
    expect(summary.root_blockers).toHaveLength(1);
    expect(summary.root_blockers[0]).toMatchObject({
      pid: 101,
      state: 'idle in transaction',
      blocked_session_count: 2,
      lock_types: ['relation'],
      lock_modes: ['AccessExclusiveLock'],
    });
  });

  it('E4: caches read-only lease checks inside safety grace window, fences writes immediately, and proves real TTL expiration handover', async () => {
    // Simulated shared lease table with real monotonic expiration (TTL = 80ms for deterministic fast real-time test)
    const ttlMs = 80;
    let leaseRow: { ownerId: string; fencingToken: number; expiresAt: number } | null = null;
    const makeLease = (ownerId: string): StartupLease & { renewCalls: number } => {
      const lease = {
        renewCalls: 0,
        async acquire(): Promise<boolean> {
          const now = Date.now();
          if (!leaseRow || leaseRow.expiresAt < now) {
            leaseRow = {
              ownerId,
              fencingToken: (leaseRow?.fencingToken ?? 0) + 1,
              expiresAt: now + ttlMs,
            };
          }
          return leaseRow.ownerId === ownerId && leaseRow.expiresAt > now;
        },
        async renew(): Promise<boolean> {
          lease.renewCalls += 1;
          const now = Date.now();
          if (!leaseRow || leaseRow.ownerId !== ownerId || leaseRow.expiresAt <= now) {
            return false;
          }
          leaseRow.expiresAt = now + ttlMs;
          return true;
        },
        async release(): Promise<void> {
          if (leaseRow?.ownerId === ownerId) leaseRow = null;
        },
      };
      return lease;
    };

    const leaseA = makeLease('leader-A');
    const leaseB = makeLease('standby-B');
    const closeA = vi.fn(async () => {});
    const closeB = vi.fn(async () => {});

    // Disable background timer (large intervalMs) so we test real expiration cleanly
    const leaderA = new WorkerStartup(leaseA, closeA, { intervalMs: 60_000, readGraceMs: 40, releaseOnStop: false });
    await leaderA.start(async () => {}, async () => {});
    expect(leaderA.ready).toBe(true);
    const initialRenews = leaseA.renewCalls;

    // 1. Read-only requests within readGraceMs issue 0 redundant DB renew writes
    for (let i = 0; i < 10; i++) {
      await leaderA.assertOwned({ allowCachedRead: true });
    }
    expect(leaseA.renewCalls).toBe(initialRenews);

    // 2. Mutating request (allowCachedRead omitted/false) ALWAYS fences against DB immediately
    await leaderA.assertOwned();
    expect(leaseA.renewCalls).toBe(initialRenews + 1);

    // 3. Wait past real TTL expiration (> 80ms) — Standby B takes over with incremented fencingToken
    await new Promise(resolve => setTimeout(resolve, ttlMs + 30));
    const standbyB = new WorkerStartup(leaseB, closeB, { intervalMs: 60_000, readGraceMs: 40, releaseOnStop: false });
    await standbyB.start(async () => {}, async () => {});
    expect(standbyB.ready).toBe(true);
    expect(leaseRow?.ownerId).toBe('standby-B');
    expect(leaseRow?.fencingToken).toBe(2);

    // 4. Old Leader A wakes up after grace + TTL expiry: MUST lose lease, abort signal, and never dispatch stale work
    await expect(leaderA.assertOwned({ allowCachedRead: true })).rejects.toThrow('WORKER_LEASE_LOST');
    expect(leaderA.ready).toBe(false);
    expect(leaderA.signal.aborted).toBe(true);

    await leaderA.drain();
    await standbyB.drain();
  });
});
