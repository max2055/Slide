import { describe, expect, it } from 'vitest';
import { executionSummary } from './execution-summary.js';

const subject = { kind: 'resource', resource: { type: 'instance', id: 1 } } as const;

describe('investigation executionSummary audit fixes', () => {
  it('populates provenance.toolVersions from invoked tools and refuses available usageStatus while provider is pending', () => {
    const run = {
      id: 'run-unknown-1',
      state: 'partial',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'partial', reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN' },
        investigationExecution: {
          usageUnknown: false,
          provider: { id: 'prov-op-1', sourceRequestId: 'src-op-1', status: 'sent' },
          usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 350 },
          tools: {
            t1: { name: 'query_metrics', inputHash: 'a'.repeat(64), status: 'returned', result: {} },
          },
          provenance: {
            modelVersion: 'deepseek-chat',
            promptVersion: 'ops@1',
            toolVersions: { query_metrics: 'builtin:1.0.0' },
          },
          terminal: { stopReason: 'error', reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN', source: 'runtime' },
        },
      },
    };

    const result = executionSummary(run, subject as any, [
      { id: 'ev-1', metadata_json: { source: 'tool:t1', summary: '查询返回指标。' } },
    ]);

    expect(result.provenance.toolVersions).toEqual({ query_metrics: 'builtin:1.0.0' });
    expect(result.provenance.usageStatus).toBe('partial');
  });

  it('rejects ungrounded numeric summaries when available evidence is zero', () => {
    const run = {
      id: 'run-empty-ev',
      state: 'completed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
        investigationExecution: {
          usageUnknown: false,
          provider: null,
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
        },
        event: {
          finalContent: JSON.stringify({
            analysisVersion: 1,
            summary: 'CPU 使用率达到 92%，延迟 45ms。',
            claims: [],
            hypotheses: [],
            unresolvedQuestions: [],
            recommendations: [{ action: '无需处理', priority: 'low' }],
          }),
        },
      },
    };

    const result = executionSummary(run, subject as any, []);
    expect(result.summary).not.toContain('92%');
    expect(result.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
  });

  it('explains CONTEXT_UNRECOVERABLE clearly as a pre-request stop', () => {
    const run = {
      id: 'run-ctx',
      state: 'failed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          usageUnknown: false,
          provider: null,
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' },
        },
      },
    };

    const result = executionSummary(run, subject as any, []);
    expect(result.summary).toContain('模型请求未发送');
  });

  it('does not fabricate versions for unversioned tools or non-tool sources, keeps explicit versions, and reports prior step usage on CONTEXT_UNRECOVERABLE', () => {
    const step2Run = {
      id: 'run-ctx-step2',
      state: 'failed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          usageUnknown: false,
          providerAttempts: 1,
          provider: null,
          usage: { inputTokens: 1500, cachedInputTokens: 0, outputTokens: 120 },
          tools: { t0: { name: 'unversioned_probe', status: 'returned' } },
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' },
        },
      },
    };
    const unversioned = executionSummary(step2Run, subject as any, [
      { id: 'ev-op', metadata_json: { source: 'operator-note', summary: '人工补充：无变更' } },
      { id: 'ev-tool', metadata_json: { source: 'tool:tc-1', toolName: 'get_instance_summary', summary: '实例在线' } },
    ]);
    expect(unversioned.provenance.toolVersions).toEqual({});
    expect(unversioned.summary).not.toContain('模型请求未发送');
    expect(unversioned.summary).toContain('按实结算');

    const versioned = executionSummary(step2Run, subject as any, [
      { id: 'ev-tool', metadata_json: { source: 'tool:tc-1', toolName: 'readonly_fixture', toolVersion: '2.7', summary: '实例在线' } },
    ]);
    expect(versioned.provenance.toolVersions).toEqual({ readonly_fixture: '2.7' });
  });

  it('enforces Plan A 3 Hard Redlines and single-claim degradation in executionSummary', () => {
    const makeCompleted = (payload: unknown) => ({
      id: 'run-redlines',
      state: 'completed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
        investigationExecution: {
          usageUnknown: false,
          provider: null,
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
        },
        event: { finalContent: JSON.stringify(payload) },
      },
    });
    const sessionEvidence = [{
      id: 'ev-1',
      metadata_json: { source: 'tool:tc-1', summary: '会话数为 16，未观测其状态。' },
      raw_json: { success: true, data: { resource: { type: 'instance', id: 101 }, sessions: 16 } },
    }];

    // Zero-claim ungrounded metric summary still rejected.
    const plainPct = executionSummary(makeCompleted({
      analysisVersion: 1, summary: 'CPU 达到 98%。', claims: [], hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(plainPct.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // Redline 1: fabricated toolCallId rejects whole doc.
    const fabricatedRef = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '实例 101 会话数为 16。',
      claims: [{ statement: '实例 101 会话数为 16。', supportingToolCallIds: ['tc-does-not-exist'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(fabricatedRef.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // Redline 1: unauthorized resource ID rejects.
    const unknownResource = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '实例 999 会话数为 16。',
      claims: [{ statement: '实例 999 会话数为 16。', supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(unknownResource.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // Redline 2: unauthorized health/recovery/auto-close rejects; negated reservation publishes.
    const falseRecovery = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '已确认业务恢复正常，可自动关闭。',
      claims: [{ statement: '实例 101 已恢复正常。', supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(falseRecovery.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    const grounded = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '实例 101 会话数为 16，不足以判定健康或恢复。',
      claims: [{ statement: '实例 101 会话数为 16（MySQL 8.4，limit=20）。', supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [{ action: '人工核查会话来源。', priority: 'medium' }],
    }), subject as any, sessionEvidence);
    expect(grounded.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
  });

  it('distinguishes all four CONTEXT_UNRECOVERABLE states: pre_request, after_usage, unknown, and legacy', () => {
    const preReq = executionSummary({
      id: 'run-pre',
      state: 'failed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          usageUnknown: false,
          providerAttempts: 0,
          provider: null,
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' },
        },
      },
    }, subject as any, []);
    expect(preReq.provenance.usageStatus).toBe('available');
    expect(preReq.summary).toContain('模型请求未发送，本次未消耗模型额度');
    expect(preReq.summary).not.toContain('已按实结算');

    const unknownCtx = executionSummary({
      id: 'run-unk',
      state: 'failed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          usageUnknown: true,
          providerAttempts: 1,
          provider: { id: 'p-1', sourceRequestId: 's-1', status: 'unknown' },
          usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 0 },
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' },
        },
      },
    }, subject as any, []);
    expect(unknownCtx.provenance.usageStatus).toBe('partial');
    expect(unknownCtx.execution?.dispatchStatus).toBe('dispatched');
    expect(unknownCtx.summary).toContain('此前已发送模型请求');
    expect(unknownCtx.summary).toContain('存在未确认回执或未知用量');
    expect(unknownCtx.summary).not.toContain('模型请求未发送');
    expect(unknownCtx.summary).not.toContain('已按实结算');

    // Dispatched 1 call + tool returned, provider omitted usage (0 known tokens, usageUnknown: true):
    // must separate confirmed dispatch (dispatchStatus: 'dispatched') from unknown billing (usageStatus: 'unavailable').
    const dispatchedUnknownZero = executionSummary({
      id: 'run-disp-unk',
      state: 'partial',
      finished_at: '2026-12-01T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'partial', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          schemaVersion: 1,
          usageUnknown: true,
          providerAttempts: 1,
          provider: null,
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          tools: { t1: { name: 'get_instance_summary', status: 'returned' } },
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' },
        },
      },
    }, subject as any, []);
    expect(dispatchedUnknownZero.execution?.dispatchStatus).toBe('dispatched');
    expect(dispatchedUnknownZero.provenance.usageStatus).toBe('unavailable');
    expect(dispatchedUnknownZero.summary).toContain('此前已发送模型请求');
    expect(dispatchedUnknownZero.summary).toContain('核对账本');
    expect(dispatchedUnknownZero.recommendations[0].action).toContain('此前已向模型发起请求');
    expect(dispatchedUnknownZero.recommendations[0].action).toContain('核对账本');

    const legacyCtx = executionSummary({
      id: 'run-legacy',
      state: 'failed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
      },
    }, subject as any, []);
    expect(legacyCtx.provenance.usageStatus).toBe('unavailable');
    expect(legacyCtx.summary).toContain('历史记录缺少执行与用量明细');
    expect(legacyCtx.summary).not.toContain('模型请求未发送');
    expect(legacyCtx.summary).not.toContain('已按实结算');

    // Bare {} or terminal-only legacy execution object must also report unavailable/legacy, never pre_request.
    const bareLegacyCtx = executionSummary({
      id: 'run-bare-legacy',
      state: 'failed',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: { terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' } },
      },
    }, subject as any, []);
    expect(bareLegacyCtx.provenance.usageStatus).toBe('unavailable');
    expect(bareLegacyCtx.summary).toContain('历史记录缺少执行与用量明细');
    expect(bareLegacyCtx.summary).not.toContain('模型请求未发送');

    // Settled zero-token provider call (1 provider attempt + returned tool, 0 tokens) must NOT claim unsent.
    const zeroKnownCtx = executionSummary({
      id: 'run-zero-known',
      state: 'partial',
      finished_at: '2026-11-30T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'partial', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          schemaVersion: 1,
          usageUnknown: false,
          providerAttempts: 1,
          provider: null,
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          tools: { t1: { name: 'get_instance_summary', status: 'returned' } },
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime' },
        },
      },
    }, subject as any, []);
    expect(zeroKnownCtx.provenance.usageStatus).toBe('available');
    expect(zeroKnownCtx.summary).toContain('此前已发生的模型调用与用量已按实结算');
    expect(zeroKnownCtx.summary).not.toContain('模型请求未发送');
    expect(zeroKnownCtx.recommendations[0].action).not.toContain('未向模型发起请求');
  });

  it('enforces Redline 3 anti-masking, resource scope, stale honesty, and single-claim stripping in modelAnalysis', () => {
    const runWith = (raw: Record<string, unknown>, toolSummary: string, claims: string[], proposedSummary = claims[0]) => executionSummary({
      id: 'run-plan-a',
      state: 'completed',
      finished_at: '2026-12-01T10:00:00.000Z',
      result_json: {
        resolution: { kind: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
        investigationExecution: {
          schemaVersion: 1, usageUnknown: false, providerAttempts: 2, provider: null,
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50 },
          provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1' },
          terminal: { stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
        },
        event: {
          finalContent: JSON.stringify({
            analysisVersion: 1,
            summary: proposedSummary,
            claims: claims.map(statement => ({ statement, supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] })),
            hypotheses: [], unresolvedQuestions: [],
            recommendations: [{ action: '人工复核现场证据。', priority: 'medium' }],
          }),
        },
      },
    }, subject as any, [{
      id: 'ev-1',
      metadata_json: { source: 'tool:tc-1', summary: `只读检查已返回。工具报告：${toolSummary}` },
      raw_document: JSON.stringify({ data: raw, status: 'success', success: true, summary: toolSummary }),
    }]);

    // Real 8-level query_metrics bucket envelope + benign ops prose (computed duration) publishes cleanly.
    const queryMetricsRaw = {
      resource: { type: 'server', id: 1 },
      metrics: [{
        state: 'available',
        definition: { id: 'mysql.replication.behind_source_seconds', unit: 's' },
        series: [{
          dimensions: {},
          buckets: [
            { unit: 's', value: { value: '120', encoding: 'uint64' }, observed_at: '2026-12-01T08:34:17.331Z' },
            { unit: 's', value: { value: '5', encoding: 'uint64' }, observed_at: '2026-12-01T08:36:17.331Z' },
          ],
        }],
      }],
    };
    expect(runWith(queryMetricsRaw, '已获取标准指标', ['server:1 窗口起始复制延迟 120 秒，约 2 分钟后回落至 5 秒。']).execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    // Unauthorized resource rejected (Redline 1).
    expect(runWith(queryMetricsRaw, '已获取标准指标', ['server:2 的复制延迟为 120 秒。']).execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // Redline 3: firing alert masked as 0 rejected; multi-claim strips only the offending claim when summary is clean.
    const firingAlerts = {
      resource: { type: 'instance', id: 101 },
      total: 1, partial: false, truncated: false,
      alerts: [{ id: 9001, status: 'firing', severity: 'warning', instanceId: 101 }],
    };
    expect(runWith(firingAlerts, '1 条 firing 告警', ['实例 101 当前活跃告警总数为 0。']).execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    const degradedMulti = runWith(
      firingAlerts,
      '1 条 firing 告警',
      ['实例 101 存在 1 条 firing 告警 9001。', '实例 101 当前无活跃告警。'],
      '实例 101 存在 1 条 firing 告警 9001，根因未确认。',
    );
    expect(degradedMulti.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(degradedMulti.claims).toHaveLength(1);
    expect(degradedMulti.claims[0].statement).toContain('9001');
    expect(degradedMulti.recommendations).toHaveLength(1);

    // Redline 3: stale-only metric rejects status=available; allows honest last-success + stale disclosure.
    const staleMetrics = {
      resource: { type: 'server', id: 1 },
      metrics: [{ id: 'linux.memory.usage', unit: '%', status: 'stale', rows: [{ dimension: null, value: 45 }] }],
    };
    expect(runWith(staleMetrics, 'stale 指标', ['server:1 指标 status=available，实时指标正常。']).execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(staleMetrics, 'stale 指标', ['server:1 linux.memory.usage 最后成功值 45%（采集时间 04:00Z，已过期/stale，不代表实时状态）。']).execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
  });
});
