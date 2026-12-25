import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import type { OperationsKnowledge } from './operations-knowledge.ts';
import './operations-knowledge.ts';
import type { CaseRecord } from '../controllers/operations-api.ts';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.ts', () => ({ authFetch: vi.fn() }));
const api = vi.mocked(authFetch);
const watchCase = vi.hoisted(() => vi.fn());
vi.mock('../controllers/operations-api.ts', async orig => ({ ...await orig<any>(), watchCase }));

const record = (): CaseRecord => ({
  id: 'case', revision: 4, version: 2, contentHash: 'a'.repeat(64), state: 'pending_review',
  author: { kind: 'user', id: 11 }, resources: [], validUntil: new Date(Date.now() + 600000).toISOString(),
  tombstone: false, referenceOnly: true,
  content: { title: '合成案例：服务无响应', symptoms: '当前症状', faultType: '服务异常', confirmedCause: '已确认事实', actions: '隔离测试', actualEffect: '恢复', counterexamples: '依赖故障不适用' },
  applicability: { conditions: '有证据', productVersion: '1', resourceVersion: '1' },
  source: { investigationId: 'inv', resultId: 'result', resultVersion: 3, evidence: [] },
});
const firstId = '00000000-0000-4000-8000-000000000001', secondId = '00000000-0000-4000-8000-000000000002';
const inv = (id: string, resultVersion: number) => ({ id, title: '同名故障调查', lifecycle: 'closed', createdAt: '2026-11-22T08:00:00Z', activeRequestId: null, resources: [{ type: 'instance', id: id === firstId ? 11 : 12 }], latestOutcome: { resultVersion } });
const invList = (items: ReturnType<typeof inv>[], nextCursor: string | null = null) => jsonResponse({ items, nextCursor, authorizedCounts: { total: items.length } });
const inventory = () => jsonResponse({ dataQuality: 'complete', items: [{ resource: { type: 'instance', id: 11 }, label: '交易库', status: 'unknown' }, { resource: { type: 'instance', id: 12 }, label: '报表库', status: 'unknown' }] });
const prepared = (investigationId: string, resultVersion: number, title: string) => jsonResponse({ candidate: { investigationId, resultVersion, content: { ...record().content, title }, applicability: record().applicability, validUntil: record().validUntil }, redactionPolicyVersion: 'case-redaction/v1' });
const emptyKnowledge = () => jsonResponse({ items: [], nextCursor: null, authorizedCounts: { total: 0 } });
const btn = (root: ShadowRoot, name: string) => [...root.querySelectorAll('button')].find(i => i.textContent?.trim() === name);
const prepareReads = () => api.mock.calls.map(([u]) => String(u)).filter(u => u.includes('/prepare?'));

let view: OperationsKnowledge;
const flush = async () => { await new Promise(r => setTimeout(r, 0)); await view?.updateComplete; };
async function mountDetail(r = record()) {
  history.replaceState({}, '', '/operations-knowledge?case=case'); api.mockResolvedValueOnce(jsonResponse(r));
  view = document.createElement('operations-knowledge') as OperationsKnowledge;
  view.permissions = new Set(['operations:cases:view', 'operations:cases:review']);
  document.body.append(view); await flush(); return view.shadowRoot!;
}
async function mountHome(path = '/operations-knowledge') {
  history.replaceState({}, '', path);
  view = document.createElement('operations-knowledge') as OperationsKnowledge;
  view.permissions = new Set(['operations:cases:view', 'operations:cases:manage']);
  document.body.append(view); await flush(); return view.shadowRoot!;
}

beforeEach(() => { api.mockReset(); watchCase.mockReset().mockReturnValue(() => {}); localStorage.setItem('user', JSON.stringify({ id: 22 })); });
afterEach(() => { view?.remove(); localStorage.clear(); history.replaceState({}, '', '/'); });

it('submits exact review hash/revision, blocks self-review/tombstones, clears on permission revocation, and guards pinned versions', async () => {
  const r1 = await mountDetail();
  const ta = r1.querySelector<HTMLTextAreaElement>('textarea[aria-label="审核或撤回依据"]')!;
  ta.value = '独立人工审核'; ta.dispatchEvent(new Event('input')); await flush();
  api.mockResolvedValueOnce(jsonResponse({ id: 'case' })).mockResolvedValueOnce(jsonResponse({ ...record(), state: 'published' }));
  [...r1.querySelectorAll('button')].find(b => b.textContent?.includes('审核发布当前版本'))!.click(); await flush();
  expect(JSON.parse(api.mock.calls.find(([u]) => String(u).endsWith('/review'))![1]!.body as string))
    .toEqual({ expectedRevision: 4, version: 2, contentHash: 'a'.repeat(64), decision: 'approved', note: '独立人工审核' });
  view.remove();

  // Author cannot self-review + tombstone hides content/actions
  localStorage.setItem('user', JSON.stringify({ id: 11 }));
  const r2 = await mountDetail();
  expect([...r2.querySelectorAll('button')].find(b => b.textContent?.includes('审核发布当前版本'))?.disabled).toBe(true);
  view.remove();
  const r3 = await mountDetail({ ...record(), state: 'expired', tombstone: true, content: undefined, source: undefined, applicability: undefined });
  expect(r3.textContent).not.toContain('已确认事实'); expect(r3.textContent).toContain('正文不可引用');
  expect([...r3.querySelectorAll('button')].some(b => b.textContent?.includes('审核发布当前版本'))).toBe(false);
  view.remove();

  // Permission change clears article
  const r4 = await mountDetail(); expect(r4.textContent).toContain('已确认事实');
  window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } })); await flush();
  expect(r4.textContent).not.toMatch(/已确认事实|当前症状/); expect(r4.textContent).toContain('内容已清除');
  view.remove();

  // Listed version pinned in URL & live watch version bump clears content
  watchCase.mockClear();
  const newer = { ...record(), state: 'published' as const };
  const listed = { ...newer, version: 1, content: { ...newer.content!, title: '合成旧版记录' } };
  api.mockResolvedValueOnce(jsonResponse({ items: [listed], nextCursor: null, authorizedCounts: { total: 1 } })).mockResolvedValueOnce(jsonResponse(newer));
  const r5 = await mountHome();
  btn(r5, '合成旧版记录')!.click(); await flush();
  expect([new URL(location.href).searchParams.get('caseVersion'), watchCase.mock.calls.length]).toEqual(['1', 0]);
  expect(r5.querySelector('[role=alert]')?.textContent).toContain('版本已变化');
  expect(r5.textContent).not.toContain(newer.content!.confirmedCause);
  view.remove();

  api.mockResolvedValueOnce(jsonResponse(newer));
  const r6 = await mountHome('/operations-knowledge?case=case&caseVersion=2');
  expect(r6.textContent).toContain(newer.content!.confirmedCause);
  watchCase.mock.calls[0][1]({ ...newer, version: 3, content: { ...newer.content!, confirmedCause: '新版本事实' } }); await flush();
  expect(r6.querySelector('[role=alert]')?.textContent).toContain('返回列表重新搜索');
  expect(r6.textContent).not.toContain(newer.content!.confirmedCause);
  expect(r6.textContent).not.toContain('新版本事实');
});

it('paginates source search, drops late preparations on version/permission changes, and respects exact linked version', async () => {
  api.mockResolvedValueOnce(emptyKnowledge());
  const r1 = await mountHome();
  api.mockResolvedValueOnce(inventory()).mockResolvedValueOnce(invList([inv(firstId, 0)], 'next')).mockResolvedValueOnce(invList([inv(secondId, 2)]));
  btn(r1, '选择来源调查')!.click(); await flush();
  expect([r1.querySelector('textarea'), btn(r1, '读取来源生成脱敏草稿'), prepareReads()]).toEqual([null, undefined, []]);
  expect(r1.textContent).toContain('报表库');
  expect(api.mock.calls.map(([u]) => u)).toContain('/api/investigations?state=closed&limit=20&cursor=next');

  const sel = r1.querySelector<HTMLSelectElement>('.source-filters select')!;
  sel.value = 'instance:12'; api.mockResolvedValueOnce(jsonResponse({}, 503)); sel.dispatchEvent(new Event('change')); await flush();
  expect(r1.textContent).toContain('读取来源调查失败'); expect(r1.textContent).not.toContain('没有匹配的调查');
  api.mockResolvedValueOnce(invList([])); btn(r1, '重试读取调查')!.click(); await flush();
  expect(api.mock.lastCall?.[0]).toContain('resource=instance%3A12');
  expect(r1.querySelector('app-dialog app-empty-state')?.getAttribute('title')).toBe('没有匹配的调查');
  sel.value = ''; api.mockResolvedValueOnce(invList([])); sel.dispatchEvent(new Event('change')); await flush();
  expect(r1.querySelector('app-dialog app-empty-state')?.getAttribute('title')).toBe('暂无可用的来源调查');
  view.remove(); api.mockReset();

  // Late preparation dropped on version switch + source change clears draft
  api.mockResolvedValueOnce(emptyKnowledge());
  const r2 = await mountHome();
  api.mockResolvedValueOnce(inventory()).mockResolvedValueOnce(invList([inv(firstId, 1)]));
  btn(r2, '从调查整理案例')!.click(); await flush();
  btn(r2, '选择结果 V1')!.click(); await flush();
  const dOld = deferred<Response>(); api.mockImplementationOnce(() => dOld.promise);
  btn(r2, '读取来源生成脱敏草稿')!.click(); await flush();
  api.mockResolvedValueOnce(invList([inv(firstId, 2), inv(secondId, 3)]));
  btn(r2, '重新选择来源')!.click(); await flush();
  btn(r2, '选择结果 V2')!.click(); await flush();
  api.mockResolvedValueOnce(prepared(firstId, 2, '新版本草稿'));
  btn(r2, '读取来源生成脱敏草稿')!.click(); dOld.resolve(prepared(firstId, 1, '旧版本草稿')); await flush();
  const title = () => r2.querySelector<HTMLTextAreaElement>('textarea[aria-label="案例标题"]')?.value;
  expect(title()).toBe('新版本草稿');
  expect(prepareReads()).toEqual([1, 2].map(v => `/api/operations/knowledge/prepare?investigationId=${firstId}&resultVersion=${v}`));
  r2.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); await flush();
  expect(btn(r2, '保存案例草稿')?.disabled).toBe(false);
  api.mockResolvedValueOnce(invList([inv(secondId, 3)])); btn(r2, '重新选择来源')!.click(); await flush();
  expect([title(), btn(r2, '保存案例草稿'), Boolean(btn(r2, '选择结果 V3'))]).toEqual([undefined, undefined, true]);
  view.remove(); api.mockReset();

  // Exact linked version 422 never falls through + permission revocation drops late draft
  api.mockResolvedValueOnce(emptyKnowledge()).mockResolvedValueOnce(jsonResponse({ error: 'OPERATIONS_PRECONDITION_FAILED' }, 422)).mockResolvedValueOnce(inventory()).mockResolvedValueOnce(invList([inv(firstId, 3)]));
  const r3 = await mountHome(`/operations-knowledge?sourceInvestigation=${firstId}&resultVersion=2`);
  expect(prepareReads()).toEqual([`/api/operations/knowledge/prepare?investigationId=${firstId}&resultVersion=2`]);
  expect(r3.textContent).toContain('该来源或结果版本已不可引用');
  expect([Boolean(btn(r3, '选择结果 V3')), btn(r3, '保存案例草稿')]).toEqual([true, undefined]);
  view.remove(); api.mockReset();

  api.mockResolvedValueOnce(emptyKnowledge());
  const dPerm = deferred<Response>(); api.mockImplementationOnce(() => dPerm.promise);
  const r4 = await mountHome(`/operations-knowledge?sourceInvestigation=${firstId}&resultVersion=1`);
  expect(r4.textContent).toContain(firstId);
  window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
  dPerm.resolve(prepared(firstId, 1, '过期草稿')); await flush();
  expect(r4.textContent).not.toContain(firstId); expect(r4.textContent).not.toContain('过期草稿');
  expect([r4.querySelector('textarea'), btn(r4, '从调查整理案例')?.disabled]).toEqual([null, true]);
});

it.each([
  { saveStatus: 404, saveError: 'OPERATIONS_NOT_FOUND', checkStatus: 404, checkError: 'OPERATIONS_NOT_FOUND' },
  { saveStatus: 422, saveError: 'OPERATIONS_PRECONDITION_FAILED', checkStatus: 503, checkError: 'OPERATIONS_DEPENDENCY_UNAVAILABLE' },
])('does one read-only check of submitted source after $saveStatus and handles verification $checkStatus', async ({ saveStatus, saveError, checkStatus, checkError }) => {
  api.mockResolvedValueOnce(emptyKnowledge()).mockResolvedValueOnce(prepared(firstId, 2, '待保存正文'));
  const root = await mountHome(`/operations-knowledge?sourceInvestigation=${firstId}&resultVersion=2`);
  root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); await flush();
  const dChk = deferred<Response>();
  api.mockResolvedValueOnce(jsonResponse({ error: saveError }, saveStatus)).mockImplementationOnce(() => dChk.promise);
  root.querySelector('form#case-candidate')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush();
  expect(root.textContent).toContain('正在核对提交时的来源与结果版本');
  expect([btn(root, '保存案例草稿')?.disabled, btn(root, '重新选择来源')?.disabled]).toEqual([true, true]);
  if (checkStatus === 404) api.mockResolvedValueOnce(inventory()).mockResolvedValueOnce(invList([inv(firstId, 2), inv(secondId, 3)]));
  dChk.resolve(jsonResponse({ error: checkError }, checkStatus)); await flush();
  const exact = `/api/operations/knowledge/prepare?investigationId=${firstId}&resultVersion=2`;
  expect(prepareReads()).toEqual([exact, exact]);
  expect(api.mock.calls.filter(([, o]) => o?.method === 'POST')).toHaveLength(1);
  if (checkStatus === 404) {
    expect(root.textContent).toContain('该来源或结果版本已不可引用'); expect(root.textContent).not.toContain(firstId);
    expect([root.querySelector('form#case-candidate'), Boolean(btn(root, '选择结果 V3'))]).toEqual([null, true]);
  } else {
    expect(root.textContent).toContain('暂无法核对提交时的来源');
    expect(root.querySelector<HTMLTextAreaElement>('textarea[aria-label="案例标题"]')?.value).toBe('待保存正文');
  }
});
