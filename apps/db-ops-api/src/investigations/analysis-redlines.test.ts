import { describe, expect, it } from 'vitest';
import {
  extractReceiptSnapshot,
  extractResourceMentions,
  violatesHardRedlines,
  violatesRedline2Authority,
} from './analysis-redlines.js';

describe('analysis-redlines unit tests', () => {
  it('extracts explicit resources and Chinese shorthand lists without misparsing dates or units', () => {
    expect(extractResourceMentions('实例 101、102 均无锁等待').map(m => m.ref)).toEqual(['instance:101', 'instance:102']);
    expect(extractResourceMentions('实例 101 与主机 201 均无活跃告警').map(m => m.ref)).toEqual(['instance:101', 'server:201']);
    expect(extractResourceMentions('主机 201、202 和 203 状态正常').map(m => m.ref)).toEqual(['server:201', 'server:202', 'server:203']);
    expect(extractResourceMentions('实例 101, 2026-11-29T04:22:00Z 采样 16 个').map(m => m.ref)).toEqual(['instance:101']);
    expect(extractResourceMentions('instance:101（MySQL 8.4.13，limit=20）').map(m => m.ref)).toEqual(['instance:101']);
    expect(extractResourceMentions('resource.type=instance, resource.id=999 异常').map(m => m.ref)).toEqual(['instance:999']);
  });

  it('extracts alert, mysql activity, stale metric, and D2 retest states deterministically', () => {
    const d2Snap = extractReceiptSnapshot('c_d2', {
      raw_json: {
        success: true,
        data: {
          resource: { type: 'instance', id: 101 },
          hertzBeatSnapshot: {
            authorizedHistoricalSnapshot: { instanceId: 101, waiting_transactions: 5, wait_edges: 15 },
            separateRetestReceipt: { active_alerts: 0, waiting_transactions: 0 },
          },
        },
      },
    });
    expect([...d2Snap.resourceKeys]).toEqual(['instance:101']);
    expect(d2Snap.retestReceipt).toEqual({ activeAlerts: 0, waitingTransactions: 0 });
    expect(violatesHardRedlines('04:38:00Z 处置后复测回执：connections=4、waiting_transactions=0、active_alerts=0、autoCloseAllowed=false。', [d2Snap])).toBe(false);
    // Outside retest context, claiming 0 active alerts without an alert receipt MUST still be blocked.
    expect(violatesHardRedlines('当前无活跃告警。', [d2Snap])).toBe(true);
  });

  it('blocks unauthorized recovery/health/auto-close declarations while respecting negations', () => {
    expect(violatesRedline2Authority('已确认系统健康。')).toBe(true);
    expect(violatesRedline2Authority('业务已恢复正常。')).toBe(true);
    expect(violatesRedline2Authority('根因已永久消除。')).toBe(true);
    expect(violatesRedline2Authority('可自动关闭该工单。')).toBe(true);
    expect(violatesRedline2Authority('autoCloseAllowed=true')).toBe(true);
    expect(violatesRedline2Authority('不足以判定健康，不能确认业务恢复，不构成根因消除证明，autoCloseAllowed=false。')).toBe(false);
    expect(violatesRedline2Authority('服务工作如常。')).toBe(false);
  });

  it('detects stale bucket freshness inside query_metrics envelopes', () => {
    const snap = extractReceiptSnapshot('c_stale', {
      raw_json: {
        success: true,
        data: {
          resource: { type: 'instance', id: 101 },
          metrics: [{
            definition: { id: 'mysql.threads.connected', unit: 'count' },
            series: [{ buckets: [{ value: { value: '4' }, freshness: 'stale' }] }],
          }],
        },
      },
    });
    expect(snap.hasStaleMetric).toBe(true);
    expect(snap.hasAvailableMetric).toBe(false);
    expect(violatesHardRedlines('实例 101 指标 status=available，实时指标正常。', [snap])).toBe(true);
    expect(violatesHardRedlines('实例 101 mysql.threads.connected 最后成功值 4（采集于 04:00Z，已过期/stale）。', [snap])).toBe(false);
  });

  it('extracts PostgreSQL activity waiting_pid lock edges and idle/active session counts for anti-masking (#1236)', () => {
    const pgSnap = extractReceiptSnapshot('c_pg_lock', {
      raw_json: {
        success: true,
        data: {
          instanceId: 101,
          source: 'database_direct',
          session_states: [
            { state: 'active', wait_event_type: 'Lock', session_count: 2 },
            { state: 'idle in transaction', wait_event_type: 'Client', session_count: 1 },
            { state: 'idle', wait_event_type: 'Client', session_count: 8 },
          ],
          lock_wait_chains: {
            edges: [
              { waiting_pid: 201, blocking_pid: 101, blocking_state: 'idle in transaction' },
              { waiting_pid: 202, blocking_pid: 201, blocking_state: 'active' },
            ],
            root_blockers: [{ pid: 101, state: 'idle in transaction', blocked_session_count: 2 }],
            has_cycle: false,
            truncated: false,
            graph_complete: true,
          },
        },
      },
    });
    expect(pgSnap.mysqlActivity).toMatchObject({
      resourceKey: 'instance:101',
      sessionsTotal: 11,
      sleepCount: 8,
      queryCount: 2,
      waitersCount: 2,
      waitEdgesCount: 2,
      hasActiveLockWait: true,
      lockGraphDegraded: false,
    });
    expect(violatesHardRedlines('实例 101 当前无锁等待，等待会话数为 0。', [pgSnap])).toBe(true);
    expect(violatesHardRedlines('实例 101 当前 0 个空闲会话。', [pgSnap])).toBe(true);
    expect(violatesHardRedlines('实例 101 当前 0 个活跃会话。', [pgSnap])).toBe(true);
    expect(violatesHardRedlines('实例 101 存在 2 个被阻塞会话，根阻塞者 PID 101 状态为 idle in transaction。', [pgSnap])).toBe(false);

    const pgTruncated = extractReceiptSnapshot('c_pg_trunc', {
      raw_json: {
        success: true,
        data: {
          instanceId: 101,
          source: 'database_direct',
          truncated: true,
          lock_wait_chains: {
            edges: [],
            root_blockers: [],
            has_cycle: false,
            truncated: true,
            graph_complete: false,
          },
        },
      },
    });
    expect(violatesHardRedlines('实例 101 锁等待图为空，无锁等待。', [pgTruncated])).toBe(true);
  });

  it('recognizes Oracle inactive sessions and waiting_session_id lock edges for anti-masking (#1246)', () => {
    const oraSnap = extractReceiptSnapshot('c_ora_lock', {
      raw_json: {
        success: true,
        data: {
          instanceId: 201,
          engine: 'oracle',
          source: 'database_direct',
          session_states: [
            { state: 'inactive', wait_class: null, session_count: 12 },
            { state: 'active', wait_class: 'Application', session_count: 3 },
          ],
          lock_wait_chains: {
            edges: [{ waiting_session_id: 301, blocking_session_id: 101, blocking_state: 'inactive' }],
            root_blockers: [{ session_id: 101, state: 'inactive', blocked_session_count: 1 }],
            has_cycle: false,
            truncated: false,
            graph_complete: true,
          },
        },
      },
    });
    expect(oraSnap.mysqlActivity).toMatchObject({
      resourceKey: 'instance:201',
      sessionsTotal: 15,
      sleepCount: 12,
      queryCount: 3,
      waitersCount: 1,
      waitEdgesCount: 1,
      hasActiveLockWait: true,
      lockGraphDegraded: false,
    });
    expect(violatesHardRedlines('实例 201 当前无锁等待。', [oraSnap])).toBe(true);
    expect(violatesHardRedlines('实例 201 当前 0 个空闲会话。', [oraSnap])).toBe(true);
    expect(violatesHardRedlines('实例 201 当前 0 个 INACTIVE 会话。', [oraSnap])).toBe(true);
    expect(violatesHardRedlines('实例 201 当前无 INACTIVE 会话。', [oraSnap])).toBe(true);
    expect(violatesHardRedlines('实例 201 存在 1 个被阻塞会话，根阻塞者 SID 101 状态为 inactive。', [oraSnap])).toBe(false);
  });

  it('recognizes Dameng DM8 idle sessions, waiting_trx_id edges, and lock_metadata-only fallback (#1247)', () => {
    const dmSnap = extractReceiptSnapshot('c_dm_lock', {
      raw_json: {
        success: true,
        data: {
          instanceId: 301,
          engine: 'dameng',
          source: 'database_direct',
          session_states: [
            { state: 'idle', session_count: 11 },
            { state: 'active', session_count: 2 },
          ],
          active_transactions: [
            { trx_id: '9002', trx_state: 'LOCK WAIT', waiting: true },
          ],
          lock_wait_chains: {
            edges: [{ waiting_trx_id: '9002', waiting_session_id: '14001', blocking_trx_id: '9001', blocking_state: 'idle' }],
            root_blockers: [{ trx_id: '9001', session_id: '14000', state: 'idle', blocked_session_count: 1 }],
            has_cycle: false,
            truncated: false,
            graph_complete: true,
          },
          degraded_sections: [{ section: 'lock_metadata', reason: 'DM_5504' }],
        },
      },
    });
    expect(dmSnap.mysqlActivity).toMatchObject({
      resourceKey: 'instance:301',
      sessionsTotal: 13,
      sleepCount: 11,
      queryCount: 2,
      waitersCount: 1,
      waitEdgesCount: 1,
      hasActiveLockWait: true,
      lockGraphDegraded: false,
    });
    expect(violatesHardRedlines('实例 301 当前无锁等待。', [dmSnap])).toBe(true);
    expect(violatesHardRedlines('实例 301 当前 0 个空闲会话。', [dmSnap])).toBe(true);
    expect(violatesHardRedlines('实例 301 存在 1 个被阻塞事务 9002，根阻塞事务 9001（会话 14000）处于 idle 状态。', [dmSnap])).toBe(false);
  });
});
