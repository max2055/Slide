import { afterEach, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api/index.js')>(), authFetch,
}));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './instance-detail.js';
import './server-detail.js';

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() {
  let resolve!: (value: any) => void;
  const promise = new Promise<any>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); localStorage.removeItem('permissions'); vi.resetAllMocks(); });

for (const boundary of ['capacity', 'history']) {
  it.each(['switch', 'revoke', 'disconnect'])(`rejects ${boundary} body after headers, then %s`, async action => {
    const el = document.createElement('instance-detail-page') as any;
    document.body.append(el); await el.updateComplete;
    el.instanceId = 1; el.activeTab = 'storage'; el.storageSection = 'capacity';
    const body = deferred();
    const json = vi.fn(() => body.promise);
    authFetch.mockImplementation(async (url: string) => {
      const history = url.includes('/history');
      return { ok: true, status: 200, json: history === (boundary === 'history') ? json
        : async () => history ? { history: [] } : { total_size_gb: 1 } };
    });
    const pending = el.loadTabData(); await settle();
    expect(json).toHaveBeenCalledOnce(); // Both headers have arrived; only JSON is pending.
    if (action === 'switch') { el.instanceId = 2; el._resetEvidence(); }
    if (action === 'revoke') window.dispatchEvent(new CustomEvent('slide-permissions-loaded'));
    if (action === 'disconnect') { el.remove(); el._resetEvidence(); }
    body.resolve(boundary === 'history'
      ? { history: [{ total_size_gb: 999, recorded_at: '2026-10-15T00:00:00Z' }] }
      : { total_size_gb: 999, name: 'old-instance1' });
    await pending;
    expect(el.capacity).toBeNull();
    expect(el.capHistory).toEqual({ time: [], size: [] });
  });
}

it('commits current capacity and history after both bodies finish', async () => {
  const el = document.createElement('instance-detail-page') as any;
  el.instanceId = 1; el.activeTab = 'storage'; el.storageSection = 'capacity';
  authFetch.mockImplementation(async (url: string) => ok(url.includes('/history')
    ? { history: [{ total_size_gb: 42, recorded_at: '2026-10-15T00:00:00Z' }] }
    : { total_size_gb: 42 }));
  await el.loadTabData();
  expect(el.capacity.total_size_gb).toBe(42); expect(el.capHistory.size).toEqual([42]);
});

async function mountServer() {
  localStorage.setItem('permissions', '["servers:manage"]');
  // Supported OS, empty diagnostics cache. Calling the legacy GET would collect.
  authFetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/diagnostics')) throw new Error('Implicit cache-miss collection');
    if (url.endsWith('/instances')) return ok({ instances: [] });
    if (url.endsWith('/overview')) return ok({ item: null });
    return ok({ id: Number(url.split('/').at(-1)), os_type: 'rhel', host: 'isolated.invalid', status: 'offline' });
  });
  const el = document.createElement('server-detail') as any;
  el.serverId = 1; document.body.append(el); await settle(); await el.updateComplete;
  return el;
}

it('never requests diagnostics on entry, all diagnostic tabs, refresh or resource switch with a supported OS and no cache', async () => {
  history.replaceState({}, '', '/server-detail?id=1&detailTab=logs');
  const el = await mountServer();
  const root = el.shadowRoot as ShadowRoot;
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const selected = () => root.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();
  expect(el.server.os_type).toBe('rhel');
  expect(selected()).toBe('诊断');
  expect(el.diagnosticSection).toBe('logs');
  const reads = () => authFetch.mock.calls.filter(([url]) => url === '/api/servers/1').length;
  for (const [key, label] of [
    ['metrics', '指标与趋势'], ['diagnostics', '诊断'], ['related', '关联资源'],
  ]) {
    tabs.find(tab => tab.textContent?.trim() === label)!.click();
    await el.updateComplete;
    expect(selected()).toBe(label);
    expect(new URLSearchParams(location.search).get('detailTab')).toBe(key);

    const before = reads();
    root.querySelector<HTMLButtonElement>('.rd-header .btn-refresh')!.click();
    await settle();
    await el.updateComplete;
    expect(reads()).toBe(before + 1);
    expect(selected()).toBe(label);
  }
  tabs.find(tab => tab.textContent?.trim() === '诊断')!.click();
  await el.updateComplete;
  const diagButtons = [...root.querySelectorAll<HTMLButtonElement>('[role="group"] button')];
  for (const label of ['全部', '网络现场', '进程', '服务', '日志']) {
    diagButtons.find(btn => btn.textContent?.trim() === label)!.click();
    await el.updateComplete;
  }
  const panel = root.querySelector('server-diagnostic-panel') as any;
  await panel.updateComplete;
  expect(panel.shadowRoot?.textContent).toContain('未取得近期系统日志，样本数量未知');
  history.replaceState({}, '', '/server-detail?id=2');
  el.serverId = 2;
  await settle();
  await el.updateComplete;
  expect(el.server.id).toBe(2);
  expect(selected()).toBe('指标与趋势');
  expect(el.diagnostics).toBeNull();
  expect(authFetch.mock.calls.filter(([url]) => /diagnostics/.test(url))).toEqual([]);
});

it('explicit collection uses the POST evidence once, without a second cache-miss GET', async () => {
  const el = await mountServer();
  const evidence = { serverId: 1, quality: 'partial', sections: { logs: { items: [{ message: 'explicit-only' }] } } };
  authFetch.mockResolvedValue(ok({ success: true, diagnostics: evidence }));
  authFetch.mockClear();
  await el.collectDiagnostics();
  expect(authFetch.mock.calls).toEqual([['/api/servers/1/collect-diagnostics', { method: 'POST' }]]);
  expect(el.diagnostics).toEqual(evidence); expect(showToast).toHaveBeenCalledWith('诊断证据已更新', 'success');
});

it.each(['switch', 'revoke', 'disconnect'])('rejects an explicit collection body after %s', async action => {
  const el = await mountServer(); const body = deferred(); const json = vi.fn(() => body.promise);
  authFetch.mockResolvedValueOnce({ ok: true, status: 200, json });
  const pending = el.collectDiagnostics(); await settle(); expect(json).toHaveBeenCalledOnce();
  if (action === 'switch') { el.serverId = 2; await settle(); }
  if (action === 'revoke') window.dispatchEvent(new CustomEvent('slide-session-expired'));
  if (action === 'disconnect') el.remove();
  body.resolve({ success: true, diagnostics: { serverId: 1, secret: 'old' } }); await pending;
  expect(el.diagnostics).toBeNull(); expect(showToast).not.toHaveBeenCalled();
});

it.each([
  { unexpected: 'not a hosted-instance response' },
  { instances: [{ instanceId: 2, name: '缺少类型的实例' }] },
])('keeps malformed hosted instances in the local error state and retries', async body => {
  const el = await mountServer();
  const root = el.shadowRoot as ShadowRoot;
  const related = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.trim() === '关联资源')!;
  related.click();
  authFetch.mockResolvedValueOnce(ok(body));
  await el.loadHostedInstances(1);
  await el.updateComplete;

  const error = root.querySelector('.hosted-error');
  expect(error?.getAttribute('role')).toBe('alert');
  expect(error?.textContent).toContain('托管数据库实例返回格式异常');
  expect(root.querySelector('app-empty-state[title="暂无托管实例"]')).toBeNull();

  error!.querySelector('button')!.click();
  await settle();
  await el.updateComplete;
  expect(root.querySelector('.hosted-error')).toBeNull();
  expect(root.querySelector('app-empty-state[title="暂无托管实例"]')).not.toBeNull();
});

it('preserves collection denial and never falls back to a view-permission GET', async () => {
  const el = await mountServer(); authFetch.mockClear();
  el.diagnostics = { serverId: 1, sections: { systemLogs: { items: [{ message: 'old evidence' }] } } };
  authFetch.mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: 'PERMISSION_DENIED' }) });
  await el.collectDiagnostics();
  expect(authFetch).toHaveBeenCalledOnce(); expect(el.diagnostics).toBeNull();
  expect(showToast).toHaveBeenCalledWith('没有采集诊断证据的权限', 'error');
});

for (const kind of ['server', 'instances']) {
  it.each(['switch', 'revoke', 'disconnect'])(`rejects a delayed ${kind} body after %s`, async action => {
    const el = await mountServer(); const body = deferred(); const json = vi.fn(() => body.promise);
    authFetch.mockResolvedValueOnce({ ok: true, status: 200, json });
    const pending = kind === 'server' ? el.loadServer(1) : el.loadHostedInstances(1);
    await settle(); expect(json).toHaveBeenCalledOnce();
    if (action === 'switch') { el.serverId = 2; await settle(); }
    if (action === 'revoke') window.dispatchEvent(new CustomEvent('slide-permissions-loaded'));
    if (action === 'disconnect') el.remove();
    const before = kind === 'server' ? el.server : el.hostedInstances;
    body.resolve(kind === 'server' ? { id: 1, host: 'OLD' } : { instances: [{ instanceId: 999 }] });
    await pending;
    expect(kind === 'server' ? el.server : el.hostedInstances).toBe(before);
  });
}
