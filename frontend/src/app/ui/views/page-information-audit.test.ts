import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { buildNavigationUrl } from '../app-navigation.ts';
import { renderInvestigationDetail } from './investigation-detail.ts';
import './prompt-settings.ts';
import '../components/instance-diagnosis-modal.ts';
import '../components/template-governance.ts';

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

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
    render(renderInvestigationDetail(ctrl2 as any, opts(new Set(['chat:view', 'operations:actions:view']))), c2);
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

  it('Item 10: instance-diagnosis-modal shows pending confirmation with task ID and read-only check action', async () => {
    const modal = document.createElement('instance-diagnosis-modal') as any;
    modal.open = true;
    modal.instanceId = 7;
    modal.pendingConfirmation = true;
    modal.taskId = 321;
    document.body.append(modal);
    await modal.updateComplete;

    expect(modal.textContent).toContain('结果待确认');
    expect(modal.textContent).toContain('#321');
    expect(modal.textContent).not.toContain('诊断失败');
    const checkBtn = [...modal.querySelectorAll('button')].find(b => b.textContent?.includes('查询任务 #321 结果')) as HTMLButtonElement;
    expect(checkBtn).toBeTruthy();
    const spy = vi.fn();
    modal.addEventListener('check-diagnosis-status', spy);
    checkBtn.click();
    expect(spy).toHaveBeenCalledOnce();
    expect(modal.querySelector('a')?.getAttribute('href')).toContain('analysisId=321');
  });

  it('Item 23: prompt-settings shows persistent 403 error instead of empty state and gates write buttons for read-only users', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }));
    const el403 = document.createElement('prompt-settings-page') as any;
    el403.permissions = new Set();
    document.body.append(el403);
    await flush();
    await el403.updateComplete;
    expect(el403.shadowRoot.textContent).toContain('无权限查看提示词管理');
    expect(el403.shadowRoot.textContent).not.toContain('暂无提示词数据');
    el403.remove();

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      types: [{
        type: 'fault-diagnosis',
        activeVersion: 2,
        versions: [
          { version: 2, content: 'v2 text', length: 7, fileName: 'v2.md' },
          { version: 1, content: 'v1 text', length: 7, fileName: 'v1.md' },
        ],
      }],
    }), { status: 200 }));
    const elReadonly = document.createElement('prompt-settings-page') as any;
    elReadonly.permissions = new Set(['ai:view']);
    document.body.append(elReadonly);
    await flush();
    await elReadonly.updateComplete;
    elReadonly.shadowRoot.querySelector('.type-header').click();
    await elReadonly.updateComplete;
    const text = elReadonly.shadowRoot.textContent ?? '';
    expect(text).toContain('查看');
    expect(text).not.toContain('+ 新建版本');
    expect(text).not.toContain('AI 优化');
    expect([...elReadonly.shadowRoot.querySelectorAll('button')].map(b => b.textContent?.trim())).not.toContain('使用');
  });

  it('Item 27: template-governance surfaces selected resources and target version impact check before collapsed maintenance controls', async () => {
    const catalog = [{ template_id: 'tpl-1', name: 'Linux 基础模板', versions: [{ version: 2 }] }];
    const inventory = [
      { type: 'server', id: 1, name: 'web-01', revision: 1 },
      { type: 'server', id: 2, name: 'web-02', revision: 1 },
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ templates: catalog, items: inventory }), { status: 200 }));
    const view = document.createElement('template-governance') as any;
    view.initialResources = [{ type: 'server', id: 1 }, { type: 'server', id: 2 }];
    document.body.append(view);
    await flush();
    await view.updateComplete;
    view.selected = new Set(['server:1', 'server:2']);
    view.catalog = catalog;
    view.inventory = inventory;
    view.template = 'tpl-1';
    view.to = '2';
    view.editor = {
      template: { template_id: 'tpl-1', name: 'Linux 基础模板', revision: 1 },
      draft: { revision: 2 },
      versions: [{ version: 2 }],
      can_manage: true,
    };
    await view.updateComplete;

    const root = view.shadowRoot!;
    const selectedSection = root.querySelector('section[aria-label="已选绑定资源"]')!;
    const impactButton = root.querySelector('button[data-impact]')!;
    const publishButton = [...root.querySelectorAll('button')].find(b => b.textContent?.includes('发布治理版本'))!;
    expect(selectedSection.textContent).toContain('已选资源（2 台）');
    expect(selectedSection.compareDocumentPosition(impactButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(impactButton.compareDocumentPosition(publishButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const maintenanceDetails = [...root.querySelectorAll('details')].find(d => d.contains(publishButton));
    expect(maintenanceDetails?.open).toBe(false);
  });
});
