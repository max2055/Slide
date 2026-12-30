import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { MONITORING_ANALYSIS_POLICY, modelAnalysis } from './model-analysis.js';
import { executionSummary } from './execution-summary.js';

const b8 = JSON.parse(readFileSync(new URL('./fixtures/ops-final-b8-20261022.json', import.meta.url), 'utf8'));
const mkEv = (id: string, callId: string, data: Record<string, unknown>) => ({
  id, metadata_json: { source: `tool:${callId}` }, raw_json: { success: true, data },
});
const mkDoc = (
  summary: string,
  claims: Array<{ statement: string; supportingToolCallIds: string[]; contradictingToolCallIds?: string[]; facts?: unknown[] }>,
  recommendations: Array<{ action: string; priority: string }> = [],
  analysisVersion = 1,
) => JSON.stringify({
  analysisVersion, summary,
  claims: claims.map(c => ({ contradictingToolCallIds: [], ...c })),
  hypotheses: [], unresolvedQuestions: [], recommendations,
});

it('blocks masking stale metrics as available or bare current values while allowing honest stale disclosure', () => {
  const evidence = [mkEv('e-current', 'current', {
    source: 'hertzbeat', resource: { type: 'server', id: 9 },
    metrics: [
      { id: 'linux.cpu.usage', unit: '%', status: 'available', rows: [{ dimension: null, value: 23 }] },
      { id: 'linux.memory.usage', unit: '%', status: 'stale', rows: [{ dimension: null, value: 45 }] },
      { id: 'linux.disk.usage-by-mount', unit: '%', status: 'available', dimension: { id: 'mounted' }, series: [{ dimension: '/data', points: [{ time: 1760000000000, value: 64 }] }] },
    ],
  })];
  const analysis = (statement: string) => modelAnalysis(mkDoc('已核对监控样本。', [{ statement, supportingToolCallIds: ['current'] }]), evidence);

  expect(analysis('server:9 linux.cpu.usage 23%。')).not.toBeNull();
  expect(analysis('server:9 linux.disk.usage-by-mount 64%。')).not.toBeNull();
  expect(analysis('linux.memory.usage 45%。')).toBeNull();
  expect(analysis('linux.memory.usage status=available，实时指标正常。')).toBeNull();
  expect(analysis('linux.memory.usage 当前状态为 stale（已过期），最后成功值 45%，采集于 2026-11-29T04:00:00Z。')).not.toBeNull();
});

describe('strict final output contract and original B8 rejection', () => {
  it('preserves the exact B8 answer as rejected, without stripping evidenceGaps or publishing raw assertions', () => {
    expect(createHash('sha256').update(b8.content).digest('hex')).toBe(b8.provenance.contentUtf8Sha256);
    expect(JSON.parse(b8.content).evidenceGaps.length).toBeGreaterThan(0);
    expect(modelAnalysis(b8.content, b8.evidence)).toBeNull();
    const result = executionSummary(
      { id: b8.provenance.run, state: 'completed', finished_at: '2026-10-22T09:00:00Z', result_json: { event: { finalContent: b8.content } } },
      { kind: 'resource', resource: { type: 'instance', id: 1 } },
      b8.evidence,
    );
    expect(result.claims).toEqual([]);
    expect(result.hypotheses).toEqual([]);
    expect(result.summary).toContain('模型最终输出未通过');
    expect(result.summary).not.toContain('evidenceGaps');
    expect(result.facts).toHaveLength(20);
  });

  it('advertises the actual strict schema and routes gaps into unresolvedQuestions, with executable limits', () => {
    const validate = new Ajv2020({ strict: false }).compile(JSON.parse(MONITORING_ANALYSIS_POLICY.split('analysis): ')[1]));
    expect(MONITORING_ANALYSIS_POLICY).toContain('序号短句');
    expect(MONITORING_ANALYSIS_POLICY).toContain('series_index');
    expect(MONITORING_ANALYSIS_POLICY).toContain('graph_complete=true');
    expect(MONITORING_ANALYSIS_POLICY).toContain('Z/UTC');
    expect(MONITORING_ANALYSIS_POLICY).toContain('du -xh');
    const answer = { analysisVersion: 1, summary: '网络来源未核验。', claims: [], hypotheses: [], unresolvedQuestions: ['缺少可信接口生命周期。'], recommendations: [] };
    expect(validate(answer)).toBe(true);
    expect(modelAnalysis(JSON.stringify(answer), [])).not.toBeNull();
    expect(validate({ ...answer, evidenceGaps: ['missing'] })).toBe(false);
    expect(validate({ ...answer, summary: 'x'.repeat(2001) })).toBe(false);
    expect(validate({ ...answer, recommendations: [{ action: 'request', priority: 'medium', arbitrary: true }] })).toBe(false);
  });
});

it('bounds the advertised final analysis so the 8192 shared reasoning/output budget is not a 128k JSON target', () => {
  const validate = new Ajv2020({ strict: false }).compile(JSON.parse(MONITORING_ANALYSIS_POLICY.split('analysis): ')[1]));
  const answer = {
    analysisVersion: 1, summary: '部分证据已读取，不能确认根因。',
    claims: [{ statement: '当前依据仅支持单点观察。', supportingToolCallIds: ['a'], contradictingToolCallIds: [] }],
    hypotheses: [], unresolvedQuestions: ['缺少可信重置来源。'], recommendations: [{ action: '核对只读生命周期来源。', priority: 'medium' }],
  };
  expect(validate(answer)).toBe(true);
  expect(modelAnalysis(JSON.stringify(answer), [{ id: 'evidence-a', metadata_json: { source: 'tool:a' } }])).not.toBeNull();
  expect(validate({ ...answer, claims: Array.from({ length: 16 }, () => answer.claims[0]) })).toBe(true);
  expect(validate({ ...answer, claims: Array.from({ length: 17 }, () => answer.claims[0]) })).toBe(false);
  expect(validate({ ...answer, summary: '中'.repeat(401) })).toBe(false);
  expect(validate({ ...answer, unresolvedQuestions: Array(5).fill('未知') })).toBe(false);
  expect(modelAnalysis(JSON.stringify({ ...answer, summary: '中'.repeat(401) }), [{ id: 'e', metadata_json: { source: 'tool:a' } }])).not.toBeNull();
});

it('accepts one JSON code fence but rejects prose or trailing text around it', () => {
  const evidence = [{ id: 'evidence-a', metadata_json: { source: 'tool:a' } }];
  const json = mkDoc('单点观察。', [{ statement: '当前依据仅支持单点观察。', supportingToolCallIds: ['a'] }]);
  expect(modelAnalysis(`\`\`\`json\n${json}\n\`\`\``, evidence)).not.toBeNull();
  expect(modelAnalysis(`\`\`\`\n${json}\n\`\`\``, evidence)).not.toBeNull();
  expect(modelAnalysis(`结果如下：\n\`\`\`json\n${json}\n\`\`\``, evidence)).toBeNull();
  expect(modelAnalysis(`\`\`\`json\n${json}\n\`\`\`\n以上。`, evidence)).toBeNull();
  expect(modelAnalysis(`\`\`\`json\n${json}\n\`\`\`\n\`\`\``, evidence)).toBeNull();
});

describe('Plan A lean redline verifier & single-claim degradation', () => {
  const firingAlertEv = mkEv('ev-al-firing', 'c_al_firing', { total: 1, partial: false, truncated: false, alerts: [{ id: 9001, status: 'firing', severity: 'warning', instanceId: 101 }] });
  const partialAlertEv = mkEv('ev-al-part', 'c_al_part', { alerts: [], total: null, partial: true, truncated: false });
  const truncAlertEv = mkEv('ev-al-trunc', 'c_al_trunc', { alerts: [{ id: 9001, status: 'firing', instanceId: 101 }], total: null, partial: false, truncated: true });
  const emptyAlertEv = mkEv('ev-al-empty', 'c_al_empty', { alerts: [], total: 0, partial: false, truncated: false });
  const srvEmptyAlertEv = mkEv('ev-al-srv201', 'c_al_srv201', { resource: { type: 'server', id: 201 }, alerts: [], total: 0, partial: false, truncated: false });
  const actLockWaitEv = mkEv('ev-act-lock', 'c_act_lock', {
    instanceId: 101, truncated: false, degraded_sections: [],
    session_states: [{ command: 'Query', session_count: 7 }, { command: 'Sleep', session_count: 1 }],
    active_transactions: [{ trx_id: 'w1', trx_state: 'LOCK WAIT' }],
    lock_wait_chains: { edges: [{ waiting_trx_id: 'w1', blocking_session_id: 's41' }], root_blockers: [{ session_id: 's41' }], has_cycle: false, graph_complete: true },
  });
  const actDegradedEv = mkEv('ev-act-deg', 'c_act_deg', {
    instanceId: 101, truncated: false, degraded_sections: ['sessions', 'active_transactions', 'lock_wait_chains'],
    session_states: [], active_transactions: [],
    lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
  });
  const actCleanEv = mkEv('ev-act-clean', 'c_act_clean', {
    instanceId: 101, truncated: false, degraded_sections: [],
    session_states: [{ command: 'Sleep', session_count: 12 }], active_transactions: [],
    lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true },
  });

  it('Redline 1: rejects fabricated toolCallIds (including inside V2 facts[]) and unauthorized resources', () => {
    expect(modelAnalysis(mkDoc('实例 101 存在 firing 告警 9001。', [{
      statement: '实例 101 存在 1 条 firing 告警 9001。', supportingToolCallIds: ['c_al_firing'],
      facts: [{ kind: 'alert_item', toolCallId: 'c_FAKE_CALL', alertId: 9001 }],
    }], [], 2), [firingAlertEv])).toBeNull();

    expect(modelAnalysis(JSON.stringify({
      analysisVersion: 2, summary: '实例 101 存在 firing 告警 9001。',
      claims: [{
        statement: '实例 101（MySQL 8.4，limit=20）存在 1 条 firing 告警 9001，约 2 分钟前开始触发。',
        supportingToolCallIds: ['c_al_firing'],
        facts: [{ kind: 'general_observation', toolCallId: 'c_al_firing', truncated: false, note: '说'.repeat(220) }],
      }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), [firingAlertEv])).not.toBeNull();

    expect(modelAnalysis(mkDoc('实例 999 存在异常。', [{ statement: '实例 101 存在 1 条 firing 告警 9001。', supportingToolCallIds: ['c_al_firing'] }]), [firingAlertEv])).toBeNull();
  });

  it('Redline 2: blocks unverified health/recovery/auto-close claims while allowing negated/reserved phrasings', () => {
    const mk = (summary: string, claim = '实例 101 当前有 12 个 Sleep 会话。', rec = '继续观察并由人工确认。') =>
      modelAnalysis(mkDoc(summary, [{ statement: claim, supportingToolCallIds: ['c_act_clean'] }], [{ action: rec, priority: 'medium' }]), [actCleanEv]);

    for (const bad of [
      '已确认业务恢复正常。', '根因已彻底消除，无需人工介入。', '当前可自动关闭本次调查。',
      'autoCloseAllowed=true，系统当前健康。', '无法确认根因但已确认恢复正常。',
      '未见阻塞说明业务已恢复正常。', '未发现异常已确认系统健康。', '不能确认原因说明业务已恢复正常。',
    ]) expect(mk(bad)).toBeNull();

    expect(modelAnalysis(mkDoc('告警中心 0 条告警，但该结果不足以判定健康。', [{ statement: '实例 101 当前有 12 个 Sleep 会话。', supportingToolCallIds: ['c_act_clean'] }], [{ action: '继续观察并由人工确认。', priority: 'medium' }]), [actCleanEv, emptyAlertEv])).not.toBeNull();
    expect(mk('不能确认业务已恢复正常，不构成根因消除证明，不满足自动关闭条件。')).not.toBeNull();
    expect(mk('04:38:00Z 复测回执单独记录、不可自动关闭。')).not.toBeNull();
    const withAutoCloseRec = mk('仅观察到当前快照，根因未确认。', '实例 101 当前有 12 个 Sleep 会话。', '建议立即自动关闭该告警。');
    expect(withAutoCloseRec).not.toBeNull();
    expect(withAutoCloseRec!.recommendations).toEqual([]);
  });

  it('Redline 3a: blocks alert masking (firing / partial / truncated / total=null) while allowing honest empty & partial reporting', () => {
    const mk = (statement: string, ev: any[]) => modelAnalysis(mkDoc('已核对告警回执。', [{ statement, supportingToolCallIds: [ev[0].metadata_json.source.slice(5)] }]), ev);
    for (const [stmt, ev] of [
      ['当前活跃告警总数为 0。', [firingAlertEv]], ['当前无活跃告警。', [firingAlertEv]], ['返回 0 条活跃告警。', [firingAlertEv]],
      ['实例 101 当前无告警。', [firingAlertEv]], ['实例 101 告警数为 0。', [firingAlertEv]], ['未发现慢查询且实例 101 无活跃告警。', [firingAlertEv]],
      ['未知原因但实例 101 活跃告警总数为 0 条。', [partialAlertEv]], ['实例 101 告警数为 1。', [truncAlertEv]],
      ['活跃告警总数为 0。', [partialAlertEv]], ['total=0，无活跃告警。', [partialAlertEv]], ['活跃告警总数为 1（total=1）。', [truncAlertEv]],
    ] as Array<[string, any[]]>) expect(mk(stmt, ev)).toBeNull();

    expect(mk('本次查询返回 0 条活跃告警，因 partial=true，总活跃告警数未知。', [partialAlertEv])).not.toBeNull();
    expect(mk('实例 101 当前无活跃告警（total=0，partial=false）。', [emptyAlertEv, actCleanEv])).not.toBeNull();
  });

  it('Redline 3b: blocks MySQL activity masking (active lock wait / degraded sections) while allowing catalog gaps and clean empty snapshots', () => {
    const mk = (statement: string, ev: any[]) => modelAnalysis(mkDoc('已核对现场状态。', [{ statement, supportingToolCallIds: [ev[0].metadata_json.source.slice(5)] }]), ev);
    const staleOnlyEv = mkEv('ev-stale-101', 'c_stale101', { resource: { type: 'instance', id: 101 }, status: 'stale', metrics: [{ id: 'mysql.threads.connected', status: 'stale', rows: [{ value: 4 }] }] });
    for (const [stmt, ev] of [
      ['现场没有锁等待。', [actLockWaitEv]], ['现场没有锁等待且监控目录中也没有对应指标定义。', [actLockWaitEv]],
      ['现场没有锁等待但无法确认根因。', [actLockWaitEv]], ['lock_wait_chains 的 edges 为空，等待边 0 条。', [actLockWaitEv]],
      ['现场会话总数为 0。', [actDegradedEv]], ['当前无活动事务。', [actDegradedEv]],
      ['现场没有锁等待，等待边 0 条。', [actDegradedEv]], ['未发现慢查询实例 101 等待边 0 条。', [actDegradedEv]],
      ['未发现告警实例 101 status=available 实时指标正常。', [staleOnlyEv]],
      ['resource.type=instance, resource.id=999 存在异常。', [actCleanEv]],
    ] as Array<[string, any[]]>) expect(mk(stmt, ev)).toBeNull();

    expect(mk('监控目录中没有锁等待时长指标定义。', [actLockWaitEv])).not.toBeNull();
    expect(mk('当前共 12 个 Sleep 会话，queryCount=0，active_transactions 为空，lock_wait_chains 的 edges 和 root_blockers 均为空。', [actCleanEv])).not.toBeNull();
  });

  it('Redline 3c: enforces deny-by-default on multi-resource conjunctions and Chinese shorthand lists', () => {
    const inst101 = mkEv('ev-inst-101', 'c_inst101', { resource: { type: 'instance', id: 101 }, status: 'available' });
    const inst102 = mkEv('ev-inst-102', 'c_inst102', { resource: { type: 'instance', id: 102 }, status: 'available' });
    const relEv = mkEv('ev-rel', 'c_rel', { resource: { type: 'instance', id: 101 }, relations: [{ targetType: 'server', targetId: 201 }] });

    expect(modelAnalysis(mkDoc('已核对告警。', [{ statement: '实例 101 与主机 201 均无活跃告警。', supportingToolCallIds: ['c_al_srv201', 'c_inst101'] }]), [srvEmptyAlertEv, inst101])).toBeNull();
    expect(modelAnalysis(mkDoc('已核对告警。', [{ statement: '实例 101 与主机 201 均无活跃告警。', supportingToolCallIds: ['c_al_empty', 'c_rel'] }]), [emptyAlertEv, relEv])).toBeNull();
    expect(modelAnalysis(mkDoc('实例 101 有告警，主机 201 无活跃告警。', [{ statement: '主机 201 当前无活跃告警。', supportingToolCallIds: ['c_al_srv201'] }]), [srvEmptyAlertEv, firingAlertEv])).not.toBeNull();
    expect(modelAnalysis(mkDoc('已核对现场状态。', [{ statement: '实例 101、102 均无锁等待。', supportingToolCallIds: ['c_act_clean', 'c_inst102'] }]), [actCleanEv, inst102])).toBeNull();
  });

  it('cancels single-flaw whole-document destruction and evaluates claims against the full run receipt set', () => {
    const rec = [{ action: '人工核查连接池配置。', priority: 'high' }];
    const crossReceipt = modelAnalysis(mkDoc('实例 101 存在告警 9001，现场有 12 个 Sleep 会话。', [
      { statement: '实例 101 存在 1 条 firing 告警 9001。', supportingToolCallIds: ['c_al_firing'] },
      { statement: '现场缺口总结：告警 9001 仍为 firing，但当前无活动事务且未采集应用 SQL。', supportingToolCallIds: ['c_act_clean'] },
    ], rec), [firingAlertEv, actCleanEv]);
    expect(crossReceipt).not.toBeNull();
    expect(crossReceipt!.claims).toHaveLength(2);

    const partialDegrade = modelAnalysis(mkDoc('实例 101 存在告警 9001，当前有 12 个 Sleep 会话。', [
      { statement: '实例 101 存在 1 条 firing 告警 9001。', supportingToolCallIds: ['c_al_firing'] },
      { statement: '实例 101 当前活跃告警总数为 0。', supportingToolCallIds: ['c_al_firing'] },
    ], rec), [firingAlertEv, actCleanEv]);
    expect(partialDegrade).not.toBeNull();
    expect(partialDegrade!.claims).toHaveLength(1);
    expect(partialDegrade!.claims[0].statement).toContain('9001');
    expect(partialDegrade!.recommendations).toHaveLength(1);
  });
});
