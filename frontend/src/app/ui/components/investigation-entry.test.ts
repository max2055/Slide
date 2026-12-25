import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { InvestigationEntry } from './investigation-entry.ts';
import { investigationApi, InvestigationApiError } from '../controllers/investigation-api.ts';
import { deferred } from '../../../testing/test-harness.ts';

vi.mock('../controllers/investigation-api.ts', async orig => ({ ...await orig<object>(), investigationApi: vi.fn() }));
const api = vi.mocked(investigationApi);
const context = {
  schemaVersion: 1 as const, resourceRefs: [{ type: 'instance' as const, id: 7, role: 'primary' as const }],
  from: '2026-10-30T00:00:00.000Z', to: '2026-10-30T01:00:00.000Z', dimensions: {},
  metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, sourceEventIds: [12], returnTo: '/instance-detail?id=7',
};
const value = () => ({ context: structuredClone(context), facts: [], modelInvoked: false });
const flush = async (v: InvestigationEntry) => { await v.updateComplete; await new Promise(r => setTimeout(r, 0)); await v.updateComplete; };
const mount = async (ctx = structuredClone(context), names?: Record<string, string>) => {
  const v = new InvestigationEntry(); v.context = ctx; if (names) v.resourceNames = names;
  document.body.append(v); await flush(v); return v;
};

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); sessionStorage.clear(); api.mockReset().mockResolvedValue(value()); });
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it.each(['slide-session-expired', 'slide-permissions-loaded'])('%s discards late facts and erases rendered context', async event => {
  const d = deferred<any>(); api.mockImplementation(() => d.promise);
  const v = await mount();
  window.dispatchEvent(new CustomEvent(event)); d.resolve(value()); await flush(v);
  expect([v.textContent?.includes('db.uptime_seconds'), v.querySelector('a')]).toEqual([false, null]);
});

it('reads facts on mount, retries frozen unknown submissions, clears on scope change/404, and guards concurrent save races', async () => {
  const v1 = await mount(); expect(api.mock.calls.map(c => c[0])).toEqual(['/entry-facts']);
  api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  await (v1 as any).save(); await (v1 as any).save();
  const drafts = api.mock.calls.filter(c => c[0] === '/drafts');
  expect([drafts.length, sessionStorage.length]).toEqual([2, 1]); expect(drafts[1]).toEqual(drafts[0]);

  v1.context = { ...context, returnTo: '/instance-detail?id=7&tab=another' }; await v1.updateComplete;
  expect([(v1 as any).pendingContext, (v1 as any).unknown]).toEqual([null, false]);

  const denied = vi.fn(); v1.addEventListener('investigation-entry-denied', denied);
  api.mockRejectedValue(new InvestigationApiError(404, 'INVESTIGATION_NOT_FOUND'));
  await (v1 as any).load(); await v1.updateComplete;
  expect([v1.querySelector('a'), denied.mock.calls.length]).toEqual([null, 1]);
  v1.remove(); api.mockReset().mockResolvedValue(value()); sessionStorage.clear();

  // Same-context parent rerender preserves completion; changed window invalidates save; 404 read during save blocks reopening
  const runSaveRace = async (mode: 'same' | 'window' | 'revoked') => {
    const v = await mount();
    const d = deferred<any>();
    api.mockImplementation(p => p === '/drafts' ? d.promise : mode === 'revoked' ? Promise.reject(new InvestigationApiError(404, 'INVESTIGATION_NOT_FOUND')) : Promise.resolve(value()));
    const created = vi.fn(); v.addEventListener('investigation-draft-created', created);
    const saving = (v as any).save();
    await vi.waitFor(() => expect(api.mock.calls.some(c => c[0] === '/drafts')).toBe(true));
    if (mode === 'same') { v.context = structuredClone(context); await flush(v); }
    else if (mode === 'window') { v.context = { ...context, from: '2026-10-30T00:30:00.000Z' }; await v.updateComplete; }
    else await (v as any).load();
    d.resolve({ id: '00000000-0000-4000-8000-000000000001', context, modelInvoked: false });
    await saving; await v.updateComplete;
    const out = { saving: (v as any).saving, created: created.mock.calls.length, pendingKey: (v as any).pendingKey, hasLink: Boolean(v.querySelector('a')), hasMetric: Boolean(v.textContent?.includes('db.uptime_seconds')) };
    v.remove(); api.mockReset().mockResolvedValue(value()); sessionStorage.clear();
    return out;
  };
  expect(await runSaveRace('same')).toMatchObject({ saving: false, created: 1 });
  expect(await runSaveRace('window')).toMatchObject({ saving: false, created: 0, pendingKey: '' });
  expect(await runSaveRace('revoked')).toMatchObject({ saving: false, created: 0, hasLink: false, hasMetric: false });
});

it('shrinks oversized 90-day windows to 31 days and distinguishes save-and-start with friendly names (#1162)', async () => {
  const to = '2026-11-29T10:00:00.000Z', expectedFrom = new Date(Date.parse(to) - 31 * 86_400_000).toISOString();
  const oversized = { schemaVersion: 1 as const, resourceRefs: [{ type: 'server' as const, id: 5, role: 'primary' as const }], from: new Date(Date.parse(to) - 90 * 86_400_000).toISOString(), to, sourceEventIds: [], returnTo: '/server-detail?id=5' };
  history.replaceState({}, '', `/workbench?entry=${encodeURIComponent(JSON.stringify(oversized))}`);
  api.mockResolvedValue({ context: { ...oversized, from: expectedFrom }, facts: [{ resource: { type: 'server', id: 5 }, metrics: [] }], modelInvoked: false });
  const v1 = await mount(structuredClone(oversized) as any);
  expect(api).not.toHaveBeenCalled(); expect(v1.textContent).toContain('AI 事实调查观察窗口上限为 31 天');
  ([...v1.querySelectorAll('button')].find(b => b.textContent?.includes('缩短为窗口末尾 31 天继续')) as HTMLButtonElement).click();
  await flush(v1);
  const calls = api.mock.calls.filter(c => c[0] === '/entry-facts');
  expect(calls).toHaveLength(1);
  expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({ from: expectedFrom, to, resourceRefs: oversized.resourceRefs });
  expect(JSON.parse(new URLSearchParams(location.search).get('entry')!)).toMatchObject({ from: expectedFrom, to });
  for (const label of ['保存并开始分析', '仅保存草案（不调模型）']) {
    expect(([...v1.querySelectorAll('button')].find(b => b.textContent?.includes(label)) as HTMLButtonElement).disabled).toBe(false);
  }
  v1.remove(); api.mockReset().mockResolvedValue(value());

  const v2 = await mount(structuredClone(context), { 'instance:7': '核心交易主库' });
  expect(v2.querySelector('dl')?.textContent).toContain('核心交易主库');
  expect(v2.querySelector('dl')?.textContent).not.toMatch(/instance:7|2026-10-30T00:00:00\.000Z/);
  api.mockResolvedValueOnce({ id: '00000000-0000-4000-8000-000000000099' });
  const events: unknown[] = []; v2.addEventListener('investigation-draft-created', e => events.push((e as CustomEvent).detail));
  ([...v2.querySelectorAll('button')].find(b => b.textContent?.trim() === '保存并开始分析') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(events).toEqual([{ id: '00000000-0000-4000-8000-000000000099', context, startAnalysis: true }]));
});
