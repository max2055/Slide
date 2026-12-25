import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InvestigationWorkflowView, type WorkflowPage } from './investigation-workflow.ts';
import { investigationApi, InvestigationApiError } from '../controllers/investigation-api.ts';
import { deferred } from '../../../testing/test-harness.ts';

vi.mock('../controllers/investigation-api.ts', async orig => ({ ...await orig<object>(), investigationApi: vi.fn() }));
const api = vi.mocked(investigationApi);
const page = (): WorkflowPage => ({
  investigationId: 'one', version: 2, scopeVersion: 'scope', resources: [{ type: 'instance', id: 1, role: 'primary' }],
  suggestions: [{ relationId: '10', version: 1, hash: 'a'.repeat(64), resource: { type: 'server', id: 2 }, origin: 'manual', state: 'suggested', relationType: 'runs_on', observedAt: '2026-11-01T00:00:00.000Z', validUntil: null }],
  partial: false, receipts: [], nextBefore: null,
});

let view: InvestigationWorkflowView;
const flush = async () => { await new Promise(r => setTimeout(r, 0)); await view.updateComplete; };
const check = (name: string) => (view.shadowRoot!.querySelector(`[aria-label="${name}"]`) as HTMLInputElement).click();
const btn = (name: string) => [...view.shadowRoot!.querySelectorAll('button')].find(b => b.textContent === name)!;
async function mount() {
  view = new InvestigationWorkflowView(); view.investigationId = 'one'; view.version = 2; view.eventIds = [8];
  document.body.append(view); await flush();
}

beforeEach(() => { api.mockReset(); api.mockResolvedValue(page()); localStorage.setItem('user', '{"id":1}'); sessionStorage.clear(); });
afterEach(() => { view?.remove(); localStorage.clear(); sessionStorage.clear(); });

it('guards sourced selection/confirmation, preserves unknown acceptance across remount, erases on expiry, and invalidates stale relation versions', async () => {
  await mount();
  expect([api.mock.calls.every(c => !c[1]?.method), btn('保存确认的范围').disabled]).toEqual([true, true]);
  check('纳入关联对象 服务器 #2'); await flush(); check('确认关联范围变化'); await flush();
  const dPost = deferred<any>();
  api.mockImplementation((_, i) => i?.method === 'POST' ? dPost.promise : Promise.resolve(page()));
  const accepted = vi.fn(); view.addEventListener('investigation-workflow-saved', accepted);
  btn('保存确认的范围').click(); await flush(); view.version = 3; view.eventIds = [8]; await flush();
  dPost.resolve({ id: 'receipt', version: 3 }); await flush(); await flush();
  const posts1 = api.mock.calls.filter(c => c[1]?.method === 'POST');
  expect([posts1.length, accepted.mock.calls.length]).toEqual([1, 1]);
  expect(JSON.parse(posts1[0][1]!.body as string)).toEqual({ expectedVersion: 2, confirmed: true, add: [{ relationId: '10', version: 1, hash: 'a'.repeat(64) }], remove: [] });
  view.remove(); api.mockReset(); api.mockResolvedValue(page());

  // Unknown acceptance survives refresh and reconciles exact body/key
  await mount(); check('纳入关联对象 服务器 #2'); await flush(); check('确认关联范围变化'); await flush();
  api.mockRejectedValueOnce(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  btn('保存确认的范围').click(); await flush();
  const first = api.mock.calls.find(c => c[1]?.method === 'POST')!;
  expect(btn('核对原范围提交').disabled).toBe(false);
  view.remove(); await mount(); view.version = 4; await flush(); api.mockResolvedValue(page());
  btn('核对原范围提交').click(); await flush();
  const posts2 = api.mock.calls.filter(c => c[1]?.method === 'POST');
  expect([posts2.length, posts2[1]]).toEqual([2, first]);
  view.remove(); api.mockReset(); api.mockResolvedValue(page()); sessionStorage.clear();

  // Session expiry erases source, unknown command & late responses
  await mount(); check('纳入关联对象 服务器 #2'); await flush(); check('确认关联范围变化'); await flush();
  const dLate = deferred<any>(); api.mockImplementationOnce(() => dLate.promise);
  btn('保存确认的范围').click(); await flush();
  window.dispatchEvent(new Event('slide-session-expired')); dLate.resolve({ id: 'late' }); await flush();
  expect([view.shadowRoot!.textContent!.includes('纳入下一调查范围'), sessionStorage.length, btn('刷新范围与复测记录').disabled]).toEqual([false, 0, false]);
  api.mockResolvedValue(page()); btn('刷新范围与复测记录').click(); await flush();
  expect([view.shadowRoot!.textContent!.includes('纳入下一调查范围'), btn('保存确认的范围').disabled]).toEqual([true, true]);

  // Changed relation version clears previous selection
  check('纳入关联对象 服务器 #2'); await flush(); check('确认关联范围变化'); await flush();
  api.mockResolvedValue({ ...page(), suggestions: [{ ...page().suggestions[0], version: 2, hash: 'b'.repeat(64) }] });
  btn('刷新范围与复测记录').click(); await flush();
  expect([btn('保存确认的范围').disabled, (view.shadowRoot!.querySelector('[aria-label="纳入关联对象 服务器 #2"]') as HTMLInputElement).checked]).toEqual([true, false]);
});

it('wires optional SQL disposal & operator criterion on retest and gates confirm-close on latest matching-scope recovery', async () => {
  const candidate = { operationId: 'op-sql-disposal-1', approvalRequestId: 88, instanceId: 1, targetDatabase: 'review_a', expectedTargetDatabase: 'review_a', targetMatches: true, authorizationSource: 'policy_low_risk', riskLevel: 'low', completedAt: '2026-12-14T00:10:00.250Z', actorId: '1' };
  const receipt = {
    id: 'rcpt-1', kind: 'retest' as const, version: 3, scopeVersion: 'scope', conclusion: 'recovered' as const,
    from: '2026-12-14T00:11:00.000Z', to: '2026-12-14T00:12:00.000Z', createdAt: '2026-12-14T00:12:05.000Z',
    observations: [{ time: 1, value: 12 }, { time: 2, value: 11 }], disposalOperationId: candidate.operationId,
    recoveryCriterion: { operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 1 }, evidenceId: 'ev-123',
    verificationLayers: { disposalLinkage: { kind: 'sql_operation', status: 'linked' }, metricObservation: { status: 'satisfied', sampleCount: 2 }, businessVerification: { kind: 'sql_operation', status: 'unverified' } },
  };
  api.mockResolvedValue({ ...page(), disposalCandidates: [candidate], receipts: [] });
  await mount();
  const selDisp = view.shadowRoot!.querySelector<HTMLSelectElement>('[aria-label="选择已授权 SQL 处置操作"]')!;
  selDisp.value = candidate.operationId; selDisp.dispatchEvent(new Event('change')); await flush();
  expect(view.shadowRoot!.textContent).toMatch(/审批单 #88.*review_a|review_a.*审批单 #88/s);
  check('确认处置后复测窗口与判据'); await flush(); expect(btn('按处置与判据复测').disabled).toBe(true);

  const op = view.shadowRoot!.querySelector<HTMLSelectElement>('[aria-label="恢复判据比较符"]')!;
  op.value = 'lte'; op.dispatchEvent(new Event('change'));
  const th = view.shadowRoot!.querySelector<HTMLInputElement>('[aria-label="恢复判据阈值"]')!;
  th.value = '100'; th.dispatchEvent(new Event('input')); await flush();
  check('确认处置后复测窗口与判据'); await flush(); expect(btn('按处置与判据复测').disabled).toBe(false);

  api.mockImplementation(async (_p, i) => i?.method === 'POST' ? receipt : { ...page(), version: 3, disposalCandidates: [candidate], receipts: [receipt] });
  btn('按处置与判据复测').click(); await flush(); await flush();
  const posts = api.mock.calls.filter(c => c[1]?.method === 'POST');
  expect([posts.length, posts[0][0]]).toEqual([1, '/one/retest']);
  expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({ expectedVersion: 2, eventId: 8, confirmed: true, disposalOperationId: candidate.operationId, recoveryCriterion: { operator: 'lte', threshold: 100 } });
  for (const s of [candidate.operationId, '<= 100', '已核对处置', '待独立业务复核', 'ev-123']) expect(view.shadowRoot!.textContent).toContain(s);
  view.remove();

  // Emit confirm-close for valid recovered receipt
  const rec = { id: 'rcpt-rec-1', kind: 'retest' as const, version: 3, scopeVersion: 'scope', conclusion: 'recovered' as const, from: '2026-12-15T01:00:00.000Z', to: '2026-12-15T01:05:00.000Z', createdAt: '2026-12-15T01:05:10.000Z', observations: [{ time: 1, value: 8 }], disposalOperationId: 'op-sql-9', evidenceId: 'ev-rec-999' };
  api.mockResolvedValue({ ...page(), version: 3, receipts: [rec] }); await mount();
  const captured = vi.fn(); view.addEventListener('investigation-retest-confirm-close', captured);
  btn('基于本次复测确认恢复并关闭').click();
  expect((captured.mock.calls[0][0] as CustomEvent).detail).toEqual({ receiptId: 'rcpt-rec-1', evidenceId: 'ev-rec-999', from: rec.from, to: rec.to, disposalOperationId: 'op-sql-9' });
  view.remove();

  // Hidden when newer retest is not_improved or recovered scopeVersion is stale
  for (const data of [
    { ...page(), version: 4, receipts: [{ id: 'rcpt-new-fail', kind: 'retest' as const, version: 4, scopeVersion: 'scope', conclusion: 'not_improved' as const, from: '2026-12-15T02:00:00.000Z', to: '2026-12-15T02:05:00.000Z', createdAt: '2026-12-15T02:05:10.000Z', observations: [{ time: 1, value: 95 }] }, rec] },
    { ...page(), version: 4, scopeVersion: 'scope-current', receipts: [{ ...rec, id: 'rcpt-stale-scope', scopeVersion: 'scope-old' }] },
  ]) {
    api.mockResolvedValue(data); await mount();
    expect(view.shadowRoot!.textContent).not.toContain('最新复测回执已观测到恢复');
    expect(btn('基于本次复测确认恢复并关闭')).toBeUndefined();
    view.remove();
  }
});
