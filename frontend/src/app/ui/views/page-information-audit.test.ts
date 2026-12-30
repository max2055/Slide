import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNavigationUrl } from '../app-navigation.ts';
import { renderInvestigationDetail } from './investigation-detail.ts';
import { cleanupMounted, renderTpl } from '../../../testing/test-harness.ts';

describe('Page information audit regressions (2026-11-29)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { cleanupMounted(); vi.restoreAllMocks(); });

  it('Item 14 & 24: buildNavigationUrl preserves alertId and reportId only for their target tabs', () => {
    const alertUrl = buildNavigationUrl('http://localhost:5173/chat', 'alerts', { alertId: 42 });
    expect([alertUrl.searchParams.get('tab'), alertUrl.searchParams.get('alertId'), alertUrl.searchParams.get('reportId')]).toEqual(['alerts', '42', null]);
    const reportUrl = buildNavigationUrl(alertUrl, 'reports', { reportId: 99 });
    expect([reportUrl.searchParams.get('tab'), reportUrl.searchParams.get('reportId'), reportUrl.searchParams.get('alertId')]).toEqual(['reports', '99', null]);
  });

  it('Item 05 & 13: investigation detail separates lifecycle/recovery states and labels supporting vs refuting evidence', () => {
    const detail = (ov: Record<string, unknown> = {}) => ({
      id: 'inv-1', title: '订单库连接异常', goal: '排查连接飙升', profileId: 'resource', lifecycle: 'closed', problemStatus: 'unconfirmed',
      resources: [{ type: 'instance', id: 1 }], context: { entry: { sourceEventIds: [] } }, createdAt: '2026-11-29T00:00:00Z', ...ov,
    });
    const ctrl = (results: unknown[] = [], evidence: unknown[] = [], detailOv: Record<string, unknown> = {}) => ({
      detail: detail(detailOv), busy: false, online: true, detailLoading: false, results: { items: results, nextBefore: null },
      evidence, messages: [], continue: vi.fn(), cancel: vi.fn(), select: vi.fn(), loadResults: vi.fn(),
    });
    const opts = { permissions: new Set(['chat:view']), draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {} };

    const root1 = renderTpl(renderInvestigationDetail(ctrl() as any, opts as any));
    const c1 = root1.textContent!;
    expect(c1).toContain('已关闭（未验证恢复）');
    expect(root1.querySelector('.inv-progress .inv-step--warn')?.textContent).toContain('已关闭（未验证恢复）');
    expect(c1).toContain('调查已关闭，未生成分析结果');
    expect(c1).not.toContain('点击右上角「开始分析」');
    expect(c1).not.toContain('已完成闭环');

    const root2 = renderTpl(renderInvestigationDetail(ctrl([], [], { lifecycle: 'open', problemStatus: 'resolved' }) as any, opts as any));
    const c2 = root2.textContent!;
    expect(c2).toContain('已验证恢复（待关闭）');
    expect(root2.querySelectorAll('.inv-progress .inv-step--done')).toHaveLength(2);
    expect(c2).toContain('查看恢复验证回执');

    const c3 = renderTpl(renderInvestigationDetail(ctrl(
      [{ version: 1, result: {
        summary: '测试摘要', createdAt: '2026-11-29T01:00:00Z', facts: [], recommendations: [], unresolvedQuestions: [],
        hypotheses: [{ status: 'supported', statement: '连接池耗尽', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: ['ev-2'] }],
        claims: [{ kind: 'inference', statement: '慢查询放大了阻塞', supportingEvidenceIds: ['ev-1'], contradictingEvidenceIds: ['ev-2'] }],
      } }],
      [{ id: 'ev-1', status: 'available', title: '连接数指标' }, { id: 'ev-2', status: 'available', title: 'CPU 正常' }],
      { lifecycle: 'open', problemStatus: 'unconfirmed' },
    ) as any, opts as any)).textContent!;
    expect(c3).toContain('支持 · 证据 1');
    expect(c3).toContain('反证 · 证据 2');
  });
});
