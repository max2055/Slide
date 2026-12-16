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
});
