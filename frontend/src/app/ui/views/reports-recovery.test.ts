import { afterEach, expect, it, vi } from 'vitest';
import { ReportsPage } from './reports.js';
import { authFetch } from '../../../api/index.js';
import { showToast } from '../components/app-toast-container.js';
vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });
async function page() {
  const element = new ReportsPage();
  vi.spyOn(element, 'firstUpdated').mockImplementation(() => {});
  document.body.append(element); await element.updateComplete;
  return element as any;
}
it('re-reads loaded history without resetting an open config draft or the current range', async () => {
  const element = await page(); element.historyBatch = 2; element.configForm = { name: 'unsaved' };
  vi.mocked(authFetch).mockImplementation(async url => Response.json(String(url).endsWith('/stats') ? { total: 2 } : [{ id: String(url).includes('page=1') ? 1 : 2 }]));
  await element.refreshReadData();
  expect(element.historyBatch).toBe(2); expect(element.reports.map((report: any) => report.id)).toEqual([1, 2]);
  expect(element.configForm.name).toBe('unsaved');
});
it('cannot replace a newer history range loaded while recovery reads were in flight', async () => {
  const element = await page(); element.historyBatch = 1;
  let finish!: (response: Response) => void;
  vi.mocked(authFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(Response.json({ total: 2 }));
  const pending = element.refreshReadData();
  element.historyBatch = 2; element.reports = [{ id: 99 }];
  finish(Response.json([{ id: 1 }]));
  // A newer range must win, so recovery must not proceed to a stats request.
  await pending;
  expect(element.historyBatch).toBe(2); expect(element.reports).toEqual([{ id: 99 }]);
});

// MAX-615 R1 / #361: failed reconciliation must never look like confirmed absence.
it.each([
  () => Promise.resolve(Response.json({ error: 'REPORT_CONFIG_LIST_UNAVAILABLE' }, { status: 503 })),
  () => Promise.reject(new Error('network unavailable')),
  () => Promise.resolve(Response.json({ invalid: true })),
])('shows unknown list state on read failure and recovers without replaying creation', async fail => {
  const element = await page();
  vi.mocked(authFetch).mockImplementationOnce(fail);
  await element.loadConfigs(); await element.updateComplete;
  expect(element.shadowRoot.querySelector('[role="alert"]').textContent).toBeTruthy();
  expect(element.shadowRoot.querySelector('app-empty-state[title="定时报表读取失败"]')).not.toBeNull();
  expect(element.shadowRoot.querySelector('app-empty-state[title="暂无定时报表"]')).toBeNull();
  const create = [...element.shadowRoot.querySelectorAll('button')].find((button: any) => button.textContent.includes('新建计划')) as HTMLButtonElement;
  expect(create.disabled).toBe(true);
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json([{ id: 42, name: 'already committed', cron: '@daily', type: 'health', enabled: false }]));
  await element.loadConfigs(); await element.updateComplete;
  expect(element.shadowRoot.querySelector('[role="alert"]')).toBeNull();
  expect(element.shadowRoot.textContent).toContain('already committed');
  expect(create.disabled).toBe(false);
  expect(vi.mocked(authFetch).mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
});

it('keeps a healthy empty list distinct from failure', async () => {
  const element = await page();
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json([]));
  await element.loadConfigs(); await element.updateComplete;
  expect(element.shadowRoot.querySelector('app-empty-state[title="暂无定时报表"]')).not.toBeNull();
  expect(element.shadowRoot.querySelector('[role="alert"]')).toBeNull();
  const create = [...element.shadowRoot.querySelectorAll('button')].find((button: any) => button.textContent.includes('新建计划')) as HTMLButtonElement;
  expect(create.disabled).toBe(false);
});

it('keeps the confirmation open on DELETE rejection and reads back an accepted deletion', async () => {
  const element = await page();
  const config = { id: 42, name: 'test schedule' };
  element.configs = [config];
  element._confirmDelete(config);
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }));
  await element._deleteConfig();
  expect(authFetch).toHaveBeenCalledExactlyOnceWith('/api/reports/configs/42', { method: 'DELETE' });
  expect(element.showDeleteConfirm).toBe(true);
  expect(element.configs).toEqual([config]);
  expect(showToast).toHaveBeenCalledWith(expect.any(String), 'error');
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ message: '删除成功' })).mockResolvedValueOnce(Response.json([]));
  await element._deleteConfig();
  expect(element.showDeleteConfirm).toBe(false);
  expect(element.configs).toEqual([]);
  expect(authFetch).toHaveBeenLastCalledWith('/api/reports/configs');
});

it.each([
  ['health', '/api/reports/generate', { id: 12 }],
  ['server_health', '/api/servers/reports/generate', { reportId: 13 }],
] as const)('confirms %s generation only after an ID and reads history for an unknown receipt', async (type, path, receipt) => {
  const element = await page();
  const refresh = vi.spyOn(element, 'refreshReadData').mockResolvedValue(undefined);
  vi.mocked(authFetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
  await element._generateReport(type);
  expect(authFetch).toHaveBeenCalledTimes(1);
  expect(authFetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST' }));
  expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('无法确认'), 'error');
  expect(refresh).toHaveBeenCalledOnce();
  vi.mocked(authFetch).mockResolvedValueOnce(Response.json(receipt));
  await element._generateReport(type);
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(showToast).toHaveBeenLastCalledWith('报表已生成。', 'success');
});

it('shows detached preview error banner and retry action when a 503 report is on page 2+ (not visible on current page)', async () => {
  const element = await page();
  element.selectedTargetType = 'server';
  element.historyBatch = 1;
  element.historyTotal = 30;
  element.reports = Array.from({ length: 30 }, (_, idx) => ({
    id: 200 - idx,
    name: `Server Report ${200 - idx}`,
    type: 'server_health',
    status: 'completed',
    created_at: '2026-12-01T00:00:00.000Z',
  }));
  await element.updateComplete;

  // ListBrowser sorts ascending by name (`Server Report 171`..`Server Report 200`),
  // so Report #200 (`element.reports[0]`) is on page 2, not rendered on page 1 (25 rows/page).
  const page2Report = element.reports[0];
  vi.mocked(authFetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }));
  await element._view(page2Report);
  await element.updateComplete;

  const alert = element.shadowRoot.querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert.textContent).toContain(`#${page2Report.id}`);
  const retryBtn = [...alert.querySelectorAll('button')].find((btn: HTMLButtonElement) => btn.textContent?.includes('重试查看')) as HTMLButtonElement | undefined;
  expect(retryBtn).toBeDefined();

  vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ id: page2Report.id, content: '# Report 200 OK' }));
  retryBtn!.click();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  await element.updateComplete;
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(element.preview?.state).toBe('ready');
});

it('settles in-flight report preview (both 503 retryable banner and 200 dialog) when user switches pages mid-request', async () => {
  const element = await page();
  element.selectedTargetType = 'server';
  element.historyBatch = 1;
  element.historyTotal = 30;
  element.reports = Array.from({ length: 30 }, (_, idx) => ({
    id: 100 + idx,
    name: `Report ${String(100 + idx).padStart(3, '0')}`,
    type: 'server_health',
    status: 'completed',
    created_at: '2026-12-01T00:00:00.000Z',
  }));
  await element.updateComplete;

  // 1. Click "查看" on a page-1 row, then switch to page 2 while request is pending, then resolve 503.
  const page1Trigger = element.shadowRoot.querySelector('tbody button') as HTMLButtonElement;
  expect(page1Trigger).not.toBeNull();
  let resolveFetch!: (res: Response) => void;
  vi.mocked(authFetch).mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFetch = resolve; }));
  const pending503 = element._view(element.reports[0], page1Trigger);
  await element.updateComplete;

  // Navigate to page 2 so page1Trigger is disconnected from DOM.
  element.historyBrowser.page = 2;
  element.requestUpdate();
  await element.updateComplete;
  expect(page1Trigger.isConnected).toBe(false);

  resolveFetch(new Response(JSON.stringify({ error: 'TEMPORARY_UNAVAILABLE' }), { status: 503 }));
  await pending503;
  await element.updateComplete;

  expect(element.preview?.state).toBe('unavailable');
  const alert = element.shadowRoot.querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert.textContent).toContain('#100');
  const retryBtn = [...alert.querySelectorAll('button')].find((btn: HTMLButtonElement) => btn.textContent?.includes('重试查看')) as HTMLButtonElement | undefined;
  expect(retryBtn).toBeDefined();

  // Navigate back to page 1: button is unlocked and clickable again.
  element.historyBrowser.page = 1;
  element.requestUpdate();
  await element.updateComplete;
  const restoredTrigger = element.shadowRoot.querySelector('tbody button') as HTMLButtonElement;
  expect(restoredTrigger.disabled).toBe(false);

  // 2. Same mid-request page switch resolving 200 opens preview dialog instead of sticking in loading.
  vi.mocked(authFetch).mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFetch = resolve; }));
  const pending200 = element._view(element.reports[0], restoredTrigger);
  element.historyBrowser.page = 2;
  element.requestUpdate();
  await element.updateComplete;
  resolveFetch(Response.json({ id: 100, content: '<h1>Report 100</h1>' }));
  await pending200;
  await element.updateComplete;
  expect(element.preview?.state).toBe('ready');
});
