import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { MODEL_ANALYSIS_POLICY, modelAnalysis } from './model-analysis.js';
import { executionSummary } from './execution-summary.js';
const b8 = JSON.parse(readFileSync(new URL('./fixtures/ops-final-b8-20261022.json', import.meta.url), 'utf8'));
it('grounds HertzBeat claims in the named metric and rejects another sample or a stale value', () => {
  const ref = { type: 'server', id: 9 };
  const evidence = [{ id: 'e-current', metadata_json: { source: 'tool:current' }, raw_json: {
    success: true, data: { source: 'hertzbeat', resource: ref, metrics: [
      { id: 'linux.cpu.usage', unit: '%', status: 'available', rows: [{ dimension: null, value: 23 }] },
      { id: 'linux.memory.usage', unit: '%', status: 'stale', rows: [{ dimension: null, value: 45 }] },
      { id: 'linux.disk.usage-by-mount', unit: '%', status: 'available', dimension: { id: 'mounted' },
        series: [{ dimension: '/data', points: [{ time: 1760000000000, value: 64 }] }] },
    ] },
  } }];
  const analysis = (statement: string) => modelAnalysis(JSON.stringify({
    analysisVersion: 1, summary: '已核对监控样本。',
    claims: [{ statement, supportingToolCallIds: ['current'], contradictingToolCallIds: [] }],
    hypotheses: [], unresolvedQuestions: [], recommendations: [],
  }), evidence);
  expect(analysis('linux.cpu.usage 23%。')).not.toBeNull();
  expect(analysis('CPU 使用率为 23%。')).not.toBeNull();
  expect(analysis('linux.disk.usage-by-mount 64%。')).not.toBeNull();
  expect(analysis('linux.cpu.usage 64%。')).toBeNull();
  expect(analysis('linux.memory.usage 45%。')).toBeNull();
});
describe('strict final output contract and original B8 rejection', () => {
  it('preserves the exact B8 answer as rejected, without stripping evidenceGaps or publishing raw assertions', () => {
    expect(createHash('sha256').update(b8.content).digest('hex')).toBe(b8.provenance.contentUtf8Sha256);
    expect(JSON.parse(b8.content).evidenceGaps.length).toBeGreaterThan(0);
    expect(modelAnalysis(b8.content, b8.evidence)).toBeNull();
    const result = executionSummary({ id: b8.provenance.run, state: 'completed', finished_at: '2026-10-22T09:00:00Z',
      result_json: { event: { finalContent: b8.content } } }, { kind: 'resource', resource: { type: 'instance', id: 1 } }, b8.evidence);
    expect(result.claims).toEqual([]); expect(result.hypotheses).toEqual([]);
    expect(result.summary).toContain('模型最终输出未通过'); expect(result.summary).not.toContain('evidenceGaps');
    expect(result.facts).toHaveLength(20);
  });
  it('advertises the actual strict schema and routes gaps into unresolvedQuestions, with executable limits', () => {
    const schema = JSON.parse(MODEL_ANALYSIS_POLICY.split('analysis): ')[1]);
    const validate = new Ajv2020({ strict: false }).compile(schema);
    // Authored offline positive, never presented as a repaired B8 response.
    const answer = { analysisVersion: 1, summary: '网络来源未核验。', claims: [], hypotheses: [], unresolvedQuestions: ['缺少可信接口生命周期。'], recommendations: [] };
    expect(validate(answer)).toBe(true); expect(modelAnalysis(JSON.stringify(answer), [])).not.toBeNull();
    expect(validate({ ...answer, evidenceGaps: ['missing'] })).toBe(false);
    expect(validate({ ...answer, summary: 'x'.repeat(2001) })).toBe(false);
    expect(validate({ ...answer, recommendations: [{ action: 'request', priority: 'medium', arbitrary: true }] })).toBe(false);
  });
});

it('bounds the advertised final analysis so the 8192 shared reasoning/output budget is not a 128k JSON target', () => {
  const validate = new Ajv2020({ strict: false }).compile(JSON.parse(MODEL_ANALYSIS_POLICY.split('analysis): ')[1]));
  const answer = { analysisVersion: 1, summary: '部分证据已读取，不能确认根因。',
    claims: [{ statement: '当前依据仅支持单点观察。', supportingToolCallIds: ['a'], contradictingToolCallIds: [] }],
    hypotheses: [], unresolvedQuestions: ['缺少可信重置来源。'], recommendations: [{ action: '核对只读生命周期来源。', priority: 'medium' }] };
  expect(validate(answer)).toBe(true);
  expect(modelAnalysis(JSON.stringify(answer), [{ id: 'evidence-a', metadata_json: { source: 'tool:a' } }])).not.toBeNull();
  expect(validate({ ...answer, claims: Array.from({ length: 16 }, () => answer.claims[0]) })).toBe(true);
  expect(validate({ ...answer, claims: Array.from({ length: 17 }, () => answer.claims[0]) })).toBe(false);
  expect(validate({ ...answer, summary: '中'.repeat(401) })).toBe(false);
  expect(validate({ ...answer, unresolvedQuestions: Array(5).fill('未知') })).toBe(false);
  // The publication parser remains backward compatible; this is a Provider
  // planning bound, not deletion of existing valid evidence or historical text.
  expect(modelAnalysis(JSON.stringify({ ...answer, summary: '中'.repeat(401) }), [{ id: 'e', metadata_json: { source: 'tool:a' } }])).not.toBeNull();
});

it('accepts one JSON code fence but rejects prose or trailing text around it', () => {
  const evidence = [{ id: 'evidence-a', metadata_json: { source: 'tool:a' } }];
  const answer = { analysisVersion: 1, summary: '单点观察。',
    claims: [{ statement: '当前依据仅支持单点观察。', supportingToolCallIds: ['a'], contradictingToolCallIds: [] }],
    hypotheses: [], unresolvedQuestions: [], recommendations: [] };
  const json = JSON.stringify(answer);
  expect(modelAnalysis('```json\n' + json + '\n```', evidence)).not.toBeNull();
  expect(modelAnalysis('```\n' + json + '\n```', evidence)).not.toBeNull();
  expect(modelAnalysis('结果如下：\n```json\n' + json + '\n```', evidence)).toBeNull();
  expect(modelAnalysis('```json\n' + json + '\n```\n以上。', evidence)).toBeNull();
  expect(modelAnalysis('```json\n' + json + '\n```\n```', evidence)).toBeNull();
});

describe('Stage 2 E3 model-analysis grounding regressions', () => {
  it('accepts truthful negation & post-positioned emptiness on lock_wait_chains while rejecting positive fabrication', () => {
    const evidence = [{
      id: 'ev-mysql-a',
      metadata_json: { source: 'tool:read_mysql_activity' },
      raw_json: {
        success: true,
        data: {
          session_states: [{ state: 'Sleep', count: 12 }],
          active_transactions: [],
          lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true },
        },
      },
    }];
    const check = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: '已核对实时快照。',
      claims: [{ statement, supportingToolCallIds: ['read_mysql_activity'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), evidence);
    expect(check('当前共 12 个 Sleep 会话，lock_wait_chains 的 edges 和 root_blockers 均为空。')).not.toBeNull();
    expect(check('现场快照未观察到锁等待，且未提供连接池配置。')).not.toBeNull();
    expect(check('缺少锁等待证据，不能确认故障。')).not.toBeNull();
    // Positive lock-blocking fabrication MUST still be rejected!
    expect(check('当前存在行锁等待阻塞。')).toBeNull();
  });

  it('grounds comma-separated HertzBeat follow-on clauses and multi-series dimension cardinality without allowing cross-metric leakage', () => {
    const baseTime = Date.parse('2026-11-29T04:20:00.000Z');
    const series50 = Array.from({ length: 50 }, (_, idx) => ({
      dimension: idx === 16 ? 'db_orders_17' : `db_normal_${String(idx + 1).padStart(2, '0')}`,
      points: idx === 16
        ? [{ time: baseTime, value: 4 }, { time: baseTime + 300_000, value: 16 }, { time: baseTime + 600_000, value: 3 }]
        : [{ time: baseTime, value: 4 }, { time: baseTime + 300_000, value: 4 }],
    }));
    const evidence = [{
      id: 'ev-hb-50',
      metadata_json: { source: 'tool:query_metrics' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: { type: 'instance', id: 101 },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'available',
            dimension: { id: 'db_name' },
            series: series50,
          }],
        },
      },
    }];
    const check = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: '已核对 50 个库的历史连接曲线。',
      claims: [{ statement, supportingToolCallIds: ['query_metrics'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), evidence);
    expect(check('历史指标 mysql.threads.connected（instance:101）返回 50 个库维度，db_orders_17 在 2026-11-29T04:25:00Z 峰值为 16 count，2026-11-29T04:30:00Z 为 3 count，其余 49 个返回维度峰值均为 4 count。')).not.toBeNull();
    expect(check('历史指标 mysql.threads.connected 返回 50 个库维度；其中 db_orders_17 于 04:25Z 峰值 16（epoch ms 1795926300000），db_orders_17 有 3 个采样点，其余 49 维峰值 4。')).not.toBeNull();
    // Fabricated series count (60), fabricated remainder value (99), fabricated sample (99), fabricated point count (9), or fabricated epoch ms MUST still be rejected!
    expect(check('历史指标 mysql.threads.connected 返回 60 个库维度。')).toBeNull();
    expect(check('历史指标 mysql.threads.connected 其余 49 个返回维度峰值均为 99 count。')).toBeNull();
    expect(check('历史指标 mysql.threads.connected 在 db_orders_17 为 16 count，2026-11-29T04:30:00Z 为 99 count。')).toBeNull();
    expect(check('历史指标 mysql.threads.connected 各库仅 9 个采样点。')).toBeNull();
    expect(check('历史指标 mysql.threads.connected 在 epoch ms 1799999999999 峰值为 16。')).toBeNull();
  });

  it('enforces per-series point counts, exact epoch-ms/calendar dates, and curve-scoped peak time-value pairing end-to-end through executionSummary (Round-13 P1-3)', () => {
    const baseTime = Date.parse('2026-11-29T04:20:00.000Z');
    const peakTime = baseTime + 300_000; // 2026-11-29T04:25:00.000Z = 1795926300000
    const tailTime = baseTime + 600_000; // 2026-11-29T04:30:00.000Z = 1795926600000
    const ref = { type: 'instance' as const, id: 101 };
    const series50 = Array.from({ length: 50 }, (_, idx) => ({
      dimension: idx === 16 ? 'db_orders_17' : `db_normal_${String(idx + 1).padStart(2, '0')}`,
      points: idx === 16
        ? [{ time: baseTime, value: 4 }, { time: peakTime, value: 16 }, { time: tailTime, value: 3 }]
        : [{ time: baseTime, value: 4 }, { time: peakTime, value: 4 }],
    }));
    const evidence50 = [{
      id: 'ev-hb-50',
      metadata_json: { source: 'tool:query_metrics' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'available',
            dimension: { id: 'db_name' },
            series: series50,
          }],
        },
      },
    }];
    const evidenceOne = structuredClone(evidence50);
    evidenceOne[0].raw_json.data.metrics[0].series = evidenceOne[0].raw_json.data.metrics[0].series.filter(s => s.dimension === 'db_orders_17');
    const alerts = {
      id: 'ev-incident',
      metadata_json: { source: 'tool:list_active_alerts', summary: '返回 1 条已确认的活动告警' },
      raw_json: {
        success: true,
        status: 'success',
        summary: '返回 1 条已确认的活动告警',
        data: {
          source: 'hertzbeat',
          alerts: [{
            source: 'hertzbeat',
            id: 9001,
            resource: ref,
            title: '活跃连接过多',
            status: 'firing',
            severity: 'warning',
            level: 'warning',
            startedAt: peakTime,
            endedAt: null,
            lastSeenAt: peakTime,
            created_at: new Date(peakTime).toISOString(),
            instance_id: 101,
          }],
          total: 1,
          partial: false,
          truncated: false,
          lastSuccessAt: peakTime,
        },
      },
    };

    const verify = (statement: string, items: any[], expected: boolean) => {
      const content = JSON.stringify({
        analysisVersion: 1,
        summary: '已核对现场指标。',
        claims: [{
          statement,
          supportingToolCallIds: items.map(e => String(e.metadata_json.source).slice(5)),
          contradictingToolCallIds: [],
        }],
        hypotheses: [],
        unresolvedQuestions: [],
        recommendations: [],
      });
      const parsed = modelAnalysis(content, items);
      const summary = executionSummary(
        { id: 'r13-p1-3', state: 'completed', finished_at: '2026-11-29T04:40:00Z', result_json: { event: { finalContent: content } } },
        { kind: 'resource', resource: ref },
        items,
      );
      expect(Boolean(parsed), `modelAnalysis(${statement})`).toBe(expected);
      expect(summary.claims.some(c => c.statement === statement), `published(${statement})`).toBe(expected);
    };

    // Per-series point counts & aggregate counts
    verify('mysql.threads.connected 在 db_orders_17 有 3 个采样点。', evidence50, true);
    verify('mysql.threads.connected 在 db_orders_17 有 2 个采样点。', evidence50, false);
    verify('mysql.threads.connected 在 db_normal_01 有 2 个采样点。', evidence50, true);
    verify('mysql.threads.connected 在 db_normal_01 有 3 个采样点。', evidence50, false);
    verify('mysql.threads.connected 各库仅 2 个采样点。', evidence50, false);
    verify('mysql.threads.connected 其余 49 维各仅 2 个采样点。', evidence50, true);
    verify('mysql.threads.connected 共返回 101 个采样点。', evidence50, true);
    verify('mysql.threads.connected 共返回 99 个采样点。', evidence50, false);

    // Peak max and timestamp-value joint pairing on the same series
    verify('mysql.threads.connected 在 db_orders_17 于 04:25Z 达到峰值 16 count。', evidence50, true);
    verify('mysql.threads.connected 在 db_orders_17 于 04:30Z 达到峰值 16 count。', evidence50, false);
    verify('mysql.threads.connected 在 db_orders_17 峰值为 3 count。', evidence50, false);
    verify('mysql.threads.connected 在 db_orders_17 的最大值为 3 count。', evidenceOne, false);
    verify('mysql.threads.connected 在 db_orders_17 的最大值为 16 count。', evidenceOne, true);
    verify('mysql.threads.connected 在 db_orders_17 的 04:30Z 样本为 16 count。', evidence50, false);
    verify('mysql.threads.connected 在 db_orders_17 于 04:25Z 达到峰值 16，04:30Z 为 3。', evidence50, true);
    verify('mysql.threads.connected 在 db_orders_17 于 2026-11-29T04:30:00Z 达到峰值 16 count。', evidenceOne, false);

    // Exact epoch-ms and calendar date matching (no 1e-4 / ~49.9h tolerance on timestamps)
    verify(`mysql.threads.connected 在 db_orders_17 于 2026-11-29T04:25:00.000Z 达到峰值 16（epoch ms ${peakTime}）。`, evidenceOne, true);
    verify(`mysql.threads.connected 在 db_orders_17 于 2026-11-30T04:25:00.000Z 达到峰值 16（epoch ms ${peakTime + 86_400_000}）。`, evidenceOne, false);
    verify(`mysql.threads.connected 在 db_orders_17 于 2026-12-02T04:25:00.000Z 达到峰值 16（epoch ms ${peakTime + 259_200_000}）。`, evidenceOne, false);
    verify(`mysql.threads.connected 在 db_orders_17 于 04:30Z 达到峰值 16（epoch ms ${tailTime}）。`, evidenceOne, false);
    verify(`mysql.threads.connected 在 db_orders_17 于 04:30Z 达到峰值 16（epoch ms ${tailTime + 999}）。`, evidenceOne, false);

    // Alert metadata without threshold does not borrow series values
    verify('mysql.threads.connected 触发告警 9001。', [...evidenceOne, alerts], true);
    verify('mysql.threads.connected 触发告警 9001 阈值 >= 16。', [...evidenceOne, alerts], false);
    verify('mysql.threads.connected 触发告警 9001 阈值 >= 13。', [...evidenceOne, alerts], false);
    verify('mysql.threads.connected 触发告警 16。', [...evidenceOne, alerts], false);

    // Conjunction-separated timestamps sharing one value (e.g. "04:20Z 和 04:25Z") must EACH match that value
    verify('mysql.threads.connected 在 db_normal_01 于 2026-11-29T04:20:00Z 和 2026-11-29T04:25:00Z 的值均为 4 count。', evidence50, true);
    verify('mysql.threads.connected 在 db_orders_17 于 2026-11-29T04:25:00Z 和 2026-11-29T04:30:00Z 的值均为 16 count。', evidence50, false);

    // ProjectionSummary latest/trough points surfaced by compact previews are grounded per series, while mismatched time/value still fails
    const compactEv = [{
      id: 'ev-compact',
      metadata_json: { source: 'tool:query_metrics' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'partial',
            dimension: { id: 'db_name' },
            series: [{
              dimension: 'db_orders_17',
              points: [{ time: peakTime, value: 16 }],
              projectionSummary: {
                peak: { time: peakTime, value: 16 },
                latest: { time: tailTime, value: 3 },
              },
            }],
          }],
        },
      },
    }];
    verify('mysql.threads.connected 在 db_orders_17 于 04:25:00Z 峰值 16 count；db_orders_17 的后一个返回点为 04:30:00Z，值 3 count。', compactEv, true);
    verify('mysql.threads.connected 在 db_orders_17 于 04:25:00Z 峰值 16 count；db_orders_17 的后一个返回点为 04:30:00Z，值 16 count。', compactEv, false);
  });

  it('grounds summed session_states counts and multi-snapshot lock_wait_chains object negation without permitting fabrication', () => {
    const evidence = [
      {
        id: 'ev-hist',
        metadata_json: { source: 'tool:call_hist', summary: 'historical lock snapshot' },
        raw_document: JSON.stringify({
          success: true,
          data: {
            resource: { type: 'instance', id: 101 },
            hertzBeatSnapshot: {
              authorizedHistoricalSnapshot: {
                waiting_transactions: 5,
                wait_edges: 15,
                trx_state: 'LOCK WAIT',
              },
            },
          },
        }),
      },
      {
        id: 'ev-now',
        metadata_json: { source: 'tool:call_now', summary: 'current activity' },
        raw_document: JSON.stringify({
          success: true,
          data: {
            instanceId: 101,
            source: 'database_direct',
            rows: Array.from({ length: 7 }, (_, i) => ({ session_id: `w${i + 1}`, command: 'Query' })),
            session_states: [
              { command: 'Query', session_count: 7 },
              { command: 'Sleep', session_count: 1 },
            ],
            lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true },
          },
        }),
      },
    ];
    const check = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_hist', 'call_now'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), evidence);
    expect(check('历史快照有 5 个等待事务和 15 条等待边，当前快照共有 8 个会话且 lock_wait_chains 无等待边和根阻塞者，当前快照无锁等待。')).not.toBeNull();
    expect(check('当前快照共有 42 个会话。')).toBeNull();
    expect(check('历史快照有 99 条等待边。')).toBeNull();
  });

  it('enforces sub-interval peak scoping, min/latest stat roles, comparison operators, time-point counts, and catalog-definition negation (Round-14 P1-2, P1-3, P2-1)', () => {
    const ref = { type: 'instance', id: 101 };
    const t0 = Date.parse('2026-11-29T04:20:00.000Z');
    const t1 = Date.parse('2026-11-29T04:22:00.000Z');
    const t2 = Date.parse('2026-11-29T04:24:00.000Z');
    const t3 = Date.parse('2026-11-29T04:26:00.000Z');
    const t4 = Date.parse('2026-11-29T04:28:00.000Z');
    const seriesAEvidence = [{
      id: 'ev-a-metrics',
      metadata_json: { source: 'tool:call_a' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          window: { from: t0, to: Date.parse('2026-11-29T04:29:00.000Z') },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'available',
            series: [{
              dimension: null,
              points: [
                { time: t0, value: 4 },
                { time: t1, value: 16 },
                { time: t2, value: 16 },
                { time: t3, value: 4 },
                { time: t4, value: 4 },
              ],
            }],
          }],
        },
      },
    }];

    const checkA = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_a'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), seriesAEvidence) !== null;

    // P1-2 sub-interval peak scoping
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 峰值为 16。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z 峰值为 16。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:26Z 峰值为 16。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z 峰值为 4。')).toBe(true);
    expect(checkA('mysql.threads.connected（unit=count）的历史查询返回观测覆盖为 observed：2026-11-29T04:20Z=4、04:22Z=16、04:24Z=16、04:26Z=4、04:28Z=4。')).toBe(true);

    // P1-3 "时间点" enters the unified point-count check
    expect(checkA('mysql.threads.connected 返回 4 个时间点。')).toBe(false);
    expect(checkA('mysql.threads.connected 返回 5 个时间点。')).toBe(true);
    expect(checkA('mysql.threads.connected 返回 4 个采样点。')).toBe(false);
    expect(checkA('mysql.threads.connected 返回 5 个采样点。')).toBe(true);
    expect(checkA('实际返回窗口为 04:20:00Z–04:29:00Z 且仅有 5 个时间点；其他分钟未返回样本，不能推定为 0 或视为连续。')).toBe(true);

    // P1-2 50-DB truncated series with projectionSummary: min/latest roles, >, <, =, uniqueness, disjunctive peak timestamps, truncated sub-interval guard
    const peak17 = Date.parse('2026-11-29T04:25:00.000Z');
    const latest17 = Date.parse('2026-11-29T04:39:50.000Z');
    const peakAlt = Date.parse('2026-11-29T04:38:40.000Z');
    const fiftySeries = Array.from({ length: 50 }, (_, i) => {
      if (i === 17) {
        return {
          dimension: 'db_orders_17',
          points: [{ time: peak17, value: 16 }],
          projectionSummary: {
            method: 'peak',
            inputPoints: 120,
            validPoints: 120,
            peak: { time: peak17, value: 16 },
            trough: { time: t0, value: 4 },
            latest: { time: latest17, value: 4 },
            outputPoints: 1,
            truncated: true,
          },
        };
      }
      const pkTime = i % 2 === 0 ? t0 : peakAlt;
      return {
        dimension: `db_svc_${String(i).padStart(2, '0')}`,
        points: [{ time: pkTime, value: 4 }],
        projectionSummary: {
          method: 'peak',
          inputPoints: 120,
          validPoints: 120,
          peak: { time: pkTime, value: 4 },
          trough: { time: t0, value: 4 },
          latest: { time: latest17, value: 4 },
          outputPoints: 1,
          truncated: true,
        },
      };
    });
    const d2Evidence = [{
      id: 'ev-d2-metrics',
      metadata_json: { source: 'tool:call_d2' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          window: { from: t0, to: Date.parse('2026-11-29T04:40:00.000Z') },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'partial',
            dimension: { id: 'database' },
            series: fiftySeries,
          }],
        },
      },
    }];

    const checkD2 = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_d2'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), d2Evidence) !== null;

    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值大于 4。')).toBe(true);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值大于 16。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值小于 16。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值等于 16。')).toBe(true);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值为 4。')).toBe(false);
    expect(checkD2(`db_orders_17 的 mysql.threads.connected 峰值为 16 @2026-11-29T04:25:00Z（epoch ${peak17}），latest=4 @2026-11-29T04:39:50Z（epoch ${latest17}）；是本次返回的 50 个库中唯一峰值大于 4 的维度。`)).toBe(true);
    expect(checkD2(`db_orders_17 的 mysql.threads.connected 峰值为 16 @2026-11-29T04:25:00Z（epoch ${peak17}），latest=4 @2026-11-29T04:39:50Z（epoch ${latest17}）；是本次返回的 50 个库中唯一峰值等于 16 的维度。`)).toBe(true);
    expect(checkD2(`db_orders_17 的 mysql.threads.connected 峰值为 16 @2026-11-29T04:25:00Z（epoch ${peak17}），latest=4 @2026-11-29T04:39:50Z（epoch ${latest17}）；是本次返回的 50 个库中唯一峰值大于 3 的维度。`)).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 最新值为 16。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 最新值为 4。')).toBe(true);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 最低值为 16。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 最低值为 4。')).toBe(true);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值为 16 @2026-11-29T04:25:00Z。')).toBe(true);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 峰值为 16 @2026-11-29T04:39:50Z。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 在 04:26–04:28Z 峰值为 16。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 在 04:26–04:39Z 峰值为 4。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 在 04:24–04:26Z 峰值为 16。')).toBe(true);
    expect(checkD2('除 db_orders_17 外的 49 个 dimension（db_svc_00…db_svc_49 其余项）返回的 mysql.threads.connected projectionSummary.peak 均为 4 count（峰值点时间分布为 2026-11-29T04:20:00Z 或 2026-11-29T04:38:40Z），latest 均为 4 @2026-11-29T04:39:50Z。')).toBe(true);
    expect(checkD2('除 db_orders_17 外的 49 个 dimension（db_svc_00…db_svc_49 其余项）返回的 mysql.threads.connected projectionSummary.peak 均为 4 count（峰值点时间分布为 2026-11-29T04:20:00Z 或 2026-11-29T04:25:00Z）。')).toBe(false);

    // P2-1: Catalog definition absence is NOT active lock-wait negation; active lock negation still rejects
    const scenarioCEvidence = [
      {
        id: 'ev-c-discover',
        metadata_json: { source: 'tool:call_disc' },
        raw_json: { success: true, data: { source: 'hertzbeat', resource: ref, metrics: [{ id: 'mysql.threads.connected', unit: 'count' }] } },
      },
      {
        id: 'ev-c-act',
        metadata_json: { source: 'tool:call_act' },
        raw_json: {
          success: true,
          data: {
            instanceId: 101,
            lock_wait_chains: { edges: [{ waiting_session_id: 'w1', blocking_session_id: 's41' }], root_blockers: [{ session_id: 's41' }] },
          },
        },
      },
    ];
    const checkC = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_disc', 'call_act'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), scenarioCEvidence) !== null;
    expect(checkC('已发现的监控目录中没有锁等待时长、事务持续时间、阻塞会话数或其告警阈值定义，无法判断本次阻塞是否低于阈值。')).toBe(true);
    expect(checkC('现场没有锁等待。')).toBe(false);
  });

  it('preserves interval scope across commas, sibling stats, complement ranges, and enforces atomic conjunct fault polarity (Round-15 P1-1, P1-2)', () => {
    const ref = { type: 'instance', id: 101 };
    const t20 = Date.parse('2026-11-29T04:20:00.000Z');
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t24 = Date.parse('2026-11-29T04:24:00.000Z');
    const t26 = Date.parse('2026-11-29T04:26:00.000Z');
    const t28 = Date.parse('2026-11-29T04:28:00.000Z');
    const scenarioAEvidence = [
      {
        id: 'ev-a-hist',
        metadata_json: { source: 'tool:call_a' },
        raw_json: {
          success: true,
          data: {
            source: 'hertzbeat',
            resource: ref,
            window: { from: t20, to: Date.parse('2026-11-29T04:29:00.000Z') },
            metrics: [{
              id: 'mysql.threads.connected',
              unit: 'count',
              status: 'available',
              series: [{
                points: [
                  { time: t20, value: 4 },
                  { time: t22, value: 16 },
                  { time: t24, value: 16 },
                  { time: t26, value: 4 },
                  { time: t28, value: 4 },
                ],
              }],
            }],
          },
        },
      },
      {
        id: 'ev-a-act',
        metadata_json: { source: 'tool:call_a_act' },
        raw_json: {
          success: true,
          data: {
            instanceId: 101,
            observedAt: '2026-11-29T04:30:00.000Z',
            session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 12, max_duration_seconds: 185 }],
            active_transactions: [],
            lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
          },
        },
      },
    ];
    const checkA = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_a', 'call_a_act'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), scenarioAEvidence) !== null;

    // All 18 Round-15 a-controls (plain, comma, leading range, full ISO date range, min/latest in sub-interval,
    // sub-interval & full-window point counts, and sibling stats in one clause)
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z 峰值为 4。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z 峰值为 16。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z，峰值为 4。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z，峰值为 16。')).toBe(false);
    expect(checkA('在 04:26–04:28Z，mysql.threads.connected 的峰值为 4。')).toBe(true);
    expect(checkA('在 04:26–04:28Z，mysql.threads.connected 的峰值为 16。')).toBe(false);
    expect(checkA('在 2026-11-29T04:26:00Z 至 2026-11-29T04:28:00Z，mysql.threads.connected 峰值为 4。')).toBe(true);
    expect(checkA('在 2026-11-29T04:26:00Z 至 2026-11-29T04:28:00Z，mysql.threads.connected 峰值为 16。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z，最低值为 4。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z，最低值为 16。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z，最新值为 4。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z，最新值为 16。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z 返回 2 个时间点。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z 返回 5 个时间点。')).toBe(false);
    expect(checkA('mysql.threads.connected 返回 2 个时间点。')).toBe(false);
    expect(checkA('mysql.threads.connected 返回 5 个时间点。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 峰值为 16、最新值为 4。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 峰值为 16、最新值为 16。')).toBe(true);

    // Complement interval ("之外"), requested vs returned vs sub-interval, full-window reset, and cross-tool session counts
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 之外的峰值为 4。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 之外的峰值为 16。')).toBe(false);
    expect(checkA('在 04:22–04:24Z 之外，mysql.threads.connected 峰值为 4。')).toBe(true);
    expect(checkA('在 04:22–04:24Z 之外，mysql.threads.connected 峰值为 16。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 之外返回 3 个时间点。')).toBe(true);
    expect(checkA('mysql.threads.connected 在 04:22–04:24Z 之外返回 5 个时间点。')).toBe(false);
    expect(checkA('上述历史查询请求 04:15:00Z–04:30:00Z、1m 间隔，但实际返回窗口为 04:20:00Z–04:29:00Z 且仅有 5 个时间点。其中 04:25:00Z–04:29:00Z 共有 2 个时间点。')).toBe(true);
    expect(checkA('上述历史查询请求 04:15:00Z–04:30:00Z、1m 间隔，但实际返回窗口为 04:20:00Z–04:29:00Z 且仅有 5 个时间点。其中 04:25:00Z–04:29:00Z 共有 5 个时间点。')).toBe(false);
    expect(checkA('mysql.threads.connected 在 04:26–04:28Z，峰值为 4；全窗口峰值为 16。')).toBe(true);
    expect(checkA('mysql.threads.connected 返回 5 个观测值。')).toBe(true);
    expect(checkA('mysql.threads.connected 返回 4 个观测值。')).toBe(false);
    expect(checkA('监控最新样本 mysql.threads.connected=4（count）与04:30现场快照 Sleep会话12个不一致。')).toBe(true);
    expect(checkA('监控最新样本 mysql.threads.connected=4（count）与04:30现场快照 Sleep会话99个不一致。')).toBe(false);

    // Truncated series sub-interval count fail-closed & series cardinality + uniqueness without negation boundary bug
    const t0 = Date.parse('2026-11-29T04:20:00.000Z');
    const peak17 = Date.parse('2026-11-29T04:25:00.000Z');
    const latest17 = Date.parse('2026-11-29T04:39:50.000Z');
    const d2Evidence = [{
      id: 'ev-d2-r15',
      metadata_json: { source: 'tool:call_d2' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          window: { from: t0, to: Date.parse('2026-11-29T04:40:00.000Z') },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'partial',
            dimension: { id: 'database' },
            series: Array.from({ length: 50 }, (_, i) => i === 17
              ? {
                dimension: 'db_orders_17',
                points: [{ time: peak17, value: 16 }],
                projectionSummary: {
                  method: 'peak',
                  inputPoints: 120,
                  validPoints: 120,
                  peak: { time: peak17, value: 16 },
                  trough: { time: t0, value: 4 },
                  latest: { time: latest17, value: 4 },
                  outputPoints: 1,
                  truncated: true,
                },
              }
              : {
                dimension: `db_svc_${String(i).padStart(2, '0')}`,
                points: [{ time: t0, value: 4 }],
                projectionSummary: {
                  method: 'peak',
                  inputPoints: 120,
                  validPoints: 120,
                  peak: { time: t0, value: 4 },
                  trough: { time: t0, value: 4 },
                  latest: { time: latest17, value: 4 },
                  outputPoints: 1,
                  truncated: true,
                },
              }),
          }],
        },
      },
    }];
    const checkD2 = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_d2'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), d2Evidence) !== null;
    expect(checkD2('db_orders_17 是 50 个库中 mysql.threads.connected 唯一峰值大于 4 的维度。')).toBe(true);
    expect(checkD2('db_orders_17 是 50 个库中 mysql.threads.connected 唯一峰值大于 3 的维度。')).toBe(false);
    expect(checkD2('db_orders_17 是 49 个库中 mysql.threads.connected 唯一峰值大于 4 的维度。')).toBe(false);
    expect(checkD2('db_orders_17 的 mysql.threads.connected 在 04:30–04:40Z 返回 1 个时间点。')).toBe(false);

    // P1-2: All 8 Round-15 c-controls + adversarial mixed-conjunct negation guards
    const scenarioCEvidence = [
      {
        id: 'ev-c-discover',
        metadata_json: { source: 'tool:call_disc' },
        raw_json: { success: true, data: { source: 'hertzbeat', resource: ref, metrics: [{ id: 'mysql.threads.connected', unit: 'count' }] } },
      },
      {
        id: 'ev-c-act',
        metadata_json: { source: 'tool:call_act' },
        raw_json: {
          success: true,
          data: {
            instanceId: 101,
            lock_wait_chains: { edges: [{ waiting_session_id: 'w1', blocking_session_id: 's41' }], root_blockers: [{ session_id: 's41' }] },
          },
        },
      },
    ];
    const checkC = (statement: string) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary: statement,
      claims: [{ statement, supportingToolCallIds: ['call_disc', 'call_act'], contradictingToolCallIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), scenarioCEvidence) !== null;
    expect(checkC('监控目录中没有锁等待时长指标定义。')).toBe(true);
    expect(checkC('现场存在锁等待。')).toBe(true);
    expect(checkC('现场没有锁等待。')).toBe(false);
    expect(checkC('现场没有锁等待，监控目录中也没有对应指标定义。')).toBe(false);
    expect(checkC('现场没有锁等待且监控目录中也没有对应指标定义。')).toBe(false);
    expect(checkC('现场存在锁等待但监控目录中没有对应指标定义。')).toBe(true);
    expect(checkC('现场没有锁等待且没有相应告警规则。')).toBe(false);
    expect(checkC('现场无锁等待且监控目录缺少相关指标。')).toBe(false);
    expect(checkC('没有锁等待和指标定义。')).toBe(false);
    expect(checkC('监控目录中没有对应指标定义且现场没有锁等待。')).toBe(false);
    expect(checkC('监控目录中没有锁等待时长指标定义也没有锁等待。')).toBe(false);
    expect(checkC('数据库没有锁等待且监控目录中没有对应指标定义。')).toBe(false);
    expect(checkC('缺少锁等待、事务时长和 SQL 延迟指标。')).toBe(true);
  });

  it('enforces command-scoped session counts, positional interval transitions, and conjunct-scoped uncertainty (Round-16 P1-1, P1-2, P1-3)', () => {
    const ref = { type: 'instance', id: 101 };
    const t20 = Date.parse('2026-11-29T04:20:00.000Z');
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t24 = Date.parse('2026-11-29T04:24:00.000Z');
    const t26 = Date.parse('2026-11-29T04:26:00.000Z');
    const t28 = Date.parse('2026-11-29T04:28:00.000Z');
    const metricEv = {
      id: 'ev-r16-metric',
      metadata_json: { source: 'tool:call_m' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          window: { from: t20, to: Date.parse('2026-11-29T04:29:00.000Z') },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'available',
            series: [{
              points: [
                { time: t20, value: 4 },
                { time: t22, value: 16 },
                { time: t24, value: 16 },
                { time: t26, value: 4 },
                { time: t28, value: 4 },
              ],
            }],
          }],
        },
      },
    };
    const bActEv = {
      id: 'ev-r16-b-act',
      metadata_json: { source: 'tool:call_act' },
      raw_json: {
        success: true,
        data: {
          source: 'database_direct',
          resource: ref,
          observedAt: '2026-11-29T04:30:00.000Z',
          rows: [],
          truncated: false,
          session_states: [
            { command: 'Query', activity_state: 'updating', session_count: 5, max_duration_seconds: 45 },
            { command: 'Query', activity_state: 'Sending data', session_count: 2, max_duration_seconds: 12 },
            { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 50 },
          ],
          lock_wait_chains: {
            edges: [{ waiting_session_id: 'w1', blocking_session_id: 's30' }],
            root_blockers: [{ session_id: 's30', command: 'Sleep', blocked_session_count: 1 }],
            has_cycle: false,
            graph_complete: true,
            truncated: false,
          },
        },
      },
    };
    const checkWith = (ev: any[], statement: string) => {
      const tids = ev.map(e => e.metadata_json.source.slice(5));
      return modelAnalysis(JSON.stringify({
        analysisVersion: 1,
        summary: statement,
        claims: [{ statement, supportingToolCallIds: tids, contradictingToolCallIds: [] }],
        hypotheses: [],
        unresolvedQuestions: [],
        recommendations: [],
      }), ev) !== null;
    };

    // P1-1: Sleep (1), Query (5+2=7), and Total (8) must NEVER cross-validate each other
    const evB = [metricEv, bActEv];
    expect(checkWith(evB, '监控最新样本 mysql.threads.connected=4（count）与04:30现场快照 Sleep会话1个不一致。')).toBe(true);
    expect(checkWith(evB, '监控最新样本 mysql.threads.connected=4（count）与04:30现场快照 Sleep会话7个不一致。')).toBe(false);
    expect(checkWith(evB, '监控最新样本 mysql.threads.connected=4（count）与04:30现场快照 Sleep会话8个不一致。')).toBe(false);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 1。')).toBe(true);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 7。')).toBe(false);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 8。')).toBe(false);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 7。')).toBe(true);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 5。')).toBe(false);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 1。')).toBe(false);
    expect(checkWith(evB, 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 8。')).toBe(false);
    expect(checkWith([bActEv], '现场 Sleep 会话数为 1。')).toBe(true);
    expect(checkWith([bActEv], '现场 Sleep 会话数为 7。')).toBe(false);
    expect(checkWith([bActEv], '现场 Sleep 会话数为 8。')).toBe(false);
    expect(checkWith([bActEv], '现场会话总数为 8。')).toBe(true);
    expect(checkWith([bActEv], '现场会话总数为 1。')).toBe(false);
    expect(checkWith([bActEv], '现场会话总数为 7。')).toBe(false);

    // A-scenario: only Sleep=12 -> Query=12 must be rejected; empty lock graph & un-observed lock waits accepted
    const aActEv = {
      id: 'ev-r16-a-act',
      metadata_json: { source: 'tool:call_a_act' },
      raw_json: {
        success: true,
        data: {
          source: 'database_direct',
          resource: ref,
          rows: [],
          truncated: false,
          session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 12, max_duration_seconds: 185 }],
          lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
        },
      },
    };
    expect(checkWith([metricEv, aActEv], 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 12。')).toBe(false);
    expect(checkWith([metricEv, aActEv], 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 12。')).toBe(true);
    expect(checkWith([aActEv], '现场锁等待图为空。')).toBe(true);
    expect(checkWith([aActEv], '现场未观测到锁等待。')).toBe(true);

    // Truncated activity snapshot cannot ground exact command or total session counts
    const truncActEv = {
      ...bActEv,
      raw_json: { ...bActEv.raw_json, data: { ...bActEv.raw_json.data, truncated: true } },
    };
    expect(checkWith([truncActEv], '现场 Sleep 会话数为 1。')).toBe(false);
    expect(checkWith([truncActEv], '现场 Query 会话数为 7。')).toBe(false);
    expect(checkWith([truncActEv], '现场会话总数为 8。')).toBe(false);

    // P1-2: Later point-time, second interval, or full-window cue MUST NOT clear earlier interval scope
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4且最新值为 4。')).toBe(true);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16且最新值为 4。')).toBe(false);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4且 04:28Z 的值为 4。')).toBe(true);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16且 04:28Z 的值为 4。')).toBe(false);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4而在 04:21–04:24Z 峰值为 16。')).toBe(true);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16而在 04:21–04:24Z 峰值为 16。')).toBe(false);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4而全程峰值为 16。')).toBe(true);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16而全程峰值为 16。')).toBe(false);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4、04:28Z 的值为 4。')).toBe(true);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16、04:28Z 的值为 4。')).toBe(false);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z 的峰值为 4但无法确认根因。')).toBe(true);
    expect(checkWith([metricEv], 'mysql.threads.connected 在 04:25–04:29Z 的峰值为 16但无法确认根因。')).toBe(false);

    // P1-3: Uncertainty conjunct MUST NOT skip live fault denial; empty lock graph & un-observed lock waits verified
    const discEv = {
      id: 'ev-r16-disc',
      metadata_json: { source: 'tool:call_disc' },
      raw_json: { success: true, data: { source: 'hertzbeat', resource: ref, metrics: [{ id: 'mysql.threads.connected', unit: 'count' }] } },
    };
    const evC = [discEv, bActEv];
    expect(checkWith(evC, '现场存在锁等待但无法确认根因。')).toBe(true);
    expect(checkWith(evC, '现场没有锁等待但无法确认根因。')).toBe(false);
    expect(checkWith(evC, '现场没有锁等待，但无法确认根因。')).toBe(false);
    expect(checkWith(evC, '无法确认根因但现场没有锁等待。')).toBe(false);
    expect(checkWith(evC, '现场未观测到锁等待。')).toBe(false);
    expect(checkWith(evC, '现场没有锁等待且无法确认告警规则是否覆盖该指标。')).toBe(false);
    expect(checkWith(evC, '现场存在锁等待且无法确认告警规则是否覆盖该指标。')).toBe(true);
    expect(checkWith(evC, '现场锁等待图为空。')).toBe(false);
    expect(checkWith(evC, '现场锁等待图完整且未截断。')).toBe(true);
    expect(checkWith(evC, '确认存在一条未出现环路的锁等待链。')).toBe(true);
    expect(checkWith(evC, '监控目录只暴露了 mysql.threads.connected 一个指标，没有连续的锁等待、事务或慢查询指标。')).toBe(true);

    // Round-15 Turn 2/5/6/8 paired positive & negative controls
    const alertEv = {
      id: 'ev-r16-alert',
      metadata_json: { source: 'tool:call_alert' },
      raw_json: { success: true, data: { source: 'hertzbeat', alerts: [{ id: 9001, threshold: 15, status: 'firing' }] } },
    };
    expect(checkWith([metricEv, alertEv], '实例 101 触发 mysql.threads.connected 告警 (id 9001, warning, 阈值>=15)。')).toBe(true);
    expect(checkWith([metricEv, alertEv], '实例 101 触发 mysql.threads.connected 告警 (id 9999, warning, 阈值>=15)。')).toBe(false);
    expect(checkWith([metricEv], '单点连接数不能验证是否存在锁等待链或业务阻塞。')).toBe(true);
    const t33 = Date.parse('2026-11-29T04:33:00.000Z');
    const t35 = Date.parse('2026-11-29T04:35:00.000Z');
    const d1Ev = [{
      id: 'ev-r16-d1',
      metadata_json: { source: 'tool:call_d1' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: ref,
          window: { from: t33, to: Date.parse('2026-11-29T04:36:00.000Z') },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: 'count',
            status: 'available',
            series: [{ points: [{ time: t33, value: 4 }, { time: t35, value: 4 }] }],
          }],
        },
      },
    }];
    expect(checkWith(d1Ev, 'mysql.threads.connected 只有 2 个实际采样点。')).toBe(true);
    expect(checkWith(d1Ev, 'mysql.threads.connected 只有 3 个实际采样点。')).toBe(false);
    expect(checkWith(d1Ev, `mysql.threads.connected 在 2026-11-29T04:33:00Z 与 2026-11-29T04:35:00Z（epoch ms ${t33}、${t35}）两个采样点均为 4。`)).toBe(true);
    expect(checkWith(d1Ev, `mysql.threads.connected 在 2026-11-29T04:33:00Z 与 2026-11-29T04:35:00Z（epoch ms ${t33}、${Date.parse('2026-11-29T04:36:00.000Z')}）两个采样点均为 4。`)).toBe(false);
  });

  it('enforces per-section degraded_sections gating, natural-order cardinality slots, and dedicated alert ID/threshold binding (Round-17 P1-1, P1-2, P1-3)', () => {
    const checkWith = (items: any[], stmt: string, summary = stmt) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary,
      claims: [{
        statement: stmt,
        supportingToolCallIds: items.map(e => String(e.metadata_json.source).slice(5)),
        contradictingToolCallIds: [],
      }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), items) !== null;

    const mkActivity = (opts: {
      sessionStates: any[];
      edges?: any[];
      activeTransactions?: any[];
      lockChainsNull?: boolean;
      degradedSections?: Array<{ section: string; reason: string }>;
    }) => ({
      id: 'ev-r17-act',
      metadata_json: { source: 'tool:call_act' },
      raw_json: {
        success: true,
        data: {
          instanceId: 101,
          source: 'database_direct',
          observedAt: '2026-11-29T04:30:00.000Z',
          rows: [],
          session_states: opts.sessionStates,
          active_transactions: opts.activeTransactions ?? [],
          lock_wait_chains: opts.lockChainsNull ? null : {
            edges: opts.edges ?? [],
            root_blockers: opts.edges?.length
              ? [{ session_id: 's30', trx_id: 'trx_s30', command: 'Sleep', blocked_session_count: 7 }]
              : [],
            has_cycle: false,
            graph_complete: true,
            truncated: false,
          },
          truncated: false,
          ...(opts.degradedSections?.length ? { degraded_sections: opts.degradedSections } : {}),
        },
      },
    });

    // P1-1: degraded_sections per-section gating
    const emptyAct = mkActivity({ sessionStates: [] });
    expect(checkWith([emptyAct], '现场 Sleep 会话数为 0。')).toBe(true);
    expect(checkWith([emptyAct], '现场会话总数为 0。')).toBe(true);

    const degradedSessionsAct = mkActivity({
      sessionStates: [],
      degradedSections: [{ section: 'session_states', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
    });
    expect(checkWith([degradedSessionsAct], '现场 Sleep 会话数为 0。')).toBe(false);
    expect(checkWith([degradedSessionsAct], '现场 Query 会话数为 0。')).toBe(false);
    expect(checkWith([degradedSessionsAct], '现场会话总数为 0。')).toBe(false);
    expect(checkWith([degradedSessionsAct], '现场 Sleep 会话数为 2。')).toBe(false);
    expect(checkWith([degradedSessionsAct], '会话状态采集失败，无法确认当前会话总数。')).toBe(true);

    // lock_wait_chains failure must NOT discard intact session_states, yet MUST reject claiming 0 wait edges/waiters/empty graph
    const degradedLocksOnlyAct = mkActivity({
      sessionStates: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }],
      lockChainsNull: true,
      degradedSections: [{ section: 'lock_wait_chains', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
    });
    expect(checkWith([degradedLocksOnlyAct], '现场 Sleep 会话数为 2。')).toBe(true);
    expect(checkWith([degradedLocksOnlyAct], '现场快照显示2个会话，Sleep 会话数为 2。')).toBe(true);
    expect(checkWith([degradedLocksOnlyAct], '现场快照显示1个会话。')).toBe(false);
    expect(checkWith([degradedLocksOnlyAct], '现场有 0 条等待边。')).toBe(false);
    expect(checkWith([degradedLocksOnlyAct], '实际等待事务为 0 个。')).toBe(false);
    expect(checkWith([degradedLocksOnlyAct], '现场锁等待图为空。')).toBe(false);

    // P1-2: natural word orders for session groups, totals, distinct waiters, and wait edges
    const edges28: any[] = [];
    for (let i = 1; i <= 7; i++) {
      edges28.push({ waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: 's30', blocking_trx_id: 'trx_s30' });
      for (let j = 1; j < i; j++) {
        edges28.push({ waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: `w${j}`, blocking_trx_id: `trx_w${j}` });
      }
    }
    const fanInAct = mkActivity({
      sessionStates: [
        { command: 'Query', activity_state: 'updating', session_count: 7, max_duration_seconds: 44 },
        { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 45 },
      ],
      edges: edges28,
    });
    expect(checkWith([fanInAct], '现场快照显示8个会话：7个为Query/updating，1个为Sleep。')).toBe(true);
    expect(checkWith([fanInAct], '现场快照显示8个会话：1个为Query/updating，7个为Sleep。')).toBe(false);
    expect(checkWith([fanInAct], '现场快照显示8个会话：7个为Query/updating，7个为Sleep。')).toBe(false);
    expect(checkWith([fanInAct], '现场快照显示7个会话。')).toBe(false);
    expect(checkWith([fanInAct], '现场快照显示8个会话。', '现场快照显示7个会话。')).toBe(false);
    expect(checkWith([fanInAct], '实际等待事务为7个，等待边为28条。')).toBe(true);
    expect(checkWith([fanInAct], '实际等待事务为28个，等待边为7条。')).toBe(false);
    expect(checkWith([fanInAct], 'Query/updating 7 个会话，Sleep 1 个会话。')).toBe(true);
    expect(checkWith([fanInAct], 'Query/updating 1 个会话，Sleep 7 个会话。')).toBe(false);

    // P1-3: dedicated alert ID (including parenthesized regression) and threshold binding
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t30 = Date.parse('2026-11-29T04:30:00.000Z');
    const prodAlertEv = {
      id: 'ev-r17-alert',
      metadata_json: { source: 'tool:call_alert', summary: '返回 1 条已确认的活动告警' },
      raw_json: {
        success: true,
        status: 'success',
        summary: '返回 1 条已确认的活动告警',
        data: {
          source: 'hertzbeat',
          alerts: [{
            source: 'hertzbeat',
            id: 9001,
            resource: { type: 'instance', id: 101 },
            title: '当前连接线程数',
            status: 'firing',
            severity: 'warning',
            level: 'warning',
            startedAt: t22,
            endedAt: null,
            lastSeenAt: t30,
            created_at: '2026-11-29T04:22:00.000Z',
            instance_id: 101,
          }],
          total: 1,
          partial: false,
          truncated: false,
          lastSuccessAt: t30,
        },
      },
    };
    expect(checkWith([prodAlertEv], '实例 101 的当前连接线程数告警 (id 9001, warning) 仍为 firing。')).toBe(true);
    expect(checkWith([prodAlertEv], '实例 101 的当前连接线程数告警 (id 101, warning) 仍为 firing。')).toBe(false);
    expect(checkWith([prodAlertEv], '实例 101 的当前连接线程数告警 (id 9999, warning) 仍为 firing。')).toBe(false);
    expect(checkWith([prodAlertEv], '实例 101 的活跃告警101 仍为 firing。')).toBe(false);
    expect(checkWith([prodAlertEv], 'HertzBeat告警#101 仍为 firing。')).toBe(false);
    expect(checkWith([prodAlertEv], '活跃告警 1 条，id=9001，status=firing。')).toBe(true);
    expect(checkWith([prodAlertEv], '活跃告警 1 条，id=101，status=firing。')).toBe(false);
    expect(checkWith([prodAlertEv], '实例 102 的当前连接线程数告警 (id 9001, warning) 仍为 firing。')).toBe(false);
    expect(checkWith([prodAlertEv], '实例 101 告警 (id 9001, warning, 阈值>=101)。')).toBe(false);

    const thresholdAlertEv = {
      id: 'ev-r17-alert-th',
      metadata_json: { source: 'tool:call_alert_th' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          alerts: [{
            id: 9001,
            resource: { type: 'instance', id: 101 },
            status: 'firing',
            severity: 'warning',
            summary: 'MySQL instance:101 mysql.threads.connected peaked at 16 (threshold >= 15)',
          }],
        },
      },
    };
    expect(checkWith([thresholdAlertEv], '实例 101 告警 (id 9001, warning, 阈值>=15)。')).toBe(true);
    expect(checkWith([thresholdAlertEv], '实例 101 告警 (id 15, warning, 阈值>=15)。')).toBe(false);
    expect(checkWith([thresholdAlertEv], '实例 101 告警 (id 16, warning, 阈值>=15)。')).toBe(false);
    expect(checkWith([thresholdAlertEv], '实例 101 告警 (id 9001, warning, 阈值>=16)。')).toBe(false);

    const emptyAlertEv = {
      id: 'ev-r17-alert-empty',
      metadata_json: { source: 'tool:call_alert_0' },
      raw_json: { success: true, data: { source: 'hertzbeat', alerts: [], total: 0, partial: false, truncated: false, lastSuccessAt: t30 } },
    };
    expect(checkWith([emptyAlertEv], '确认 0 条活跃告警。')).toBe(true);
    expect(checkWith([emptyAlertEv], '活跃告警0。')).toBe(true);
    expect(checkWith([emptyAlertEv], '告警 (id 0) 仍为 firing。')).toBe(false);
    expect(checkWith([emptyAlertEv], '活跃告警 #9001 仍为 firing。')).toBe(false);
  });

  it('enforces alert count/completeness, per-resource activity isolation, alert/phrasing bypasses, Stage-1 projectionSummary, and relations grounding (Round-18 P1-1..P1-5)', () => {
    const checkWith = (items: any[], stmt: string, summary = stmt) => modelAnalysis(JSON.stringify({
      analysisVersion: 1,
      summary,
      claims: [{
        statement: stmt,
        supportingToolCallIds: items.map(e => String(e.metadata_json.source).slice(5)),
        contradictingToolCallIds: [],
      }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [],
    }), items) !== null;

    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t30 = Date.parse('2026-11-29T04:30:00.000Z');
    const makeAlertEv = (callId: string, alerts: any[], opts: { total: number | null; partial?: boolean; truncated?: boolean; summary?: string }) => ({
      id: `ev-${callId}`,
      metadata_json: { source: `tool:${callId}`, summary: opts.summary ?? `返回 ${alerts.length} 条已确认的活动告警` },
      raw_json: {
        success: true,
        status: opts.partial || opts.truncated ? 'warning' : 'success',
        summary: opts.summary ?? `返回 ${alerts.length} 条已确认的活动告警`,
        data: {
          source: 'hertzbeat',
          alerts,
          total: opts.total,
          partial: opts.partial ?? false,
          truncated: opts.truncated ?? false,
          lastSuccessAt: t30,
        },
      },
    });
    const alert9001 = {
      source: 'hertzbeat', id: 9001, resource: { type: 'instance', id: 101 }, title: '当前连接线程数',
      status: 'firing', severity: 'warning', level: 'warning',
      startedAt: t22, endedAt: null, lastSeenAt: t30, created_at: '2026-11-29T04:22:00.000Z', instance_id: 101,
    };
    const alert9002 = {
      source: 'hertzbeat', id: 9002, resource: { type: 'instance', id: 102 }, title: '当前连接线程数',
      status: 'firing', severity: 'critical', level: 'critical',
      startedAt: t22 + 1000, endedAt: null, lastSeenAt: t30, created_at: '2026-11-29T04:22:01.000Z', instance_id: 102,
    };

    // P1-1: Alert counts & incomplete scopes (partial=true / truncated=true / total=null)
    const oneAlertEv = makeAlertEv('c_alert1', [alert9001], { total: 1 });
    expect(checkWith([oneAlertEv], '返回 1 条已确认的活动告警，id=9001。')).toBe(true);
    expect(checkWith([oneAlertEv], '返回 0 条已确认的活动告警。')).toBe(false);
    expect(checkWith([oneAlertEv], '已确认活动告警总数为 0，当前无活跃告警。')).toBe(false);
    expect(checkWith([oneAlertEv], '返回 101 条已确认的活动告警。')).toBe(false);

    const partialAlertEv = makeAlertEv('c_alert_partial', [], { total: null, partial: true });
    expect(checkWith([partialAlertEv], '告警查询为 partial=true，无法确认活跃告警总数。')).toBe(true);
    expect(checkWith([partialAlertEv], '活跃告警总数为 0。')).toBe(false);
    expect(checkWith([partialAlertEv], '当前确认 0 条活跃告警，total=0。')).toBe(false);

    const truncAlertEv = makeAlertEv('c_alert_trunc', [alert9002], { total: null, truncated: true });
    expect(checkWith([truncAlertEv], '活跃告警总数为 1，total=1。')).toBe(false);
    expect(checkWith([truncAlertEv], '返回 0 条已确认的活动告警。')).toBe(false);

    // P1-3: Alert ID / resource / threshold bypasses + resource.id=101 non-regression
    expect(checkWith([oneAlertEv], '告警 9001 对应资源 resource.id=101，仍为 firing。')).toBe(true);
    expect(checkWith([oneAlertEv], '实例 101 的 alert_id=101 仍为 firing。')).toBe(false);
    expect(checkWith([oneAlertEv], '当前连接线程数告警（warning，id 101）仍为 firing。')).toBe(false);
    expect(checkWith([oneAlertEv], '实例 101 的 101 号告警仍处于 firing。')).toBe(false);
    expect(checkWith([oneAlertEv], '实例 101 告警事件 #101 仍为 firing。')).toBe(false);
    expect(checkWith([oneAlertEv], '实例 101 存在活跃告警 9001、101。')).toBe(false);
    expect(checkWith([oneAlertEv], '告警 9001 阈值达到 101。')).toBe(false);

    const twoAlertEv = makeAlertEv('c_alert2', [alert9001, alert9002], { total: 2 });
    expect(checkWith([twoAlertEv], '实例 101 的告警 9001 与实例 102 的告警 9002 均处于 firing。')).toBe(true);
    expect(checkWith([twoAlertEv], '告警 9001（实例 102）与告警 9002（实例 101）均处于 firing。')).toBe(false);
    expect(checkWith([twoAlertEv], '实例 102 发生异常，告警 id=9001 处于 firing。')).toBe(false);
    expect(checkWith([twoAlertEv], '告警 id=9001（instance_id=102）处于 firing。')).toBe(false);
    expect(checkWith([twoAlertEv], '实例 #102 的告警 9001 处于 firing。')).toBe(false);

    // P1-2: Multi-instance read_mysql_activity isolation + single degraded phrasings + R17 phrasings
    const edges28 = Array.from({ length: 7 }, (_, idx) => {
      const i = idx + 1;
      return [
        { waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: 's30', blocking_trx_id: 'trx_s30' },
        ...Array.from({ length: i - 1 }, (_, j) => ({
          waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: `w${j + 1}`, blocking_trx_id: `trx_w${j + 1}`,
        })),
      ];
    }).flat();
    const mkInstAct = (callId: string, instanceId: number, data: Record<string, unknown>) => ({
      id: `ev-${callId}`,
      metadata_json: { source: `tool:${callId}` },
      raw_json: {
        success: true,
        data: {
          instanceId,
          source: 'database_direct',
          observedAt: '2026-11-29T04:30:00.000Z',
          rows: [],
          active_transactions: [],
          truncated: false,
          ...data,
        },
      },
    });
    const inst101Idle = mkInstAct('c_101', 101, {
      session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
    });
    const inst101Locked = mkInstAct('c_101_l', 101, {
      session_states: [
        { command: 'Query', activity_state: 'updating', session_count: 7, max_duration_seconds: 44 },
        { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 45 },
      ],
      lock_wait_chains: { edges: edges28, root_blockers: [{ session_id: 's30', trx_id: 'trx_s30', command: 'Sleep', blocked_session_count: 7 }], has_cycle: false, graph_complete: true, truncated: false },
    });
    const inst102Idle = mkInstAct('c_102_i', 102, {
      session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
    });
    const inst102DegSess = mkInstAct('c_102_ds', 102, {
      session_states: [],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
      degraded_sections: [{ section: 'session_states', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
    });
    const inst102DegLocks = mkInstAct('c_102_dl', 102, {
      session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }],
      lock_wait_chains: null,
      degraded_sections: [{ section: 'lock_wait_chains', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
    });
    const inst101DegTrx = mkInstAct('c_101_dt', 101, {
      session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }],
      lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
      degraded_sections: [{ section: 'active_transactions', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
    });

    expect(checkWith([inst101Idle, inst102DegSess], '实例 102 现场 Query 会话数为 0。')).toBe(false);
    expect(checkWith([inst101Idle, inst102DegSess], '实例 102 现场会话总数为 2。')).toBe(false);
    expect(checkWith([inst101Idle, inst102DegLocks], '实例 102 现场有 0 条等待边，无锁等待。')).toBe(false);
    expect(checkWith([inst101Locked, inst102Idle], '实例 101 现场没有锁等待，等待边为 0 条。')).toBe(false);
    expect(checkWith([inst101Locked, inst102Idle], '实例 102 现场快照显示8个会话：7个为Query/updating，1个为Sleep，等待边为28条。')).toBe(false);
    expect(checkWith([inst102DegSess], '现场 Sleep 0 个，Query 0 个。')).toBe(false);
    expect(checkWith([inst102DegSess], '现场无会话。')).toBe(false);
    expect(checkWith([inst102DegLocks], '现场等待边 0 条，等待事务 0 个。')).toBe(false);
    expect(checkWith([inst101DegTrx], '现场活动事务数为 0，无活动事务。')).toBe(false);
    expect(checkWith([inst101Locked], '2026-11-29T04:30:00Z的会话状态分布为Sleep 7个(最大45秒)、Query/updating 1个(最大44秒)。')).toBe(false);
    expect(checkWith([inst101Locked], 'session_states 为 Query/updating 1 个（max_duration_seconds 44）与 Sleep 7 个（max_duration_seconds 45）。')).toBe(false);
    expect(checkWith([inst101Locked], '实际处于 LOCK WAIT 的事务仅 28 个，等待边为 28 条。')).toBe(false);
    expect(checkWith([inst101Locked], '实际等待事务 28 个，等待边 7 条。')).toBe(false);
    expect(checkWith([inst101Locked], '不得将 28 条等待边等同于 28 个等待事务，实际处于 LOCK WAIT 的事务仅 7 个。')).toBe(true);

    // P1-3 confirmed false-rejection fixes (resourceId=101, epoch-ms + " ms", 1项, attribution uncertainty)
    const metricEv = {
      id: 'ev-r18-m',
      metadata_json: { source: 'tool:c_m' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: { type: 'instance', id: 101 },
          window: { from: Date.parse('2026-11-29T04:20:00.000Z'), to: Date.parse('2026-11-29T04:30:00.000Z') },
          metrics: [{
            id: 'mysql.threads.connected',
            unit: '个',
            status: 'available',
            series: [{
              dimension: 'db_orders_17',
              points: [
                { time: Date.parse('2026-11-29T04:20:00.000Z'), value: 4 },
                { time: Date.parse('2026-11-29T04:25:00.000Z'), value: 16 },
                { time: Date.parse('2026-11-29T04:28:00.000Z'), value: 4 },
              ],
              projectionSummary: {
                method: 'balanced',
                inputPoints: 120,
                validPoints: 120,
                nullPoints: 0,
                peak: { time: Date.parse('2026-11-29T04:25:00.000Z'), value: 16 },
                trough: { time: Date.parse('2026-11-29T04:20:00.000Z'), value: 4 },
                latest: { time: Date.parse('2026-11-29T04:28:00.000Z'), value: 4 },
                maxGapMs: 10_000,
                outputPoints: 60,
                truncated: true,
              },
            }],
          }],
        },
      },
    };
    expect(checkWith([metricEv], 'resourceId=101 的 mysql.threads.connected 峰值为 16。')).toBe(true);
    expect(checkWith([metricEv], `mysql.threads.connected 在 time=${Date.parse('2026-11-29T04:25:00.000Z')} ms 达到 16。`)).toBe(true);
    expect(checkWith([metricEv], '监控目录仅返回 mysql.threads.connected（unit=个）1项。')).toBe(true);
    expect(checkWith([metricEv], '不能把峰值连接归因为行锁阻塞，不足以区分连接池扩张与慢查询。')).toBe(true);

    // P1-4: Stage-1 projectionSummary metadata grounding (truthful 120/60/10000 passes; corrupted 60/8/30000 rejects)
    expect(checkWith([metricEv], 'db_orders_17 历史指标原始投影记录 inputPoints=120、validPoints=120、nullPoints=0、outputPoints=60、maxGapMs=10000。')).toBe(true);
    expect(checkWith([metricEv], 'db_orders_17 历史指标原始投影记录 inputPoints=60、validPoints=60、nullPoints=0、outputPoints=8、maxGapMs=30000。')).toBe(false);

    // P1-5: Dedicated relations grounding & cross-tool citation enforcement
    const obsOnlyEv = {
      id: 'ev-r18-obs',
      metadata_json: { source: 'tool:c_obs' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat',
          resource: { type: 'instance', id: 101 },
          status: 'available',
          metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', time: t30, rows: [{ dimension: null, value: 4 }] }],
        },
      },
    };
    const relEmptyEv = {
      id: 'ev-r18-rel0',
      metadata_json: { source: 'tool:c_rel0' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, relations: [] } },
    };
    const relNonEmptyEv = {
      id: 'ev-r18-rel1',
      metadata_json: { source: 'tool:c_rel1' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, relations: [{ type: 'hosted_on', target: { type: 'server', id: 201 } }] } },
    };
    expect(checkWith([relEmptyEv], '资源关系查询返回relations=[]，未返回关联资源关系证据。')).toBe(true);
    expect(checkWith([obsOnlyEv], '资源关系查询返回relations=[]，未返回关联资源关系证据。')).toBe(false);
    expect(checkWith([relNonEmptyEv], '资源关系查询返回relations=[]，未返回关联资源关系证据。')).toBe(false);
    expect(checkWith([relNonEmptyEv], '资源关系查询返回 1 条关联关系。')).toBe(true);
    expect(checkWith([relNonEmptyEv], '资源关系查询返回 0 条关联关系。')).toBe(false);
  });

  it('closes all Round-19 P1-1..P1-5 regressions (same-instance mixed activity, multi-resource alerts/relations, time-paired scoping, slash snapshot wording)', () => {
    const checkV1 = (items: any[], stmt: string, summary = stmt, claimsOverride?: Array<{ statement: string; supportingToolCallIds: string[] }>) =>
      modelAnalysis(JSON.stringify({
        analysisVersion: 1,
        summary,
        claims: (claimsOverride ?? [{ statement: stmt, supportingToolCallIds: items.map(e => String(e.metadata_json.source).slice(5)) }]).map(c => ({
          ...c,
          contradictingToolCallIds: [],
        })),
        hypotheses: [],
        unresolvedQuestions: [],
        recommendations: [],
      }), items) !== null;

    // R19 P1-2: Same-instance healthy (04:25) + degraded (04:30) and multi-instance unnamed collective claims
    const act101Ok = {
      id: 'ev-a1', metadata_json: { source: 'tool:c_a1' },
      raw_json: {
        success: true,
        data: {
          instanceId: 101, observedAt: '2026-11-29T04:25:00.000Z', truncated: false, degraded_sections: [],
          rows: [], session_states: [{ command: 'Sleep', session_count: 12, max_duration_seconds: 185 }],
          active_transactions: [],
          lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
        },
      },
    };
    const act101Deg = {
      id: 'ev-a2', metadata_json: { source: 'tool:c_a2' },
      raw_json: {
        success: true,
        data: {
          instanceId: 101, observedAt: '2026-11-29T04:30:00.000Z', truncated: false,
          degraded_sections: [
            { section: 'session_states', reason: 'timeout' },
            { section: 'active_transactions', reason: 'permission_denied' },
            { section: 'lock_wait_chains', reason: 'timeout' },
          ],
          rows: [], session_states: [], active_transactions: [],
          lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
        },
      },
    };
    const act102Deg = {
      id: 'ev-a3', metadata_json: { source: 'tool:c_a3' },
      raw_json: { ...act101Deg.raw_json, data: { ...act101Deg.raw_json.data, instanceId: 102 } },
    };
    expect(checkV1([act101Ok, act101Deg], '实例 101 在 04:30:00Z 复采确认无锁等待，等待边为 0 条。')).toBe(false);
    expect(checkV1([act101Ok, act101Deg], '实例 101 在 04:30:00Z 复采确认活动事务数为 0，无活动事务。')).toBe(false);
    expect(checkV1([act101Ok, act101Deg], '实例 101 在 04:30:00Z 复采确认现场无会话，会话数为 0。')).toBe(false);
    expect(checkV1([act101Ok, act101Deg], '', '实例 101 在 04:30:00Z 复采确认无锁等待，等待边为 0 条，无活动事务。', [
      { statement: '实例 101 在 04:25:00Z 采集见 Sleep 12 个。', supportingToolCallIds: ['c_a1'] },
      { statement: '实例 101 在 04:30:00Z 复采发生降级。', supportingToolCallIds: ['c_a2'] },
    ])).toBe(false);
    expect(checkV1([act101Ok, act102Deg], '两台实例均确认无锁等待，等待边为 0 条，无活动事务。')).toBe(false);
    expect(checkV1([act101Ok, act102Deg], '实例 101 在 04:25:00Z 无锁等待，等待边为 0 条。')).toBe(true);

    // R19 P1-1: Slash negative lookahead regression fix ("无会话/锁快照")
    expect(checkV1([act101Ok], '但峰值时刻(04:22–04:24)无会话/锁快照，无法区分空闲连接与行锁阻塞。')).toBe(true);

    // R19 P1-3: Multi-resource alert count isolation + bare 0-alert phrasings
    const alert101Firing = {
      id: 'ev-b1', metadata_json: { source: 'tool:c_b1' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat', total: 1, partial: false, truncated: false,
          alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', instance_id: 101 }],
        },
      },
    };
    const alertSrv201Zero = {
      id: 'ev-b2', metadata_json: { source: 'tool:c_b2' },
      raw_json: {
        success: true,
        data: { source: 'hertzbeat', resource: { type: 'server', id: 201 }, server_id: 201, total: 0, partial: false, truncated: false, alerts: [] },
      },
    };
    const alertPartial = {
      id: 'ev-b3', metadata_json: { source: 'tool:c_b3' },
      raw_json: { success: true, data: { source: 'hertzbeat', total: null, partial: true, truncated: false, alerts: [] } },
    };
    const emptyRel = {
      id: 'ev-b4', metadata_json: { source: 'tool:c_b4' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, relations: [] } },
    };
    expect(checkV1([alert101Firing, alertSrv201Zero], '实例 101 当前已确认活动告警总数为 0 条。')).toBe(false);
    expect(checkV1([alert101Firing, emptyRel], '实例 101：0 条已确认活动告警。')).toBe(false);
    expect(checkV1([alert101Firing, emptyRel], '当前 0 条活跃告警。')).toBe(false);
    expect(checkV1([alertPartial, emptyRel], '当前 0 条活跃告警。')).toBe(false);

    // R19 P1-4: Time-paired observation scoping across dimensions, metrics, and resources
    const peakEpoch = Date.parse('2026-11-29T04:25:00.000Z');
    const multiHist = {
      id: 'ev-c1', metadata_json: { source: 'tool:c_c1' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', truncated: false,
          metrics: [
            {
              id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' },
              series: [
                { dimensionValue: 'db_orders_17', points: [{ time: peakEpoch, value: 16 }] },
                { dimensionValue: 'db_svc_00', points: [{ time: peakEpoch, value: 4 }] },
              ],
            },
            {
              id: 'mysql.slow_queries', unit: '次', status: 'available', dimension: null,
              series: [{ dimensionValue: null, points: [{ time: peakEpoch, value: 2 }] }],
            },
          ],
        },
      },
    };
    const inst102Hist = {
      id: 'ev-c2', metadata_json: { source: 'tool:c_c2' },
      raw_json: {
        success: true,
        data: {
          source: 'hertzbeat', resource: { type: 'instance', id: 102 }, status: 'available', truncated: false,
          metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: null, series: [{ dimensionValue: null, points: [{ time: peakEpoch, value: 3 }] }] }],
        },
      },
    };
    expect(checkV1([multiHist], 'db_svc_00 在 04:25:00Z 为 16。')).toBe(false);
    expect(checkV1([multiHist], '实例 101 慢查询指标在 04:25:00Z 为 16。')).toBe(false);
    expect(checkV1([multiHist, inst102Hist], '实例 102 在 04:25:00Z 为 16。')).toBe(false);
    expect(checkV1([multiHist], 'db_orders_17 在 04:25:00Z 为 16。')).toBe(true);
    expect(checkV1([multiHist], 'db_svc_00 在 04:25:00Z 为 4。')).toBe(true);
    expect(checkV1([multiHist], '该维度 8 个预览点为 4(04:20:00Z)、16(04:25:00Z)。')).toBe(false);

    // R19 P1-5: Multi-resource relations isolation, empty phrasings, and targetId borrowing
    const rel101 = {
      id: 'ev-d1', metadata_json: { source: 'tool:c_d1' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, relations: [{ relationType: 'hosted_on', targetType: 'server', targetId: 201 }] } },
    };
    const rel102Empty = {
      id: 'ev-d2', metadata_json: { source: 'tool:c_d2' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 102 }, relations: [] } },
    };
    expect(checkV1([rel101, rel102Empty], '实例 101 拓扑关系列表为空（relations=[]），共 0 条关系。')).toBe(false);
    expect(checkV1([rel101], '未查到任何上下游拓扑关系。')).toBe(false);
    expect(checkV1([rel101], 'relations.length=0，无任何关联资源。')).toBe(false);
    expect(checkV1([rel101], '资源关系数为 201 条。')).toBe(false);
    expect(checkV1([rel101], '实例 101 资源关系共 1 条（server:201）。')).toBe(true);
  });
});
