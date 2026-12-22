import { describe, expect, it } from 'vitest';
import { investigationStop, executionSummary, formatQueryMetricsSummary, toolReceiptSummary } from './execution-summary.js';
import { modelAnalysis } from './model-analysis.js';
import { validateMachineResult } from './result-schema.js';
const subject = { kind: 'resource', resource: { type: 'instance', id: 1 } };
const run = { id: 'run', state: 'partial', finished_at: '2026-10-21T02:00:30.000Z', result_json: {
  resolution: { kind: 'partial', reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' },
  investigationExecution: { usageUnknown: false, provenance: { modelVersion: 'deepseek-flash', promptVersion: 'ops@1:sha256:abc' },
    terminal: { stopReason: 'tool_error', reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT', source: 'tool_receipt' } },
} };
describe('durable investigation execution summary', () => {
  const analysis = { analysisVersion: 1, summary: '当前连接有观测，网络证据不足。',
    claims: [{ statement: '当前观测不足以确定根因。', supportingToolCallIds: ['read-1'], contradictingToolCallIds: [] }],
    hypotheses: [{ statement: '采集生命周期缺口可能导致网络指标不可用，尚待验证。', supportingToolCallIds: ['read-1'], contradictingToolCallIds: [] }],
    unresolvedQuestions: ['核对采集生命周期来源。'], recommendations: [{ action: '补齐只读生命周期来源后复核。', priority: 'medium' }] };
  const analysisEvidence = [{ id: 'e1', metadata_json: { source: 'tool:read-1', summary: '工具返回含 unknown。' } }];
  const completedAnalysis = (value: unknown) => ({ ...run, state: 'completed', result_json: {
    ...run.result_json, event: { finalContent: JSON.stringify(value) } } });
  it('binds completed model analysis to this execution evidence without promoting root cause or recovery', () => {
    const value = executionSummary(completedAnalysis(analysis), subject as any, analysisEvidence);
    expect(value.summary).toContain(analysis.summary);
    expect(value.claims).toEqual([{ statement: analysis.claims[0].statement, kind: 'inference', supportingEvidenceIds: ['e1'], contradictingEvidenceIds: [] }]);
    expect(value.hypotheses).toEqual([{ statement: analysis.hypotheses[0].statement, status: 'unknown', supportingEvidenceIds: ['e1'], contradictingEvidenceIds: [] }]);
    expect(value.rootCauseVerification).toEqual({ status: 'unverified' });
    expect(value.problemStatus).toBe('unconfirmed');
    expect(validateMachineResult(value, new Set(['e1'])).ok).toBe(true);
  });
  it.each(['unbound', 'expired', 'partial', 'extra-authority'])('does not publish structured analysis with %s evidence or authority', mode => {
    const input = mode === 'extra-authority' ? { ...analysis, rootCauseVerification: { status: 'human_confirmed' } } : analysis;
    const completed = completedAnalysis(input);
    const value = executionSummary(mode === 'partial' ? { ...completed, state: 'partial' } : completed, subject as any,
      mode === 'unbound' ? [] : mode === 'expired' ? [{ ...analysisEvidence[0], expired_at: new Date() }] : analysisEvidence);
    expect(value.claims).toEqual([]); expect(value.hypotheses).toEqual([]);
  });
  it.each(['extra-field', 'truncated', 'wrong-type', 'long', 'empty-basis', 'unbound'])('explicitly reports rejected final analysis: %s', mode => {
    const value: any = structuredClone(analysis);
    if (mode === 'extra-field') value.evidenceGaps = ['网络证据缺失'];
    if (mode === 'wrong-type') value.claims = 'invalid';
    if (mode === 'long') value.summary = 'x'.repeat(2001);
    if (mode === 'empty-basis') value.claims[0].supportingToolCallIds = [];
    if (mode === 'unbound') value.claims[0].supportingToolCallIds = ['another-run'];
    const terminal = completedAnalysis(value);
    if (mode === 'truncated') terminal.result_json.event.finalContent = '{"analysisVersion":1';
    const published = executionSummary(terminal, subject as any, analysisEvidence);
    expect(published.claims).toEqual([]); expect(published.hypotheses).toEqual([]);
    expect(published.summary).toContain('模型最终输出未通过');
    expect(published.summary).not.toContain('evidenceGaps');
    expect(published.unresolvedQuestions.join()).toContain('未发布');
    expect(published.facts).toHaveLength(1);
    expect(terminal.result_json.event.finalContent).toBe(mode === 'truncated' ? '{"analysisVersion":1' : JSON.stringify(value));
  });
  const clarification = { analysisVersion: 1, summary: '现有证据不足，无法判断资源健康、根因或恢复。',
    claims: [], hypotheses: [], recommendations: [],
    unresolvedQuestions: ['请补充调查对象和告警发生时间。', '尚缺监控指标。'] };
  it('publishes a clarification-only result without evidence (#1122)', () => {
    const result = executionSummary(completedAnalysis(clarification), subject as any, []);
    expect(result).toMatchObject({ summary: clarification.summary, unresolvedQuestions: clarification.unresolvedQuestions,
      facts: [], claims: [], hypotheses: [], recommendations: [], rootCauseVerification: { status: 'unverified' },
      problemStatus: 'unconfirmed', execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' } });
    expect(validateMachineResult(result, new Set()).ok).toBe(true);
  });
  it('publishes natural requests and uncertainty phrasing without evidence (#1122)', () => {
    const summary = '当前证据不足，无法判断资源状态与恢复情况。';
    const unresolvedQuestions = ['请提供告警发生时间及相关服务器名称。'];
    const result = executionSummary(completedAnalysis({ ...clarification, summary, unresolvedQuestions }), subject as any, []);
    expect(result).toMatchObject({ summary, unresolvedQuestions, claims: [], hypotheses: [], recommendations: [],
      execution: { reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' } });
  });
  it('separates offline response parsing from publication when evidence has expired (#1122)', () => {
    const candidate = { ...clarification, summary: '服务工作如常。' };
    expect(modelAnalysis(JSON.stringify(candidate), [])?.summary).toBe(candidate.summary);
    const expired = [{ ...analysisEvidence[0], expires_at: '2026-01-01T00:00:00.000Z' }];
    const result = executionSummary(completedAnalysis(candidate), subject as any, expired);
    expect(result.facts).toEqual([]);
    expect(result.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(result.summary).not.toContain(candidate.summary);
  });
  it.each([
    ['claim after natural wording', { summary: '当前证据不足，无法判断资源状态与恢复情况，但 CPU 为 82%。' }],
    ['claim after a natural request', { unresolvedQuestions: ['请提供告警发生时间及相关服务器名称，相关服务器均已恢复。'] }],
    ['health', { summary: '服务工作如常。' }],
    ['root cause', { summary: '问题源于连接池耗尽。' }],
    ['metric posed as a question', { unresolvedQuestions: ['CPU 使用率是否高于 80%？'] }],
    ['claim after a valid prefix', { unresolvedQuestions: ['请补充调查对象，数据库服务已恢复。'] }],
    ['recommendation disguised as a gap', { unresolvedQuestions: ['请重启数据库服务。'] }],
    ['recommendation', { recommendations: [{ action: '扩充连接池后继续。', priority: 'medium' }] }],
    ['assertion outside the facts list', { hypotheses: [{ statement: '线路抖动', supportingToolCallIds: [], contradictingToolCallIds: [] }] }],
  ])('rejects zero-evidence %s without publishing candidate content (#1122)', (_kind, patch) => {
    const result = executionSummary(completedAnalysis({ ...clarification, ...patch }), subject as any, []);
    expect(result.summary).toContain('模型最终输出未通过');
    expect(result.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(result.unresolvedQuestions).not.toEqual(clarification.unresolvedQuestions);
    expect([result.facts, result.claims, result.hypotheses]).toEqual([[], [], []]);
    expect(result.problemStatus).toBe('unconfirmed');
  });
  it('preserves the exact fatal tool receipt when Runtime omits resolution', () => {
    expect(investigationStop({ stopReason: 'tool_error', error: 'Error: Error: INVESTIGATION_TOOL_WINDOW_LIMIT' }))
      .toEqual({ stopReason: 'tool_error', reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT', source: 'tool_receipt' });
  });
  it.each(['MAX_TOOL_CALLS', 'RUN_DEADLINE', 'RECOVERY_LIMIT', 'CANCELLED_BY_ACTOR', 'INVESTIGATION_PROVIDER_UNKNOWN'])('retains %s without replay or guessed recovery', reasonCode => {
    expect(investigationStop({ stopReason: 'error', resolution: { reasonCode } })).toMatchObject({ reasonCode, source: 'runtime' });
  });
  it('uses terminal checkpoint evidence on recovery and never guesses a legacy cause', () => {
    expect(investigationStop({ stopReason: 'completed' })).toMatchObject({ reasonCode: 'RUNTIME_RESPONSE_READY' });
    expect(investigationStop({ stopReason: 'completed', completedToolResults: [{ content: 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT' }] }))
      .toMatchObject({ reasonCode: 'RUNTIME_RESPONSE_READY' });
    expect(investigationStop({ terminal_resolution: { kind: 'partial' }, completedToolResults: [
      { content: 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT' }] })).toMatchObject({ reasonCode: 'INVESTIGATION_RUNTIME_PARTIAL' });
    expect(investigationStop({ stopReason: 'error', error: 'password=do-not-copy' })).toMatchObject({ reasonCode: 'INVESTIGATION_RUNTIME_ERROR' });
  });
  it('does not infer Run termination from failed per-call receipts before later successful checks', () => {
    const summaries = [
      toolReceiptSummary('get_instance_summary', 'Error: repeated identical tool call blocked'),
      toolReceiptSummary('get_instance_summary', 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT'),
      toolReceiptSummary('get_instance_summary', { success: true, summary: '后续检查成功' }),
    ];
    expect(summaries[0]).toContain('失败');
    expect(summaries.join()).not.toContain('执行已停止');
    const result = executionSummary({ ...run, result_json: { resolution: { reasonCode: 'MAX_MODEL_STEPS' } } }, subject as any,
      summaries.map((summary, i) => ({ id: `e${i}`, metadata_json: { summary } })));
    expect(result.summary).toContain('运行限制');
    expect(result.facts[2].statement).toContain('后续检查成功');
    expect(result.execution?.reasonCode).toBe('MAX_MODEL_STEPS');
  });
  it('binds completed checks to available evidence and separates business verification', () => {
    const result = executionSummary(run, subject as any, [{ id: 'e1', metadata_json: { summary: '正式观测检查：返回为空。' }, raw_json: { success: true, data: { observations: [] } } }]);
    expect(result.summary).toContain('时间范围'); expect(result.summary).toContain('1');
    expect(result.facts).toEqual([{ statement: '正式观测检查：返回为空。', evidenceIds: ['e1'] }]);
    expect(result.provenance).toMatchObject({ modelVersion: 'deepseek-flash', promptVersion: 'ops@1:sha256:abc' });
    expect(result.execution).toMatchObject({ reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' });
    expect(result.recommendations.length).toBeGreaterThan(0); expect(result.rootCauseVerification.status).toBe('unverified');
    expect(result.problemStatus).toBe('unconfirmed'); expect(validateMachineResult(result, new Set(['e1'])).ok).toBe(true);
  });
  it('handles no evidence, expired evidence, failures and completed answers honestly', () => {
    const empty = executionSummary(run, subject as any, []);
    expect(empty.facts).toEqual([]); expect(empty.unresolvedQuestions.join()).toContain('证据');
    const expired = executionSummary(run, subject as any, [{ id:'old', expired_at: new Date(), metadata_json:{summary:'expired'} }]);
    expect(expired.facts).toEqual([]);
    const completed = executionSummary({ ...run, state: 'completed', result_json: { event: { finalContent: '已检查，仍需验证。' } } }, subject as any, []);
    expect(completed.summary).toContain('模型最终输出未通过'); expect(completed.provenance.modelVersion).toBe('unavailable');
    expect(completed.problemStatus).toBe('unconfirmed');
  });
  it('preserves and derives distinct query_metrics summaries for partial, empty, stale, and available receipts without repetitive boilerplate (#1259)', () => {
    const partialDataA = {
      source: 'hertzbeat',
      status: 'partial',
      truncated: false,
      metrics: [
        { id: 'mysql.threads.running', status: 'available', series: [{ dimension: null, points: [{ time: 1, value: 12 }] }] },
        { id: 'mysql.connections.active', status: 'available', series: [{ dimension: null, points: [{ time: 1, value: 64 }] }] },
        { id: 'mysql.innodb.lock_waits', status: 'empty', series: [] },
      ],
    };
    const partialDataB = {
      source: 'hertzbeat',
      status: 'partial',
      truncated: false,
      metrics: [
        { id: 'mysql.qps', status: 'available', series: [{ dimension: null, points: [{ time: 1, value: 210 }] }] },
        { id: 'mysql.replication.lag', status: 'unsupported', reason: 'HERTZBEAT_METRIC_UNAVAILABLE' },
      ],
    };

    const summaryA = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'warning',
      summary: formatQueryMetricsSummary(partialDataA),
      data: partialDataA,
    });
    const summaryB = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'warning',
      summary: formatQueryMetricsSummary(partialDataB),
      data: partialDataB,
    });

    expect(summaryA).toBe('监控指标（mysql.threads.running、mysql.connections.active、mysql.innodb.lock_waits）：2 项有样本（mysql.threads.running、mysql.connections.active），1 项缺失（mysql.innodb.lock_waits）');
    expect(summaryB).toBe('监控指标（mysql.qps、mysql.replication.lag）：1 项有样本（mysql.qps），1 项缺失/覆盖不完整（mysql.replication.lag）');
    expect(summaryA).not.toEqual(summaryB);
    expect(summaryA.split('。')[0]).not.toEqual(summaryB.split('。')[0]);
    expect(summaryA).not.toContain('指标检查已返回（存在证据缺口）');

    // Legacy generic raw.summary or missing summary falls back to deriving the rich breakdown from data.metrics
    const derivedFromLegacy = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'warning',
      summary: '监控样本缺失、过期或覆盖不完整',
      data: partialDataA,
    });
    expect(derivedFromLegacy).toEqual(summaryA);

    const derivedWithoutSummary = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'warning',
      data: partialDataB,
    });
    expect(derivedWithoutSummary).toEqual(summaryB);

    // empty, stale, and available receipts stay clearly separated
    const emptySummary = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'warning',
      data: {
        status: 'empty',
        truncated: false,
        metrics: [{ id: 'mysql.slow_queries', status: 'empty', rows: [] }],
      },
    });
    expect(emptySummary).toBe('查询指标（mysql.slow_queries）均无样本（0 项有样本，1 项缺失）');

    const staleSummary = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'warning',
      data: {
        status: 'stale',
        truncated: false,
        metrics: [{ id: 'linux.cpu.usage', status: 'stale', rows: [{ dimension: null, value: 40 }] }],
      },
    });
    expect(staleSummary).toBe('查询指标（linux.cpu.usage）样本已过期（0 项新鲜样本，1 项已过期）');

    const availableSummary = toolReceiptSummary('query_metrics', {
      success: true,
      status: 'success',
      data: {
        status: 'available',
        truncated: false,
        metrics: [
          { id: 'linux.cpu.usage', status: 'available', rows: [{ dimension: null, value: 25 }] },
          { id: 'linux.memory.usage', status: 'available', rows: [{ dimension: null, value: 55 }] },
        ],
      },
    });
    expect(availableSummary).toBe('监控指标（linux.cpu.usage、linux.memory.usage）：2 项有样本');

    // Error receipts still return failure summaries recognized by evidence-classification
    expect(toolReceiptSummary('query_metrics', 'Error: HERTZBEAT_NOT_BOUND')).toContain('失败或被阻止');
    expect(toolReceiptSummary('query_metrics', { success: false, status: 'error', error: 'secret' })).toContain('失败；工具返回未提供可用观测');
    expect(toolReceiptSummary('query_metrics', { success: false, status: 'error', error: 'secret' })).not.toContain('secret');

    // Adversarial metric IDs with private IPs / SQL / credentials are sanitized out
    const sanitized = formatQueryMetricsSummary({
      status: 'partial',
      truncated: false,
      metrics: [
        { id: 'mysql.qps', status: 'available', rows: [{ dimension: null, value: 10 }] },
        { id: '192.168.10.25', status: 'empty', rows: [] },
        { id: 'token=abcd1234', status: 'unsupported' },
      ],
    });
    expect(sanitized).toContain('mysql.qps');
    expect(sanitized).toContain('1 项有样本');
    expect(sanitized).toContain('2 项缺失/覆盖不完整');
    expect(sanitized).not.toContain('192.168.10.25');
    expect(sanitized).not.toContain('abcd1234');
  });
});
