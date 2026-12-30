import { describe, expect, it } from 'vitest';
import { investigationStop, executionSummary, formatQueryMetricsSummary, toolReceiptSummary } from './execution-summary.js';
import { modelAnalysis } from './model-analysis.js';
import { validateMachineResult } from './result-schema.js';

const subject = { kind: 'resource', resource: { type: 'instance', id: 1 } };
const run = {
  id: 'run', state: 'partial', finished_at: '2026-10-21T02:00:30.000Z',
  result_json: {
    resolution: { kind: 'partial', reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' },
    investigationExecution: { usageUnknown: false, provenance: { modelVersion: 'deepseek-flash', promptVersion: 'ops@1:sha256:abc' }, terminal: { stopReason: 'tool_error', reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT', source: 'tool_receipt' } },
  },
};
const analysis = {
  analysisVersion: 1, summary: '当前连接有观测，网络证据不足。',
  claims: [{ statement: '当前观测不足以确定根因。', supportingToolCallIds: ['read-1'], contradictingToolCallIds: [] }],
  hypotheses: [{ statement: '采集生命周期缺口可能导致网络指标不可用，尚待验证。', supportingToolCallIds: ['read-1'], contradictingToolCallIds: [] }],
  unresolvedQuestions: ['核对采集生命周期来源。'], recommendations: [{ action: '补齐只读生命周期来源后复核。', priority: 'medium' }],
};
const analysisEvidence = [{ id: 'e1', metadata_json: { source: 'tool:read-1', summary: '工具返回含 unknown。' } }];
const completedAnalysis = (value: unknown) => ({ ...run, state: 'completed', result_json: { ...run.result_json, event: { finalContent: JSON.stringify(value) } } });
const clarification = { analysisVersion: 1, summary: '现有证据不足，无法判断资源健康、根因或恢复。', claims: [], hypotheses: [], recommendations: [], unresolvedQuestions: ['请补充调查对象和告警发生时间。', '尚缺监控指标。'] };

describe('durable investigation execution summary', () => {
  it('binds evidence-backed analysis, rejects unbound/invalid/zero-evidence claims (#1122), and allows clarification-only replies', () => {
    const ok = executionSummary(completedAnalysis(analysis), subject as any, analysisEvidence);
    expect([ok.summary.includes(analysis.summary), ok.rootCauseVerification.status, ok.problemStatus, validateMachineResult(ok, new Set(['e1'])).ok]).toEqual([true, 'unverified', 'unconfirmed', true]);
    expect(ok.claims).toEqual([{ statement: analysis.claims[0].statement, kind: 'inference', supportingEvidenceIds: ['e1'], contradictingEvidenceIds: [] }]);
    expect(ok.hypotheses).toEqual([{ statement: analysis.hypotheses[0].statement, status: 'unknown', supportingEvidenceIds: ['e1'], contradictingEvidenceIds: [] }]);

    for (const mode of ['unbound', 'expired', 'partial', 'extra-authority'] as const) {
      const comp = completedAnalysis(mode === 'extra-authority' ? { ...analysis, rootCauseVerification: { status: 'human_confirmed' } } : analysis);
      const val = executionSummary(mode === 'partial' ? { ...comp, state: 'partial' } : comp, subject as any, mode === 'unbound' ? [] : mode === 'expired' ? [{ ...analysisEvidence[0], expired_at: new Date() }] : analysisEvidence);
      expect([val.claims, val.hypotheses], mode).toEqual([[], []]);
    }
    for (const mode of ['extra-field', 'truncated', 'wrong-type', 'long', 'empty-basis', 'unbound'] as const) {
      const v: any = structuredClone(analysis);
      if (mode === 'extra-field') v.evidenceGaps = ['网络证据缺失'];
      if (mode === 'wrong-type') v.claims = 'invalid';
      if (mode === 'long') v.summary = 'x'.repeat(2001);
      if (mode === 'empty-basis') v.claims[0].supportingToolCallIds = [];
      if (mode === 'unbound') v.claims[0].supportingToolCallIds = ['another-run'];
      const term = completedAnalysis(v); if (mode === 'truncated') term.result_json.event.finalContent = '{"analysisVersion":1';
      const pub = executionSummary(term, subject as any, analysisEvidence);
      expect([pub.claims, pub.hypotheses, pub.summary.includes('模型最终输出未通过'), pub.summary.includes('evidenceGaps'), pub.unresolvedQuestions, pub.facts.length, Boolean(pub.execution?.rejectionReason)], mode)
        .toEqual([[], [], true, false, [], 1, true]);
      expect(term.result_json.event.finalContent).toBe(mode === 'truncated' ? '{"analysisVersion":1' : JSON.stringify(v));
    }

    // Cross-run priorEvidence allows V2 summaries to cite V1 tool calls (including 0-new-tool V2 summaries)
    const priorEv = [{ id: 'e-prior-1', metadata_json: { source: 'tool:prior-ssh', summary: 'Linux 现场快照：/ 81%，inode 6%' } }];
    const crossRunAnalysis = {
      analysisVersion: 1,
      summary: '根分区持续 81%，inode 6%，根因待确认。',
      claims: [
        { statement: 'V1 SSH 快照确认根分区 81%、inode 6%。', supportingToolCallIds: ['prior-ssh'], contradictingToolCallIds: [] },
        { statement: 'V2 实时检查与历史一致。', supportingToolCallIds: ['read-1'], contradictingToolCallIds: [] },
      ],
      hypotheses: [], unresolvedQuestions: ['根分区目录占用待排查。'], recommendations: [{ action: '排查根分区大目录。', priority: 'medium' }],
    };
    const completedReady = (value: unknown) => ({ ...run, state: 'completed', result_json: { ...run.result_json, resolution: { kind: 'response_ready', reasonCode: 'RUNTIME_RESPONSE_READY' }, event: { finalContent: JSON.stringify(value) } } });
    const crossRunOk = executionSummary(completedReady(crossRunAnalysis), subject as any, analysisEvidence, priorEv);
    expect(crossRunOk.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(crossRunOk.facts).toHaveLength(1);
    expect(crossRunOk.claims.map(c => c.supportingEvidenceIds)).toEqual([['e-prior-1'], ['e1']]);

    const pureSummaryOfPrior = executionSummary(
      completedReady({ ...crossRunAnalysis, claims: [crossRunAnalysis.claims[0]] }),
      subject as any, [], priorEv,
    );
    expect(pureSummaryOfPrior.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(pureSummaryOfPrior.facts).toEqual([]);
    expect(pureSummaryOfPrior.claims[0].supportingEvidenceIds).toEqual(['e-prior-1']);

    // Zero new evidence + zero cited prior evidence: clarification stays INVESTIGATION_CLARIFICATION_ONLY (#1122),
    // and uncited non-clarification replies are still rejected even when prior evidence exists.
    const clarificationWithPrior = executionSummary(completedReady(clarification), subject as any, [], priorEv);
    expect(clarificationWithPrior).toMatchObject({
      summary: clarification.summary, facts: [], claims: [], hypotheses: [], recommendations: [],
      execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' },
    });
    const uncitedNonClarificationWithPrior = executionSummary(
      completedReady({ ...clarification, summary: '服务工作如常。', unresolvedQuestions: [] }),
      subject as any, [], priorEv,
    );
    expect(uncitedNonClarificationWithPrior.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(uncitedNonClarificationWithPrior.execution?.rejectionReason).toBe('ZERO_EVIDENCE_NOT_CLARIFICATION');

    const expiredPrior = executionSummary(
      completedReady({ ...crossRunAnalysis, claims: [crossRunAnalysis.claims[0]] }),
      subject as any, [], [{ ...priorEv[0], expired_at: new Date() }],
    );
    expect(expiredPrior.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(expiredPrior.execution?.rejectionReason).toBe('UNKNOWN_TOOL_CALL_ID');

    // §2.2 Review Defect #3: ambiguous prior tool_call_id collisions fail closed; current-run supersedes deterministically
    const ambigPrior = [
      { id: 'e-p1', metadata_json: { source: 'tool:call_0', summary: 'V1 alert' }, raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, total: 1, partial: false, truncated: false, alerts: [{ id: 1, status: 'firing', instanceId: 101 }] } } },
      { id: 'e-p2', metadata_json: { source: 'tool:call_0', summary: 'V1b alert' }, raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, total: 1, partial: false, truncated: false, alerts: [{ id: 2, status: 'firing', instanceId: 101 }] } } },
    ];
    const ambigRes = executionSummary(completedReady({
      analysisVersion: 1, summary: '存在 firing 告警，待人工核查。',
      claims: [{ statement: '引用冲突 call_0。', supportingToolCallIds: ['call_0'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, [], ambigPrior);
    expect(ambigRes.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(ambigRes.execution?.rejectionReason).toBe('UNKNOWN_TOOL_CALL_ID');

    // §2.2 Review Defect #4: fresh post-remediation V2 receipt supersedes prior V1 fault in summary/current claims,
    // while citing V1's firing receipt to claim 0 alerts is still rejected.
    const priorFiring = [{
      id: 'e-v1-firing', metadata_json: { source: 'tool:tc-v1-alerts', summary: '1 firing alert' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, total: 1, partial: false, truncated: false, alerts: [{ id: 9001, status: 'firing', instanceId: 101 }] } },
    }];
    const currentClean = [{
      id: 'e-v2-clean', metadata_json: { source: 'tool:tc-v2-alerts', summary: '0 active alerts' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, total: 0, partial: false, truncated: false, alerts: [] } },
    }];
    const postRemediationOk = executionSummary(completedReady({
      analysisVersion: 1, summary: '实例 101 当前活跃告警为 0 条；根因与业务恢复仍待人工核实。',
      claims: [
        { statement: 'V1 期间存在 firing 告警 9001。', supportingToolCallIds: ['tc-v1-alerts'], contradictingToolCallIds: [] },
        { statement: 'V2 复查显示实例 101 当前活跃告警为 0 条。', supportingToolCallIds: ['tc-v2-alerts'], contradictingToolCallIds: [] },
      ],
      hypotheses: [], unresolvedQuestions: [], recommendations: [{ action: '人工核验恢复后关闭。', priority: 'medium' }],
    }), subject as any, currentClean, priorFiring);
    expect(postRemediationOk.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(postRemediationOk.claims).toHaveLength(2);

    const maskedPriorFiring = executionSummary(completedReady({
      analysisVersion: 1, summary: '实例 101 存在历史记录待核实。',
      claims: [{ statement: 'V1 快照显示实例 101 活跃告警为 0 条。', supportingToolCallIds: ['tc-v1-alerts'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, currentClean, priorFiring);
    expect(maskedPriorFiring.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(maskedPriorFiring.execution?.rejectionReason).toBe('ALL_CLAIMS_REJECTED');

    // §2.2 Review Non-blocking #4: authority violation takes precedence over repairable UNKNOWN_TOOL_CALL_ID
    const authAndBadRef = executionSummary(completedReady({
      analysisVersion: 1, summary: '已确认业务恢复正常，可自动关闭。',
      claims: [{ statement: '待核实。', supportingToolCallIds: ['missing-id'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, currentClean);
    expect(authAndBadRef.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(authAndBadRef.execution?.rejectionReason).toBe('SUMMARY_REDLINE_AUTHORITY');

    const clr = executionSummary(completedAnalysis(clarification), subject as any, []);
    expect(clr).toMatchObject({ summary: clarification.summary, unresolvedQuestions: clarification.unresolvedQuestions, facts: [], claims: [], hypotheses: [], recommendations: [], rootCauseVerification: { status: 'unverified' }, problemStatus: 'unconfirmed', execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' } });
    expect(validateMachineResult(clr, new Set()).ok).toBe(true);
    expect(executionSummary(completedAnalysis({ ...clarification, summary: '当前证据不足，无法判断资源状态与恢复情况。', unresolvedQuestions: ['请提供告警发生时间及相关服务器名称。'] }), subject as any, [])).toMatchObject({ claims: [], hypotheses: [], recommendations: [], execution: { reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' } });

    const cand = { ...clarification, summary: '服务工作如常。' };
    expect(modelAnalysis(JSON.stringify(cand), [])?.summary).toBe(cand.summary);
    const expRes = executionSummary(completedAnalysis(cand), subject as any, [{ ...analysisEvidence[0], expires_at: '2026-01-01T00:00:00.000Z' }]);
    expect([expRes.facts, expRes.execution?.reasonCode, expRes.summary.includes(cand.summary)]).toEqual([[], 'INVESTIGATION_ANALYSIS_REJECTED', false]);

    for (const patch of [
      { summary: '当前证据不足，无法判断资源状态与恢复情况，但 CPU 为 82%。' },
      { unresolvedQuestions: ['请提供告警发生时间及相关服务器名称，相关服务器均已恢复。'] },
      { summary: '服务工作如常。' }, { summary: '问题源于连接池耗尽。' },
      { unresolvedQuestions: ['CPU 使用率是否高于 80%？'] }, { unresolvedQuestions: ['请补充调查对象，数据库服务已恢复。'] },
      { unresolvedQuestions: ['请重启数据库服务。'] }, { recommendations: [{ action: '扩充连接池后继续。', priority: 'medium' }] },
      { hypotheses: [{ statement: '线路抖动', supportingToolCallIds: [], contradictingToolCallIds: [] }] },
    ]) {
      const r = executionSummary(completedAnalysis({ ...clarification, ...patch }), subject as any, []);
      expect([r.summary.includes('模型最终输出未通过'), r.execution?.reasonCode, r.facts, r.claims, r.hypotheses, r.problemStatus]).toEqual([true, 'INVESTIGATION_ANALYSIS_REJECTED', [], [], [], 'unconfirmed']);
      expect(r.unresolvedQuestions).not.toEqual(clarification.unresolvedQuestions);
    }
  });

  it('retains exact stop reasons, binds checks honestly, and derives distinct sanitized query_metrics summaries (#1259)', () => {
    expect(investigationStop({ stopReason: 'tool_error', error: 'Error: Error: INVESTIGATION_TOOL_WINDOW_LIMIT' })).toEqual({ stopReason: 'tool_error', reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT', source: 'tool_receipt' });
    for (const rc of ['MAX_TOOL_CALLS', 'RUN_DEADLINE', 'RECOVERY_LIMIT', 'CANCELLED_BY_ACTOR', 'INVESTIGATION_PROVIDER_UNKNOWN']) expect(investigationStop({ stopReason: 'error', resolution: { reasonCode: rc } })).toMatchObject({ reasonCode: rc, source: 'runtime' });
    expect(investigationStop({ stopReason: 'completed' })).toMatchObject({ reasonCode: 'RUNTIME_RESPONSE_READY' });
    expect(investigationStop({ stopReason: 'completed', completedToolResults: [{ content: 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT' }] })).toMatchObject({ reasonCode: 'RUNTIME_RESPONSE_READY' });
    expect(investigationStop({ terminal_resolution: { kind: 'partial' }, completedToolResults: [{ content: 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT' }] })).toMatchObject({ reasonCode: 'INVESTIGATION_RUNTIME_PARTIAL' });
    expect(investigationStop({ stopReason: 'error', error: 'pass' + 'word=do-not-copy' })).toMatchObject({ reasonCode: 'INVESTIGATION_RUNTIME_ERROR' });

    const sums = [toolReceiptSummary('get_instance_summary', 'Error: repeated identical tool call blocked'), toolReceiptSummary('get_instance_summary', 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT'), toolReceiptSummary('get_instance_summary', { success: true, summary: '后续检查成功' })];
    expect([sums[0].includes('失败'), sums.join().includes('执行已停止')]).toEqual([true, false]);
    const rStep = executionSummary({ ...run, result_json: { resolution: { reasonCode: 'MAX_MODEL_STEPS' } } }, subject as any, sums.map((s, i) => ({ id: `e${i}`, metadata_json: { summary: s } })));
    expect([rStep.summary.includes('运行限制'), rStep.facts[2].statement.includes('后续检查成功'), rStep.execution?.reasonCode]).toEqual([true, true, 'MAX_MODEL_STEPS']);

    const bound = executionSummary(run, subject as any, [{ id: 'e1', metadata_json: { summary: '正式观测检查：返回为空。' }, raw_json: { success: true, data: { observations: [] } } }]);
    expect([bound.summary.includes('时间范围'), bound.summary.includes('1'), bound.facts, bound.recommendations.length > 0, bound.rootCauseVerification.status, bound.problemStatus, validateMachineResult(bound, new Set(['e1'])).ok]).toEqual([true, true, [{ statement: '正式观测检查：返回为空。', evidenceIds: ['e1'] }], true, 'unverified', 'unconfirmed', true]);
    expect(bound.provenance).toMatchObject({ modelVersion: 'deepseek-flash', promptVersion: 'ops@1:sha256:abc' });

    const empty = executionSummary(run, subject as any, []);
    const exp = executionSummary(run, subject as any, [{ id: 'old', expired_at: new Date(), metadata_json: { summary: 'expired' } }]);
    const comp = executionSummary({ ...run, state: 'completed', result_json: { event: { finalContent: '已检查，仍需验证。' } } }, subject as any, []);
    expect([empty.facts, empty.unresolvedQuestions, exp.facts, comp.summary.includes('模型最终输出未通过'), comp.execution?.rejectionReason, comp.provenance.modelVersion, comp.problemStatus]).toEqual([[], [], [], true, 'INVALID_JSON', 'unavailable', 'unconfirmed']);

    // #1259 distinct query_metrics summaries + PR 2 value-rich highlights & Linux/alerts receipts
    const pA = { source: 'hertzbeat', status: 'partial', truncated: false, metrics: [{ id: 'mysql.threads.running', status: 'available', series: [{ dimension: null, points: [{ time: 1, value: 12 }] }] }, { id: 'mysql.connections.active', status: 'available', series: [{ dimension: null, points: [{ time: 1, value: 64 }] }] }, { id: 'mysql.innodb.lock_waits', status: 'empty', series: [] }] };
    const pB = { source: 'hertzbeat', status: 'partial', truncated: false, metrics: [{ id: 'mysql.qps', status: 'available', series: [{ dimension: null, points: [{ time: 1, value: 210 }] }] }, { id: 'mysql.replication.lag', status: 'unsupported', reason: 'HERTZBEAT_METRIC_UNAVAILABLE' }] };
    const sA = toolReceiptSummary('query_metrics', { success: true, status: 'warning', summary: formatQueryMetricsSummary(pA), data: pA });
    const sB = toolReceiptSummary('query_metrics', { success: true, status: 'warning', summary: formatQueryMetricsSummary(pB), data: pB });
    expect(sA).toBe('监控指标（mysql.threads.running、mysql.connections.active、mysql.innodb.lock_waits）：2 项有样本（mysql.threads.running、mysql.connections.active），1 项缺失（mysql.innodb.lock_waits） · mysql.threads.running 12、mysql.connections.active 64');
    expect(sB).toBe('监控指标（mysql.qps、mysql.replication.lag）：1 项有样本（mysql.qps），1 项缺失/覆盖不完整（mysql.replication.lag） · 210');
    expect([sA !== sB, sA.includes('指标检查已返回（存在证据缺口）')]).toEqual([true, false]);
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'warning', summary: '监控样本缺失、过期或覆盖不完整', data: pA })).toEqual(sA);
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'warning', data: pB })).toEqual(sB);
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'warning', data: { status: 'empty', truncated: false, metrics: [{ id: 'mysql.slow_queries', status: 'empty', rows: [] }] } })).toBe('查询指标（mysql.slow_queries）均无样本（0 项有样本，1 项缺失）');
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'warning', data: { status: 'stale', truncated: false, metrics: [{ id: 'linux.cpu.usage', unit: '%', status: 'stale', rows: [{ dimension: null, value: 40 }] }] } })).toBe('查询指标（linux.cpu.usage）样本已过期（0 项新鲜样本，1 项已过期） · 末次 40%');
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'success', data: { status: 'available', truncated: false, metrics: [{ id: 'linux.cpu.usage', unit: '%', status: 'available', rows: [{ dimension: null, value: 25 }] }, { id: 'linux.memory.usage', unit: '%', status: 'available', rows: [{ dimension: null, value: 55 }] }] } })).toBe('监控指标（linux.cpu.usage、linux.memory.usage）：2 项有样本 · linux.cpu.usage 25%、linux.memory.usage 55%');
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'success', data: { status: 'available', truncated: false, metrics: [{ id: 'linux.disk.usage-by-mount', unit: '%', status: 'available', rows: [{ dimension: '/run', value: 2 }, { dimension: '/', value: 81 }, { dimension: '/tpdata', value: 69 }] }] } })).toBe('监控指标（linux.disk.usage-by-mount）：1 项有样本 · / 81%、/tpdata 69%');
    expect(toolReceiptSummary('query_metrics', { success: true, status: 'warning', data: { status: 'partial', truncated: false, metrics: [{ id: 'linux.disk.usage-by-mount', unit: '%', status: 'partial', series: [{ dimension: '/', points: [{ time: 1, value: 80 }, { time: 2, value: 81 }] }] }] } })).toBe('监控指标（linux.disk.usage-by-mount）：1 项有样本（覆盖不完整） · / 80%–81%');
    expect(toolReceiptSummary('read_linux_diagnostics', {
      success: true,
      data: {
        filesystems: [
          { mount: '/dev', device: 'devtmpfs', usage_percent: 0, available_bytes: 1024 ** 3, inode_usage_percent: 1 },
          { mount: '/', device: '/dev/mapper/rootvg-root', usage_percent: 81, available_bytes: 16034971648, inode_usage_percent: 6 },
          { mount: '/tpdata', device: '/dev/sdb1', usage_percent: 69, available_bytes: 50 * 1024 ** 3, inode_usage_percent: 3 },
        ],
        overview: { load_1m: 8.18 },
        top_processes: [{ pid: 5491, comm: 'observer', cpu_percent: 79.2, mem_percent: 17.9 }],
        disk_hotspots: {
          threshold_percent: 70,
          mounts: [{ mount: '/', top_directories: [{ path: '/var/log', size_bytes: Math.round(41.2 * 1024 ** 3) }] }],
          deleted_open_files: [{ pid: 5491, comm: 'observer', deleted_bytes: Math.round(12.4 * 1024 ** 3), deleted_count: 2 }],
        },
      },
    })).toBe('Linux 现场快照：/ 81%（剩余 14.9 GiB，inode 6%）、/tpdata 69%；负载 8.18；Top 进程 observer（CPU 79.2%）；热点目录 /var/log 41.2 GiB；已删未释放 observer 12.4 GiB');
    expect(toolReceiptSummary('list_active_alerts', {
      success: true,
      data: { total: 1, partial: false, truncated: false, alerts: [{ id: 849, title: 'Linux 根分区使用率-警告(>80%)' }] },
    })).toBe('告警检查：1 条活跃告警（#849 Linux 根分区使用率-警告(>80%)）');
    expect(toolReceiptSummary('query_metrics', 'Error: HERTZBEAT_NOT_BOUND')).toContain('失败或被阻止');
    const errSum = toolReceiptSummary('query_metrics', { success: false, status: 'error', error: 'hidden-detail' });
    expect([errSum.includes('失败；工具返回未提供可用观测'), errSum.includes('hidden-detail')]).toEqual([true, false]);
    const san = formatQueryMetricsSummary({ status: 'partial', truncated: false, metrics: [{ id: 'mysql.qps', status: 'available', rows: [{ dimension: 'token=leaked', value: 10 }, { dimension: 'x-api-key:k999', value: 20 }, { dimension: 'user:pass@db', value: 30 }] }, { id: '192.168.10.25', status: 'empty', rows: [] }, { id: 'tok' + 'en=abcd1234', status: 'unsupported' }] });
    expect([san.includes('mysql.qps'), san.includes('1 项有样本'), san.includes('2 项缺失/覆盖不完整'), /192\.168\.10\.25|abcd1234|leaked|k999|pass@db/.test(san)]).toEqual([true, true, true, false]);
  });
});
