import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderInvestigationDetail } from './investigation-detail.ts';
import { handoffText } from '../components/investigation-handoff.ts';
import { InvestigationApiError, investigationErrorText } from '../controllers/investigation-api.ts';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { cleanupMounted, renderTpl } from '../../../testing/test-harness.ts';

afterEach(() => {
  cleanupMounted();
  document.body.replaceChildren();
  window.history.replaceState({}, '', '/workbench');
  vi.restoreAllMocks();
});

const noop = () => {};
const BASE_RESULT = {
  schemaVersion: 2,
  subject: { kind: 'resource', resource: { type: 'instance', id: 1 } },
  summary: '调查完成',
  facts: [] as unknown[],
  claims: [] as unknown[],
  hypotheses: [] as unknown[],
  unresolvedQuestions: [] as unknown[],
  recommendations: [] as unknown[],
  problemStatus: 'unconfirmed',
  rootCauseVerification: { status: 'unverified' } as Record<string, unknown> | undefined,
  execution: { state: 'completed', stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
  provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'available' },
  createdAt: '2026-11-30T10:02:00.000Z',
};

function makeResult(overrides: Record<string, unknown> = {}, itemOverrides: Record<string, unknown> = {}) {
  const result = { ...BASE_RESULT, ...overrides };
  if ('rootCauseVerification' in overrides && overrides.rootCauseVerification === undefined) delete result.rootCauseVerification;
  return { id: 'res-1', version: 1, requestId: 'req-1', runId: 'run-1', ...itemOverrides, result };
}

function makeController(overrides: Record<string, unknown> = {}, detailOverrides: Record<string, unknown> = {}) {
  return {
    busy: false, detailLoading: false, forbidden: false, operationForbidden: false,
    acceptanceUnknown: false, continuationUnavailable: false, online: true, cancelRequested: false,
    evidence: [], history: [], historyBefore: null, snapshot: null, results: { items: [], nextBefore: null },
    select: vi.fn(), loadResults: vi.fn(), loadHistory: vi.fn(), continue: vi.fn(),
    cancel: vi.fn(), reopen: vi.fn(), refreshFacts: vi.fn(), refreshAfterWorkflow: vi.fn(),
    detail: {
      id: 'inv-1', sessionId: 'sess-1', title: 'MySQL Lock Alert', goal: 'Check active lock waits',
      profileId: 'ops', version: 3, lifecycle: 'open', problemStatus: 'unconfirmed',
      activeRequestId: null, resources: [{ type: 'instance', id: 1, role: 'primary' }],
      owner: { kind: 'user', id: 1 }, canOperate: true, derivedRunState: 'partial',
      createdAt: '2026-11-30T10:00:00.000Z', updatedAt: '2026-11-30T10:05:00.000Z',
      context: { entry: { sourceEventIds: [12], returnTo: '/events?view=aggregate&eventId=12' } },
      lastRequestReconciliation: {
        requestId: '11111111-1111-4111-8111-111111111111', runId: 'run-1', state: 'partial',
        resolution: 'outcome_unknown', pendingOperationId: 'prov-op-99', usageStatus: 'partial',
        knownUsage: { inputTokens: 800, cachedInputTokens: 100, outputTokens: 250 },
        reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN',
      },
      ...detailOverrides,
    },
    ...overrides,
  } as any;
}

function renderDetail(controller: any, opts: Record<string, unknown> = {}, container?: HTMLDivElement) {
  return renderTpl(renderInvestigationDetail(controller, {
    permissions: new Set(['*']), draft: '', onDraft: noop, onContinue: noop, onEvidence: noop, ...opts,
  } as any), container);
}

function makePartDoc(opts: { id: string; role: 'assistant' | 'tool'; runId: string; part: Record<string, unknown>; fields?: Record<string, unknown> }) {
  const durable = { kind: 'checkpoint' as const, reference: opts.id };
  const doc = {
    version: 1 as const, id: opts.id, role: opts.role, runId: opts.runId, source: 'fact' as const,
    status: 'completed' as const, durable, projectionMessageId: opts.id,
    parts: [{ source: 'fact' as const, status: 'completed' as const, durable, generation: 'ended' as const, ...opts.part }],
  };
  return { id: opts.id, role: opts.role, runId: opts.runId, ...opts.fields, messageParts: doc };
}

function makeSnapshot(runs: unknown[], projRuns: Record<string, unknown> = {}) {
  return {
    investigationId: 'inv-1', watermark: 3, documents: [],
    metadata: { version: 3, lifecycle: 'open', problemStatus: 'unconfirmed' },
    runs, projection: { runs: projRuns, documents: [] }, evidenceIds: [], truncated: false, nextBefore: null,
  };
}

describe('investigation-detail audit fixes', () => {
  it('returns to the frozen HertzBeat event and rejects an external return URL', () => {
    const controller = makeController();
    delete controller.detail.context;
    const container = renderDetail(controller);
    const returnLink = () => container.querySelector('a[aria-label="返回来源页面"]')?.getAttribute('href');

    const returnTo = '/events?view=aggregate&hertzbeat=group:26';
    controller.detail.hertzBeatSource = { capturedAt: 1796746234762, returnTo, members: [] };
    renderDetail(controller, {}, container);
    expect(returnLink()).toBe(returnTo);

    controller.detail.hertzBeatSource.returnTo = '//external.example/events';
    renderDetail(controller, {}, container);
    expect(returnLink()).toBe('/workbench?workspaceTab=investigations');
  });

  it('keeps step 2 unfinished on partial/unknown results, exposes reconciliation info, and preserves entry returnTo', () => {
    const controller = makeController({
      results: {
        items: [makeResult({
          summary: '执行结果尚未确认',
          execution: { state: 'partial', stopReason: 'error', reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN', source: 'runtime' },
          provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'partial' },
        }, { requestId: '11111111-1111-4111-8111-111111111111' })],
        nextBefore: null,
      },
    }, { derivedRunState: 'unknown' });

    const container = renderDetail(controller);
    const text = container.textContent ?? '';
    expect(text).not.toContain('② 形成结论 ✓');
    expect(text).toContain('回执未知 · 待对账');
    expect(text).toContain('11111111-1111-4111-8111-111111111111');
    expect(text).toContain('prov-op-99');
    expect(text).toContain('输入 800');
    expect(container.querySelector<HTMLAnchorElement>('.inv-back-btn')?.getAttribute('href')).toBe('/events?view=aggregate&eventId=12');
    expect(container.querySelector<HTMLAnchorElement>('a[href*="/settings/ai/investigation?view=usage&requestId="]')?.getAttribute('href')).toContain('11111111-1111-4111-8111-111111111111');
  });

  it('offers clarification and leaves evidence and conclusion steps unfinished (#1122)', () => {
    const onJumpToGap = vi.fn();
    const controller = makeController({
      results: {
        items: [{ id: 'clarification', version: 1, runId: 'run-1', result: {
          summary: '现有证据不足，无法判断资源健康、根因或恢复。',
          facts: [], claims: [], hypotheses: [], recommendations: [],
          unresolvedQuestions: ['请补充告警发生时间。'],
          execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' },
          createdAt: '2026-11-30T10:02:00.000Z',
        } }],
        nextBefore: null,
      },
    }, { derivedRunState: 'completed', lastRequestReconciliation: null });

    const container = renderDetail(controller, { onJumpToGap });
    expect(container.querySelector('.inv-title-row')?.textContent).toContain('待补充线索');
    expect(container.querySelector('.inv-conclusion-head')?.textContent).toContain('待补充线索');
    expect(container.querySelector('.inv-progress')?.textContent).not.toMatch(/证据采集 ✓|形成结论 ✓/);
    expect(container.querySelector('.inv-hero-actions')?.textContent).not.toContain('创建行动计划');
    expect(container.textContent).toContain('请补充告警发生时间。');
    container.querySelector<HTMLButtonElement>('.inv-next-btn')?.click();
    expect(onJumpToGap).toHaveBeenCalledWith(0);
  });

  it('exposes reopen action on closed investigation with zero action plans and triggers controller.reopen', () => {
    const controller = makeController({}, { lifecycle: 'closed' });
    const container = renderDetail(controller);
    const reopenButtons = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.includes('重新打开调查'));
    expect(reopenButtons.length).toBeGreaterThan(0);
    reopenButtons[0].click();
    expect(controller.reopen).toHaveBeenCalledOnce();
  });

  it('filters process tab messages to the selected result runId and supports latestValidResult in handoffText', () => {
    const controller = makeController({
      history: [
        { id: 'm1', role: 'assistant', runId: 'run-1', content: 'Run 1 message only', timestamp: '2026-11-30T10:01:00.000Z' },
        { id: 'm2', role: 'assistant', runId: 'run-2', content: 'Run 2 message hidden', timestamp: '2026-11-30T10:03:00.000Z' },
      ],
      results: {
        items: [makeResult({
          summary: 'Run 1 valid conclusion',
          facts: [{ statement: 'Observed wait', evidenceIds: ['ev-1'] }],
          claims: [{ statement: 'Lock contention', kind: 'inference', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: [] }],
          provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: { query_metrics: '1.0.0' }, usageStatus: 'available' },
        })],
        nextBefore: null,
      },
    });
    const container = renderDetail(controller, { detailTab: 'process' });
    const text = container.textContent ?? '';
    expect(text).toContain('Run 1 message only');
    expect(text).not.toContain('Run 2 message hidden');
    expect(text).not.toContain('7:30');

    expect(handoffText(controller.detail, undefined, controller.results.items[0])).toContain('Run 1 valid conclusion');
    expect(investigationErrorText(new InvestigationApiError(409, 'INVESTIGATION_PROVIDER_UNKNOWN'))).toContain('模型请求回执仍未确认');
  });

  it('preserves requestedResultVersion on refresh, isolates missing historical run messages, keeps /server-detail returnTo, and avoids false invalid-version disclaimer in handoff', () => {
    expect(workspaceReturnTo('/server-detail?id=7')).toBe('/server-detail?id=7');
    const v1 = makeResult({
      subject: { kind: 'resource', resource: { type: 'server', id: 7 } },
      summary: 'V1 valid root analysis', facts: [{ statement: 'F1', evidenceIds: ['ev-1'] }],
      claims: [{ statement: 'C1 confirmed observation', kind: 'inference', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: [] }],
      hypotheses: [{ statement: 'H1 hypothesis', status: 'unknown', supportingEvidenceIds: [], contradictingEvidenceIds: [] }],
      createdAt: '2026-11-30T10:00:00.000Z',
    });
    const v2 = { ...v1, id: 'res-2', version: 2, requestId: 'req-2', runId: 'run-2', result: { ...v1.result, summary: 'V2 latest summary' } };
    const controller = makeController({
      results: { items: [v2, v1], nextBefore: null },
      history: [{ id: 'm22', runId: 'run-2', role: 'assistant', content: 'V22 only message' }],
      historyBefore: 'cursor-1',
    });

    const container = renderDetail(controller, { selectedResultVersion: 1, detailTab: 'process' });
    expect(container.textContent).not.toContain('V22 only message');
    expect((container.querySelector('app-empty-state') as any)?.title).toBe('尚未加载第 1 版过程消息');
    container.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    expect(controller.select).toHaveBeenCalledWith('inv-1', 1);

    const histHandoff = handoffText(controller.detail, v1 as any, v2 as any);
    expect(histHandoff).not.toContain('当前选中版本 V1 无有效定论');
    expect(histHandoff).toContain('C1 confirmed observation');
    expect(histHandoff).toContain('H1 hypothesis');
    expect(histHandoff).toContain('/workbench?investigation=inv-1&resultVersion=1');
  });

  it('distinguishes pre-request (0-call available), post-usage, unknown/partial, and legacy CONTEXT_UNRECOVERABLE stop reasons in process tab', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const readStopReason = () => [...container.querySelectorAll('dt')]
      .find(el => el.textContent?.trim() === '停止原因')?.nextElementSibling?.textContent?.trim() ?? '';
    const renderCtx = (
      summary: string,
      usageStatus: 'unavailable' | 'partial' | 'available',
      reconciliation?: Record<string, unknown> | null,
      dispatchStatus?: 'not_sent' | 'dispatched' | 'unknown',
    ) => {
      const controller = makeController({
        results: {
          items: [makeResult({
            summary,
            execution: {
              state: 'failed', stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime',
              ...(dispatchStatus ? { dispatchStatus } : {}),
            },
            provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus },
            createdAt: '2026-11-30T10:00:00.000Z',
          }, { id: 'res-ctx', requestId: 'req-ctx', runId: 'run-ctx' })],
          nextBefore: null,
        },
      }, { lastRequestReconciliation: reconciliation === undefined ? null : reconciliation });
      renderDetail(controller, { detailTab: 'process' }, container);
    };

    const legacyPreText = '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试。';
    const cases: Array<{
      args: Parameters<typeof renderCtx>;
      target?: 'stopReason' | 'text';
      contains: string[];
      notContains: string[];
    }> = [
      {
        args: ['执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）。', 'available',
          { requestId: 'req-ctx', runId: 'run-ctx', state: 'failed', resolution: 'failed', usageStatus: 'available',
            knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, reasonCode: 'CONTEXT_UNRECOVERABLE' }, 'not_sent'],
        contains: ['模型请求未发送，本次未消耗额度'], notContains: ['此前已发生的模型调用与用量已按实结算'],
      },
      {
        args: [legacyPreText, 'available', null, 'dispatched'], target: 'stopReason',
        contains: ['此前已发生的模型调用与用量已按实结算'], notContains: ['模型请求未发送'],
      },
      {
        args: [legacyPreText, 'available', null], target: 'stopReason',
        contains: ['无法确认是否已发送请求'], notContains: ['模型请求未发送'],
      },
      {
        args: ['后续上下文预算校验未通过，执行已中止（此前已发生的模型调用与用量已按实结算）。', 'available',
          { requestId: 'req-ctx', runId: 'run-ctx', state: 'failed', resolution: 'failed', usageStatus: 'available',
            knownUsage: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 20 }, reasonCode: 'CONTEXT_UNRECOVERABLE' }],
        contains: ['此前已发生的模型调用与用量已按实结算'], notContains: ['模型请求未发送，本次未消耗额度'],
      },
      {
        args: ['后续上下文预算校验未通过，执行已中止（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本记录，勿自动重放）。', 'partial',
          { requestId: 'req-ctx', runId: 'run-ctx', state: 'failed', resolution: 'outcome_unknown', usageStatus: 'partial',
            knownUsage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 0 }, reasonCode: 'CONTEXT_UNRECOVERABLE' }, 'dispatched'],
        target: 'stopReason',
        contains: ['此前已发送模型请求', '存在未确认回执或未知用量'], notContains: ['模型请求未发送', '已按实结算'],
      },
      {
        args: ['历史记录缺少执行与用量明细，无法确认是否已发送模型请求。', 'unavailable', null],
        contains: ['缺少执行与用量明细'], notContains: ['模型请求未发送', '已按实结算'],
      },
      {
        args: ['执行未完成，请核对停止原因与已保留的检查记录。\n已保留 0 项检查记录；根因与业务恢复尚未验证。', 'available', null],
        contains: ['无法确认是否已发送请求'], notContains: ['模型请求未发送'],
      },
      {
        args: ['执行未完成，请核对停止原因与已保留的检查记录。\n已保留 0 项检查记录；根因与业务恢复尚未验证。', 'available',
          { requestId: 'req-other', runId: 'run-other', state: 'failed', resolution: 'failed', usageStatus: 'available',
            knownUsage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 3000 }, reasonCode: 'CONTEXT_UNRECOVERABLE' }],
        contains: ['无法确认是否已发送请求'], notContains: ['模型请求未发送'],
      },
    ];
    for (const c of cases) {
      renderCtx(...c.args);
      const val = c.target === 'stopReason' ? readStopReason() : (container.textContent ?? '');
      for (const s of c.contains) expect(val).toContain(s);
      for (const s of c.notContains) expect(val).not.toContain(s);
    }
  });

  it('does not check off conclusion on empty/no-evidence completed results and omits redundant routine title badges', () => {
    const controller = makeController({
      results: {
        items: [makeResult({
          summary: '已完成但尚无有效事实或结论。',
          execution: { state: 'completed', source: 'runtime' },
          createdAt: '2026-12-13T10:00:00.000Z',
        }, { id: 'empty-res', runId: 'run-empty' })],
        nextBefore: null,
      },
    }, { derivedRunState: 'completed', lastRequestReconciliation: null });
    const container = renderDetail(controller);
    const steps = [...container.querySelectorAll('.inv-progress .inv-step')];
    expect(steps[0].classList.contains('inv-step--done')).toBe(false);
    expect(steps[1].classList.contains('inv-step--done')).toBe(false);
    expect(steps[3].textContent).toContain('恢复验证');
    expect(container.querySelector('.inv-conclusion-head app-badge')?.textContent?.trim()).toBe('根因待验证');
    expect(container.querySelector('.inv-title-row app-badge')).toBeNull();
    expect(container.querySelector('[aria-label="调查三态事实"]')).toBeNull();
  });

  it('distinguishes not_improved, insufficient_evidence, recovered pending confirmation, and in_progress without retest in closure stepper (P1 #12)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const renderStepText = (problemStatus: string, latestRetest: any = null) =>
      renderDetail(makeController({}, { problemStatus, latestRetest }), {}, container).querySelector('[aria-label="调查闭环进度"]')?.textContent ?? '';
    const retest = (version: number, conclusion: string, extra: Record<string, unknown> = {}) =>
      ({ version, scopeVersion: 's1', conclusion, gaps: [], createdAt: '2026-12-13T10:00:00Z', stale: false, ...extra });

    expect(renderStepText('in_progress')).toContain('处置中');
    expect(renderStepText('in_progress')).toContain('恢复验证');
    expect(renderStepText('in_progress', retest(2, 'not_improved'))).toContain('复测未改善');
    expect(renderStepText('unconfirmed', retest(3, 'insufficient_evidence', { gaps: ['INSUFFICIENT_SAMPLES'] }))).toContain('复测证据不足');
    expect(renderStepText('unconfirmed', retest(4, 'recovered'))).toContain('观测已恢复（待人工确认）');
    const staleText = renderStepText('unconfirmed', retest(4, 'recovered', { scopeVersion: 'old', stale: true }));
    expect(staleText).toContain('恢复验证');
    expect(staleText).not.toContain('观测已恢复');
  });

  it('demotes retired action-plan CTAs, wires DB -> SQL Workbench returnTo, unifies HertzBeat sources, and exposes top-bar close (#1161)', () => {
    const onRequestClose = vi.fn();
    const controller = makeController({
      results: {
        items: [makeResult({
          summary: 'MySQL 主库存在慢查询阻塞。',
          facts: [{ statement: '连接池打满', evidenceIds: [] }],
          recommendations: [{ action: '检查慢查询并受控处置', priority: 'high' }],
          execution: { state: 'completed', source: 'runtime' },
          createdAt: '2026-12-15T01:00:00Z',
        }, { id: 'res-sql-1' })],
        nextBefore: null,
      },
    }, {
      derivedRunState: 'completed',
      resources: [{ type: 'instance', id: 1, role: 'primary' }, { type: 'instance', id: 9, role: 'related' }],
      hertzBeatSource: { eventId: 'alert:42', returnTo: '/events?view=active&hertzbeat=alert:42', members: [{ id: 'alert:42', title: '连接池满' }] },
    });

    const container = renderDetail(controller, {
      permissions: new Set(['chat:view', 'alert:view', 'instance:query', 'operations:actions:view', 'operations:actions:propose']),
      onRequestClose, detailTab: 'actions',
    });

    expect(container.textContent).not.toContain('创建行动计划');
    expect(container.textContent).not.toContain('整理行动计划');

    const sqlLinks = [...container.querySelectorAll<HTMLAnchorElement>('a[href^="/sql-console?"]')];
    expect(sqlLinks.length).toBeGreaterThanOrEqual(2);
    expect(sqlLinks[0].getAttribute('href')).toBe('/sql-console?instanceId=1&returnTo=%2Fworkbench%3Finvestigation%3Dinv-1');
    expect(sqlLinks.some(a => a.getAttribute('href') === '/sql-console?instanceId=9&returnTo=%2Fworkbench%3Finvestigation%3Dinv-1')).toBe(true);

    const hbLink = [...container.querySelectorAll<HTMLAnchorElement>('.inv-meta a')]
      .find(a => /\/events\?view=active&hertzbeat=alert(?:%3A|:)42/.test(a.getAttribute('href') ?? ''));
    expect(hbLink).not.toBeNull();
    expect(hbLink?.textContent).toContain('告警 #42');
    expect(container.querySelector('.inv-meta')?.textContent).toContain('事件 #12');

    const closeBtn = () => [...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')].find(b => b.textContent?.trim() === '关闭调查');
    expect(closeBtn()!.disabled).toBe(false);
    closeBtn()!.click();
    expect(onRequestClose).toHaveBeenCalledOnce();

    controller.detail.activeRequestId = 'req-running';
    renderDetail(controller, { permissions: new Set(['chat:view', 'alert:view']), onRequestClose }, container);
    expect(closeBtn()!.disabled).toBe(true);
    expect(closeBtn()!.title).toContain('分析进行中');

    controller.detail.activeRequestId = null;
    controller.detail.lifecycle = 'closed';
    renderDetail(controller, { permissions: new Set(['chat:view']), onRequestClose }, container);
    expect(closeBtn()).toBeUndefined();
  });

  it('shows live active phase/tool progress in Hero banner, focuses Tab 2 on disposal/retest, unifies Tab 3 continue card, and uses friendly resource names (#1162)', () => {
    const onDetailTab = vi.fn();
    const onContinueMode = vi.fn();
    const onOpenHandoff = vi.fn();
    const onOpenCaseTools = vi.fn();
    const controller = makeController({
      snapshot: makeSnapshot(
        [{ requestId: 'req-live', runId: 'run-live', state: 'running', resolution: 'known' }],
        {
          'run-live': {
            version: 1, runId: 'run-live', attempt: 1, sequence: 3, phase: 'tools', runState: 'running',
            parts: [
              { messageId: 'm1', part: { id: 'tc-1', type: 'tool_call', source: 'fact', status: 'completed',
                call: { id: 'c1', type: 'function', function: { name: 'query_metrics', arguments: '{}' } },
                tool: { toolCallId: 'c1', name: 'query_metrics', phase: 'settled', occurredAt: 1000, outcome: 'ok' } } },
              { messageId: 'm1', part: { id: 'tc-2', type: 'tool_call', source: 'fact', status: 'partial',
                call: { id: 'c2', type: 'function', function: { name: 'read_mysql_activity', arguments: '{}' } },
                tool: { toolCallId: 'c2', name: 'read_mysql_activity', phase: 'running', occurredAt: 2000 } } },
            ],
          },
        },
      ),
      results: {
        items: [makeResult({
          summary: '初步发现锁等待。', unresolvedQuestions: ['是否刚做过 DDL 变更？'],
          provenance: { modelVersion: 'deepseek', promptVersion: 'ops@5', toolVersions: {}, usageStatus: 'available' },
          createdAt: '2026-12-16T00:00:00.000Z',
        }, { id: 'res-2', version: 2, requestId: 'req-0', runId: 'run-0' })],
        nextBefore: null,
      },
    }, { activeRequestId: 'req-live', lastRequestReconciliation: null });

    const container = renderDetail(controller, {
      resourceNames: { 'instance:1': '交易核心 MySQL' }, detailTab: 'evidence', onDetailTab, onOpenHandoff, onOpenCaseTools,
    });
    const meta = container.querySelector('.inv-meta')!;
    expect(meta.textContent).toContain('交易核心 MySQL');
    expect(meta.textContent).not.toContain('instance:1');
    const banner = container.querySelector('[aria-label="运行中进度"]')!;
    expect(banner.textContent).toContain('执行只读取证工具');
    expect(banner.textContent).toContain('读取 MySQL 会话与锁链');
    expect(banner.textContent).toContain('已完成 1 项取证');
    banner.querySelector<HTMLButtonElement>('button')!.click();
    expect(onDetailTab).toHaveBeenCalledWith('process');

    const heroButtons = [...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')];
    heroButtons.find(b => b.textContent?.trim() === '交接草案')!.click();
    heroButtons.find(b => b.textContent?.trim() === '案例与关联')!.click();
    expect(onOpenHandoff).toHaveBeenCalledOnce();
    expect(onOpenCaseTools).toHaveBeenCalledOnce();

    controller.detail.activeRequestId = null;
    renderDetail(controller, { resourceNames: { 'instance:1': '交易核心 MySQL' }, detailTab: 'actions', onDetailTab }, container);
    expect(container.querySelector('investigation-workflow')).not.toBeNull();
    expect(container.querySelector('investigation-handoff')).toBeNull();
    expect(container.querySelector('investigation-operation-context')).toBeNull();

    renderDetail(controller, { detailTab: 'notes', continueMode: 'freeform', onContinueMode }, container);
    expect(container.querySelectorAll('.inv-continue-card')).toHaveLength(1);
    expect(container.querySelector('investigation-supplement')).toBeNull();
    expect(container.querySelector('textarea[aria-label="继续调查"]')).not.toBeNull();
    [...container.querySelectorAll<HTMLButtonElement>('.inv-mode-switch button')].find(b => b.textContent?.includes('针对缺口补充'))!.click();
    expect(onContinueMode).toHaveBeenCalledWith('gap');

    renderDetail(controller, { detailTab: 'notes', continueMode: 'gap', onContinueMode }, container);
    expect(container.querySelector('investigation-supplement')).not.toBeNull();
    expect(container.querySelector('textarea[aria-label="继续调查"]')).toBeNull();
  });

  it('does not misreport finished hydrated tool as current tool or preparing phase, and labels round vs lifecycle badges (#1162)', () => {
    const controller = makeController({
      snapshot: {
        ...makeSnapshot(
          [{ requestId: 'req-hydrated', runId: 'run-hydrated', state: 'running', resolution: 'known' }],
          {
            'run-hydrated': {
              runId: 'run-hydrated', phase: 'preparing',
              parts: [
                { messageId: 'm-1', part: { id: 'p-call-1', type: 'tool_call', status: 'completed',
                  durable: { kind: 'mysql', reference: 'm-1' },
                  call: { id: 'tc-1', type: 'function', function: { name: 'read_mysql_activity', arguments: '{}' } },
                  tool: { name: 'read_mysql_activity', phase: 'persisted' } } },
                { messageId: 'm-2', part: { id: 'p-res-1', type: 'tool_result', toolCallId: 'tc-1', status: 'completed' } },
              ],
            },
          },
        ),
        results: [],
      },
    }, { activeRequestId: 'req-hydrated', lastRequestReconciliation: null });

    const onDismiss = vi.fn();
    const container = renderDetail(controller, {
      detailTab: 'evidence',
      entryStartBlockedNotice: '该来源已关联已有调查且资源范围发生变化，未自动调用模型。',
      onDismissEntryStartBlockedNotice: onDismiss,
    });

    const banner = container.querySelector('[aria-label="运行中进度"]')!;
    expect(banner.textContent).toContain('整理取证结果，继续分析');
    expect(banner.textContent).not.toContain('实时阶段未同步');
    expect(banner.textContent).toContain('最近一次取证：读取 MySQL 会话与锁链');
    expect(banner.textContent).not.toContain('当前步骤：准备上下文');
    expect(banner.textContent).not.toContain('当前工具：');

    const badges = [...container.querySelectorAll('.inv-title-row app-badge')];
    expect(badges.map(b => b.textContent?.trim())).toEqual(['调查中']);
    expect(container.querySelectorAll('.inv-title-row .inv-state-chip')).toHaveLength(0);

    expect(container.textContent).toContain('未自动调用模型');
    [...container.querySelectorAll<HTMLButtonElement>('.inv-banner-link')].find(b => b.textContent?.trim() === '知道了')!.click();
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('deduplicates primary SQL workbench CTA between hero toolbar and next-step card, and formats hydrated active tools cleanly', () => {
    const completedDb = makeController({
      results: {
        items: [makeResult({
          summary: '1. 现状：连接 12 个。\n2. 结论：无锁等待。',
          facts: [{ statement: '连接正常', evidenceIds: [] }],
          recommendations: [{ action: '核对空闲连接', priority: 'medium' }],
          execution: { state: 'completed', source: 'runtime' },
          createdAt: '2026-12-30T12:00:00Z',
        }, { id: 'res-dedupe-1' })],
        nextBefore: null,
      },
    }, { derivedRunState: 'completed', resources: [{ type: 'instance', id: 1, role: 'primary' }] });
    const completedEl = renderDetail(completedDb, { permissions: new Set(['chat:view', 'instance:query']), detailTab: 'evidence' });
    expect(completedEl.querySelectorAll('.inv-hero-actions a[href^="/sql-console?"]')).toHaveLength(0);
    expect(completedEl.querySelectorAll('.inv-next-box a[href^="/sql-console?"]')).toHaveLength(1);
    expect(completedEl.querySelectorAll('a[href^="/sql-console?"]')).toHaveLength(1);

    const partialDb = makeController({
      results: {
        items: [makeResult({
          summary: '1. 已读取部分指标。',
          facts: [{ statement: '部分指标可读', evidenceIds: [] }],
          execution: { state: 'partial', reasonCode: 'MAX_PROVIDER_ATTEMPTS', source: 'runtime' },
          createdAt: '2026-12-30T12:00:00Z',
        }, { id: 'res-dedupe-2' })],
        nextBefore: null,
      },
    }, { derivedRunState: 'partial', resources: [{ type: 'instance', id: 1, role: 'primary' }] });
    const partialEl = renderDetail(partialDb, { permissions: new Set(['chat:view', 'instance:query']), detailTab: 'evidence' });
    const heroSql = partialEl.querySelector<HTMLAnchorElement>('.inv-hero-actions a[href^="/sql-console?"]');
    expect(heroSql).not.toBeNull();
    expect(heroSql!.classList.contains('btn-primary')).toBe(false);
    expect(partialEl.querySelectorAll('.inv-next-box a[href^="/sql-console?"]')).toHaveLength(0);
    expect(partialEl.querySelectorAll('a[href^="/sql-console?"]')).toHaveLength(1);

    const activeHydrated = makeController({
      snapshot: {
        ...makeSnapshot(
          [{ requestId: 'req-act', runId: 'run-act', state: 'running', resolution: 'known' }],
          {
            'run-act': {
              runId: 'run-act', phase: 'preparing',
              parts: [
                { messageId: 'm-a', part: { id: 'p-a', type: 'tool_call', status: 'partial',
                  call: { id: 'tc-a', type: 'function', function: { name: 'get_resource_relations', arguments: '{}' } },
                  tool: { name: 'get_resource_relations', phase: 'running' } } },
              ],
            },
          },
        ),
        results: [],
      },
    }, { activeRequestId: 'req-act', lastRequestReconciliation: null });
    const activeEl = renderDetail(activeHydrated, { detailTab: 'evidence' });
    const activeBanner = activeEl.querySelector('[aria-label="运行中进度"]')!;
    expect(activeBanner.textContent).toContain('当前步骤：执行只读取证工具');
    expect(activeBanner.textContent).toContain('查询资源关系（get_resource_relations）');
    expect(activeBanner.textContent).not.toContain('准备上下文');
    expect(activeBanner.textContent).not.toContain('实时阶段未同步');
  });

  it('hides outcome_unknown and usage-reconciliation warning banners during active running/queued execution (#1257)', () => {
    const controller = makeController({
      snapshot: makeSnapshot([{ requestId: 'req-running-1', runId: 'run-running-1', state: 'running', resolution: 'known' }]),
    }, {
      activeRequestId: 'req-running-1', derivedRunState: 'running',
      lastRequestReconciliation: {
        requestId: 'req-running-1', runId: 'run-running-1', state: 'running', resolution: null,
        pendingOperationId: 'prov-in-flight-1', usageStatus: 'unavailable',
        knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, reasonCode: null,
      },
    });
    const container = renderDetail(controller, { draft: '补充线索', detailTab: 'notes' });
    const assertHidden = () => {
      expect(container.querySelector('[aria-label="运行中进度"]')).not.toBeNull();
      expect(container.textContent).not.toContain('上一次模型请求回执状态未知');
      expect(container.textContent).not.toContain('最近一次请求的用量回执处于部分/未完全确认状态');
      expect(container.textContent).not.toContain('存在未决模型请求回执');
    };
    assertHidden();

    for (const activeState of ['running', 'queued'] as const) {
      controller.detail.derivedRunState = activeState;
      controller.snapshot.runs = activeState === 'running' ? [{ requestId: 'req-running-1', runId: 'run-running-1', state: 'running', resolution: 'known' }] : [];
      controller.detail.lastRequestReconciliation = {
        requestId: 'req-running-1', runId: 'run-running-1', state: activeState, resolution: 'outcome_unknown',
        pendingOperationId: 'prov-stale-1', usageStatus: 'partial',
        knownUsage: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 50 }, reasonCode: null,
      };
      renderDetail(controller, { draft: '补充线索', detailTab: 'notes' }, container);
      assertHidden();
    }
  });

  it('keeps fail-closed outcome_unknown warning banner, submit lock, and ledger link for settled/interrupted requests (#1257)', () => {
    const failedCtrl = makeController({}, {
      activeRequestId: null, derivedRunState: 'failed',
      lastRequestReconciliation: {
        requestId: '99999999-9999-4999-8999-999999999999', runId: 'run-interrupted-1', state: 'failed',
        resolution: 'outcome_unknown', pendingOperationId: 'prov-op-interrupted', usageStatus: 'partial',
        knownUsage: { inputTokens: 640, cachedInputTokens: 0, outputTokens: 120 }, reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN',
      },
    });
    const container = renderDetail(failedCtrl, { draft: '尝试继续提交', detailTab: 'notes' });
    expect(container.querySelector('[aria-label="运行中进度"]')).toBeNull();
    expect(container.textContent).toContain('上一次模型请求回执状态未知，系统已锁定继续提交（不会自动重放以免重复扣费）。');
    expect(container.textContent).toContain('99999999-9999-4999-8999-999999999999');
    expect(container.textContent).toContain('prov-op-interrupted');
    expect(container.textContent).toContain('存在未决模型请求回执');
    expect(container.querySelector<HTMLAnchorElement>('a[href*="/settings/ai/investigation?view=usage&requestId="]')?.getAttribute('href')).toContain('99999999-9999-4999-8999-999999999999');
    const submitBtn = () => [...container.querySelectorAll<HTMLButtonElement>('.inv-continue-actions button')].find(b => b.textContent?.includes('提交新一轮分析'))!;
    expect(submitBtn().disabled).toBe(true);

    const partialCtrl = makeController({}, {
      activeRequestId: null, derivedRunState: 'completed',
      lastRequestReconciliation: {
        requestId: '88888888-8888-4888-8888-888888888888', runId: 'run-completed-1', state: 'completed',
        resolution: 'completed', pendingOperationId: null, usageStatus: 'unavailable', knownUsage: null, reasonCode: 'RUNTIME_RESPONSE_READY',
      },
    });
    renderDetail(partialCtrl, { draft: '继续补充调查', detailTab: 'notes' }, container);
    expect(container.textContent).toContain('最近一次请求的用量回执处于部分/未完全确认状态。');
    expect(container.textContent).not.toContain('上一次模型请求回执状态未知');
    expect(submitBtn().disabled).toBe(false);
  });

  it('preserves fail-closed warning banner, ledger link, and submit lock for cancelled-retry orphan running state when activeRequestId is null (#1257)', () => {
    const reqId = '66666666-6666-4666-8666-666666666666';
    const controller = makeController({
      snapshot: makeSnapshot([{ requestId: reqId, runId: 'run-orphan-1', state: 'running', resolution: 'known' }]),
    }, {
      activeRequestId: null, derivedRunState: 'running',
      lastRequestReconciliation: {
        requestId: reqId, runId: 'run-orphan-1', state: 'running', resolution: 'outcome_unknown',
        pendingOperationId: 'prov-orphan-1', usageStatus: 'unavailable',
        knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, reasonCode: null,
      },
    });
    const container = renderDetail(controller, { draft: '尝试在取消重试孤儿态继续提交', detailTab: 'notes' });
    expect(container.querySelector('[aria-label="运行中进度"]')).toBeNull();
    expect(container.textContent).toContain('上一次模型请求回执状态未知，系统已锁定继续提交（不会自动重放以免重复扣费）。');
    expect(container.textContent).toContain(reqId);
    expect(container.textContent).toContain('prov-orphan-1');
    expect(container.textContent).toContain('存在未决模型请求回执');
    expect(container.querySelector<HTMLAnchorElement>('a[href*="/settings/ai/investigation?view=usage&requestId="]')?.getAttribute('href')).toContain(reqId);
    expect([...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')].find(b => b.textContent?.trim() === '开始分析')!.disabled).toBe(true);
    expect([...container.querySelectorAll<HTMLButtonElement>('.inv-continue-actions button')].find(b => b.textContent?.includes('提交新一轮分析'))!.disabled).toBe(true);
  });

  it('toggles tool call arguments, tool results, and inline tool cards independently in the process tab with synced aria-expanded and chevron state (#1258)', () => {
    const runId = 'run-1258';
    const sensitiveKey = ['pass', 'word'].join('');
    const syntheticSensitiveValue = ['sample', 'redacted', 'val'].join('-');
    const resultPayload = '{"status":"ok","cpu":73.5,"note":"<img src=x onerror=alert(1)>"}';
    const controller = makeController({
      results: { items: [makeResult({}, { id: 'res-1258', runId })], nextBefore: null },
      history: [
        makePartDoc({
          id: 'msg-call-1', role: 'assistant', runId, fields: { content: '' },
          part: { id: 'msg-call-1/part/0', type: 'tool_call', call: {
            id: 'call_summary_1', type: 'function',
            function: { name: 'get_instance_summary', arguments: JSON.stringify({ instance_id: 1, [sensitiveKey]: syntheticSensitiveValue }) },
          } },
        }),
        makePartDoc({
          id: 'msg-result-1', role: 'tool', runId,
          fields: { name: 'query_metrics', tool_call_id: 'call_metrics_1', content: resultPayload },
          part: { id: 'msg-result-1/part/0', type: 'tool_result', toolCallId: 'call_metrics_1', name: 'query_metrics', content: resultPayload },
        }),
        {
          id: 'msg-inline-1', role: 'assistant', runId,
          content: [
            { type: 'text', text: '并行只读检查' },
            { type: 'toolcall', id: 'inline-call-1', name: 'read_host_metrics', arguments: '{"serverId":3}' },
            { type: 'toolresult', toolCallId: 'inline-result-2', name: 'list_active_alerts', text: 'active_alerts: 2' },
          ],
        },
      ],
    });
    const container = renderDetail(controller, { detailTab: 'process' });

    const assertState = (toolName: string, expanded: boolean) => {
      const collapse = [...container.querySelectorAll<HTMLElement>('.chat-tool-msg-collapse')]
        .find(el => el.querySelector('.chat-tool-msg-summary__names')?.textContent?.trim() === toolName)!;
      expect(collapse).toBeTruthy();
      const button = collapse.querySelector<HTMLButtonElement>(':scope > .chat-tool-msg-summary')!;
      const body = collapse.querySelector<HTMLElement>(':scope > .chat-tool-msg-body');
      expect(button.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(collapse.classList.contains('is-open')).toBe(expanded);
      expect(button.querySelector<HTMLElement>('.dsh-row-leading__chevron')!.getAttribute('data-expanded')).toBe(String(expanded));
      expect(body !== null).toBe(expanded);
      return { button, body };
    };

    const callSummary = assertState('get_instance_summary', false);
    expect(callSummary.button.textContent).toContain('调用参数');
    const resultSummary = assertState('query_metrics', false);
    expect(resultSummary.button.textContent).toContain('返回结果');
    assertState('read_host_metrics', false);
    assertState('list_active_alerts', false);

    callSummary.button.click();
    const expandedCall = assertState('get_instance_summary', true);
    expect(expandedCall.body!.textContent).toContain('"instance_id": 1');
    expect(expandedCall.body!.textContent).not.toContain(syntheticSensitiveValue);
    assertState('query_metrics', false);

    resultSummary.button.click();
    const expandedResult = assertState('query_metrics', true);
    expect(expandedResult.body!.textContent).toContain('"cpu":73.5');
    expect(expandedResult.body!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(expandedResult.body!.querySelector('img')).toBeNull();
    assertState('get_instance_summary', true);

    assertState('read_host_metrics', false).button.click();
    expect(assertState('read_host_metrics', true).body!.textContent).toContain('"serverId": 3');
    assertState('list_active_alerts', false).button.click();
    expect(assertState('list_active_alerts', true).body!.textContent).toContain('active_alerts: 2');

    expandedCall.button.click();
    assertState('get_instance_summary', false);
    assertState('query_metrics', true);
    assertState('read_host_metrics', true);
    assertState('list_active_alerts', true);
  });

  it('renders explicit empty-state hints instead of silent blank space for empty tool args and outputs (#1258)', () => {
    const runId = 'run-empty-1258';
    const controller = makeController({
      results: { items: [makeResult({ summary: '完成' }, { id: 'res-empty-1258', runId })], nextBefore: null },
      history: [
        makePartDoc({
          id: 'msg-empty-call', role: 'assistant', runId, fields: { content: '' },
          part: { id: 'msg-empty-call/part/0', type: 'tool_call', call: { id: 'call_empty_args', type: 'function', function: { name: 'list_active_alerts', arguments: '' } } },
        }),
        makePartDoc({
          id: 'msg-empty-result', role: 'tool', runId, fields: { name: 'query_metrics', tool_call_id: 'call_empty_result', content: '   ' },
          part: { id: 'msg-empty-result/part/0', type: 'tool_result', toolCallId: 'call_empty_result', name: 'query_metrics', content: '   ' },
        }),
      ],
    });
    const container = renderDetail(controller, { detailTab: 'process' });
    const [callCollapse, resultCollapse] = [...container.querySelectorAll<HTMLElement>('.chat-tool-msg-collapse')];
    expect(callCollapse && resultCollapse).toBeTruthy();
    const callBtn = callCollapse.querySelector<HTMLButtonElement>(':scope > .chat-tool-msg-summary')!;
    const resultBtn = resultCollapse.querySelector<HTMLButtonElement>(':scope > .chat-tool-msg-summary')!;
    expect(callBtn.textContent).toContain('list_active_alerts');
    expect(callBtn.textContent).toContain('调用参数');
    expect(resultBtn.textContent).toContain('query_metrics');
    expect(resultBtn.textContent).toContain('返回结果');

    callBtn.click();
    expect(callCollapse.querySelector('.chat-tool-msg-body .chat-tool-card__block-empty')?.textContent?.trim()).toBe('无调用参数');
    resultBtn.click();
    expect(resultCollapse.querySelector('.chat-tool-msg-body .chat-tool-card__block-empty')?.textContent?.trim()).toBe('无返回正文');
  });

  it('preserves expanded tool state across live updates of the same investigation and resets cleanly when switching investigationId (#1258)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const renderFor = (invId: string, outputText: string) => renderDetail(makeController({
      results: { items: [makeResult({ summary: `summary-${invId}` }, { id: `res-${invId}`, runId: 'shared-run-id' })], nextBefore: null },
      history: [makePartDoc({
        id: 'shared-msg-id', role: 'tool', runId: 'shared-run-id',
        fields: { name: 'get_instance_summary', tool_call_id: 'shared-call-id', content: outputText },
        part: { id: 'shared-part-id', type: 'tool_result', toolCallId: 'shared-call-id', name: 'get_instance_summary', content: outputText },
      })],
    }, { id: invId }), { detailTab: 'process' }, container);

    renderFor('inv-A', '{"instance":"mysql-a"}');
    const btnA = container.querySelector<HTMLButtonElement>('.chat-tool-msg-summary')!;
    expect(btnA.getAttribute('aria-expanded')).toBe('false');
    btnA.click();
    expect(btnA.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.chat-tool-msg-body')?.textContent).toContain('mysql-a');

    renderFor('inv-A', '{"instance":"mysql-a-updated"}');
    expect(container.querySelector<HTMLButtonElement>('.chat-tool-msg-summary')!.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.chat-tool-msg-body')?.textContent).toContain('mysql-a-updated');

    renderFor('inv-B', '{"instance":"mysql-b"}');
    const collapseB = container.querySelector<HTMLElement>('.chat-tool-msg-collapse')!;
    const btnB = collapseB.querySelector<HTMLButtonElement>(':scope > .chat-tool-msg-summary')!;
    expect(btnB.getAttribute('aria-expanded')).toBe('false');
    expect(collapseB.classList.contains('is-open')).toBe(false);
    expect(btnB.querySelector('.dsh-row-leading__chevron')?.getAttribute('data-expanded')).toBe('false');
    expect(collapseB.querySelector('.chat-tool-msg-body')).toBeNull();

    btnB.click();
    expect(btnB.getAttribute('aria-expanded')).toBe('true');
    expect(collapseB.classList.contains('is-open')).toBe(true);
    expect(collapseB.querySelector('.chat-tool-msg-body')?.textContent).toContain('mysql-b');
  });

  it('renders consistent root-cause verification and conflict badges across unverified, supported, verified, conflict, and legacy missing status (#1259)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const renderVer = (rootCauseVerification?: Record<string, unknown>, claims?: Array<Record<string, unknown>>) => {
      const controller = makeController({
        evidence: [{
          id: 'ev-1', investigationId: 'inv-1', requestId: 'req-1', runId: 'run-1', source: 'tool:call_1',
          summary: '监控指标（mysql.threads.running、mysql.innodb.lock_waits）：1 项有样本（mysql.threads.running），1 项缺失（mysql.innodb.lock_waits）',
          resources: [{ type: 'instance', id: 1 }], observedFrom: null, observedTo: null,
          collectedAt: '2026-12-22T10:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: '2026-12-29T10:00:00.000Z', status: 'available',
        }],
        results: {
          items: [makeResult({
            summary: '当前存在锁等待征兆，但根因仍待人工核实。',
            facts: [{ statement: '监控指标（mysql.threads.running）：1 项有样本', evidenceIds: ['ev-1'] }],
            claims: claims ?? [{ statement: '疑似慢查询导致连接堆积。', kind: 'inference', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: [] }],
            unresolvedQuestions: ['缺少慢日志原文。'],
            recommendations: [{ action: '补充慢查询日志后复核。', priority: 'medium' }],
            rootCauseVerification,
            createdAt: '2026-12-22T10:01:00.000Z',
          }, { id: 'res-1259' })],
          nextBefore: null,
        },
      }, { derivedRunState: 'completed', lastRequestReconciliation: null });
      renderDetail(controller, {}, container);
      return [...container.querySelectorAll('.inv-conclusion-head app-badge')].map(b => b.textContent?.trim() ?? '');
    };

    const verifiedBase = { from: '2026-12-22T09:50:00.000Z', to: '2026-12-22T10:00:00.000Z', evidenceIds: ['ev-1'], verifiedAt: '2026-12-22T10:05:00.000Z', verifiedBy: 1 };
    expect(renderVer({ status: 'unverified' })).toEqual(['根因待验证']);
    expect(renderVer({ status: 'supported', evidenceIds: ['ev-1'] })).toEqual(['有证据支持 · 待人工验证']);
    expect(renderVer({ ...verifiedBase, status: 'human_confirmed', method: '人工核对' })).toEqual(['人工已确认']);
    expect(renderVer({ ...verifiedBase, status: 'experimentally_verified', method: '复现验证' })).toEqual(['实验已验证']);
    expect(renderVer(undefined)).toEqual(['根因待验证']);
    expect(renderVer({ status: 'unverified' }, [{ statement: '存在冲突指标。', kind: 'inference', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: ['ev-2'] }]))
      .toEqual(['根因待验证', '证据冲突']);
  });

  it('hides raw SHA256/rejection codes on hero, surfaces step-2 warn & regenerate CTA, filters legacy boilerplate gaps, and explains disabled continuation', () => {
    const hash = 'aa2393bee9a2743f15d6be0b298a0050a731eae96242714126fb2c343a52255d';
    const onQuickContinue = vi.fn();
    const controller = makeController({
      continuationUnavailable: true,
      results: {
        items: [makeResult({
          summary: `模型最终输出未通过格式或证据引用校验；未发布判断与假设。原始输出 SHA256: ${hash}。`,
          unresolvedQuestions: [
            '以上仅表示工具检查与返回内容；观测范围、缺失或过期的证据仍需核对。',
            '模型分析未发布：最终输出格式、字段限制或本次有效证据引用不符合要求；原始回执已保留，不自动修复或重放。',
          ],
          execution: { state: 'completed', stopReason: 'completed', reasonCode: 'INVESTIGATION_ANALYSIS_REJECTED', source: 'runtime', rejectionReason: 'UNKNOWN_TOOL_CALL_ID' },
        })],
        nextBefore: null,
      },
    }, { derivedRunState: 'completed', lastRequestReconciliation: null });

    const evidenceView = renderDetail(controller, { detailTab: 'evidence', onQuickContinue });
    const text = evidenceView.textContent ?? '';
    expect(text).toContain('结论未发布');
    expect(text).toContain('系统校验拦截');
    expect(evidenceView.querySelector('[aria-label="调查闭环进度"]')?.textContent).toContain('形成结论（未发布）');
    expect(text).not.toContain('INVESTIGATION_ANALYSIS_REJECTED');
    expect(text).not.toContain(hash);
    expect(text).not.toContain('待现场核实');
    expect(text).not.toContain('去补充缺口线索');
    expect(evidenceView.querySelector('.inv-quick-followup')?.textContent).toContain('当前暂不可提交');

    const notesView = renderDetail(controller, { detailTab: 'notes', draft: '补充排查线索' });
    expect(notesView.textContent).toContain('当前暂不可提交：部分完成结果的实时快照尚未与最新版本同步');
    expect(notesView.querySelector('textarea[aria-label="继续调查"]')?.hasAttribute('disabled')).toBe(false);
    const submitBtn = [...notesView.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('提交新一轮分析'));
    expect(submitBtn?.hasAttribute('disabled')).toBe(true);
    const refreshBtn = notesView.querySelector<HTMLButtonElement>('.inv-continue-card .inv-banner-link');
    expect(refreshBtn?.textContent).toContain('立即刷新');
    refreshBtn?.click();
    expect(controller.select).toHaveBeenCalledWith('inv-1', null);

    const processView = renderDetail(controller, { detailTab: 'process' });
    expect(processView.textContent).toContain('校验拒发原因');
    expect(processView.textContent).toContain('UNKNOWN_TOOL_CALL_ID');
    expect(processView.textContent).toContain(`sha256:${hash}`);
  });

  it('renders numbered summary points, readonly command bar, deduplicated facts, KPI strip, unified evidence trigger, and omits false truncation on newlines', () => {
    const onEvidence = vi.fn();
    const onQuickContinue = vi.fn();
    const controller = makeController({
      evidence: [
        {
          id: 'ev-ssh', investigationId: 'inv-1', requestId: 'req-1', runId: 'run-1', source: 'tool:call_1',
          summary: 'Linux 现场快照：/ 81%（剩余 14.9 GiB，inode 6%）、/tpdata 69%；负载 8.18，Top 进程 observer（CPU 79.2%）',
          resources: [{ type: 'server', id: 72 }], observedFrom: null, observedTo: null,
          collectedAt: '2026-12-30T05:50:33.000Z', contentHash: 'b'.repeat(64), expiresAt: '2027-01-06T05:50:33.000Z', status: 'available',
        },
        {
          id: 'ev-alert', investigationId: 'inv-1', requestId: 'req-1', runId: 'run-1', source: 'tool:call_2',
          summary: '活跃告警：1 条 firing（#849，持续 23h 12m）',
          resources: [{ type: 'server', id: 72 }], observedFrom: null, observedTo: null,
          collectedAt: '2026-12-30T05:50:30.000Z', contentHash: 'c'.repeat(64), expiresAt: '2027-01-06T05:50:30.000Z', status: 'available',
        },
      ],
      results: {
        items: [makeResult({
          summary: '1. 异常现状：根分区 / 持续 81%（剩余 14.9 GiB）。\n2. 已排除：inode 仅 6%，未见耗尽。',
          facts: [
            { statement: '监控指标（linux.disk.usage-by-mount）：1 项有样本', evidenceIds: ['ev-ssh'] },
            { statement: '监控指标（linux.disk.usage-by-mount）：1 项有样本', evidenceIds: ['ev-alert'] },
          ],
          recommendations: [
            { action: '在主机执行 `du -xh --max-depth=2 / | sort -hr | head -n 20` 定位大目录。', priority: 'high' },
            { action: '切勿执行危险命令 `rm -rf /tmp/*`', priority: 'low' },
          ],
          execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
        })],
        nextBefore: null,
      },
    }, { derivedRunState: 'completed', resources: [{ type: 'server', id: 72, role: 'primary' }], lastRequestReconciliation: null });

    const container = renderDetail(controller, { detailTab: 'evidence', onEvidence, onQuickContinue });
    expect(container.querySelectorAll('.inv-summary-list .inv-summary-item')).toHaveLength(2);
    expect(container.querySelector('.investigation-full-result')).toBeNull();
    expect(container.querySelector('.inv-kpi-strip')?.textContent).toContain('81%');
    expect(container.querySelector('.inv-kpi-strip')?.textContent).toContain('14.9 GiB');
    expect(container.querySelector('.inv-kpi-strip')?.textContent).toContain('observer');
    // Only safe readonly command gets a copy bar; destructive rm -rf is strictly excluded
    const cmdCodes = [...container.querySelectorAll('.inv-cmd-code')].map(el => el.textContent?.trim());
    expect(cmdCodes).toEqual(['du -xh --max-depth=2 / | sort -hr | head -n 20']);
    // Duplicate fallback facts collapse cleanly and humanize metric prefix
    expect(container.querySelectorAll('.inv-facts-cards li')).toHaveLength(1);
    expect(container.querySelector('.inv-facts-cards')?.textContent).toContain('已归并 2 次同类采样');
    // Single unified evidence trigger in tab bar, no duplicate in hero actions
    expect([...container.querySelectorAll('.inv-hero-actions button')].filter(b => b.textContent?.includes('查看证据'))).toHaveLength(0);
    const evTrigger = container.querySelector<HTMLButtonElement>('.inv-evidence-trigger')!;
    expect(evTrigger.textContent?.trim()).toBe('查看证据（2）');
    evTrigger.click();
    expect(onEvidence).toHaveBeenCalledOnce();
    // No permanent right evidence column (Option B)
    expect(container.querySelector('.inv-evidence-col')).toBeNull();
  });
});
