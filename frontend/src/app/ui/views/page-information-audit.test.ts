import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { buildNavigationUrl } from '../app-navigation.ts';
import { renderInvestigationDetail } from './investigation-detail.ts';

describe('Page information audit regressions (2026-11-29)', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('Item 14 & 24: buildNavigationUrl preserves alertId and reportId only for their target tabs', () => {
    const alertUrl = buildNavigationUrl('http://localhost:5173/chat', 'alerts', { alertId: 42 });
    expect(alertUrl.searchParams.get('tab')).toBe('alerts');
    expect(alertUrl.searchParams.get('alertId')).toBe('42');
    expect(alertUrl.searchParams.get('reportId')).toBeNull();

    const reportUrl = buildNavigationUrl(alertUrl, 'reports', { reportId: 99 });
    expect(reportUrl.searchParams.get('tab')).toBe('reports');
    expect(reportUrl.searchParams.get('reportId')).toBe('99');
    expect(reportUrl.searchParams.get('alertId')).toBeNull();
  });

  it('Item 05 & 13: investigation detail separates lifecycle/recovery states and labels supporting vs refuting evidence', () => {
    const baseDetail = (overrides: Record<string, unknown> = {}) => ({
      id: 'inv-1',
      title: '订单库连接异常',
      goal: '排查连接飙升',
      profileId: 'resource',
      lifecycle: 'closed',
      problemStatus: 'unconfirmed',
      resources: [{ type: 'instance', id: 1 }],
      context: { entry: { sourceEventIds: [] } },
      createdAt: '2026-11-29T00:00:00Z',
      ...overrides,
    });
    const baseController = (results: unknown[] = [], evidence: unknown[] = []) => ({
      detail: baseDetail(),
      busy: false,
      online: true,
      detailLoading: false,
      results: { items: results, nextBefore: null },
      evidence,
      messages: [],
      continue: vi.fn(),
      cancel: vi.fn(),
      select: vi.fn(),
      loadResults: vi.fn(),
    });

    const opts = (permissions: Set<string>) => ({
      permissions,
      draft: '',
      onDraft: () => {},
      onContinue: () => {},
      onEvidence: () => {},
    });

    // 1. Closed + unconfirmed + no analysis result: must not prompt clicking disabled "开始分析" or claim closed loop.
    const c1 = document.createElement('div');
    render(renderInvestigationDetail(baseController() as any, opts(new Set(['chat:view']))), c1);
    expect(c1.textContent).toContain('④ 已关闭（未验证恢复）');
    expect(c1.textContent).toContain('调查已关闭，未生成分析结果');
    expect(c1.textContent).not.toContain('点击右上角「开始分析」');
    expect(c1.textContent).not.toContain('已完成闭环');

    // 2. Open + resolved: distinguishes verified recovery awaiting closure.
    const c2 = document.createElement('div');
    const ctrl2 = { ...baseController(), detail: baseDetail({ lifecycle: 'open', problemStatus: 'resolved' }) };
    render(renderInvestigationDetail(ctrl2 as any, opts(new Set(['chat:view']))), c2);
    expect(c2.textContent).toContain('④ 已验证恢复（待关闭）✓');
    expect(c2.textContent).toContain('查看恢复验证回执');

    // 3. Support vs refute evidence pills on hypotheses & claims.
    const c3 = document.createElement('div');
    const ctrl3 = baseController(
      [{
        version: 1,
        result: {
          summary: '测试摘要',
          createdAt: '2026-11-29T01:00:00Z',
          facts: [],
          hypotheses: [{ status: 'supported', statement: '连接池耗尽', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: ['ev-2'] }],
          claims: [{ kind: 'inference', statement: '慢查询放大了阻塞', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: ['ev-2'] }],
          recommendations: [],
          unresolvedQuestions: [],
        },
      }],
      [
        { id: 'ev-1', status: 'available', title: '连接数指标' },
        { id: 'ev-2', status: 'available', title: 'CPU 正常' },
      ],
    );
    ctrl3.detail = baseDetail({ lifecycle: 'open', problemStatus: 'unconfirmed' });
    render(renderInvestigationDetail(ctrl3 as any, opts(new Set(['chat:view']))), c3);
    expect(c3.textContent).toContain('支持 · 证据 1');
    expect(c3.textContent).toContain('反证 · 证据 2');
  });
});
