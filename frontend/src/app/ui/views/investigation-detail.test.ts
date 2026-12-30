import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { renderInvestigationDetail } from './investigation-detail.ts';
import { renderTpl } from '../../../testing/test-harness.ts';

vi.mock('../components/investigation-feedback.ts', () => ({}));
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); });
const baseOpts = { draft: '', onDraft: () => {}, onContinue: () => {}, onEvidence: () => {} };

it('renders outcome before process, wires citation/gap callbacks, labels active runs, and starts drafts explicitly', () => {
  const c: any = {
    detail: { id: 'one', title: '调查', goal: '很长的原始调查目标'.repeat(200), profileId: 'ops', lifecycle: 'waiting', problemStatus: 'unconfirmed', resources: [], sessionId: 'technical-session', derivedRunState: 'partial' },
    results: { items: [{ id: 'r', version: 1, runId: 'run', result: { summary: '检查因时间范围超限停止，已保留5项检查。', facts: [{ statement: '发现连接数接近上限', evidenceIds: ['ev-1'] }], unresolvedQuestions: ['缺少正式观测'], recommendations: [{ priority: 'high', action: '缩小时间范围后提交新调查' }], execution: { reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' }, rootCauseVerification: { status: 'unverified' }, provenance: { modelVersion: 'deepseek-flash', promptVersion: 'ops@1', usageStatus: 'available' } } }] },
    evidence: [{ id: 'ev-1', investigationId: 'one', requestId: 'req', runId: 'run', source: 'tool:call_1', summary: '活跃连接 180/200', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-10-21T10:00:00Z', contentHash: 'sha256:abc', expiresAt: '2026-10-28T10:00:00Z', status: 'expired' }],
    history: [], snapshot: null, online: true,
  };
  const onSelectEvidence = vi.fn(), onJumpToGap = vi.fn();
  const root = renderTpl(renderInvestigationDetail(c, { ...baseOpts, onSelectEvidence, onJumpToGap }));
  const first = root.querySelector('app-card')!;
  expect([first.querySelector('[aria-label="本次调查结果"]') !== null, first.textContent?.includes('时间范围超出工具上限'), root.querySelector('details[aria-label="调查目标"]')?.hasAttribute('open')]).toEqual([true, true, false]);
  expect(root.querySelector('[aria-label="本次调查结果"]')?.textContent).toContain('时间范围超出工具上限');
  expect(root.querySelector('[aria-label="待核实缺口"]')?.textContent).toContain('缺少正式观测');
  expect([...root.querySelectorAll('[role="tab"]')].find(t => t.textContent?.includes('执行过程'))?.getAttribute('aria-selected')).toBe('false');
  expect(root.textContent).not.toContain('technical-session');
  expect(root.querySelector('[aria-label="本次调查结果"]')!.compareDocumentPosition(root.querySelector('[role="tablist"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  root.querySelector<HTMLButtonElement>('.inv-cite-pill')!.click(); expect(onSelectEvidence).toHaveBeenCalledWith('ev-1');
  root.querySelector<HTMLButtonElement>('.inv-gap-action')!.click(); expect(onJumpToGap).toHaveBeenCalledWith(0);
  render(renderInvestigationDetail(c, { ...baseOpts, detailTab: 'process' }), root);
  expect(root.querySelector('[aria-label="执行过程与技术详情"]')?.textContent).toContain('technical-session');

  // Saved outcome during active run
  const r2 = renderTpl(renderInvestigationDetail({
    detail: { id: 'one', title: '调查', goal: '原始目标', profileId: 'ops', lifecycle: 'waiting', problemStatus: 'unconfirmed', resources: [], sessionId: 'session', activeRequestId: 'current', derivedRunState: 'running' },
    results: { items: [{ id: 'old', version: 1, runId: 'old-run', result: { summary: '历史部分结果', facts: [], unresolvedQuestions: [], recommendations: [], provenance: {} } }] },
    history: [], snapshot: { projection: { runs: {} }, runs: [{ requestId: 'current', state: 'running' }] }, online: true,
  } as any, baseOpts));
  const out2 = r2.querySelector('[aria-label="本次调查结果"]')!.textContent!;
  expect(out2).toMatch(/新一轮分析执行中.*历史部分结果|历史部分结果.*新一轮分析执行中/s);
  expect(out2).not.toContain('未记录具体缺口，不代表');

  // Saved draft starts only on explicit click
  const submit = vi.fn();
  const r3 = renderTpl(renderInvestigationDetail({ detail: { id: 'one', title: '调查', goal: '核对原窗口', profileId: 'ops', lifecycle: 'open', problemStatus: 'unconfirmed', resources: [], sessionId: 's' }, results: { items: [] }, history: [], snapshot: null, online: true, continue: submit } as any, baseOpts));
  expect(submit).not.toHaveBeenCalled();
  [...r3.querySelectorAll('button')].find(b => b.textContent === '开始分析')!.click();
  expect(submit).toHaveBeenCalledWith('核对原窗口');
});

it('gates bound & automatic source links by alert:view and pins requested resultVersion without silent fallback', () => {
  history.replaceState({}, '', '/workbench?investigation=one&returnTo=%2Fworkbench');
  const summary = '事件 #22899 的触发及恢复有历史观测。' + '本次窗口的原始观测字段与限制。'.repeat(40);
  const c1: any = { detail: { id: 'one', title: '事件调查', goal: '核对', profileId: 'ops', lifecycle: 'open', problemStatus: 'unconfirmed', resources: [], sessionId: 's', sourceEventIds: [22900], context: { entry: { sourceEventIds: [22899, 22899, -1] } } }, history: [], snapshot: null, results: { items: [{ id: 'result', version: 1, result: { summary, facts: [], recommendations: [{ priority: 'high', action: '核对原事件' }], unresolvedQuestions: [], provenance: {} } }] } };
  const r1 = renderTpl(renderInvestigationDetail(c1, { ...baseOpts, permissions: new Set(['alert:view']) }));
  const links1 = [...r1.querySelectorAll<HTMLAnchorElement>('.investigation-next-actions a')];
  expect([links1.length, new URL(links1[0].href).searchParams.get('eventId'), new URL(links1[0].href).searchParams.get('returnTo')?.includes('/workbench?investigation=one'), r1.querySelector<HTMLDetailsElement>('.investigation-full-result')?.open, r1.querySelector('.investigation-full-result')?.textContent?.includes(summary)]).toEqual([1, '22899', true, false, true]);
  render(renderInvestigationDetail(c1, baseOpts), r1);
  expect(r1.querySelector('.investigation-next-actions a')).toBeNull();

  history.replaceState({}, '', '/workbench?investigation=auto');
  const c2: any = { detail: { id: 'auto', title: '自动调查', goal: '核对', profileId: 'ops', lifecycle: 'open', problemStatus: 'unconfirmed', resources: [], sessionId: 's', activeRequestId: 'run', sourceEventIds: [52, 51, 52, -1] }, results: { items: [] }, history: [], snapshot: null };
  const r2 = renderTpl(renderInvestigationDetail(c2, { ...baseOpts, permissions: new Set(['alert:view']) }));
  const metaLinks = () => [...r2.querySelectorAll<HTMLAnchorElement>('.inv-meta a[data-workbench-key]')];
  expect([metaLinks().map(l => new URL(l.href).searchParams.get('eventId')), new URL(metaLinks()[0].href).searchParams.get('returnTo')]).toEqual([['52', '51'], '/workbench?investigation=auto']);
  render(renderInvestigationDetail(c2, { ...baseOpts, permissions: new Set(['chat:view']) }), r2);
  expect([metaLinks().length, r2.textContent?.includes('事件 #52')]).toEqual([0, false]);

  // Exact resultVersion pinning
  history.replaceState({}, '', '/workbench?investigation=inv-1&resultVersion=1');
  const c3: any = {
    detail: { id: 'inv-1', version: 2, title: '多版本调查', goal: '核对', profileId: 'ops', lifecycle: 'open', problemStatus: 'unconfirmed', resources: [], sessionId: 's' },
    results: { items: [{ version: 1, runId: 'r1', result: { summary: 'V1 结论', facts: [], unresolvedQuestions: [], recommendations: [], provenance: { modelVersion: 'm1', promptVersion: '1', promptHash: 'h1' } } }, { version: 2, runId: 'r2', result: { summary: 'V2 最新结论', facts: [], unresolvedQuestions: [], recommendations: [], provenance: { modelVersion: 'm2', promptVersion: '1', promptHash: 'h2' } } }], loading: false },
    history: [{ id: 'message-1', role: 'user', runId: 'r1', content: 'V1 执行消息' }, { id: 'message-2', role: 'user', runId: 'r2', content: 'V2 执行消息' }], snapshot: null,
  };
  const procOpts = { ...baseOpts, detailTab: 'process' as const };
  const r3 = renderTpl(renderInvestigationDetail(c3, procOpts));
  expect(r3.textContent).toMatch(/V1 结论.*切换到最新版|切换到最新版.*V1 结论/s);
  expect(r3.querySelector('.investigation-messages')?.textContent).toContain('V1 执行消息');
  expect(r3.textContent).not.toMatch(/V2 最新结论|V2 执行消息/);

  history.replaceState({}, '', '/workbench?investigation=inv-1&resultVersion=9');
  render(renderInvestigationDetail(c3, procOpts), r3);
  expect([r3.textContent?.includes('未找到第 9 版结果'), r3.textContent?.includes('V2 最新结论'), r3.querySelector('.investigation-messages')]).toEqual([true, false, null]);

  history.replaceState({}, '', '/workbench?investigation=inv-1&resultVersion=1');
  c3.history = [{ id: 'legacy', role: 'user', content: '没有执行标识的旧会话消息' }];
  render(renderInvestigationDetail(c3, procOpts), r3);
  expect([r3.querySelector('app-empty-state[title="尚未加载第 1 版过程消息"]') !== null, r3.textContent?.includes('没有执行标识的旧会话消息')]).toEqual([true, false]);
});
