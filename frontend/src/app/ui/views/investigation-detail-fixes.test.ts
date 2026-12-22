import { afterEach, describe, expect, it, vi } from 'vitest';
import { html, render } from 'lit';
import { renderInvestigationDetail } from './investigation-detail.ts';
import { handoffText } from '../components/investigation-handoff.ts';
import { InvestigationApiError, investigationErrorText } from '../controllers/investigation-api.ts';
import { workspaceReturnTo } from '../workbench-routing.ts';

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState({}, '', '/workbench');
  vi.restoreAllMocks();
});

function makeController(overrides: Record<string, unknown> = {}) {
  return {
    busy: false,
    detailLoading: false,
    forbidden: false,
    operationForbidden: false,
    acceptanceUnknown: false,
    continuationUnavailable: false,
    online: true,
    cancelRequested: false,
    evidence: [],
    history: [],
    historyBefore: null,
    snapshot: null,
    results: { items: [], nextBefore: null },
    select: vi.fn(),
    loadResults: vi.fn(),
    loadHistory: vi.fn(),
    continue: vi.fn(),
    cancel: vi.fn(),
    reopen: vi.fn(),
    refreshFacts: vi.fn(),
    refreshAfterWorkflow: vi.fn(),
    detail: {
      id: 'inv-1',
      sessionId: 'sess-1',
      title: 'MySQL Lock Alert',
      goal: 'Check active lock waits',
      profileId: 'ops',
      version: 3,
      lifecycle: 'open',
      problemStatus: 'unconfirmed',
      activeRequestId: null,
      resources: [{ type: 'instance', id: 1, role: 'primary' }],
      owner: { kind: 'user', id: 1 },
      canOperate: true,
      derivedRunState: 'partial',
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:05:00.000Z',
      context: {
        entry: {
          sourceEventIds: [12],
          returnTo: '/events?view=aggregate&eventId=12',
        },
      },
      lastRequestReconciliation: {
        requestId: '11111111-1111-4111-8111-111111111111',
        runId: 'run-1',
        state: 'partial',
        resolution: 'outcome_unknown',
        pendingOperationId: 'prov-op-99',
        usageStatus: 'partial',
        knownUsage: { inputTokens: 800, cachedInputTokens: 100, outputTokens: 250 },
        reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN',
      },
    },
    ...overrides,
  } as any;
}

describe('investigation-detail audit fixes', () => {
  it('returns to the frozen HertzBeat event and rejects an external return URL', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const controller = makeController();
    delete controller.detail.context;
    const renderDetail = () => render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {},
    }), container);
    const returnLink = () => container.querySelector('a[aria-label="返回来源页面"]')?.getAttribute('href');

    const returnTo = '/events?view=aggregate&hertzbeat=group:26';
    controller.detail.hertzBeatSource = { capturedAt: 1796746234762, returnTo, members: [] };
    renderDetail();
    expect(returnLink()).toBe(returnTo);

    controller.detail.hertzBeatSource.returnTo = '//external.example/events';
    renderDetail();
    expect(returnLink()).toBe('/workbench?workspaceTab=investigations');
  });

  it('keeps step 2 unfinished on partial/unknown results, exposes reconciliation info, and preserves entry returnTo', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const controller = makeController({
      results: {
        items: [{
          id: 'res-1',
          version: 1,
          requestId: '11111111-1111-4111-8111-111111111111',
          runId: 'run-1',
          result: {
            schemaVersion: 2,
            subject: { kind: 'resource', resource: { type: 'instance', id: 1 } },
            summary: '执行结果尚未确认',
            facts: [],
            claims: [],
            hypotheses: [],
            unresolvedQuestions: [],
            recommendations: [],
            problemStatus: 'unconfirmed',
            rootCauseVerification: { status: 'unverified' },
            execution: { state: 'partial', stopReason: 'error', reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN', source: 'runtime' },
            provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'partial' },
            createdAt: '2026-11-30T10:02:00.000Z',
          },
        }],
        nextBefore: null,
      },
    });
    controller.detail.derivedRunState = 'unknown';

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
    }), container);

    const text = container.textContent ?? '';
    expect(text).not.toContain('② 形成结论 ✓');
    expect(text).toContain('回执未知 · 待对账');
    expect(text).toContain('11111111-1111-4111-8111-111111111111');
    expect(text).toContain('prov-op-99');
    expect(text).toContain('输入 800');

    const backLink = container.querySelector<HTMLAnchorElement>('.inv-back-btn');
    expect(backLink?.getAttribute('href')).toBe('/events?view=aggregate&eventId=12');
    const usageLink = container.querySelector<HTMLAnchorElement>('a[href*="/settings/ai/usage?requestId="]');
    expect(usageLink?.getAttribute('href')).toContain('11111111-1111-4111-8111-111111111111');
  });

  it('offers clarification and leaves evidence and conclusion steps unfinished (#1122)', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const controller = makeController({
      results: { items: [{ id: 'clarification', version: 1, runId: 'run-1', result: {
        summary: '现有证据不足，无法判断资源健康、根因或恢复。',
        facts: [], claims: [], hypotheses: [], recommendations: [],
        unresolvedQuestions: ['请补充告警发生时间。'],
        execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' },
        createdAt: '2026-11-30T10:02:00.000Z',
      } }], nextBefore: null },
    });
    controller.detail.derivedRunState = 'completed';
    controller.detail.lastRequestReconciliation = null;
    const onJumpToGap = vi.fn();
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, onJumpToGap,
    }), container);

    expect(container.querySelector('.inv-title-row')?.textContent).toContain('待补充线索');
    expect(container.querySelector('.inv-conclusion-head')?.textContent).toContain('待补充线索');
    expect(container.querySelector('.inv-progress')?.textContent).not.toMatch(/证据采集 ✓|形成结论 ✓/);
    expect(container.querySelector('.inv-hero-actions')?.textContent).not.toContain('创建行动计划');
    expect(container.textContent).toContain('请补充告警发生时间。');
    container.querySelector<HTMLButtonElement>('.inv-next-btn')?.click();
    expect(onJumpToGap).toHaveBeenCalledWith(0);
  });

  it('exposes reopen action on closed investigation with zero action plans and triggers controller.reopen', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const controller = makeController();
    controller.detail.lifecycle = 'closed';

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
    }), container);

    const reopenButtons = Array.from(container.querySelectorAll('button')).filter((btn) => btn.textContent?.includes('重新打开调查'));
    expect(reopenButtons.length).toBeGreaterThan(0);
    reopenButtons[0].click();
    expect(controller.reopen).toHaveBeenCalledOnce();
  });

  it('filters process tab messages to the selected result runId and supports latestValidResult in handoffText', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const controller = makeController({
      history: [
        { id: 'm1', role: 'assistant', runId: 'run-1', content: 'Run 1 message only', timestamp: '2026-11-30T10:01:00.000Z' },
        { id: 'm2', role: 'assistant', runId: 'run-2', content: 'Run 2 message hidden', timestamp: '2026-11-30T10:03:00.000Z' },
      ],
      results: {
        items: [{
          id: 'res-1',
          version: 1,
          requestId: 'req-1',
          runId: 'run-1',
          result: {
            schemaVersion: 2,
            subject: { kind: 'resource', resource: { type: 'instance', id: 1 } },
            summary: 'Run 1 valid conclusion',
            facts: [{ statement: 'Observed wait', evidenceIds: ['ev-1'] }],
            claims: [{ statement: 'Lock contention', kind: 'inference', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: [] }],
            hypotheses: [],
            unresolvedQuestions: [],
            recommendations: [],
            problemStatus: 'unconfirmed',
            rootCauseVerification: { status: 'unverified' },
            execution: { state: 'completed', stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
            provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: { query_metrics: '1.0.0' }, usageStatus: 'available' },
            createdAt: '2026-11-30T10:02:00.000Z',
          },
        }],
        nextBefore: null,
      },
    });

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'process',
    }), container);

    const text = container.textContent ?? '';
    expect(text).toContain('Run 1 message only');
    expect(text).not.toContain('Run 2 message hidden');
    expect(text).not.toContain('7:30');

    const handoff = handoffText(controller.detail, undefined, controller.results.items[0]);
    expect(handoff).toContain('Run 1 valid conclusion');
    expect(investigationErrorText(new InvestigationApiError(409, 'INVESTIGATION_PROVIDER_UNKNOWN'))).toContain('模型请求回执仍未确认');
  });

  it('preserves requestedResultVersion on refresh, isolates missing historical run messages, keeps /server-detail returnTo, and avoids false invalid-version disclaimer in handoff', () => {
    expect(workspaceReturnTo('/server-detail?id=7')).toBe('/server-detail?id=7');

    const container = document.createElement('div');
    document.body.append(container);
    const v1 = {
      id: 'res-1', version: 1, requestId: 'req-1', runId: 'run-1',
      result: {
        schemaVersion: 2, subject: { kind: 'resource', resource: { type: 'server', id: 7 } },
        summary: 'V1 valid root analysis', facts: [{ statement: 'F1', evidenceIds: ['ev-1'] }],
        claims: [{ statement: 'C1 confirmed observation', kind: 'inference', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: [] }],
        hypotheses: [{ statement: 'H1 hypothesis', status: 'unknown', supportingEvidenceIds: [], contradictingEvidenceIds: [] }],
        unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
        rootCauseVerification: { status: 'unverified' },
        execution: { state: 'completed', stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
        provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'available' },
        createdAt: '2026-11-30T10:00:00.000Z',
      },
    };
    const v2 = { ...v1, id: 'res-2', version: 2, requestId: 'req-2', runId: 'run-2', result: { ...v1.result, summary: 'V2 latest summary' } };
    const controller = makeController({
      results: { items: [v2, v1], nextBefore: null },
      history: [{ id: 'm22', runId: 'run-2', role: 'assistant', content: 'V22 only message' }],
      historyBefore: 'cursor-1',
    });

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      selectedResultVersion: 1,
      detailTab: 'process',
    }), container);

    expect(container.textContent).not.toContain('V22 only message');
    const emptyState = container.querySelector('app-empty-state') as any;
    expect(emptyState?.title).toBe('尚未加载第 1 版过程消息');
    container.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    expect(controller.select).toHaveBeenCalledWith('inv-1', 1);

    const histHandoff = handoffText(controller.detail, v1 as any, v2 as any);
    expect(histHandoff).not.toContain('当前选中版本 V1 无有效定论');
    expect(histHandoff).toContain('C1 confirmed observation');
    expect(histHandoff).toContain('H1 hypothesis');
    expect(histHandoff).toContain('/workbench?investigation=inv-1&resultVersion=1');
  });

  it('distinguishes pre-request (0-call available), post-usage, unknown/partial, and legacy CONTEXT_UNRECOVERABLE stop reasons in process tab', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const makeCtxController = (
      summary: string,
      usageStatus: 'unavailable' | 'partial' | 'available',
      reconciliation?: Record<string, unknown> | null,
      dispatchStatus?: 'not_sent' | 'dispatched' | 'unknown',
    ) => {
      const controller = makeController({
        results: {
          items: [{
            id: 'res-ctx', version: 1, requestId: 'req-ctx', runId: 'run-ctx',
            result: {
              schemaVersion: 2, subject: { kind: 'resource', resource: { type: 'instance', id: 1 } },
              summary, facts: [], claims: [], hypotheses: [], unresolvedQuestions: [], recommendations: [],
              problemStatus: 'unconfirmed', rootCauseVerification: { status: 'unverified' },
              execution: {
                state: 'failed', stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime',
                ...(dispatchStatus ? { dispatchStatus } : {}),
              },
              provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus },
              createdAt: '2026-11-30T10:00:00.000Z',
            },
          }],
          nextBefore: null,
        },
      });
      controller.detail.lastRequestReconciliation = reconciliation === undefined ? null : reconciliation;
      return controller;
    };

    // 1. Pre-request 0-call (backend emits dispatchStatus: 'not_sent' and usageStatus: 'available' with 0 known tokens).
    render(renderInvestigationDetail(makeCtxController(
      '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）。',
      'available',
      {
        requestId: 'req-ctx', runId: 'run-ctx', state: 'failed', resolution: 'failed',
        usageStatus: 'available',
        knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        reasonCode: 'CONTEXT_UNRECOVERABLE',
      },
      'not_sent',
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(container.textContent).toContain('模型请求未发送，本次未消耗额度');
    expect(container.textContent).not.toContain('此前已发生的模型调用与用量已按实结算');

    // 1b. R4-saved zero-token dispatched result whose legacy summary falsely wrote "模型请求未发送":
    // neither with dispatchStatus='dispatched' nor without dispatchStatus may 停止原因 display "模型请求未发送".
    const readDisplayedStopReason = () => [...container.querySelectorAll('dt')]
      .find(el => el.textContent?.trim() === '停止原因')?.nextElementSibling?.textContent?.trim() ?? '';

    render(renderInvestigationDetail(makeCtxController(
      '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试。',
      'available',
      null,
      'dispatched',
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(readDisplayedStopReason()).toContain('此前已发生的模型调用与用量已按实结算');
    expect(readDisplayedStopReason()).not.toContain('模型请求未发送');

    render(renderInvestigationDetail(makeCtxController(
      '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试。',
      'available',
      null,
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(readDisplayedStopReason()).toContain('无法确认是否已发送请求');
    expect(readDisplayedStopReason()).not.toContain('模型请求未发送');

    // 2. Post-usage (>=1 settled call).
    render(renderInvestigationDetail(makeCtxController(
      '后续上下文预算校验未通过，执行已中止（此前已发生的模型调用与用量已按实结算）。',
      'available',
      {
        requestId: 'req-ctx', runId: 'run-ctx', state: 'failed', resolution: 'failed',
        usageStatus: 'available',
        knownUsage: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 20 },
        reasonCode: 'CONTEXT_UNRECOVERABLE',
      },
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(container.textContent).toContain('此前已发生的模型调用与用量已按实结算');
    expect(container.textContent).not.toContain('模型请求未发送，本次未消耗额度');

    // 3. Unknown / partial usage (with confirmed dispatch: must state BOTH dispatched AND unknown usage).
    render(renderInvestigationDetail(makeCtxController(
      '后续上下文预算校验未通过，执行已中止（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本记录，勿自动重放）。',
      'partial',
      {
        requestId: 'req-ctx', runId: 'run-ctx', state: 'failed', resolution: 'outcome_unknown',
        usageStatus: 'partial',
        knownUsage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 0 },
        reasonCode: 'CONTEXT_UNRECOVERABLE',
      },
      'dispatched',
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(readDisplayedStopReason()).toContain('此前已发送模型请求');
    expect(readDisplayedStopReason()).toContain('存在未确认回执或未知用量');
    expect(readDisplayedStopReason()).not.toContain('模型请求未发送');
    expect(readDisplayedStopReason()).not.toContain('已按实结算');

    // 4. Legacy record missing execution details.
    render(renderInvestigationDetail(makeCtxController(
      '历史记录缺少执行与用量明细，无法确认是否已发送模型请求。',
      'unavailable',
      null,
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(container.textContent).toContain('缺少执行与用量明细');
    expect(container.textContent).not.toContain('模型请求未发送');
    expect(container.textContent).not.toContain('已按实结算');

    // 5. Pre-upgrade generic summary (usageStatus: 'available', no explicit dispatch sentence):
    // ordinary viewer and unrelated reconciliation must NOT falsely display "模型请求未发送".
    render(renderInvestigationDetail(makeCtxController(
      '执行未完成，请核对停止原因与已保留的检查记录。\n已保留 0 项检查记录；根因与业务恢复尚未验证。',
      'available',
      null,
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(container.textContent).toContain('无法确认是否已发送请求');
    expect(container.textContent).not.toContain('模型请求未发送');

    render(renderInvestigationDetail(makeCtxController(
      '执行未完成，请核对停止原因与已保留的检查记录。\n已保留 0 项检查记录；根因与业务恢复尚未验证。',
      'available',
      {
        requestId: 'req-other', runId: 'run-other', state: 'failed', resolution: 'failed',
        usageStatus: 'available',
        knownUsage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 3000 },
        reasonCode: 'CONTEXT_UNRECOVERABLE',
      },
    ), {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, detailTab: 'process',
    }), container);
    expect(container.textContent).toContain('无法确认是否已发送请求');
    expect(container.textContent).not.toContain('模型请求未发送');
  });

  it('renders three independent progress facts and does not check off conclusion on empty/no-evidence completed results', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const controller = makeController({
      results: {
        items: [{
          id: 'empty-res',
          version: 1,
          runId: 'run-empty',
          result: {
            summary: '已完成但尚无有效事实或结论。',
            facts: [],
            claims: [],
            hypotheses: [],
            unresolvedQuestions: [],
            recommendations: [],
            problemStatus: 'unconfirmed',
            rootCauseVerification: { status: 'unverified' },
            execution: { state: 'completed', source: 'runtime' },
            createdAt: '2026-12-13T10:00:00.000Z',
          },
        }],
        nextBefore: null,
      },
    });
    controller.detail.derivedRunState = 'completed';
    controller.detail.lastRequestReconciliation = null;

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
    }), container);

    const text = container.textContent ?? '';
    expect(text).not.toContain('② 形成结论 ✓');
    expect(text).toContain('本轮执行：已生成');
    expect(text).toContain('原因判断：原因待证');
    expect(text).toContain('恢复验证：未复测');
  });

  it('distinguishes not_improved, insufficient_evidence, recovered pending confirmation, and in_progress without retest (P1 #12)', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const renderWith = (problemStatus: string, latestRetest?: any) => {
      const controller = makeController();
      controller.detail.problemStatus = problemStatus;
      controller.detail.latestRetest = latestRetest ?? null;
      render(renderInvestigationDetail(controller, {
        permissions: new Set(['*']),
        draft: '',
        onDraft: () => {},
        onContinue: () => {},
        onEvidence: () => {},
      }), container);
      return container.textContent ?? '';
    };

    expect(renderWith('in_progress', null)).toContain('恢复验证：处理中（未复测）');
    expect(renderWith('in_progress', { version: 2, scopeVersion: 's1', conclusion: 'not_improved', gaps: [], createdAt: '2026-12-13T10:00:00Z', stale: false }))
      .toContain('恢复验证：复测未改善');
    expect(renderWith('unconfirmed', { version: 3, scopeVersion: 's1', conclusion: 'insufficient_evidence', gaps: ['INSUFFICIENT_SAMPLES'], createdAt: '2026-12-13T10:00:00Z', stale: false }))
      .toContain('恢复验证：复测证据不足');
    expect(renderWith('unconfirmed', { version: 4, scopeVersion: 's1', conclusion: 'recovered', gaps: [], createdAt: '2026-12-13T10:00:00Z', stale: false }))
      .toContain('恢复验证：观测已恢复（待人工确认）');
    // Stale retest from an older scopeVersion must not override current recovery status
    expect(renderWith('unconfirmed', { version: 4, scopeVersion: 'old', conclusion: 'recovered', gaps: [], createdAt: '2026-12-13T10:00:00Z', stale: true }))
      .toContain('恢复验证：未复测');
  });

  it('demotes retired action-plan CTAs, wires DB -> SQL Workbench returnTo, unifies HertzBeat sources, and exposes top-bar close (#1161)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const onRequestClose = vi.fn();
    const controller = makeController({
      results: {
        items: [{
          id: 'res-sql-1',
          version: 1,
          runId: 'run-1',
          result: {
            schemaVersion: 2,
            subject: { kind: 'resource', resource: { type: 'instance', id: 1 } },
            summary: 'MySQL 主库存在慢查询阻塞。',
            facts: [{ statement: '连接池打满', evidenceIds: [] }],
            claims: [],
            hypotheses: [],
            unresolvedQuestions: [],
            recommendations: [{ action: '检查慢查询并受控处置', priority: 'high' }],
            problemStatus: 'unconfirmed',
            rootCauseVerification: { status: 'unverified' },
            execution: { state: 'completed', source: 'runtime' },
            createdAt: '2026-12-15T01:00:00Z',
          },
        }],
        nextBefore: null,
      },
    });
    controller.detail.derivedRunState = 'completed';
    controller.detail.resources = [
      { type: 'instance', id: 1, role: 'primary' },
      { type: 'instance', id: 9, role: 'related' },
    ];
    controller.detail.hertzBeatSource = {
      eventId: 'alert:42',
      returnTo: '/events?view=active&hertzbeat=alert:42',
      members: [{ id: 'alert:42', title: '连接池满' }],
    };

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['chat:view', 'alert:view', 'instance:query', 'operations:actions:view', 'operations:actions:propose']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      onRequestClose,
      detailTab: 'actions',
    }), container);

    // Retired demo action CTAs are removed
    expect(container.textContent).not.toContain('创建行动计划');
    expect(container.textContent).not.toContain('整理行动计划');

    // Database investigation wires SQL Workbench CTA with encoded returnTo
    const sqlLinks = [...container.querySelectorAll<HTMLAnchorElement>('a[href^="/sql-console?"]')];
    expect(sqlLinks.length).toBeGreaterThanOrEqual(2);
    expect(sqlLinks[0].getAttribute('href')).toBe('/sql-console?instanceId=1&returnTo=%2Fworkbench%3Finvestigation%3Dinv-1');
    expect(sqlLinks.some(a => a.getAttribute('href') === '/sql-console?instanceId=9&returnTo=%2Fworkbench%3Finvestigation%3Dinv-1')).toBe(true);

    // Unified HertzBeat + legacy source events in metadata bar
    const hbLink = [...container.querySelectorAll<HTMLAnchorElement>('.inv-meta a')]
      .find(a => /\/events\?view=active&hertzbeat=alert(?:%3A|:)42/.test(a.getAttribute('href') ?? ''));
    expect(hbLink).not.toBeNull();
    expect(hbLink?.textContent).toContain('告警 #42');
    expect(container.querySelector('.inv-meta')?.textContent).toContain('事件 #12');

    // Top-bar 关闭调查 button is active and invokes onRequestClose
    const closeBtn = [...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')].find(b => b.textContent?.trim() === '关闭调查')!;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.disabled).toBe(false);
    closeBtn.click();
    expect(onRequestClose).toHaveBeenCalledOnce();

    // Active run disables top-bar close with tooltip
    controller.detail.activeRequestId = 'req-running';
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['chat:view', 'alert:view']),
      draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, onRequestClose,
    }), container);
    const disabledClose = [...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')].find(b => b.textContent?.trim() === '关闭调查')!;
    expect(disabledClose.disabled).toBe(true);
    expect(disabledClose.title).toContain('分析进行中');

    // Closed investigation hides top-bar close button
    controller.detail.activeRequestId = null;
    controller.detail.lifecycle = 'closed';
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['chat:view']),
      draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {}, onRequestClose,
    }), container);
    expect([...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')].some(b => b.textContent?.trim() === '关闭调查')).toBe(false);
  });

  it('shows live active phase/tool progress in Hero banner, focuses Tab 2 on disposal/retest, unifies Tab 3 continue card, and uses friendly resource names (#1162)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const onDetailTab = vi.fn();
    const onContinueMode = vi.fn();
    const onOpenHandoff = vi.fn();
    const onOpenCaseTools = vi.fn();
    const controller = makeController({
      snapshot: {
        investigationId: 'inv-1', watermark: 3, documents: [],
        metadata: { version: 3, lifecycle: 'open', problemStatus: 'unconfirmed' },
        runs: [{ requestId: 'req-live', runId: 'run-live', state: 'running', resolution: 'known' }],
        projection: {
          runs: {
            'run-live': {
              version: 1, runId: 'run-live', attempt: 1, sequence: 3, phase: 'tools', runState: 'running',
              parts: [
                {
                  messageId: 'm1',
                  part: {
                    id: 'tc-1', type: 'tool_call', source: 'fact', status: 'completed',
                    call: { id: 'c1', type: 'function', function: { name: 'query_metrics', arguments: '{}' } },
                    tool: { toolCallId: 'c1', name: 'query_metrics', phase: 'settled', occurredAt: 1000, outcome: 'ok' },
                  },
                },
                {
                  messageId: 'm1',
                  part: {
                    id: 'tc-2', type: 'tool_call', source: 'fact', status: 'partial',
                    call: { id: 'c2', type: 'function', function: { name: 'read_mysql_activity', arguments: '{}' } },
                    tool: { toolCallId: 'c2', name: 'read_mysql_activity', phase: 'running', occurredAt: 2000 },
                  },
                },
              ],
            },
          },
          documents: [],
        },
        evidenceIds: [], truncated: false, nextBefore: null,
      },
      results: {
        items: [{
          id: 'res-2', version: 2, requestId: 'req-0', runId: 'run-0',
          result: {
            summary: '初步发现锁等待。', facts: [], claims: [], hypotheses: [],
            unresolvedQuestions: ['是否刚做过 DDL 变更？'],
            recommendations: [], problemStatus: 'unconfirmed',
            rootCauseVerification: { status: 'unverified' },
            execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
            provenance: { modelVersion: 'deepseek', promptVersion: 'ops@5', toolVersions: {}, usageStatus: 'available' },
            createdAt: '2026-12-16T00:00:00.000Z',
          },
        }],
        nextBefore: null,
      },
    });
    controller.detail.activeRequestId = 'req-live';
    controller.detail.lastRequestReconciliation = null;

    // 1. Running Hero banner shows live tool progress + jump to process + friendly resource name (no bare instance:1)
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']), resourceNames: { 'instance:1': '交易核心 MySQL' },
      draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {},
      detailTab: 'evidence', onDetailTab, onOpenHandoff, onOpenCaseTools,
    }), container);
    const meta = container.querySelector('.inv-meta')!;
    expect(meta.textContent).toContain('交易核心 MySQL');
    expect(meta.textContent).not.toContain('instance:1');
    const banner = container.querySelector('[aria-label="运行中进度"]')!;
    expect(banner.textContent).toContain('执行只读取证工具');
    expect(banner.textContent).toContain('读取 MySQL 会话与锁链');
    expect(banner.textContent).toContain('已完成 1 项取证');
    banner.querySelector<HTMLButtonElement>('button')!.click();
    expect(onDetailTab).toHaveBeenCalledWith('process');

    // Hero secondary actions trigger Handoff & Case Tools drawers
    const heroButtons = [...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')];
    heroButtons.find(b => b.textContent?.trim() === '交接草案')!.click();
    heroButtons.find(b => b.textContent?.trim() === '案例与关联')!.click();
    expect(onOpenHandoff).toHaveBeenCalledOnce();
    expect(onOpenCaseTools).toHaveBeenCalledOnce();

    // 2. Tab 2 (处置与复测) contains workflow + SQL + read-only history, NO handoff/case clutter
    controller.detail.activeRequestId = null;
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']), resourceNames: { 'instance:1': '交易核心 MySQL' },
      draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {},
      detailTab: 'actions', onDetailTab,
    }), container);
    expect(container.querySelector('investigation-workflow')).not.toBeNull();
    expect(container.querySelector('investigation-handoff')).toBeNull();
    expect(container.querySelector('investigation-operation-context')).toBeNull();

    // 3. Tab 3 (补充与协作) renders ONE unified 继续排查 card switching cleanly between freeform and gap supplement
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {},
      detailTab: 'notes', continueMode: 'freeform', onContinueMode,
    }), container);
    expect(container.querySelectorAll('.inv-continue-card')).toHaveLength(1);
    expect(container.querySelector('investigation-supplement')).toBeNull();
    expect(container.querySelector('textarea[aria-label="继续调查"]')).not.toBeNull();
    const gapToggle = [...container.querySelectorAll<HTMLButtonElement>('.inv-mode-switch button')].find(b => b.textContent?.includes('针对缺口补充'))!;
    gapToggle.click();
    expect(onContinueMode).toHaveBeenCalledWith('gap');

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {},
      detailTab: 'notes', continueMode: 'gap', onContinueMode,
    }), container);
    expect(container.querySelector('investigation-supplement')).not.toBeNull();
    expect(container.querySelector('textarea[aria-label="继续调查"]')).toBeNull();
  });

  it('does not misreport finished hydrated tool as current tool or preparing phase, and labels round vs lifecycle badges (#1162)', () => {
    const controller = makeController({
      snapshot: {
        investigationId: 'inv-1',
        watermark: 3,
        documents: [],
        metadata: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' },
        runs: [{ requestId: 'req-hydrated', runId: 'run-hydrated', state: 'running', resolution: 'known' }],
        projection: {
          runs: {
            'run-hydrated': {
              runId: 'run-hydrated',
              phase: 'preparing',
              parts: [
                {
                  messageId: 'm-1',
                  part: {
                    id: 'p-call-1',
                    type: 'tool_call',
                    status: 'completed',
                    durable: { kind: 'mysql', reference: 'm-1' },
                    call: { id: 'tc-1', type: 'function', function: { name: 'read_mysql_activity', arguments: '{}' } },
                    tool: { name: 'read_mysql_activity', phase: 'persisted' },
                  },
                },
                {
                  messageId: 'm-2',
                  part: {
                    id: 'p-res-1',
                    type: 'tool_result',
                    toolCallId: 'tc-1',
                    status: 'completed',
                  },
                },
              ],
            },
          },
        },
        evidenceIds: [],
        results: [],
        truncated: false,
        nextBefore: null,
      },
    });
    controller.detail.activeRequestId = 'req-hydrated';
    controller.detail.lastRequestReconciliation = null;

    const container = document.createElement('div');
    const onDismiss = vi.fn();
    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {},
      detailTab: 'evidence',
      entryStartBlockedNotice: '该来源已关联已有调查且资源范围发生变化，未自动调用模型。',
      onDismissEntryStartBlockedNotice: onDismiss,
    }), container);

    const banner = container.querySelector('[aria-label="运行中进度"]')!;
    expect(banner.textContent).toContain('实时阶段未同步');
    expect(banner.textContent).toContain('最近一次取证：读取 MySQL 会话与锁链');
    expect(banner.textContent).not.toContain('当前步骤：准备上下文');
    expect(banner.textContent).not.toContain('当前工具：');

    const titleRow = container.querySelector('.inv-title-row')!;
    const chips = [...titleRow.querySelectorAll('.inv-state-chip')];
    expect(chips[0]?.querySelector('.inv-state-label')?.textContent).toBe('本轮');
    expect(chips[0]?.querySelector('app-badge')?.textContent?.trim()).toBe('调查中');
    expect(chips[1]?.querySelector('.inv-state-label')?.textContent).toBe('调查');
    expect(chips[1]?.querySelector('app-badge')?.textContent?.trim()).toBe('进行中');

    expect(container.textContent).toContain('未自动调用模型');
    const dismissBtn = [...container.querySelectorAll<HTMLButtonElement>('.inv-banner-link')].find(b => b.textContent?.trim() === '知道了')!;
    dismissBtn.click();
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('hides outcome_unknown and usage-reconciliation warning banners during active running/queued execution (#1257)', () => {
    const container = document.body.appendChild(document.createElement('div'));

    // 1. Active running request with in-flight provider operation and non-available usageStatus
    const runningController = makeController({
      snapshot: {
        investigationId: 'inv-1',
        watermark: 2,
        documents: [],
        metadata: { version: 3, lifecycle: 'open', problemStatus: 'unconfirmed' },
        runs: [{ requestId: 'req-running-1', runId: 'run-running-1', state: 'running', resolution: 'known' }],
        projection: { runs: {}, documents: [] },
        evidenceIds: [],
        truncated: false,
        nextBefore: null,
      },
    });
    runningController.detail.activeRequestId = 'req-running-1';
    runningController.detail.derivedRunState = 'running';
    runningController.detail.lastRequestReconciliation = {
      requestId: 'req-running-1',
      runId: 'run-running-1',
      state: 'running',
      resolution: null,
      pendingOperationId: 'prov-in-flight-1',
      usageStatus: 'unavailable',
      knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      reasonCode: null,
    };

    render(renderInvestigationDetail(runningController, {
      permissions: new Set(['*']),
      draft: '补充线索',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'notes',
    }), container);

    expect(container.querySelector('[aria-label="运行中进度"]')).not.toBeNull();
    expect(container.textContent).not.toContain('上一次模型请求回执状态未知');
    expect(container.textContent).not.toContain('最近一次请求的用量回执处于部分/未完全确认状态');
    expect(container.textContent).not.toContain('存在未决模型请求回执');

    // 2. Active running/queued state even if a stale/in-flight reconciliation payload still carries outcome_unknown
    for (const activeState of ['running', 'queued'] as const) {
      runningController.detail.derivedRunState = activeState;
      runningController.snapshot.runs = activeState === 'running'
        ? [{ requestId: 'req-running-1', runId: 'run-running-1', state: 'running', resolution: 'known' }]
        : [];
      runningController.detail.lastRequestReconciliation = {
        requestId: 'req-running-1',
        runId: 'run-running-1',
        state: activeState,
        resolution: 'outcome_unknown',
        pendingOperationId: 'prov-stale-1',
        usageStatus: 'partial',
        knownUsage: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 50 },
        reasonCode: null,
      };

      render(renderInvestigationDetail(runningController, {
        permissions: new Set(['*']),
        draft: '补充线索',
        onDraft: () => {},
        onContinue: () => {},
        onEvidence: () => {},
        detailTab: 'notes',
      }), container);

      expect(container.querySelector('[aria-label="运行中进度"]')).not.toBeNull();
      expect(container.textContent).not.toContain('上一次模型请求回执状态未知');
      expect(container.textContent).not.toContain('最近一次请求的用量回执处于部分/未完全确认状态');
      expect(container.textContent).not.toContain('存在未决模型请求回执');
    }
  });

  it('keeps fail-closed outcome_unknown warning banner, submit lock, and ledger link for settled/interrupted requests (#1257)', () => {
    const container = document.body.appendChild(document.createElement('div'));

    // 1. Settled failed/interrupted request with reconciliation.resolution === 'outcome_unknown'
    const failedUnknownController = makeController();
    failedUnknownController.detail.activeRequestId = null;
    failedUnknownController.detail.derivedRunState = 'failed';
    failedUnknownController.detail.lastRequestReconciliation = {
      requestId: '99999999-9999-4999-8999-999999999999',
      runId: 'run-interrupted-1',
      state: 'failed',
      resolution: 'outcome_unknown',
      pendingOperationId: 'prov-op-interrupted',
      usageStatus: 'partial',
      knownUsage: { inputTokens: 640, cachedInputTokens: 0, outputTokens: 120 },
      reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN',
    };

    render(renderInvestigationDetail(failedUnknownController, {
      permissions: new Set(['*']),
      draft: '尝试继续提交',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'notes',
    }), container);

    expect(container.querySelector('[aria-label="运行中进度"]')).toBeNull();
    expect(container.textContent).toContain('上一次模型请求回执状态未知，系统已锁定继续提交（不会自动重放以免重复扣费）。');
    expect(container.textContent).toContain('99999999-9999-4999-8999-999999999999');
    expect(container.textContent).toContain('prov-op-interrupted');
    expect(container.textContent).toContain('存在未决模型请求回执');
    const usageLink = container.querySelector<HTMLAnchorElement>('a[href*="/settings/ai/usage?requestId="]');
    expect(usageLink?.getAttribute('href')).toContain('99999999-9999-4999-8999-999999999999');
    const submitBtn = [...container.querySelectorAll<HTMLButtonElement>('.inv-continue-actions button')]
      .find(btn => btn.textContent?.includes('提交新一轮分析'))!;
    expect(submitBtn).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);

    // 2. Settled completed request with partial/unconfirmed usage (not outcome_unknown) still shows usage notice without locking submit
    const partialUsageController = makeController();
    partialUsageController.detail.activeRequestId = null;
    partialUsageController.detail.derivedRunState = 'completed';
    partialUsageController.detail.lastRequestReconciliation = {
      requestId: '88888888-8888-4888-8888-888888888888',
      runId: 'run-completed-1',
      state: 'completed',
      resolution: 'completed',
      pendingOperationId: null,
      usageStatus: 'unavailable',
      knownUsage: null,
      reasonCode: 'RUNTIME_RESPONSE_READY',
    };

    render(renderInvestigationDetail(partialUsageController, {
      permissions: new Set(['*']),
      draft: '继续补充调查',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'notes',
    }), container);

    expect(container.textContent).toContain('最近一次请求的用量回执处于部分/未完全确认状态。');
    expect(container.textContent).not.toContain('上一次模型请求回执状态未知');
    const unlockedBtn = [...container.querySelectorAll<HTMLButtonElement>('.inv-continue-actions button')]
      .find(btn => btn.textContent?.includes('提交新一轮分析'))!;
    expect(unlockedBtn.disabled).toBe(false);
  });

  it('preserves fail-closed warning banner, ledger link, and submit lock for cancelled-retry orphan running state when activeRequestId is null (#1257)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const orphanController = makeController({
      snapshot: {
        investigationId: 'inv-1',
        watermark: 2,
        documents: [],
        metadata: { version: 3, lifecycle: 'open', problemStatus: 'unconfirmed' },
        runs: [{ requestId: '66666666-6666-4666-8666-666666666666', runId: 'run-orphan-1', state: 'running', resolution: 'known' }],
        projection: { runs: {}, documents: [] },
        evidenceIds: [],
        truncated: false,
        nextBefore: null,
      },
    });
    orphanController.detail.activeRequestId = null;
    orphanController.detail.derivedRunState = 'running';
    orphanController.detail.lastRequestReconciliation = {
      requestId: '66666666-6666-4666-8666-666666666666',
      runId: 'run-orphan-1',
      state: 'running',
      resolution: 'outcome_unknown',
      pendingOperationId: 'prov-orphan-1',
      usageStatus: 'unavailable',
      knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      reasonCode: null,
    };

    render(renderInvestigationDetail(orphanController, {
      permissions: new Set(['*']),
      draft: '尝试在取消重试孤儿态继续提交',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'notes',
    }), container);

    expect(container.querySelector('[aria-label="运行中进度"]')).toBeNull();
    expect(container.textContent).toContain('上一次模型请求回执状态未知，系统已锁定继续提交（不会自动重放以免重复扣费）。');
    expect(container.textContent).toContain('66666666-6666-4666-8666-666666666666');
    expect(container.textContent).toContain('prov-orphan-1');
    expect(container.textContent).toContain('存在未决模型请求回执');
    const usageLink = container.querySelector<HTMLAnchorElement>('a[href*="/settings/ai/usage?requestId="]');
    expect(usageLink?.getAttribute('href')).toContain('66666666-6666-4666-8666-666666666666');

    const startBtn = [...container.querySelectorAll<HTMLButtonElement>('.inv-hero-actions button')]
      .find(btn => btn.textContent?.trim() === '开始分析')!;
    expect(startBtn).toBeTruthy();
    expect(startBtn.disabled).toBe(true);

    const submitBtn = [...container.querySelectorAll<HTMLButtonElement>('.inv-continue-actions button')]
      .find(btn => btn.textContent?.includes('提交新一轮分析'))!;
    expect(submitBtn).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);
  });

  it('toggles tool call arguments, tool results, and inline tool cards independently in the process tab with synced aria-expanded and chevron state (#1258)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const runId = 'run-1258';
    const sensitiveKey = ['pass', 'word'].join('');
    const syntheticSensitiveValue = ['sample', 'redacted', 'val'].join('-');
    const toolCallDoc = {
      version: 1 as const,
      id: 'msg-call-1',
      role: 'assistant' as const,
      runId,
      source: 'fact' as const,
      status: 'completed' as const,
      durable: { kind: 'checkpoint' as const, reference: 'msg-call-1' },
      projectionMessageId: 'msg-call-1',
      parts: [{
        id: 'msg-call-1/part/0',
        type: 'tool_call' as const,
        source: 'fact' as const,
        status: 'completed' as const,
        durable: { kind: 'checkpoint' as const, reference: 'msg-call-1' },
        generation: 'ended' as const,
        call: {
          id: 'call_summary_1',
          type: 'function' as const,
          function: {
            name: 'get_instance_summary',
            arguments: JSON.stringify({ instance_id: 1, [sensitiveKey]: syntheticSensitiveValue }),
          },
        },
      }],
      legacy: { id: 'msg-call-1', role: 'assistant', runId, content: '' },
    };
    const toolResultDoc = {
      version: 1 as const,
      id: 'msg-result-1',
      role: 'tool' as const,
      runId,
      source: 'fact' as const,
      status: 'completed' as const,
      durable: { kind: 'checkpoint' as const, reference: 'msg-result-1' },
      projectionMessageId: 'msg-result-1',
      parts: [{
        id: 'msg-result-1/part/0',
        type: 'tool_result' as const,
        source: 'fact' as const,
        status: 'completed' as const,
        durable: { kind: 'checkpoint' as const, reference: 'msg-result-1' },
        generation: 'ended' as const,
        toolCallId: 'call_metrics_1',
        name: 'query_metrics',
        content: '{"status":"ok","cpu":73.5,"note":"<img src=x onerror=alert(1)>"}',
      }],
      legacy: { id: 'msg-result-1', role: 'tool', runId, name: 'query_metrics', tool_call_id: 'call_metrics_1', content: '{"status":"ok","cpu":73.5,"note":"<img src=x onerror=alert(1)>"}' },
    };
    const inlineAssistantMsg = {
      id: 'msg-inline-1',
      role: 'assistant',
      runId,
      content: [
        { type: 'text', text: '并行只读检查' },
        { type: 'toolcall', id: 'inline-call-1', name: 'read_host_metrics', arguments: '{"serverId":3}' },
        { type: 'toolresult', toolCallId: 'inline-result-2', name: 'list_active_alerts', text: 'active_alerts: 2' },
      ],
    };

    const controller = makeController({
      results: {
        items: [{
          id: 'res-1258',
          version: 1,
          runId,
          result: {
            summary: '调查完成',
            facts: [],
            unresolvedQuestions: [],
            recommendations: [],
            execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
            provenance: { modelVersion: 'm1', promptVersion: 'ops@1', usageStatus: 'available' },
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        }],
        nextBefore: null,
      },
      history: [
        { ...toolCallDoc.legacy, messageParts: toolCallDoc },
        { ...toolResultDoc.legacy, messageParts: toolResultDoc },
        inlineAssistantMsg,
      ],
    });

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'process',
    }), container);

    const findCollapseByTool = (toolName: string) =>
      [...container.querySelectorAll<HTMLElement>('.chat-tool-msg-collapse')]
        .find(el => el.querySelector('.chat-tool-msg-summary__names')?.textContent?.trim() === toolName)!;

    const assertState = (toolName: string, expanded: boolean) => {
      const collapse = findCollapseByTool(toolName);
      expect(collapse).toBeTruthy();
      const button = collapse.querySelector<HTMLButtonElement>(':scope > .chat-tool-msg-summary')!;
      const chevron = button.querySelector<HTMLElement>('.dsh-row-leading__chevron')!;
      const body = collapse.querySelector<HTMLElement>(':scope > .chat-tool-msg-body');
      expect(button.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(collapse.classList.contains('is-open')).toBe(expanded);
      expect(chevron.getAttribute('data-expanded')).toBe(String(expanded));
      if (expanded) expect(body).not.toBeNull();
      else expect(body).toBeNull();
      return { collapse, button, body };
    };

    // Initial state: all tool call / result rows and inline cards start collapsed
    const callSummary = assertState('get_instance_summary', false);
    expect(callSummary.button.textContent).toContain('调用参数');
    const resultSummary = assertState('query_metrics', false);
    expect(resultSummary.button.textContent).toContain('返回结果');
    assertState('read_host_metrics', false);
    assertState('list_active_alerts', false);

    // Clicking 调用参数 expands only that row with sanitized arguments
    callSummary.button.click();
    const expandedCall = assertState('get_instance_summary', true);
    expect(expandedCall.body!.textContent).toContain('"instance_id": 1');
    expect(expandedCall.body!.textContent).not.toContain(syntheticSensitiveValue);
    assertState('query_metrics', false);

    // Clicking 返回结果 expands independently and escapes HTML safely
    resultSummary.button.click();
    const expandedResult = assertState('query_metrics', true);
    expect(expandedResult.body!.textContent).toContain('"cpu":73.5');
    expect(expandedResult.body!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(expandedResult.body!.querySelector('img')).toBeNull();
    assertState('get_instance_summary', true);

    // Inline tool cards inside an assistant message also toggle independently
    const inlineCall = assertState('read_host_metrics', false);
    inlineCall.button.click();
    const expandedInlineCall = assertState('read_host_metrics', true);
    expect(expandedInlineCall.body!.textContent).toContain('"serverId": 3');
    assertState('list_active_alerts', false);

    const inlineResult = assertState('list_active_alerts', false);
    inlineResult.button.click();
    const expandedInlineResult = assertState('list_active_alerts', true);
    expect(expandedInlineResult.body!.textContent).toContain('active_alerts: 2');

    // Second click collapses the target row without collapsing sibling rows
    expandedCall.button.click();
    assertState('get_instance_summary', false);
    assertState('query_metrics', true);
    assertState('read_host_metrics', true);
    assertState('list_active_alerts', true);
  });

  it('renders explicit empty-state hints instead of silent blank space for empty tool args and outputs (#1258)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const runId = 'run-empty-1258';
    const emptyCallDoc = {
      version: 1 as const,
      id: 'msg-empty-call',
      role: 'assistant' as const,
      runId,
      source: 'fact' as const,
      status: 'completed' as const,
      durable: { kind: 'checkpoint' as const, reference: 'msg-empty-call' },
      projectionMessageId: 'msg-empty-call',
      parts: [{
        id: 'msg-empty-call/part/0',
        type: 'tool_call' as const,
        source: 'fact' as const,
        status: 'completed' as const,
        durable: { kind: 'checkpoint' as const, reference: 'msg-empty-call' },
        generation: 'ended' as const,
        call: {
          id: 'call_empty_args',
          type: 'function' as const,
          function: { name: 'list_active_alerts', arguments: '' },
        },
      }],
      legacy: { id: 'msg-empty-call', role: 'assistant', runId, content: '' },
    };
    const emptyResultDoc = {
      version: 1 as const,
      id: 'msg-empty-result',
      role: 'tool' as const,
      runId,
      source: 'fact' as const,
      status: 'completed' as const,
      durable: { kind: 'checkpoint' as const, reference: 'msg-empty-result' },
      projectionMessageId: 'msg-empty-result',
      parts: [{
        id: 'msg-empty-result/part/0',
        type: 'tool_result' as const,
        source: 'fact' as const,
        status: 'completed' as const,
        durable: { kind: 'checkpoint' as const, reference: 'msg-empty-result' },
        generation: 'ended' as const,
        toolCallId: 'call_empty_result',
        name: 'query_metrics',
        content: '   ',
      }],
      legacy: { id: 'msg-empty-result', role: 'tool', runId, name: 'query_metrics', tool_call_id: 'call_empty_result', content: '   ' },
    };
    const controller = makeController({
      results: {
        items: [{
          id: 'res-empty-1258',
          version: 1,
          runId,
          result: {
            summary: '完成',
            facts: [],
            unresolvedQuestions: [],
            recommendations: [],
            execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
            provenance: { modelVersion: 'm1', promptVersion: 'ops@1', usageStatus: 'available' },
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        }],
        nextBefore: null,
      },
      history: [
        { ...emptyCallDoc.legacy, messageParts: emptyCallDoc },
        { ...emptyResultDoc.legacy, messageParts: emptyResultDoc },
      ],
    });

    render(renderInvestigationDetail(controller, {
      permissions: new Set(['*']),
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
      detailTab: 'process',
    }), container);

    const collapses = [...container.querySelectorAll<HTMLElement>('.chat-tool-msg-collapse')];
    expect(collapses).toHaveLength(2);
    const [callCollapse, resultCollapse] = collapses;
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
    const buildController = (investigationId: string, outputText: string) => {
      const doc = {
        version: 1 as const,
        id: 'shared-msg-id',
        role: 'tool' as const,
        runId: 'shared-run-id',
        source: 'fact' as const,
        status: 'completed' as const,
        durable: { kind: 'checkpoint' as const, reference: 'shared-msg-id' },
        projectionMessageId: 'shared-msg-id',
        parts: [{
          id: 'shared-part-id',
          type: 'tool_result' as const,
          source: 'fact' as const,
          status: 'completed' as const,
          durable: { kind: 'checkpoint' as const, reference: 'shared-msg-id' },
          generation: 'ended' as const,
          toolCallId: 'shared-call-id',
          name: 'get_instance_summary',
          content: outputText,
        }],
        legacy: { id: 'shared-msg-id', role: 'tool', runId: 'shared-run-id', name: 'get_instance_summary', tool_call_id: 'shared-call-id', content: outputText },
      };
      const controller = makeController({
        results: {
          items: [{
            id: `res-${investigationId}`,
            version: 1,
            runId: 'shared-run-id',
            result: {
              summary: `summary-${investigationId}`,
              facts: [],
              unresolvedQuestions: [],
              recommendations: [],
              execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' },
              provenance: { modelVersion: 'm1', promptVersion: 'ops@1', usageStatus: 'available' },
              createdAt: '2026-12-01T10:00:00.000Z',
            },
          }],
          nextBefore: null,
        },
        history: [{ ...doc.legacy, messageParts: doc }],
      });
      controller.detail.id = investigationId;
      return controller;
    };

    const renderWith = (controller: ReturnType<typeof buildController>) =>
      render(renderInvestigationDetail(controller, {
        permissions: new Set(['*']),
        draft: '',
        onDraft: () => {},
        onContinue: () => {},
        onEvidence: () => {},
        detailTab: 'process',
      }), container);

    // 1. Expand tool row in inv-A
    renderWith(buildController('inv-A', '{"instance":"mysql-a"}'));
    const btnA = container.querySelector<HTMLButtonElement>('.chat-tool-msg-summary')!;
    expect(btnA.getAttribute('aria-expanded')).toBe('false');
    btnA.click();
    expect(btnA.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.chat-tool-msg-body')?.textContent).toContain('mysql-a');

    // 2. Live re-render of the SAME investigationId preserves expanded state
    renderWith(buildController('inv-A', '{"instance":"mysql-a-updated"}'));
    const btnAUpdated = container.querySelector<HTMLButtonElement>('.chat-tool-msg-summary')!;
    expect(btnAUpdated.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.chat-tool-msg-body')?.textContent).toContain('mysql-a-updated');

    // 3. Switching to a DIFFERENT investigationId resets expansion even if part/message IDs collide
    renderWith(buildController('inv-B', '{"instance":"mysql-b"}'));
    const collapseB = container.querySelector<HTMLElement>('.chat-tool-msg-collapse')!;
    const btnB = collapseB.querySelector<HTMLButtonElement>(':scope > .chat-tool-msg-summary')!;
    expect(btnB.getAttribute('aria-expanded')).toBe('false');
    expect(collapseB.classList.contains('is-open')).toBe(false);
    expect(btnB.querySelector('.dsh-row-leading__chevron')?.getAttribute('data-expanded')).toBe('false');
    expect(collapseB.querySelector('.chat-tool-msg-body')).toBeNull();

    // 4. Expanding in inv-B works cleanly after reset
    btnB.click();
    expect(btnB.getAttribute('aria-expanded')).toBe('true');
    expect(collapseB.classList.contains('is-open')).toBe(true);
    expect(collapseB.querySelector('.chat-tool-msg-body')?.textContent).toContain('mysql-b');
  });

  it('keeps left root-cause verification badge and right causeFactLabel consistent across unverified, supported, verified, conflict, and legacy missing status (#1259)', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const renderWithVerification = (
      rootCauseVerification?: Record<string, unknown>,
      options?: {
        claims?: Array<Record<string, unknown>>;
        facts?: Array<Record<string, unknown>>;
        executionState?: string;
      },
    ) => {
      const controller = makeController({
        evidence: [
          {
            id: 'ev-1',
            investigationId: 'inv-1',
            requestId: 'req-1',
            runId: 'run-1',
            source: 'tool:call_1',
            summary: '监控指标（mysql.threads.running、mysql.innodb.lock_waits）：1 项有样本（mysql.threads.running），1 项缺失（mysql.innodb.lock_waits）',
            resources: [{ type: 'instance', id: 1 }],
            observedFrom: null,
            observedTo: null,
            collectedAt: '2026-12-22T10:00:00.000Z',
            contentHash: 'a'.repeat(64),
            expiresAt: '2026-12-29T10:00:00.000Z',
            status: 'available',
          },
        ],
        results: {
          items: [{
            id: 'res-1259',
            version: 1,
            requestId: 'req-1',
            runId: 'run-1',
            result: {
              schemaVersion: 2,
              subject: { kind: 'resource', resource: { type: 'instance', id: 1 } },
              summary: '当前存在锁等待征兆，但根因仍待人工核实。',
              facts: options?.facts ?? [{ statement: '监控指标（mysql.threads.running）：1 项有样本', evidenceIds: ['ev-1'] }],
              claims: options?.claims ?? [{
                statement: '疑似慢查询导致连接堆积。',
                kind: 'inference',
                supportingEvidenceIds: ['ev-1'],
                contradictingEvidenceIds: [],
              }],
              hypotheses: [],
              unresolvedQuestions: ['缺少慢日志原文。'],
              recommendations: [{ action: '补充慢查询日志后复核。', priority: 'medium' }],
              problemStatus: 'unconfirmed',
              ...(rootCauseVerification === undefined ? {} : { rootCauseVerification }),
              execution: {
                state: options?.executionState ?? 'completed',
                stopReason: 'completed',
                reasonCode: 'RUNTIME_RESPONSE_READY',
                source: 'runtime',
              },
              provenance: { modelVersion: 'deepseek', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'available' },
              createdAt: '2026-12-22T10:01:00.000Z',
            },
          }],
          nextBefore: null,
        },
      });
      controller.detail.derivedRunState = options?.executionState ?? 'completed';
      controller.detail.lastRequestReconciliation = null;

      render(renderInvestigationDetail(controller, {
        permissions: new Set(['*']),
        draft: '',
        onDraft: () => {},
        onContinue: () => {},
        onEvidence: () => {},
      }), container);

      const leftBadge = container.querySelector('.inv-conclusion-head app-badge')?.textContent?.trim() ?? '';
      const factsStrip = container.querySelector('[aria-label="调查三态事实"]')?.textContent ?? '';
      return { leftBadge, factsStrip };
    };

    // 1. unverified with non-empty claims & facts must NEVER show 「原因判断：证据支持」
    const unverified = renderWithVerification({ status: 'unverified' });
    expect(unverified.leftBadge).toBe('根因待验证');
    expect(unverified.factsStrip).toContain('原因判断：原因待证');
    expect(unverified.factsStrip).not.toContain('原因判断：证据支持');

    // 2. supported aligns left badge and right 「原因判断：证据支持」
    const supported = renderWithVerification({ status: 'supported', evidenceIds: ['ev-1'] });
    expect(supported.leftBadge).toBe('有证据支持 · 待人工验证');
    expect(supported.factsStrip).toContain('原因判断：证据支持');

    // 3. human_confirmed and experimentally_verified align with 「原因判断：已核实」
    const humanConfirmed = renderWithVerification({
      status: 'human_confirmed',
      method: '人工核对',
      from: '2026-12-22T09:50:00.000Z',
      to: '2026-12-22T10:00:00.000Z',
      evidenceIds: ['ev-1'],
      verifiedAt: '2026-12-22T10:05:00.000Z',
      verifiedBy: 1,
    });
    expect(humanConfirmed.leftBadge).toBe('人工已确认');
    expect(humanConfirmed.factsStrip).toContain('原因判断：已核实');

    const expVerified = renderWithVerification({
      status: 'experimentally_verified',
      method: '复现验证',
      from: '2026-12-22T09:50:00.000Z',
      to: '2026-12-22T10:00:00.000Z',
      evidenceIds: ['ev-1'],
      verifiedAt: '2026-12-22T10:05:00.000Z',
      verifiedBy: 1,
    });
    expect(expVerified.leftBadge).toBe('实验已验证');
    expect(expVerified.factsStrip).toContain('原因判断：已核实');

    // 4. Legacy / missing rootCauseVerification defaults left badge to 「根因待验证」 and must NOT show 「证据支持」
    const legacyMissing = renderWithVerification(undefined);
    expect(legacyMissing.leftBadge).toBe('根因待验证');
    expect(legacyMissing.factsStrip).toContain('原因判断：原因待证');
    expect(legacyMissing.factsStrip).not.toContain('原因判断：证据支持');

    // 5. Contradicting evidence on claims surfaces 「证据冲突」 while left stays 「根因待验证」
    const conflicting = renderWithVerification({ status: 'unverified' }, {
      claims: [{
        statement: '存在冲突指标。',
        kind: 'inference',
        supportingEvidenceIds: ['ev-1'],
        contradictingEvidenceIds: ['ev-2'],
      }],
    });
    expect(conflicting.leftBadge).toBe('根因待验证');
    expect(conflicting.factsStrip).toContain('原因判断：证据冲突');
    expect(conflicting.factsStrip).not.toContain('原因判断：证据支持');
  });
});
