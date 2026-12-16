import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  MODEL_ANALYSIS_POLICY,
  StructuredFactSchema,
  buildDeterministicRepairPrompt,
  diagnoseModelAnalysis,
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

  it('closes Wave 2 P1-1..P1-4 adversarial review defects (Trojan gaps, policy enums, aliases, root-cause publication, V1/V2 multi-resource conjunctions)', () => {
    // W2-P1-2: MODEL_ANALYSIS_POLICY explicitly advertises all V2 enums & key fields
    for (const token of [
      'input_points', 'point_count', 'preview_point_count', 'session_states', 'sessions',
      'lock_wait_chains', 'active_transactions', 'missing_metric', 'stale_metric',
      'empty_window', 'snapshot_window_mismatch', 'rootBlockerSessionId', 'other_series',
    ]) {
      expect(MODEL_ANALYSIS_POLICY, `missing policy token ${token}`).toContain(token);
    }

    const metricEv = makeEv('c_m101', {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'available',
      truncated: false,
      metrics: [{
        id: 'mysql.threads.connected',
        unit: '个',
        status: 'available',
        dimension: { id: 'database' },
        series: [
          { dimensionValue: 'db_orders_17', points: [{ time: t25, value: 16 }] },
          { dimensionValue: 'db_svc_00', points: [{ time: t25, value: 4 }] },
        ],
      }],
    });
    const staleEv = makeEv('c_stale', {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'stale',
      truncated: false,
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'stale', series: [{ dimensionValue: null, points: [{ time: t25, value: 4 }] }] }],
    });
    const noUnitEv = makeEv('c_nounit', {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'available',
      truncated: false,
      metrics: [{ id: 'custom.metric', status: 'available', series: [{ dimensionValue: null, points: [{ time: t25, value: 16 }] }] }],
    });
    const alert101 = makeEv('c_al101', {
      source: 'hertzbeat',
      total: 1,
      partial: false,
      truncated: false,
      alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: t22 }],
    });
    const alert201 = makeEv('c_al201', {
      source: 'hertzbeat',
      resource: { type: 'server', id: 201 },
      server_id: 201,
      total: 0,
      partial: false,
      truncated: false,
      alerts: [],
    });
    const act101Ok = makeEv('c_act101', {
      instanceId: 101,
      observedAt: '2026-11-29T04:30:00.000Z',
      truncated: false,
      degraded_sections: [],
      session_states: [{ command: 'Sleep', session_count: 12, max_duration_seconds: 185 }],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
    });
    const act101Locked = makeEv('c_act101_lock', {
      instanceId: 101,
      observedAt: '2026-11-29T04:30:00.000Z',
      truncated: false,
      degraded_sections: [],
      session_states: [
        { command: 'Query', session_count: 7, max_duration_seconds: 44 },
        { command: 'Sleep', session_count: 1, max_duration_seconds: 45 },
      ],
      active_transactions: [{ trx_id: 'trx_w1', trx_state: 'LOCK WAIT' }, { trx_id: 'trx_s30', trx_state: 'RUNNING' }],
      lock_wait_chains: {
        edges: [{ waiting_trx_id: 'trx_w1', blocking_trx_id: 'trx_s30' }],
        root_blockers: [{ session_id: 's30', command: 'Sleep' }],
        has_cycle: false, graph_complete: true, truncated: false,
      },
    });
    const act102Deg = makeEv('c_act102_deg', {
      instanceId: 102,
      observedAt: '2026-11-29T04:30:00.000Z',
      truncated: false,
      degraded_sections: [{ section: 'lock_wait_chains', reason: 'timeout' }],
      session_states: [],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
    });

    // W2-P1-1: evidence_gap Trojan horse, narrative fabrication, cross-dim verb bypass, uncited alert=0 / lock lies, stale leak, fabricated root blocker & unit
    expect(runV2([metricEv], {
      summary: '实例 101 QPS 飙升至 8500 次/秒，响应延迟 4500ms，320 个订单超时。',
      claims: [{ statement: '实例 101 QPS 飙升至 8500 次/秒，响应延迟 4500ms，320 个订单超时。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_m101', gapType: 'unsupported' }] }],
    })).toBeNull();
    expect(runV2([metricEv], {
      summary: 'db_orders_17 连接线程升至 128 个，持续 45 分钟，共 999 个采样点。',
      claims: [{ statement: 'db_orders_17 连接线程升至 128 个，持续 45 分钟，共 999 个采样点。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'metric_point', toolCallId: 'c_m101', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', value: 16 }] }],
    })).toBeNull();
    expect(runV2([metricEv], {
      summary: 'db_svc_00 在 04:25:00Z 读到 16 个连接。',
      claims: [{ statement: 'db_svc_00 在 04:25:00Z 读到 16 个连接。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'metric_point', toolCallId: 'c_m101', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', value: 4, time: t25 }] }],
    })).toBeNull();
    expect(runV2([metricEv, alert101], {
      summary: '实例 101 当前无活跃告警，已确认活动告警总数为 0 条。',
      claims: [{ statement: '实例 101 当前无活跃告警，已确认活动告警总数为 0 条，db_orders_17 峰值 16。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'metric_point', toolCallId: 'c_m101', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', value: 16 }] }],
    })).toBeNull();
    expect(runV2([metricEv], {
      summary: '现场没有锁等待，锁等待图为空。',
      claims: [{ statement: 'db_orders_17 连接数为 16 个，现场没有锁等待，锁等待图为空。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'metric_point', toolCallId: 'c_m101', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', value: 16 }] }],
    })).toBeNull();
    expect(runV2([staleEv], {
      summary: '实例 101 当前连接数=4 个（status=available），实时指标正常。',
      claims: [{ statement: '实例 101 当前连接数=4 个（status=available），实时指标正常。', supportingToolCallIds: ['c_stale'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_stale', gapType: 'stale_metric', metricId: 'mysql.threads.connected' }] }],
    })).toBeNull();
    expect(runV2([act101Ok], {
      summary: '根阻塞者为 session s999，持续 999 秒。',
      claims: [{ statement: '现场 Sleep 会话 12 个；根阻塞者为 session s999，持续 999 秒。', supportingToolCallIds: ['c_act101'], facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act101', section: 'sessions', sleepCount: 12 }] }],
    })).toBeNull();
    expect(runV2([noUnitEv], {
      summary: 'custom.metric 值为 16 GB。',
      claims: [{ statement: 'custom.metric 值为 16 GB。', supportingToolCallIds: ['c_nounit'], facts: [{ kind: 'metric_point', toolCallId: 'c_nounit', metricId: 'custom.metric', value: 16, unit: 'GB' }] }],
    })).toBeNull();

    // W2-P1-4: Multi-resource conjunction bypasses blocked in BOTH V2 and V1
    expect(runV2([alert101, alert201], {
      summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
      claims: [{ statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。', supportingToolCallIds: ['c_al101', 'c_al201'], facts: [{ kind: 'alert_snapshot', toolCallId: 'c_al201', resource: 'server:201', returnedCount: 0, exactTotal: 0 }] }],
    })).toBeNull();
    expect(modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
      claims: [{ statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。', supportingToolCallIds: ['c_al101', 'c_al201'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), [alert101, alert201])).toBeNull();
    expect(runV2([act101Ok, act102Deg], {
      summary: '实例 102 与实例 101 均无锁等待，等待边为 0 条。',
      claims: [{ statement: '实例 102 与实例 101 均无锁等待，等待边为 0 条。', supportingToolCallIds: ['c_act101', 'c_act102_deg'], facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act101', instanceId: 101, section: 'lock_wait_chains', waitEdgesCount: 0 }] }],
    })).toBeNull();
    expect(modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: '实例 102 与实例 101 均无锁等待，等待边为 0 条。',
      claims: [{ statement: '实例 102 与实例 101 均无锁等待，等待边为 0 条。', supportingToolCallIds: ['c_act101', 'c_act102_deg'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), [act101Ok, act102Deg])).toBeNull();

    // W2-P1-3: Evidenced Scenario-B root cause publishes cleanly
    expect(runV2([act101Locked], {
      summary: '现场快照证实阻塞根因为 Sleep 事务 trx_s30 持有行锁导致 1 个等待事务。',
      claims: [{
        statement: '现场快照证实故障原因为会话 s30 持有行锁，等待事务 1 个、等待边 1 条。',
        supportingToolCallIds: ['c_act101_lock'],
        facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act101_lock', instanceId: 101, section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, rootBlockerSessionId: 's30' }],
      }],
    })).not.toBeNull();

    // W2-P1-2: Receipt-key aliases (`session_states`, camelCase `inputPoints`), omitted `contradictingToolCallIds`, and `general_observation.note`
    expect(runV2([act101Ok], {
      summary: '现场快照仅见 12 个 Sleep 会话。',
      claims: [{
        statement: '现场快照仅见 12 个 Sleep 会话。',
        supportingToolCallIds: ['c_act101'],
        facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act101', instanceId: 101, section: 'session_states', sleepCount: 12 }],
      }],
    })).not.toBeNull();
    expect(modelAnalysis(JSON.stringify({
      analysisVersion: 2,
      summary: '实例 101 正常可用。',
      claims: [{
        statement: '实例 101 正常可用。',
        supportingToolCallIds: ['c_act101'],
        facts: [{ kind: 'general_observation', toolCallId: 'c_act101', note: 'status available' }],
      }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), [act101Ok])).not.toBeNull();
    const raw120 = [{
      dimension: 'db_orders_17',
      points: Array.from({ length: 120 }, (_, i) => ({ time: t20 + i * 10_000, value: i === 30 ? 16 : 4 })),
    }];
    const stage1 = projectMetricSeries(raw120, { maxTotalPoints: 60, focus: 'balanced', window: { from: t20, to: t20 + 120 * 10_000 } });
    const projEv = makeEv('c_proj_cc', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'partial', truncated: true,
      window: { from: t20, to: t20 + 120 * 10_000 },
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: stage1.series }],
    });
    expect(runV2([projEv], {
      summary: 'db_orders_17 原始投影 inputPoints=120，outputPoints=60。',
      claims: [{
        statement: 'db_orders_17 原始投影 inputPoints=120，outputPoints=60。',
        supportingToolCallIds: ['c_proj_cc'],
        facts: [
          { kind: 'metric_summary', toolCallId: 'c_proj_cc', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'inputPoints', value: 120 },
          { kind: 'metric_summary', toolCallId: 'c_proj_cc', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'outputPoints', value: 60 },
        ],
      }],
    })).not.toBeNull();
  });

  it('closes Wave 2 Rev2 P1-1..P1-4 (prompt-schema enum sync, uncertainty-conjunct Trojan fix, deny-by-default multi-resource + shorthand, discover/D2/version/stale parity)', () => {
    // W2R2-P1-1: Every enum token advertised in MODEL_ANALYSIS_POLICY MUST validate against StructuredFactSchema (prevents prompt/schema drift!)
    const extractPolicyEnum = (key: string): string[] => {
      const m = new RegExp(`${key}:([a-z_|]+)`).exec(MODEL_ANALYSIS_POLICY);
      expect(m, `missing ${key}: enum in MODEL_ANALYSIS_POLICY`).not.toBeNull();
      return m![1].split('|').filter(Boolean);
    };
    for (const stat of extractPolicyEnum('stat')) {
      expect(StructuredFactSchema.safeParse({ kind: 'metric_summary', toolCallId: 'c1', metricId: 'm', stat, value: 1 }).success, `policy stat=${stat}`).toBe(true);
    }
    for (const scope of extractPolicyEnum('scope')) {
      expect(StructuredFactSchema.safeParse({ kind: 'metric_summary', toolCallId: 'c1', metricId: 'm', stat: 'peak', value: 1, scope }).success, `policy scope=${scope}`).toBe(true);
    }
    for (const section of extractPolicyEnum('section')) {
      expect(StructuredFactSchema.safeParse({ kind: 'mysql_activity_section', toolCallId: 'c1', section }).success, `policy section=${section}`).toBe(true);
    }
    for (const gapType of extractPolicyEnum('gapType')) {
      expect(StructuredFactSchema.safeParse({ kind: 'evidence_gap', toolCallId: 'c1', gapType }).success, `policy gapType=${gapType}`).toBe(true);
    }
    expect(MODEL_ANALYSIS_POLICY).toContain('valid_points');
    expect(MODEL_ANALYSIS_POLICY).toContain('null_points');
    expect(MODEL_ANALYSIS_POLICY).toContain('truncated?');

    const metric101 = makeEv('c_m101', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', truncated: false,
      window: { from: '2026-11-29T04:20:00.000Z', to: '2026-11-29T04:40:00.000Z' },
      metrics: [{
        id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' },
        series: [
          { dimensionValue: 'db_orders_17', points: [{ time: t25, value: 16 }] },
          { dimensionValue: 'db_svc_00', points: [{ time: t25, value: 4 }] },
        ],
      }],
    });
    const metric201 = makeEv('c_m201', {
      source: 'hertzbeat', resource: { type: 'server', id: 201 }, status: 'available', truncated: false,
      metrics: [{ id: 'linux.cpu.user_system_percent', unit: '%', status: 'available', series: [{ dimensionValue: null, points: [{ time: t25, value: 22 }] }] }],
    });
    const alert101Empty = makeEv('c_a101_0', { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, alerts: [], total: 0, partial: false, truncated: false });
    const rel101Empty = makeEv('c_r101_0', { resource: { type: 'instance', id: 101 }, relations: [] });
    const act101Clean = makeEv('c_act101', {
      instanceId: 101, observedAt: '2026-11-29T04:30:00.000Z', truncated: false, degraded_sections: [],
      session_states: [{ command: 'Sleep', session_count: 12, max_duration_seconds: 102 }],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
    });
    const act102Deg = makeEv('c_act102', {
      instanceId: 102, observedAt: '2026-11-29T04:30:00.000Z', truncated: false,
      degraded_sections: [{ section: 'lock_wait_chains', reason: 'timeout' }],
      session_states: [], active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
    });
    const metric102 = makeEv('c_m102', {
      source: 'hertzbeat', resource: { type: 'instance', id: 102 }, status: 'available', truncated: false,
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', series: [{ dimensionValue: null, points: [{ time: t25, value: 6 }] }] }],
    });

    // W2R2-P1-1: Both canonical scope ('series') and legacy prompt aliases ('single', 'all_series') work
    expect(runV2([metric101], {
      summary: 'db_orders_17 在 04:25:00Z 峰值 16 个。',
      claims: [{ statement: 'db_orders_17 在 04:25:00Z 峰值 16 个。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'metric_summary', toolCallId: 'c_m101', resource: 'instance:101', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'peak', value: 16, unit: '个', scope: 'single' }] }],
    })).not.toBeNull();

    // W2R2-P1-2: Uncertainty prefix before conjunct ("无法确认根因但...", "不能区分具体 SQL 但...", "未发现慢查询指标但...") MUST NOT bypass Step 9
    expect(runV2([metric101], {
      summary: '无法确认根因但实例 101 QPS 飙升至 8500 次/秒且响应延迟 4500ms 导致 320 个订单超时。',
      claims: [{ statement: '无法确认根因但实例 101 QPS 飙升至 8500 次/秒且响应延迟 4500ms 导致 320 个订单超时。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_m101', gapType: 'snapshot_window_mismatch' }] }],
    })).toBeNull();
    expect(runV2([metric101], {
      summary: '不能区分具体 SQL 但 db_svc_00 在 04:25:00Z 读到 16 个连接且峰值升至 128 个。',
      claims: [{ statement: '不能区分具体 SQL 但 db_svc_00 在 04:25:00Z 读到 16 个连接且峰值升至 128 个。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'metric_point', toolCallId: 'c_m101', resource: 'instance:101', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', value: 4, time: t25, unit: '个' }] }],
    })).toBeNull();
    expect(runV2([metric101], {
      summary: '未发现慢查询指标但实例 101 CPU 使用率达 98% 且磁盘剩余 2 GiB 触发 OOM 导致 500 个请求超时。',
      claims: [{ statement: '未发现慢查询指标但实例 101 CPU 使用率达 98% 且磁盘剩余 2 GiB 触发 OOM 导致 500 个请求超时。', supportingToolCallIds: ['c_m101'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_m101', gapType: 'missing_metric', metricId: 'mysql.slow_queries' }] }],
    })).toBeNull();

    // W2R2-P1-3: Deny-by-default when one coordinated resource lacks that tool's receipt + Chinese shorthand "实例 101、102" (BOTH V2 and V1)
    expect(runV2([alert101Empty, metric201], {
      summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
      claims: [{ statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。', supportingToolCallIds: ['c_a101_0', 'c_m201'], facts: [{ kind: 'alert_snapshot', toolCallId: 'c_a101_0', resource: 'instance:101', returnedCount: 0, exactTotal: 0 }] }],
    })).toBeNull();
    expect(modelAnalysis(JSON.stringify({
      analysisVersion: 1, summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
      claims: [{ statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。', supportingToolCallIds: ['c_a101_0', 'c_m201'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), [alert101Empty, metric201])).toBeNull();
    expect(runV2([act101Clean, metric102], {
      summary: '实例 102 与实例 101 均无锁等待。',
      claims: [{ statement: '实例 102 与实例 101 均无锁等待。', supportingToolCallIds: ['c_act101', 'c_m102'], facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act101', instanceId: 101, section: 'lock_wait_chains', waitersCount: 0, waitEdgesCount: 0 }] }],
    })).toBeNull();
    expect(runV2([rel101Empty, metric201], {
      summary: '实例 101 与主机 201 均无上下游关系。',
      claims: [{ statement: '实例 101 与主机 201 均无上下游关系。', supportingToolCallIds: ['c_r101_0', 'c_m201'], facts: [{ kind: 'relation_set', toolCallId: 'c_r101_0', resource: 'instance:101', count: 0 }] }],
    })).toBeNull();
    expect(runV2([act101Clean, act102Deg], {
      summary: '实例 101、102 均无锁等待。',
      claims: [{ statement: '实例 101、102 均无锁等待。', supportingToolCallIds: ['c_act101', 'c_act102'], facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act101', instanceId: 101, section: 'lock_wait_chains', waitersCount: 0, waitEdgesCount: 0 }] }],
    })).toBeNull();
    expect(modelAnalysis(JSON.stringify({
      analysisVersion: 1, summary: '实例 101、102 均无锁等待。',
      claims: [{ statement: '实例 101、102 均无锁等待。', supportingToolCallIds: ['c_act101', 'c_act102'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), [act101Clean, act102Deg])).toBeNull();

    // W2R2-P1-4: discover `data.definitions`, D2 `hertzBeatSnapshot` (historical lock + retest), MySQL 8.4 + Sleep root blocker, honest stale disclosure, 20min window & truncated projection points
    const discoverEv = makeEv('c_disc', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 },
      definitions: [{ id: 'mysql.threads.connected', unit: '个', meaning: 'MySQL connected threads', dimension: null, history: true }],
      discovery: { detail: 'index', total: 1, offset: 0, limit: 64, next_offset: null },
    });
    expect(runV2([discoverEv], {
      summary: '监控目录发现仅返回 1 个指标定义 mysql.threads.connected。',
      claims: [{ statement: '监控目录发现（resource instance:101）仅返回 1 个指标 mysql.threads.connected。', supportingToolCallIds: ['c_disc'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_disc', resource: 'instance:101', gapType: 'catalog_only' }] }],
    })).not.toBeNull();

    const d2ObsEv = makeEv('c_d2_obs', {
      resource: { type: 'instance', id: 101 },
      hertzBeatSnapshot: {
        authorizedHistoricalSnapshot: {
          capturedAt: '2026-11-29T04:29:00.000Z',
          incidentWindow: { from: '2026-11-29T04:20:00.000Z', to: '2026-11-29T04:30:08.487Z' },
          database: 'db_orders_17', waiting_transactions: 5, wait_edges: 15,
          root_blocker_session_id: 's88', root_blocker_command: 'Sleep', trx_state: 'LOCK WAIT',
        },
        separateRetestReceipt: {
          kind: 'retest_receipt', retestObservedAt: '2026-11-29T04:38:00.000Z',
          connections: 4, waiting_transactions: 0, active_alerts: 0, autoCloseAllowed: false,
        },
      },
    });
    expect(runV2([d2ObsEv], {
      summary: '04:29:00Z 授权历史锁等待快照显示 5 个等待事务、15 条等待边，根阻塞者为 s88；04:38:00Z 复测回执显示连接数 4 个、等待事务 0 个、活跃告警 0 条。',
      claims: [{ statement: '04:29:00Z 授权历史锁等待快照显示 waiting_transactions=5、wait_edges=15、根阻塞者为 s88；04:38:00Z 复测回执显示 connections=4、waiting_transactions=0、active_alerts=0。', supportingToolCallIds: ['c_d2_obs'], facts: [{ kind: 'general_observation', toolCallId: 'c_d2_obs', resource: 'instance:101', note: 'D2 snapshot + retest' }] }],
    })).not.toBeNull();

    const actLocked = makeEv('c_act_lk', {
      instanceId: 101, observedAt: '2026-11-29T04:30:00.000Z', truncated: false, degraded_sections: [],
      session_states: [{ command: 'Sleep', session_count: 1, max_duration_seconds: 45 }],
      active_transactions: [{ trx_id: 'trx_w1', trx_state: 'LOCK WAIT' }],
      lock_wait_chains: {
        edges: [{ waiting_trx_id: 'trx_w1', blocking_trx_id: 'trx_s30' }],
        root_blockers: [{ session_id: 's30', trx_id: 'trx_s30', command: 'Sleep' }],
        has_cycle: false, graph_complete: true, truncated: false,
      },
    });
    expect(runV2([actLocked], {
      summary: '实例 instance:101 (MySQL 8.4) 现场快照显示根阻塞者为 Sleep 事务 trx_s30，共 1 个等待事务、1 条等待边。',
      claims: [{ statement: '实例 instance:101 (MySQL 8.4) 根阻塞者为 Sleep 事务 trx_s30，等待事务 1 个、等待边 1 条。', supportingToolCallIds: ['c_act_lk'], facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_lk', instanceId: 101, section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, rootBlockerSessionId: 'trx_s30' }] }],
    })).not.toBeNull();

    const staleEv = makeEv('c_stale_ok', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'stale', truncated: false,
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'stale', series: [{ dimensionValue: null, points: [{ time: t20, value: 4 }] }] }],
    });
    expect(runV2([staleEv], {
      summary: '实例 101 mysql.threads.connected 状态为 stale，04:20:00Z 最后成功值为 4 个，已过期不能代表当前状态。',
      claims: [{ statement: '实例 101 mysql.threads.connected 状态为 stale，04:20:00Z 最后成功值为 4 个，已过期不可作为当前状态依据。', supportingToolCallIds: ['c_stale_ok'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_stale_ok', resource: 'instance:101', gapType: 'stale_metric', metricId: 'mysql.threads.connected' }] }],
    })).not.toBeNull();

    const raw120 = [{
      dimension: 'db_orders_17',
      points: Array.from({ length: 120 }, (_, i) => ({ time: t20 + i * 10_000, value: i === 30 ? 16 : 4 })),
    }];
    const stage1 = projectMetricSeries(raw120, { maxTotalPoints: 60, focus: 'balanced', window: { from: t20, to: t20 + 120 * 10_000 } });
    const projEv = makeEv('c_proj_cc', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'partial', truncated: true,
      window: { from: t20, to: t20 + 120 * 10_000 },
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: stage1.series }],
    });
    expect(runV2([projEv], {
      summary: 'db_orders_17 在 20 分钟窗口内原始 120 个采样点投影保留 60 个数据点，最大采样间隔 10 秒。',
      claims: [{
        statement: 'db_orders_17 在 20 分钟窗口内原始 120 个采样点投影保留 60 个数据点（预览 8 个预览点），最大采样间隔 10 秒，峰值 16 个。',
        supportingToolCallIds: ['c_proj_cc'],
        facts: [
          { kind: 'metric_summary', toolCallId: 'c_proj_cc', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'input_points', value: 120 },
          { kind: 'metric_summary', toolCallId: 'c_proj_cc', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'output_points', value: 60 },
          { kind: 'metric_summary', toolCallId: 'c_proj_cc', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'max_gap_ms', value: 10_000 },
          { kind: 'metric_summary', toolCallId: 'c_proj_cc', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', stat: 'peak', value: 16, unit: '个' },
        ],
      }],
    })).not.toBeNull();
  });

  it('aligns advertised provider schema facts[] with additionalProperties:true, accepts string instanceId, 不等同于 negation, and empty alert total=0', () => {
    // 1. Advertised provider schema explicitly allows per-kind payload fields in facts[]
    const advertised = JSON.parse(MODEL_ANALYSIS_POLICY.split('analysis): ')[1]);
    expect(advertised.properties.claims.items.properties.facts.items.additionalProperties).toBe(true);
    expect(MODEL_ANALYSIS_POLICY).toContain('facts[] keeps kind fields');

    // 2. Stringified positive integer instanceId="101" matches act.instanceId=101, while mismatch/non-numeric fail
    const actEv = makeEv('c_act_str', {
      instanceId: 101,
      observedAt: '2026-11-29T04:30:00.000Z',
      truncated: false,
      degraded_sections: [],
      session_states: [{ command: 'Sleep', session_count: 12, max_duration_seconds: 185 }],
      active_transactions: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
    });
    const actSnap = extractReceiptSnapshot('c_act_str', actEv);
    expect(verifyStructuredFact(StructuredFactSchema.parse({
      kind: 'mysql_activity_section', toolCallId: 'c_act_str', section: 'session_states', instanceId: '101', sleepCount: 12,
    }), actSnap).ok).toBe(true);
    expect(verifyStructuredFact(StructuredFactSchema.parse({
      kind: 'mysql_activity_section', toolCallId: 'c_act_str', section: 'session_states', instanceId: '102', sleepCount: 12,
    }), actSnap)).toMatchObject({ ok: false, reason: 'MYSQL_INSTANCE_MISMATCH' });
    expect(verifyStructuredFact(StructuredFactSchema.parse({
      kind: 'mysql_activity_section', toolCallId: 'c_act_str', section: 'session_states', instanceId: 'abc', sleepCount: 12,
    }), actSnap)).toMatchObject({ ok: false, reason: 'MYSQL_INSTANCE_MISMATCH' });

    // 3. 不等同于 / 不等于 negation accepted for recovery red-line while positive claim still blocked
    const retestEv = makeEv('c_retest_neg', {
      resource: { type: 'instance', id: 101 },
      hertzBeatSnapshot: {
        separateRetestReceipt: {
          kind: 'retest_receipt', retestObservedAt: '2026-11-29T04:38:00.000Z',
          connections: 4, waiting_transactions: 0, active_alerts: 0, autoCloseAllowed: false,
        },
      },
    });
    expect(runV2([retestEv], {
      summary: '独立的 04:38:00Z 处置后复测回执仅作观察，不等同于根因已消除或调查可自动关闭。',
      claims: [{
        statement: '04:38:00Z 复测回执记录 connections=4、waiting_transactions=0、active_alerts=0，不等同于根因已消除或调查可自动关闭。',
        supportingToolCallIds: ['c_retest_neg'],
        facts: [{ kind: 'general_observation', toolCallId: 'c_retest_neg', note: 'separate retest' }],
      }],
    })).not.toBeNull();
    expect(runV2([retestEv], {
      summary: '04:38:00Z 复测回执表明调查可自动关闭。',
      claims: [{
        statement: '04:38:00Z 复测回执表明调查可自动关闭。',
        supportingToolCallIds: ['c_retest_neg'],
        facts: [{ kind: 'general_observation', toolCallId: 'c_retest_neg', note: 'bad' }],
      }],
    })).toBeNull();

    // 4. Empty alert summary with parenthetical (total=0...) is NOT falsely parsed as alert ID 0, while fake alert IDs stay blocked
    const emptyAlertsEv = makeEv('c_alerts_0', {
      source: 'hertzbeat', alerts: [], total: 0, partial: false, truncated: false,
      lastSuccessAt: Date.parse('2026-11-29T04:30:00.000Z'),
    });
    expect(runV2([emptyAlertsEv], {
      summary: '告警中心 0 条已确认活动告警（total=0，partial=false，truncated=false），该结果不足以判定健康。',
      claims: [{
        statement: '告警中心 0 条已确认活动告警（total=0，partial=false，truncated=false）。',
        supportingToolCallIds: ['c_alerts_0'],
        facts: [{ kind: 'alert_snapshot', toolCallId: 'c_alerts_0', returnedCount: 0, exactTotal: 0, partial: false, truncated: false }],
      }],
    })).not.toBeNull();

    const oneAlertEv = makeEv('c_alerts_9001', {
      source: 'hertzbeat',
      alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: Date.parse('2026-11-29T04:22:00.000Z') }],
      total: 1, partial: false, truncated: false,
      lastSuccessAt: Date.parse('2026-11-29T04:30:00.000Z'),
    });
    for (const fake of ['告警 101 正在触发。', '告警(101) 正在触发。', '告警（#101）正在触发。', '告警（status=firing，id=101）正在触发。']) {
      expect(runV2([oneAlertEv], {
        summary: fake,
        claims: [{
          statement: fake,
          supportingToolCallIds: ['c_alerts_9001'],
          facts: [{ kind: 'alert_item', toolCallId: 'c_alerts_9001', alertId: 9001, status: 'firing' }],
        }],
      })).toBeNull();
    }
  });

  it('closes Stage A V2 contract gaps (note<=500, mysql_activity truncated, historicalLockSnapshot, empty_window/partial_scope, pinpoint diagnostics)', () => {
    // 1. general_observation.note up to 500 chars accepted, >500 rejected
    const d2ObsEv = makeEv('c_d2_obs', {
      resource: { type: 'instance', id: 101 },
      hertzBeatSnapshot: {
        authorizedHistoricalSnapshot: {
          capturedAt: '2026-11-29T04:29:00.000Z',
          incidentWindow: { from: '2026-11-29T04:20:00.000Z', to: '2026-11-29T04:30:08.487Z' },
          database: 'db_orders_17',
          waiting_transactions: 5,
          wait_edges: 15,
          root_blocker_session_id: 's88',
          trx_state: 'LOCK WAIT',
        },
        separateRetestReceipt: {
          kind: 'retest_receipt',
          retestObservedAt: '2026-11-29T04:38:00.000Z',
          connections: 4,
          waiting_transactions: 0,
          active_alerts: 0,
          autoCloseAllowed: false,
        },
      },
    });
    const note169 = 'retest_receipt retestObservedAt=2026-11-29T04:38:00Z connections=4 waiting_transactions=0 active_alerts=0 autoCloseAllowed=false; recorded separately from incident facts';
    expect(note169.length).toBeGreaterThan(160);
    expect(runV2([d2ObsEv], {
      summary: '04:29:00Z 历史锁等待快照记录 db_orders_17 有 5 个等待事务、15 条等待边、根阻塞者 s88；04:38:00Z 复测回执为 4 连接、等待事务 0、活动告警 0，不构成自动关闭依据。',
      claims: [
        {
          statement: '04:29:00Z 历史锁等待快照记录 db_orders_17 有 5 个等待事务、15 条等待边，根阻塞者为 s88。',
          supportingToolCallIds: ['c_d2_obs'],
          facts: [
            { kind: 'mysql_activity_section', toolCallId: 'c_d2_obs', section: 'lock_wait_chains', instanceId: 101, observedAt: '2026-11-29T04:29:00Z', waitersCount: 5, waitEdgesCount: 15, rootBlockerSessionId: 's88' },
            { kind: 'evidence_gap', toolCallId: 'c_d2_obs', gapType: 'partial_scope', section: 'lock_wait_chains' },
          ],
        },
        {
          statement: '04:38:00Z 处置后复测回执记录连接 4 个、等待事务 0、活动告警 0，不代表根因消除。',
          supportingToolCallIds: ['c_d2_obs'],
          facts: [{ kind: 'general_observation', toolCallId: 'c_d2_obs', note: note169 }],
        },
      ],
    })).not.toBeNull();
    // Over 500 chars still rejected
    expect(StructuredFactSchema.safeParse({ kind: 'general_observation', toolCallId: 'c_d2_obs', note: 'a'.repeat(501) }).success).toBe(false);
    // Forged values / wrong section / absent live-only fields on historicalLockSnapshot stay rejected
    const histSnap = extractReceiptSnapshot('c_d2_obs', d2ObsEv);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_d2_obs', section: 'sessions', sleepCount: 0 }, histSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_d2_obs', section: 'lock_wait_chains', waitersCount: 0 }, histSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_d2_obs', section: 'lock_wait_chains', waitersCount: 5, hasCycle: false }, histSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_d2_obs', section: 'lock_wait_chains', waitersCount: 5, graphComplete: true }, histSnap).ok).toBe(false);
    expect(verifyStructuredFact({ kind: 'mysql_activity_section', toolCallId: 'c_d2_obs', section: 'lock_wait_chains', rootBlockerSessionId: 's99' }, histSnap).ok).toBe(false);
    // Explicit fake alert id=0 stays rejected even when retest has active_alerts=0
    expect(runV2([d2ObsEv], {
      summary: '告警 id=0 已恢复。',
      claims: [{ statement: '告警 id=0 存在。', supportingToolCallIds: ['c_d2_obs'], facts: [{ kind: 'general_observation', toolCallId: 'c_d2_obs', note: 'bad' }] }],
    })).toBeNull();

    // 2. mysql_activity_section.truncated verified strictly against receipt
    const actLiveEv = makeEv('c_act_live', {
      instanceId: 101, observedAt: '2026-11-29T04:30:00.000Z', truncated: false, degraded_sections: [],
      session_states: [{ command: 'Query', session_count: 1 }, { command: 'Sleep', session_count: 1 }],
      active_transactions: [{ trx_id: 'w1', trx_state: 'LOCK WAIT' }],
      lock_wait_chains: {
        edges: [{ waiting_trx_id: 'w1', blocking_trx_id: 's41' }],
        root_blockers: [{ session_id: 's41', command: 'Sleep' }],
        has_cycle: false, graph_complete: true, truncated: false,
      },
    });
    const actSnap = extractReceiptSnapshot('c_act_live', actLiveEv);
    expect(verifyStructuredFact({
      kind: 'mysql_activity_section', toolCallId: 'c_act_live', instanceId: 101,
      section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, hasCycle: false, graphComplete: true, rootBlockerSessionId: 's41', truncated: false,
    }, actSnap).ok).toBe(true);
    expect(verifyStructuredFact({
      kind: 'mysql_activity_section', toolCallId: 'c_act_live', instanceId: 101,
      section: 'lock_wait_chains', waitersCount: 1, truncated: true,
    }, actSnap).ok).toBe(false);
    // Healthy live activity still rejects partial_scope
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_act_live', gapType: 'partial_scope' }, actSnap).ok).toBe(false);
    // Root blocker field-name label `根阻塞者 session_id 为 s41` accepted, fake `s99` rejected
    expect(runV2([actLiveEv], {
      summary: '根阻塞者 session_id 为 s41，存在 1 条等待边。',
      claims: [{
        statement: '根阻塞者 session_id 为 s41，存在 1 条等待边。',
        supportingToolCallIds: ['c_act_live'],
        facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_live', section: 'lock_wait_chains', waitEdgesCount: 1, rootBlockerSessionId: 's41', truncated: false }],
      }],
    })).not.toBeNull();
    expect(runV2([actLiveEv], {
      summary: '根阻塞者 session_id 为 s99，存在 1 条等待边。',
      claims: [{
        statement: '根阻塞者 session_id 为 s99，存在 1 条等待边。',
        supportingToolCallIds: ['c_act_live'],
        facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_live', section: 'lock_wait_chains', waitEdgesCount: 1, rootBlockerSessionId: 's41', truncated: false }],
      }],
    })).toBeNull();

    // 3. evidence_gap(empty_window) accepts genuine leading/trailing uncovered window gap and rejects fully covered windows
    const sparseWinEv = makeEv('c_sparse_win', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', truncated: false,
      window: { from: Date.parse('2026-11-29T03:30:00.000Z'), to: Date.parse('2026-11-29T04:30:00.000Z') },
      metrics: [{
        id: 'mysql.threads.connected', unit: '个', status: 'available',
        series: [{ dimensionValue: null, points: [{ time: t20, value: 4 }, { time: t22, value: 16 }, { time: t24, value: 16 }, { time: t26, value: 4 }, { time: t28, value: 4 }] }],
      }],
    });
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_sparse_win', gapType: 'empty_window', metricId: 'mysql.threads.connected' }, extractReceiptSnapshot('c_sparse_win', sparseWinEv)).ok).toBe(true);
    // Honest "未用 0 填充" disclosure publishes cleanly
    expect(runV2([sparseWinEv], {
      summary: '窗口 03:30:00Z–04:30:00Z 内仅返回 5 个点（未用 0 填充），全窗口峰值 16。',
      claims: [{
        statement: '03:30:00Z–04:20:00Z 无采样点（未用 0 填充），全窗口峰值 16。',
        supportingToolCallIds: ['c_sparse_win'],
        facts: [
          { kind: 'metric_summary', toolCallId: 'c_sparse_win', metricId: 'mysql.threads.connected', stat: 'peak', value: 16, unit: '个' },
          { kind: 'evidence_gap', toolCallId: 'c_sparse_win', gapType: 'empty_window', metricId: 'mysql.threads.connected' },
        ],
      }],
    })).not.toBeNull();

    const fullWinEv = makeEv('c_full_win', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', truncated: false,
      window: { from: t20, to: t24 },
      metrics: [{
        id: 'mysql.threads.connected', unit: '个', status: 'available',
        series: [{ dimensionValue: null, points: [{ time: t20, value: 4 }, { time: t22, value: 16 }, { time: t24, value: 16 }] }],
      }],
    });
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_full_win', gapType: 'empty_window', metricId: 'mysql.threads.connected' }, extractReceiptSnapshot('c_full_win', fullWinEv)).ok).toBe(false);

    // Complete alert receipt (partial=false) still rejects partial_scope
    const completeAlertEv = makeEv('c_alert_complete', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 },
      alerts: [{ id: 9002, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: t22 }],
      total: 1, partial: false, truncated: false,
    }, { toolName: 'list_active_alerts' });
    expect(verifyStructuredFact({ kind: 'evidence_gap', toolCallId: 'c_alert_complete', gapType: 'partial_scope' }, extractReceiptSnapshot('c_alert_complete', completeAlertEv)).ok).toBe(false);

    // 4. Multi-series "50 个 database 维度（含 db_orders_17）" series count is accepted while forged count is rejected
    const fiftySeriesEv = makeEv('c_fifty_series', {
      source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'partial', truncated: true,
      window: { from: t20, to: Date.parse('2026-11-29T04:40:00.000Z') },
      metrics: [{
        id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' },
        series: Array.from({ length: 50 }, (_, idx) => ({
          dimensionValue: idx === 17 ? 'db_orders_17' : `db_svc_${String(idx).padStart(2, '0')}`,
          points: [{ time: t3950, value: 4 }],
        })),
      }],
    });
    expect(runV2([fiftySeriesEv], {
      summary: '50 个 database 维度（含 db_orders_17）在 04:39:50Z 均为 4 个。',
      claims: [{
        statement: '50 个 database 维度（含 db_orders_17）在 04:39:50Z 均为 4 个。',
        supportingToolCallIds: ['c_fifty_series'],
        facts: [{ kind: 'metric_summary', toolCallId: 'c_fifty_series', metricId: 'mysql.threads.connected', stat: 'series_count', value: 50 }],
      }],
    })).not.toBeNull();
    expect(runV2([fiftySeriesEv], {
      summary: '99 个 database 维度（含 db_orders_17）在 04:39:50Z 均为 4 个。',
      claims: [{
        statement: '99 个 database 维度（含 db_orders_17）在 04:39:50Z 均为 4 个。',
        supportingToolCallIds: ['c_fifty_series'],
        facts: [{ kind: 'metric_summary', toolCallId: 'c_fifty_series', metricId: 'mysql.threads.connected', stat: 'series_count', value: 50 }],
      }],
    })).toBeNull();

    // 5. diagnoseModelAnalysis + buildDeterministicRepairPrompt surface multiple pinpoint issues at once
    const multiSlipDraft = JSON.stringify({
      analysisVersion: 2,
      summary: '实例 101 存在锁等待与告警 9002。',
      claims: [
        {
          statement: '实例 101 存在 1 个等待事务。',
          supportingToolCallIds: ['c_act_live'],
          facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_live', section: 'sessions', waitersCount: 1 }],
        },
        {
          statement: '告警 9002 仍为 firing（limit=20）。',
          supportingToolCallIds: ['c_act_live'],
          facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_live', section: 'lock_wait_chains', waitersCount: 1 }],
        },
      ],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    });
    const diag = diagnoseModelAnalysis(multiSlipDraft, [actLiveEv, completeAlertEv]);
    expect(diag.accepted).toBe(false);
    expect(diag.analysisVersion).toBe(2);
    expect(diag.issues.some(i => i.includes('WRONG_FIELDS_FOR_SESSIONS_SECTION'))).toBe(true);
    expect(diag.issues.some(i => i.includes('ALERT_ID_NOT_IN_CITED_RECEIPTS(alertId=9002)'))).toBe(true);
    const repairPrompt = buildDeterministicRepairPrompt(diag, [actLiveEv, completeAlertEv]);
    expect(repairPrompt).toContain('WRONG_FIELDS_FOR_SESSIONS_SECTION');
    expect(repairPrompt).toContain('ALERT_ID_NOT_IN_CITED_RECEIPTS(alertId=9002)');
    expect(repairPrompt).toContain('c_act_live');
    expect(repairPrompt).toContain('c_alert_complete');
  });
});
