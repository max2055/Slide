import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  MODEL_ANALYSIS_POLICY,
  extractReceiptSnapshot,
  modelAnalysis,
  verifyStructuredFact,
  type StructuredFact,
} from './model-analysis.js';
import { projectMetricSeries } from '../monitoring/hertzbeat/metric-projection.js';

const t20 = Date.parse('2026-11-29T04:20:00.000Z');
const t22 = Date.parse('2026-11-29T04:22:00.000Z');
const t24 = Date.parse('2026-11-29T04:24:00.000Z');
const t25 = Date.parse('2026-11-29T04:25:00.000Z');
const t26 = Date.parse('2026-11-29T04:26:00.000Z');
const t28 = Date.parse('2026-11-29T04:28:00.000Z');
const t30 = Date.parse('2026-11-29T04:30:00.000Z');
const t3950 = Date.parse('2026-11-29T04:39:50.000Z');

const makeEv = (callId: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: `ev-${callId}`,
  metadata_json: { source: `tool:${callId}` },
  raw_json: { success: true, status: 'success', ...extra, data },
});

const runV2 = (
  evidence: any[],
  payload: {
    summary: string;
    claims: Array<{
      statement: string;
      supportingToolCallIds: string[];
      contradictingToolCallIds?: string[];
      facts: StructuredFact[];
    }>;
    hypotheses?: any[];
    unresolvedQuestions?: string[];
    recommendations?: any[];
  },
) =>
  modelAnalysis(
    JSON.stringify({
      analysisVersion: 2,
      summary: payload.summary,
      claims: payload.claims.map(c => ({
        statement: c.statement,
        supportingToolCallIds: c.supportingToolCallIds,
        contradictingToolCallIds: c.contradictingToolCallIds ?? [],
        facts: c.facts,
      })),
      hypotheses: payload.hypotheses ?? [],
      unresolvedQuestions: payload.unresolvedQuestions ?? [],
      recommendations: payload.recommendations ?? [],
    }),
    evidence,
  );

describe('Wave 2 structured evidence claim slots (analysisVersion: 2)', () => {
  it('validates both analysisVersion 1 and analysisVersion 2 against the advertised provider schema while rejecting unknown keys', () => {
    const schema = JSON.parse(MODEL_ANALYSIS_POLICY.split('analysis): ')[1]);
    const validate = new Ajv2020({ strict: false }).compile(schema);
    const v2Answer = {
      analysisVersion: 2,
      summary: '实例 101 在 04:25:00Z 连接数达到 16 个，不能据此确认根因。',
      claims: [{
        statement: 'db_orders_17 在 04:25:00Z 为 16 个。',
        supportingToolCallIds: ['c1'],
        contradictingToolCallIds: [],
        facts: [{
          kind: 'metric_point',
          toolCallId: 'c1',
          resource: 'instance:101',
          metricId: 'mysql.threads.connected',
          dimension: 'db_orders_17',
          time: t25,
          value: 16,
          unit: '个',
        }],
      }],
      hypotheses: [],
      unresolvedQuestions: ['缺少应用侧 SQL 日志。'],
      recommendations: [],
    };
    expect(validate(v2Answer), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...v2Answer, evidenceGaps: ['bad'] })).toBe(false);
    expect(validate({ ...v2Answer, claims: [{ ...v2Answer.claims[0], complete: true }] })).toBe(false);
  });

  it('deterministically verifies metric_point and metric_summary facts (single-receipt, sub-interval, projectionSummary, other_series)', () => {
    const multiMetricEv = makeEv('c_multi', {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'available',
      truncated: false,
      window: { from: t20, to: Date.parse('2026-11-29T04:29:00.000Z') },
      metrics: [
        {
          id: 'mysql.threads.connected',
          unit: '个',
          status: 'available',
          dimension: { id: 'database' },
          series: [
            {
              dimensionValue: 'db_orders_17',
              points: [
                { time: t20, value: 4 },
                { time: t22, value: 16 },
                { time: t24, value: 16 },
                { time: t26, value: 4 },
                { time: t28, value: 4 },
              ],
            },
            {
              dimensionValue: 'db_svc_00',
              points: [
                { time: t20, value: 4 },
                { time: t22, value: 4 },
                { time: t24, value: 4 },
                { time: t26, value: 4 },
                { time: t28, value: 4 },
              ],
            },
          ],
        },
        {
          id: 'mysql.slow_queries',
          unit: '次',
          status: 'available',
          dimension: null,
          series: [{ dimensionValue: null, points: [{ time: t22, value: 2 }] }],
        },
        {
          id: 'linux.memory.usage',
          unit: '%',
          status: 'stale',
          rows: [{ dimension: null, value: 45 }],
        },
      ],
    });
    const snap = extractReceiptSnapshot('c_multi', multiMetricEv);

    // Positive exact point & summary checks
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', resource: 'instance:101', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', time: t22, value: 16, unit: '个' }, snap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', time: '2026-11-29T04:22:00Z', value: 4, unit: 'count' }, snap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'peak', value: 16, time: t22 }, snap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'peak', value: 4, from: t26, to: t28 }, snap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'point_count', value: 2, from: t26, to: t28 }, snap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', stat: 'series_count', value: 2 }, snap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', stat: 'peak', value: 4, scope: 'other_series', excludeDimension: 'db_orders_17' }, snap).ok).toBe(true);

    // Adversarial negative checks (cross-dimension, cross-metric, cross-resource, stale, shifted date, wrong sub-interval peak, wrong unit)
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', time: t22, value: 16 }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', metricId: 'mysql.slow_queries', time: t22, value: 16 }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', resource: 'instance:102', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', time: t22, value: 16 }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', metricId: 'linux.memory.usage', value: 45, unit: '%' }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', time: t22 + 86_400_000, value: 16 }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_point', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', time: t22, value: 16, unit: '%' }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'peak', value: 16, from: t26, to: t28 }, snap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_multi', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'point_count', value: 5, from: t26, to: t28 }, snap).ok).toBe(false);

    // Stage-1 projectionSummary (120/60/10000) & truncated sub-interval fail-closed & previewPointCount=8
    const raw120 = [{
      dimension: 'db_orders_17',
      points: Array.from({ length: 120 }, (_, i) => ({
        time: t20 + i * 10_000,
        value: i === 30 ? 16 : (i >= 112 ? 4 : 3),
      })),
    }];
    const stage1 = projectMetricSeries(raw120, { maxTotalPoints: 60, focus: 'balanced', window: { from: t20, to: t20 + 120 * 10_000 } });
    const projEv = makeEv('c_proj', {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'partial',
      truncated: true,
      window: { from: t20, to: t20 + 120 * 10_000 },
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: stage1.series }],
    });
    const projSnap = extractReceiptSnapshot('c_proj', projEv);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'input_points', value: 120 }, projSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'output_points', value: 60 }, projSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'max_gap_ms', value: 10_000 }, projSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'preview_point_count', value: 8 }, projSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'receipt_point_count', value: 60 }, projSnap).ok).toBe(true);
    // Reject corrupted secondary projection numbers & sub-interval point_count on truncated series
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'input_points', value: 60 }, projSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'output_points', value: 8 }, projSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'max_gap_ms', value: 30_000 }, projSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'metric_summary', toolCallId: 'c_proj', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'point_count', value: 1, from: t30, to: t3950 }, projSnap).ok).toBe(false);
  });

  it('deterministically verifies alert_snapshot, alert_item, mysql_activity_section, relation_set, and evidence_gap facts', () => {
    const alertInst101 = makeEv('c_al101', {
      source: 'hertzbeat',
      alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: t22, instance_id: 101 }],
      total: 1,
      partial: false,
      truncated: false,
    });
    const alertPartial = makeEv('c_al_part', {
      source: 'hertzbeat',
      alerts: [],
      total: null,
      partial: true,
      truncated: false,
    });
    const alertSrv201 = makeEv('c_al_srv', {
      source: 'hertzbeat',
      resource: { type: 'server', id: 201 },
      server_id: 201,
      alerts: [],
      total: 0,
      partial: false,
      truncated: false,
    });

    const snap101 = extractReceiptSnapshot('c_al101', alertInst101);
    const snapPart = extractReceiptSnapshot('c_al_part', alertPartial);
    const snapSrv = extractReceiptSnapshot('c_al_srv', alertSrv201);

    expect(verifyStructuredFact({ kind: 'alert_snapshot', toolCallId: 'c_al101', resource: 'instance:101', returnedCount: 1, exactTotal: 1, partial: false, truncated: false }, snap101).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'alert_snapshot', toolCallId: 'c_al101', returnedCount: 0, exactTotal: 0 }, snap101).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'alert_snapshot', toolCallId: 'c_al_srv', resource: 'instance:101', returnedCount: 0, exactTotal: 0 }, snapSrv).ok).toBe(false);
    // Partial snapshot MUST declare partial:true and CANNOT assert numeric exactTotal
    expect(verifyStructuredFact({ kind: 'alert_snapshot', toolCallId: 'c_al_part', returnedCount: 0, exactTotal: null, partial: true }, snapPart).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'alert_snapshot', toolCallId: 'c_al_part', returnedCount: 0, exactTotal: 0, partial: true }, snapPart).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'alert_snapshot', toolCallId: 'c_al_part', returnedCount: 0 }, snapPart).ok).toBe(false);
    // Alert item ID, resource, and absent threshold
    expect(verifyStructuredFact({ kind: 'alert_item', toolCallId: 'c_al101', alertId: 9001, resource: 'instance:101', status: 'firing', severity: 'warning', startedAt: t22 }, snap101).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'alert_item', toolCallId: 'c_al101', alertId: 101 }, snap101).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'alert_item', toolCallId: 'c_al101', alertId: 9001, resource: 'instance:102' }, snap101).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'alert_item', toolCallId: 'c_al101', alertId: 9001, threshold: 101 }, snap101).ok).toBe(false);

    // MySQL activity sections (healthy vs degraded on same instance at different observedAt!)
    const actHealthy = makeEv('c_act_ok', {
      instanceId: 101,
      observedAt: '2026-11-29T04:25:00.000Z',
      truncated: false,
      session_states: [
        { command: 'Query', session_count: 7 },
        { command: 'Sleep', session_count: 1 },
      ],
      active_transactions: [{ trx_id: 'trx_1', trx_state: 'LOCK WAIT' }],
      lock_wait_chains: {
        edges: [{ waiting_session_id: 'w1', waiting_trx_id: 'trx_w1', blocking_session_id: 's30' }],
        root_blockers: [{ session_id: 's30', trx_id: 'trx_s30' }],
        has_cycle: false,
        graph_complete: true,
        truncated: false,
      },
    });
    const actDegraded = makeEv('c_act_deg', {
      instanceId: 101,
      observedAt: '2026-11-29T04:30:00.000Z',
      truncated: false,
      degraded_sections: [
        { section: 'session_states', reason: 'timeout' },
        { section: 'active_transactions', reason: 'permission_denied' },
        { section: 'lock_wait_chains', reason: 'timeout' },
      ],
      session_states: [],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
    });
    const actOkSnap = extractReceiptSnapshot('c_act_ok', actHealthy);
    const actDegSnap = extractReceiptSnapshot('c_act_deg', actDegraded);

    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_ok', instanceId: 101, observedAt: t25, section: 'sessions', degraded: false, sessionsTotal: 8, queryCount: 7, sleepCount: 1 }, actOkSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_ok', instanceId: 101, section: 'sessions', sleepCount: 7, queryCount: 1 }, actOkSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_ok', instanceId: 102, section: 'sessions', sessionsTotal: 8 }, actOkSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_ok', instanceId: 101, section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, hasCycle: false, graphComplete: true, rootBlockerSessionId: 's30' }, actOkSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_ok', instanceId: 101, section: 'lock_wait_chains', waitEdgesCount: 0 }, actOkSnap).ok).toBe(false);
    // Degraded section rejects numeric counts and requires degraded: true
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_deg', instanceId: 101, observedAt: t30, section: 'lock_wait_chains', degraded: true, graphComplete: false }, actDegSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_deg', instanceId: 101, observedAt: t30, section: 'lock_wait_chains', waitEdgesCount: 0 }, actDegSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_deg', instanceId: 101, observedAt: t30, section: 'sessions', sessionsTotal: 0 }, actDegSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_act_deg', instanceId: 101, observedAt: t30, section: 'active_transactions', activeTransactionsCount: 0 }, actDegSnap).ok).toBe(false);

    // Relations & EvidenceGap
    const relEv = makeEv('c_rel', { resource: { type: 'instance', id: 101 }, relations: [{ relationType: 'hosted_on', targetType: 'server', targetId: 201 }] });
    const relSnap = extractReceiptSnapshot('c_rel', relEv);
    expect(verifyStructuredFact({ kind: 'relation_set', toolCallId: 'c_rel', resource: 'instance:101', count: 1, targetResources: ['server:201'] }, relSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'relation_set', toolCallId: 'c_rel', count: 0 }, relSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'relation_set', toolCallId: 'c_rel', count: 201 }, relSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'relation_set', toolCallId: 'c_al101', count: 0 }, snap101).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_act_deg', gapType: 'degraded_section', section: 'lock_wait_chains' }, actDegSnap).ok).toBe(true);
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_act_ok', gapType: 'degraded_section', section: 'lock_wait_chains' }, actOkSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_al_part', gapType: 'partial_scope' }, snapPart).ok).toBe(true);
  });

  it('publishes honest Chinese narratives in analysisVersion: 2 while rejecting contradictory prose, cross-scope leaks, and general_observation cheating', () => {
    const histEv = makeEv('c_hist', {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'available',
      truncated: false,
      window: { from: t20, to: Date.parse('2026-11-29T04:29:00.000Z') },
      metrics: [{
        id: 'mysql.threads.connected',
        unit: '个',
        status: 'available',
        series: [{
          dimension: null,
          points: [
            { time: t20, value: 4 },
            { time: t22, value: 16 },
            { time: t24, value: 16 },
            { time: t26, value: 4 },
            { time: t28, value: 4 },
          ],
        }],
      }],
    });
    const actOkEv = makeEv('c_act1', {
      instanceId: 101,
      observedAt: '2026-11-29T04:25:00.000Z',
      truncated: false,
      session_states: [{ command: 'Sleep', session_count: 12, max_duration_seconds: 185 }],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
    });
    const actDegEv = makeEv('c_act2', {
      instanceId: 101,
      observedAt: '2026-11-29T04:30:00.000Z',
      truncated: false,
      degraded_sections: [
        { section: 'session_states', reason: 'timeout' },
        { section: 'active_transactions', reason: 'timeout' },
        { section: 'lock_wait_chains', reason: 'timeout' },
      ],
      session_states: [],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
    });

    // Honest Round-18 Chinese prose (无会话/锁快照, 不得视为 0, 间隔 2 分钟, 早约 2 分钟, 不能区分) publishes cleanly!
    const honestV2 = runV2([histEv, actOkEv], {
      summary: '实例 101 连接数在 04:22–04:24Z 升至 16 个、04:26Z 起回落为 4 个；但峰值时刻(04:22–04:24)无会话/锁快照，不能区分空闲连接与行锁阻塞，不得视为 0 或健康。',
      claims: [
        {
          statement: '历史查询仅返回 5 个采样点（相邻间隔 2 分钟），其余时段无样本不得视为 0，不可按 0 处理。',
          supportingToolCallIds: ['c_hist'],
          facts: [
            { kind: 'metric_summary', toolCallId: 'c_hist', resource: 'instance:101', metricId: 'mysql.threads.connected', stat: 'point_count', value: 5 },
            { kind: 'metric_summary', toolCallId: 'c_hist', resource: 'instance:101', metricId: 'mysql.threads.connected', stat: 'peak', value: 16, time: t22, unit: '个' },
          ],
        },
        {
          statement: '04:25:00Z 现场快照见 Sleep 会话 session_count=12，锁等待链为空；但峰值时刻(04:22–04:24)无会话/锁快照，无法区分空闲连接与行锁阻塞。',
          supportingToolCallIds: ['c_act1'],
          facts: [
            { kind: 'mysql_activity_section', toolCallId: 'c_act1', instanceId: 101, observedAt: t25, section: 'sessions', degraded: false, sessionsTotal: 12, sleepCount: 12, queryCount: 0 },
            { kind: 'evidence_gap', toolCallId: 'c_act1', resource: 'instance:101', gapType: 'snapshot_window_mismatch' },
          ],
        },
      ],
    });
    expect(honestV2).not.toBeNull();
    expect(honestV2!.claims).toHaveLength(2);
    expect(honestV2!.claims[0].kind).toBe('inference');
    expect(honestV2!.claims[0].supportingEvidenceIds).toEqual(['ev-c_hist']);

    // Adversarial V2-1: valid facts[] paired with contradictory summary masking degraded 04:30 snapshot -> REJECTED
    expect(runV2([actOkEv, actDegEv], {
      summary: '实例 101 在 04:30:00Z 复采确认无锁等待，等待边为 0 条，无活动事务。',
      claims: [
        {
          statement: '实例 101 在 04:25:00Z 采集见 Sleep 12 个。',
          supportingToolCallIds: ['c_act1'],
          facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act1', instanceId: 101, observedAt: t25, section: 'sessions', degraded: false, sleepCount: 12 }],
        },
        {
          statement: '实例 101 在 04:30:00Z 复采发生降级。',
          supportingToolCallIds: ['c_act2'],
          facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act2', instanceId: 101, observedAt: t30, section: 'lock_wait_chains', degraded: true, graphComplete: false }],
        },
      ],
    })).toBeNull();

    // Adversarial V2-2: valid fact paired with fabricated sub-interval peak in statement -> REJECTED
    expect(runV2([histEv], {
      summary: 'mysql.threads.connected 在 04:26–04:28Z，峰值为 16。',
      claims: [{
        statement: 'mysql.threads.connected 在 04:26–04:28Z，峰值为 16。',
        supportingToolCallIds: ['c_hist'],
        facts: [{ kind: 'metric_summary', toolCallId: 'c_hist', metricId: 'mysql.threads.connected', stat: 'peak', value: 16 }],
      }],
    })).toBeNull();

    // Adversarial V2-3: valid evidence_gap paired with fabricated CPU % or 999 connections -> REJECTED
    expect(runV2([histEv], {
      summary: '实例 101 连接数达到 999 个，CPU 使用率 98%。',
      claims: [{
        statement: '实例 101 连接数达到 999 个，CPU 使用率 98%。',
        supportingToolCallIds: ['c_hist'],
        facts: [{ kind: 'evidence_gap', toolCallId: 'c_hist', gapType: 'missing_metric', metricId: 'linux.cpu.user_system_percent' }],
      }],
    })).toBeNull();

    // Adversarial V2-4: general_observation anti-cheat on telemetry receipt with lying count -> REJECTED
    expect(runV2([actOkEv], {
      summary: '现场 Sleep 会话数为 99。',
      claims: [{
        statement: '现场 Sleep 会话数为 99。',
        supportingToolCallIds: ['c_act1'],
        facts: [{ kind: 'general_observation', toolCallId: 'c_act1', resource: 'instance:101' }],
      }],
    })).toBeNull();

    // Adversarial V2-5: empty facts[] or fact.toolCallId outside claim.supportingToolCallIds -> REJECTED
    expect(runV2([histEv], {
      summary: '已核对指标。',
      claims: [{
        statement: '已核对指标。',
        supportingToolCallIds: ['c_hist'],
        facts: [],
      }],
    })).toBeNull();
    expect(runV2([histEv, actOkEv], {
      summary: '已核对指标。',
      claims: [{
        statement: '已核对指标。',
        supportingToolCallIds: ['c_hist'],
        facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act1', instanceId: 101, section: 'sessions', sleepCount: 12 }],
      }],
    })).toBeNull();

    // Adversarial V2-6: false health/recovery authority claim in V2 -> REJECTED
    expect(runV2([histEv], {
      summary: '连接数已回落为 4，已确认业务恢复正常，可自动关闭。',
      claims: [{
        statement: '最新连接数为 4 个。',
        supportingToolCallIds: ['c_hist'],
        facts: [{ kind: 'metric_summary', toolCallId: 'c_hist', metricId: 'mysql.threads.connected', stat: 'latest', value: 4 }],
      }],
    })).toBeNull();
  });
});
