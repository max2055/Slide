import { afterEach, expect, it, vi } from 'vitest';
import { ReportsPage } from './reports.js';
import { authFetch } from '../../../api/index.js';
import { showToast } from '../components/app-toast-container.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });

async function page() {
  const el = new ReportsPage();
  vi.spyOn(el, 'firstUpdated').mockImplementation(() => {});
  document.body.append(el); await el.updateComplete;
  return el as any;
}

it('preserves draft & range on refreshReadData, rejects stale recovery reads, distinguishes empty vs failure, and handles DELETE', async () => {
  const e1 = await page(); e1.historyBatch = 2; e1.configForm = { name: 'unsaved' };
  vi.mocked(authFetch).mockImplementation(async u => jsonResponse(String(u).endsWith('/stats') ? { total: 2 } : [{ id: String(u).includes('page=1') ? 1 : 2 }]));
  await e1.refreshReadData();
  expect([e1.historyBatch, e1.reports.map((r: any) => r.id), e1.configForm.name]).toEqual([2, [1, 2], 'unsaved']);
  e1.remove();

  const e2 = await page(); e2.historyBatch = 1;
  const dStale = deferred<Response>();
  vi.mocked(authFetch).mockImplementationOnce(() => dStale.promise).mockResolvedValue(jsonResponse({ total: 2 }));
  const pend = e2.refreshReadData(); e2.historyBatch = 2; e2.reports = [{ id: 99 }];
  dStale.resolve(jsonResponse([{ id: 1 }])); await pend;
  expect([e2.historyBatch, e2.reports]).toEqual([2, [{ id: 99 }]]);
  e2.remove();

  // Healthy empty list vs DELETE failure/success
  const e3 = await page();
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse([]));
  await e3.loadConfigs(); await e3.updateComplete;
  expect([e3.shadowRoot.querySelector('app-empty-state[title="暂无定时报表"]') !== null, e3.shadowRoot.querySelector('[role="alert"]')]).toEqual([true, null]);
  expect(([...e3.shadowRoot.querySelectorAll('button')].find((b: any) => b.textContent.includes('新建计划')) as HTMLButtonElement).disabled).toBe(false);

  vi.mocked(authFetch).mockReset();
  const cfg = { id: 42, name: 'test schedule' }; e3.configs = [cfg]; e3._confirmDelete(cfg);
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse({ error: 'denied' }, 403));
  await e3._deleteConfig();
  expect(authFetch).toHaveBeenCalledExactlyOnceWith('/api/reports/configs/42', { method: 'DELETE' });
  expect([e3.showDeleteConfirm, e3.configs]).toEqual([true, [cfg]]);
  expect(showToast).toHaveBeenCalledWith(expect.any(String), 'error');
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse({ message: '删除成功' })).mockResolvedValueOnce(jsonResponse([]));
  await e3._deleteConfig();
  expect([e3.showDeleteConfirm, e3.configs]).toEqual([false, []]);
  expect(authFetch).toHaveBeenLastCalledWith('/api/reports/configs');
});

// MAX-615 R1 / #361: failed reconciliation must never look like confirmed absence.
it.each([
  () => Promise.resolve(jsonResponse({ error: 'REPORT_CONFIG_LIST_UNAVAILABLE' }, 503)),
  () => Promise.reject(new Error('network unavailable')),
  () => Promise.resolve(jsonResponse({ invalid: true })),
])('shows unknown list state on read failure and recovers without replaying creation', async fail => {
  const el = await page(); vi.mocked(authFetch).mockImplementationOnce(fail);
  await el.loadConfigs(); await el.updateComplete;
  expect([Boolean(el.shadowRoot.querySelector('[role="alert"]').textContent), el.shadowRoot.querySelector('app-empty-state[title="定时报表读取失败"]') !== null, el.shadowRoot.querySelector('app-empty-state[title="暂无定时报表"]')]).toEqual([true, true, null]);
  const create = [...el.shadowRoot.querySelectorAll('button')].find((b: any) => b.textContent.includes('新建计划')) as HTMLButtonElement;
  expect(create.disabled).toBe(true);
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse([{ id: 42, name: 'already committed', cron: '@daily', type: 'health', enabled: false }]));
  await el.loadConfigs(); await el.updateComplete;
  expect([el.shadowRoot.querySelector('[role="alert"]'), el.shadowRoot.textContent.includes('already committed'), create.disabled]).toEqual([null, true, false]);
  expect(vi.mocked(authFetch).mock.calls.every(([, o]) => !o?.method || o.method === 'GET')).toBe(true);
});

it.each([
  ['health', '/api/reports/generate', { id: 12 }],
  ['server_health', '/api/servers/reports/generate', { reportId: 13 }],
] as const)('confirms %s generation only after an ID and reads history for an unknown receipt', async (type, path, receipt) => {
  const el = await page();
  const refresh = vi.spyOn(el, 'refreshReadData').mockResolvedValue(undefined);
  vi.mocked(authFetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
  await el._generateReport(type);
  expect(authFetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST' }));
  expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('无法确认'), 'error');
  expect(refresh).toHaveBeenCalledOnce();
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse(receipt));
  await el._generateReport(type);
  expect([vi.mocked(authFetch).mock.calls.length, vi.mocked(showToast).mock.lastCall]).toEqual([2, ['报表已生成。', 'success']]);
});

it('shows detached preview retry banner on page 2+ and settles mid-request page switches for 503 and 200', async () => {
  const e1 = await page(); e1.selectedTargetType = 'server'; e1.historyBatch = 1; e1.historyTotal = 30;
  e1.reports = Array.from({ length: 30 }, (_, i) => ({ id: 200 - i, name: `Server Report ${200 - i}`, type: 'server_health', status: 'completed', created_at: '2026-12-01T00:00:00.000Z' }));
  await e1.updateComplete;
  const page2Report = e1.reports[0];
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse({ error: 'unavailable' }, 503));
  await e1._view(page2Report); await e1.updateComplete;
  const alert1 = e1.shadowRoot.querySelector('[role="alert"]');
  expect(alert1.textContent).toContain(`#${page2Report.id}`);
  const retry1 = [...alert1.querySelectorAll('button')].find((b: HTMLButtonElement) => b.textContent?.includes('重试查看')) as HTMLButtonElement;
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse({ id: page2Report.id, content: '# Report 200 OK' }));
  retry1.click(); await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); await e1.updateComplete;
  expect([vi.mocked(authFetch).mock.calls.length, e1.preview?.state]).toEqual([2, 'ready']);
  e1.remove(); vi.mocked(authFetch).mockReset();

  const e2 = await page(); e2.selectedTargetType = 'server'; e2.historyBatch = 1; e2.historyTotal = 30;
  e2.reports = Array.from({ length: 30 }, (_, i) => ({ id: 100 + i, name: `Report ${String(100 + i).padStart(3, '0')}`, type: 'server_health', status: 'completed', created_at: '2026-12-01T00:00:00.000Z' }));
  await e2.updateComplete;
  const p1Trigger = e2.shadowRoot.querySelector('tbody button') as HTMLButtonElement;
  const d503 = deferred<Response>(); vi.mocked(authFetch).mockImplementationOnce(() => d503.promise);
  const pend503 = e2._view(e2.reports[0], p1Trigger); await e2.updateComplete;
  e2.historyBrowser.page = 2; e2.requestUpdate(); await e2.updateComplete;
  expect(p1Trigger.isConnected).toBe(false);
  d503.resolve(jsonResponse({ error: 'TEMPORARY_UNAVAILABLE' }, 503)); await pend503; await e2.updateComplete;
  expect(e2.preview?.state).toBe('unavailable');
  expect(e2.shadowRoot.querySelector('[role="alert"]').textContent).toContain('#100');
  expect([...e2.shadowRoot.querySelector('[role="alert"]').querySelectorAll('button')].some((b: HTMLButtonElement) => b.textContent?.includes('重试查看'))).toBe(true);

  e2.historyBrowser.page = 1; e2.requestUpdate(); await e2.updateComplete;
  const restored = e2.shadowRoot.querySelector('tbody button') as HTMLButtonElement;
  expect(restored.disabled).toBe(false);
  const d200 = deferred<Response>(); vi.mocked(authFetch).mockImplementationOnce(() => d200.promise);
  const pend200 = e2._view(e2.reports[0], restored);
  e2.historyBrowser.page = 2; e2.requestUpdate(); await e2.updateComplete;
  d200.resolve(jsonResponse({ id: 100, content: '<h1>Report 100</h1>' })); await pend200; await e2.updateComplete;
  expect(e2.preview?.state).toBe('ready');
});
