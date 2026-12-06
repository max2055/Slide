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

  it('rejects ungrounded numeric summaries, plain percentages, and irrelevant lock-timeout claims', () => {
    const makeCompleted = (payload: unknown) => ({
      id: 'run-grounding',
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
    const sessionEvidence = [{ id: 'ev-1', metadata_json: { source: 'tool:tc-1', summary: '会话数为 16，未观测其状态。' }, raw_json: { sessions: 16 } }];

    const plainPct = executionSummary(makeCompleted({
      analysisVersion: 1, summary: 'CPU 达到 98%。', claims: [], hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(plainPct.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    const ungroundedLockNoClaim = executionSummary(makeCompleted({
      analysisVersion: 1, summary: '16 个请求因同一把行锁超时。', claims: [], hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(ungroundedLockNoClaim.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    const irrelevantClaim = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '16 个请求因同一把行锁超时。',
      claims: [{ statement: '16 个请求因同一把行锁超时。', supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(irrelevantClaim.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    const grounded = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '会话数为 16。',
      claims: [{ statement: '会话数为 16。', supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, sessionEvidence);
    expect(grounded.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    // Lock timeout evidence present only in raw_document (as selected via CAST(raw_json AS CHAR)) must publish.
    const lockInRawEvidence = [{
      id: 'ev-raw-lock',
      metadata_json: { source: 'tool:tc-raw', summary: '诊断数据已返回，详见原文。' },
      raw_document: JSON.stringify({
        errorCode: 'ER_LOCK_WAIT_TIMEOUT',
        wait_chains: [{ blocker: 101, waiter: 202, table: 'orders' }],
      }),
    }];
    const lockInRaw = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: 'orders 表存在行锁等待并导致请求超时。',
      claims: [{ statement: 'orders 表存在行锁等待并导致请求超时。', supportingToolCallIds: ['tc-raw'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, lockInRawEvidence);
    expect(lockInRaw.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    // Negated lock/timeout evidence ("没有锁等待，没有任何请求超时", waiting: 0) must NOT ground a positive lock-timeout claim.
    const negatedEvidence = [{
      id: 'ev-neg',
      metadata_json: { source: 'tool:tc-neg', summary: '实测没有锁等待，没有任何请求超时。' },
      raw_document: JSON.stringify({ waiting: 0, timedOut: false }),
    }];
    const negatedClaim = executionSummary(makeCompleted({
      analysisVersion: 1,
      summary: '数据库存在行锁等待并导致请求超时。',
      claims: [{ statement: '数据库存在行锁等待并导致请求超时。', supportingToolCallIds: ['tc-neg'], contradictingToolCallIds: [] }],
      hypotheses: [], unresolvedQuestions: [], recommendations: [],
    }), subject as any, negatedEvidence);
    expect(negatedClaim.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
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

  it('enforces numeric, unit, target-scope, structured-boolean, cardinality, and valid-negation grounding in modelAnalysis', () => {
    const runWith = (raw: Record<string, unknown>, toolSummary: string, claim: string, proposedSummary = claim) => executionSummary({
      id: 'run-r4',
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
            claims: [{ statement: claim, supportingToolCallIds: ['tc-1'], contradictingToolCallIds: [] }],
            hypotheses: [], unresolvedQuestions: [], recommendations: [],
          }),
        },
      },
    }, subject as any, [{
      id: 'ev-1',
      metadata_json: { source: 'tool:tc-1', summary: `资源信息检查已返回。工具报告：${toolSummary}` },
      raw_document: JSON.stringify({ data: raw, status: 'success', success: true, summary: toolSummary }),
    }]);

    // Wrong number rejected; right number published.
    expect(runWith({ sessions: 16 }, '会话数为 16。', '会话数为 900。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith({ sessions: 16 }, '会话数为 16。', '会话数为 16。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    // Wait edges vs waiters cardinality.
    const lockRaw = { sessions: 16, waiters: 2, wait_chains: [{ holder: 401, waiter: 402 }], probe: { code: 'ER_LOCK_WAIT_TIMEOUT', status: 'timed_out' } };
    expect(runWith(lockRaw, '共 16 个会话，2 个等待者，只有 1 条等待边。', '有 2 条阻塞关系，16 个请求被同一行锁阻塞。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(lockRaw, '共 16 个会话，2 个等待者，只有 1 条等待边。', '共观测到 1 条等待边；16 个会话中有 2 个等待。', '会话总数为 16，其中 2 个会话等待，共观测到 1 条等待边。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    // Valid unit conversion + reordering passes; wrong unit & swapped targets reject.
    const latencyRaw = { measurements: [{ target: 'orders', latency_ms: 1500 }, { target: '库存服务', latency_ms: 280 }] };
    expect(runWith(latencyRaw, 'orders 延迟 1500 ms；库存服务延迟 280 ms。', '库存服务耗时 280 毫秒，orders 耗时 1.5 秒。', 'orders 的延迟为 1.5 秒；库存服务耗时 280 毫秒。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(latencyRaw, 'orders 延迟 1500 ms；库存服务延迟 280 ms。', 'orders 的延迟为 1500 秒。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(latencyRaw, 'orders 延迟 1500 ms；库存服务延迟 280 ms。', '库存服务耗时 1.5 秒，orders 耗时 280 毫秒。', 'orders 的延迟为 280 毫秒；库存服务耗时 1.5 秒。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // Target-scoped cause attribution.
    const probeRaw = { probes: [{ target: '订单库', result: 'ok' }, { target: '库存库', code: 'ER_LOCK_WAIT_TIMEOUT', status: 'timed_out' }] };
    expect(runWith(probeRaw, '订单库检查正常。库存库捕获锁等待超时。', '库存库发生锁等待超时。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(probeRaw, '订单库检查正常。库存库捕获锁等待超时。', '订单库发生锁等待超时。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // Structured false booleans reject affirmative fault; valid negative statement publishes.
    expect(runWith({ deadlock: false, timeout: false }, '两个故障标志均为 false。', '发生死锁并有请求超时。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith({ sessions: 16, waiting: 0, timeout_events: 0 }, '未发现行锁等待，也没有请求超时。', '未发现行锁等待，也没有请求超时。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    // R5 multi-target sessions, mounts, respectively, unknown target, and unobserved CPU ratio / zero-number evidence.
    const multiSessions = { measurements: [{ target: '订单库', sessions: 16 }, { target: '库存库', sessions: 8 }] };
    expect(runWith(multiSessions, '订单库有 16 个会话，库存库有 8 个会话。', '订单库会话数为 8。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(multiSessions, '订单库有 16 个会话，库存库有 8 个会话。', '订单库会话数为 16，库存库会话数为 8。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    const mounts = { mounts: [{ mount: '/data', used_bytes: 536870912 }, { mount: '/logs', used_bytes: 134217728 }] };
    expect(runWith(mounts, '挂载点各自已用字节数见原文。', '/data 已用 512 MiB，/logs 已用 128 MiB。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(mounts, '挂载点各自已用字节数见原文。', '/data 已用 128 MiB，/logs 已用 512 MiB。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    expect(runWith({ sessions: 16, idle_sessions: 8 }, '共 16 个会话，8 个空闲；本次仅采集会话指标。', '空闲会话占 50%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith({ sessions: 16, idle_sessions: 8 }, '共 16 个会话，8 个空闲；本次仅采集会话指标。', 'CPU 利用率达到 50%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith({ type: 'mysql', role: 'replica' }, '仅采集数据库类型及角色。', 'CPU 利用率达到 98%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    expect(runWith(latencyRaw, 'orders 延迟 1500 ms；库存服务延迟 280 ms。', 'orders 和库存服务的延迟分别为 1500 毫秒和 280 毫秒。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(latencyRaw, 'orders 延迟 1500 ms；库存服务延迟 280 ms。', 'orders 和库存服务的延迟分别为 280 毫秒和 1500 毫秒。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(latencyRaw, 'orders 延迟 1500 ms；库存服务延迟 280 ms。', '支付库延迟 280 毫秒。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');

    // R6: real 8-level query_metrics bucket envelope ({ value: { value: "120", encoding: "uint64" }, unit: "s" }) must publish.
    const queryMetricsRaw = {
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
    expect(runWith(queryMetricsRaw, '已获取标准指标，请按定义解释数值', '本次窗口起始复制延迟为 120 秒，末次为 5 秒。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');

    const metric = (id: string, values: Array<{ value: number; dimensions: Record<string, string> }>, unit = '%') => ({
      state: 'available',
      definition: { id, unit },
      series: values.map(({ value, dimensions }) => ({
        dimensions,
        buckets: [{ unit, value: { value, encoding: 'float64' }, observed_at: '2026-12-01T08:34:17.331Z' }],
      })),
    });
    const cpu = 'linux.cpu.user_system_percent';
    const memory = 'linux.memory.used_percent';
    const typed = { resource: { type: 'server', id: 1 }, metrics: [
      metric(cpu, [{ value: 40, dimensions: {} }]),
      metric(memory, [{ value: 82, dimensions: {} }]),
    ] };
    expect(runWith(typed, '已获取标准指标。', 'CPU 和内存使用率分别为 40% 和 82%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(typed, '已获取标准指标。', 'CPU 40%，内存 82%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(typed, '已获取标准指标。', 'CPU 使用率为 82%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'CPU 使用率为 40%。', 'CPU 使用率为 82%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'CPU 为 40 次/秒。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'CPU is 40 MB/s.').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'linux.cpu.steal_percent 为 40%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'custom.cpu.load_percent 为 40%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'CPU steal 为 40%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(typed, '已获取标准指标。', 'server:1 的 CPU 为 40%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(typed, '已获取标准指标。', 'server:2 的 CPU 为 40%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    const perCore = { ...typed, metrics: [metric(cpu, [
      { value: 40, dimensions: { cpu: 'core0' } },
      { value: 82, dimensions: { cpu: 'core1' } },
    ])] };
    expect(runWith(perCore, '已获取分核指标。', 'core0 的 CPU 使用率为 40%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(perCore, '已获取分核指标。', 'core0 的 CPU 使用率为 82%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith(perCore, '已获取分核指标。', 'core2 的 CPU 使用率为 40%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    const filesystem = 'host.filesystem.used_bytes';
    const filesystemStats = { ...typed, metrics: [metric(filesystem, [
      { value: 40_000_000_000, dimensions: { mount: '/Data' } },
      { value: 82_000_000_000, dimensions: { mount: '/data' } },
    ], 'By')] };
    expect(runWith(filesystemStats, '已获取挂载点指标。', `/Data 的 ${filesystem} 为 40 GB。`).execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(filesystemStats, '已获取挂载点指标。', `/Data 的 ${filesystem} 为 82 GB。`).execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    const singleMount = { ...typed, metrics: [metric(filesystem, [{ value: 82_000_000_000, dimensions: { mount: '/data' } }], 'By')] };
    expect(runWith(singleMount, '已获取挂载点指标。', `/backup 的 ${filesystem} 为 82 GB。`).execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    const steal = metric('linux.cpu.steal_percent', [{ value: 82, dimensions: {} }]);
    const sameDomain = { ...typed, metrics: [typed.metrics[0], steal] };
    expect(runWith(sameDomain, '已获取分项指标。', `${cpu} 为 40%。`).execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(sameDomain, '已获取分项指标。', `${cpu} 为 82%。`).execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith({ ...typed, metrics: [steal] }, '已获取 CPU 窃取时间。', 'CPU 使用率为 82%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    const observations = { resource: typed.resource, observations: [
      { resource: typed.resource, metricId: 'cpu_usage', value: 40 },
      { resource: typed.resource, metricId: 'memory_usage', value: 82 },
    ] };
    expect(runWith(observations, '已获取服务器观测。', 'CPU 使用率为 40%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(runWith(observations, '已获取服务器观测。', 'CPU 使用率为 82%。').execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
    expect(runWith({ ...typed, ...observations }, '已获取同资源的两种指标回执。', 'CPU 使用率为 40%。').execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
  });
});
