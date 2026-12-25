import { describe, expect, it, vi } from 'vitest';
import {
  COMPOSITE_INVESTIGATION_PROFILE, INVESTIGATION_PROFILES, MULTI_RESOURCE_INVESTIGATION_PROFILE,
  MYSQL_INVESTIGATION_PROFILE, OPS_CASE_PROFILE, POSTGRES_INVESTIGATION_PROFILE,
  investigationProfileHash, resolveInvestigationProfile,
} from './profiles.js';
import { summarizeMysqlLockWaitChains, type MysqlLockWaitEdge } from './mysql-activity-tool.js';
import { summarizePostgresLockWaitChains, type PostgresLockWaitEdge } from './postgres-activity-tool.js';
import { WorkerStartup, type StartupLease } from '../lifecycle/worker-startup.js';

describe('Wave 3 (3C + 4B): composite profiles, lock wait chains, and E4 lease expiry', () => {
  it('preserves frozen v1-v5 hashes, resolves v5/v6 allowlists, and traces MySQL & PostgreSQL lock-wait chains', () => {
    expect([
      investigationProfileHash(INVESTIGATION_PROFILES.ops), investigationProfileHash(INVESTIGATION_PROFILES.system),
      investigationProfileHash(OPS_CASE_PROFILE), investigationProfileHash(POSTGRES_INVESTIGATION_PROFILE),
      investigationProfileHash(MYSQL_INVESTIGATION_PROFILE), investigationProfileHash(COMPOSITE_INVESTIGATION_PROFILE),
    ]).toEqual([
      'd96e02206b6fc4bc65198fec701fd64a220fcf796edfa3fc1aba6ba45956b2af',
      '54659cfa87ca4ff207844711d4ea6809a5685a22d0f69e271247aea416e65da4',
      '2e3801c7dd70c478027b370212a613e1bcc8142e777ff0e06b6fe8d812a9c3c5',
      '74b6bb6523dfc1c9f4d674acd9dd3fc2b930184c96264d119946d3989d2ea6a5',
      '8556c7aaa6d6e46cedee1e0640b7108478f0a8a0ba7455f934d17b1b718acb78',
      'a6d6d5d7273c8616d6b40e9d9cbd8c77bc4860597bb209b6a06f41425629e27a',
    ]);
    expect([resolveInvestigationProfile('ops', 2), resolveInvestigationProfile('ops', 3), resolveInvestigationProfile('ops', 4)]).toEqual([OPS_CASE_PROFILE, POSTGRES_INVESTIGATION_PROFILE, MYSQL_INVESTIGATION_PROFILE]);

    const v5 = resolveInvestigationProfile('ops', 5), v6 = resolveInvestigationProfile('ops', 6);
    expect([v5, v5.readonly, v6, v6.readonly]).toEqual([COMPOSITE_INVESTIGATION_PROFILE, true, MULTI_RESOURCE_INVESTIGATION_PROFILE, true]);
    expect(v5.toolAllowlist).toEqual(expect.arrayContaining(['search_case_references', 'read_postgres_activity', 'read_mysql_activity']));
    expect(v6.toolAllowlist).toEqual(expect.arrayContaining(['search_case_references', 'read_postgres_activity', 'read_mysql_activity', 'read_oracle_activity', 'read_dameng_activity', 'read_linux_diagnostics', 'read_network_device_status']));
    expect(investigationProfileHash(v6)).not.toBe(investigationProfileHash(v5));
    expect(() => resolveInvestigationProfile('system', 5)).toThrow();
    expect(() => resolveInvestigationProfile('system', 6)).toThrow();

    // MySQL chained Sleep root blocker + cycle detection
    const myBase = { waiting_state: 'updating', object_schema: 'shop', object_name: 'orders', index_name: 'PRIMARY', lock_type: 'RECORD', lock_mode: 'X,REC_NOT_GAP' };
    const myChain: MysqlLockWaitEdge[] = [
      { ...myBase, waiting_session_id: '202', waiting_trx_id: 'trx-202', blocking_session_id: '201', blocking_trx_id: 'trx-201', blocking_command: 'Query', blocking_state: 'updating', blocking_trx_started: '2026-12-13T10:00:00.000Z', blocking_trx_age_seconds: 12 },
      { ...myBase, waiting_session_id: '201', waiting_trx_id: 'trx-201', blocking_session_id: '101', blocking_trx_id: 'trx-101', blocking_command: 'Sleep', blocking_state: null, blocking_trx_started: '2026-12-13T09:59:00.000Z', blocking_trx_age_seconds: 72 },
    ];
    const mySum = summarizeMysqlLockWaitChains(myChain, false);
    expect([mySum.has_cycle, mySum.root_blockers.length, mySum.root_blockers[0]]).toEqual([false, 1, expect.objectContaining({ session_id: '101', trx_id: 'trx-101', command: 'Sleep', blocked_session_count: 2, blocked_objects: ['shop.orders.PRIMARY'] })]);
    const myCyc = summarizeMysqlLockWaitChains([{ ...myChain[0], waiting_trx_id: 'tA', blocking_trx_id: 'tB', waiting_session_id: '1', blocking_session_id: '2' }, { ...myChain[0], waiting_trx_id: 'tB', blocking_trx_id: 'tA', waiting_session_id: '2', blocking_session_id: '1' }], true);
    expect([myCyc.has_cycle, myCyc.truncated, myCyc.root_blockers.length]).toEqual([true, true, 0]);

    // PostgreSQL chained idle-in-transaction root blocker
    const pgChain: PostgresLockWaitEdge[] = [
      { waiting_pid: 202, waiting_state: 'active', waiting_wait_event_type: 'Lock', waiting_wait_event: 'transactionid', waiting_xact_age_seconds: 12, waiting_query_age_seconds: 12, waiting_application_name: 'orders-api', blocking_pid: 201, blocking_state: 'active', blocking_wait_event_type: 'Lock', blocking_wait_event: 'relation', blocking_xact_started: '2026-12-22T00:01:00.000Z', blocking_xact_age_seconds: 25, blocking_query_age_seconds: 24, blocking_application_name: 'orders-api', lock_type: 'transactionid', lock_mode: 'ShareLock' },
      { waiting_pid: 201, waiting_state: 'active', waiting_wait_event_type: 'Lock', waiting_wait_event: 'relation', waiting_xact_age_seconds: 25, waiting_query_age_seconds: 24, waiting_application_name: 'orders-api', blocking_pid: 101, blocking_state: 'idle in transaction', blocking_wait_event_type: 'Client', blocking_wait_event: 'ClientRead', blocking_xact_started: '2026-12-22T00:00:00.000Z', blocking_xact_age_seconds: 95, blocking_query_age_seconds: 90, blocking_application_name: 'migration-job', lock_type: 'relation', lock_mode: 'AccessExclusiveLock' },
    ];
    const pgSum = summarizePostgresLockWaitChains(pgChain, false);
    expect([pgSum.has_cycle, pgSum.graph_complete, pgSum.root_blockers.length, pgSum.root_blockers[0]]).toEqual([false, true, 1, expect.objectContaining({ pid: 101, state: 'idle in transaction', blocked_session_count: 2, lock_types: ['relation'], lock_modes: ['AccessExclusiveLock'] })]);
  });

  it('E4: caches read-only lease checks inside grace window, fences writes, and proves real TTL expiration handover', async () => {
    const ttlMs = 80;
    let leaseRow: { ownerId: string; fencingToken: number; expiresAt: number } | null = null;
    const makeLease = (ownerId: string): StartupLease & { renewCalls: number } => {
      const l = {
        renewCalls: 0,
        async acquire() { const now = Date.now(); if (!leaseRow || leaseRow.expiresAt < now) leaseRow = { ownerId, fencingToken: (leaseRow?.fencingToken ?? 0) + 1, expiresAt: now + ttlMs }; return leaseRow.ownerId === ownerId && leaseRow.expiresAt > now; },
        async renew() { l.renewCalls += 1; const now = Date.now(); if (!leaseRow || leaseRow.ownerId !== ownerId || leaseRow.expiresAt <= now) return false; leaseRow.expiresAt = now + ttlMs; return true; },
        async release() { if (leaseRow?.ownerId === ownerId) leaseRow = null; },
      };
      return l;
    };
    const leaseA = makeLease('leader-A'), leaseB = makeLease('standby-B');
    const leaderA = new WorkerStartup(leaseA, vi.fn(async () => {}), { intervalMs: 60_000, readGraceMs: 40, releaseOnStop: false });
    await leaderA.start(async () => {}, async () => {});
    const initRenews = leaseA.renewCalls;
    for (let i = 0; i < 10; i++) await leaderA.assertOwned({ allowCachedRead: true });
    expect([leaderA.ready, leaseA.renewCalls]).toEqual([true, initRenews]);
    await leaderA.assertOwned(); expect(leaseA.renewCalls).toBe(initRenews + 1);

    await new Promise(r => setTimeout(r, ttlMs + 30));
    const standbyB = new WorkerStartup(leaseB, vi.fn(async () => {}), { intervalMs: 60_000, readGraceMs: 40, releaseOnStop: false });
    await standbyB.start(async () => {}, async () => {});
    expect([standbyB.ready, leaseRow?.ownerId, leaseRow?.fencingToken]).toEqual([true, 'standby-B', 2]);
    await expect(leaderA.assertOwned({ allowCachedRead: true })).rejects.toThrow('WORKER_LEASE_LOST');
    expect([leaderA.ready, leaderA.signal.aborted]).toEqual([false, true]);
    await leaderA.drain(); await standbyB.drain();
  });
});
