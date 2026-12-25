import { afterEach, expect, it, vi } from 'vitest';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', async orig => ({ ...await orig<typeof import('../../../api/index.js')>(), authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './instance-detail.js';
import './server-detail.js';

const settle = () => new Promise(r => setTimeout(r, 0));
async function mountServer() {
  localStorage.setItem('permissions', '["servers:manage"]');
  authFetch.mockImplementation(async (u: string) => {
    if (u.endsWith('/diagnostics')) throw new Error('Implicit cache-miss collection');
    if (u.endsWith('/instances')) return jsonResponse({ instances: [] });
    if (u.endsWith('/overview')) return jsonResponse({ item: null });
    return jsonResponse({ id: Number(u.split('/').at(-1)), os_type: 'rhel', host: 'isolated.invalid', status: 'offline' });
  });
  const el = document.createElement('server-detail') as any;
  el.serverId = 1; document.body.append(el); await settle(); await el.updateComplete;
  return el;
}

afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); localStorage.removeItem('permissions'); vi.resetAllMocks(); });

it.each(['switch', 'revoke', 'disconnect'])('rejects capacity body after headers, then %s', async action => {
  const el = document.createElement('instance-detail-page') as any;
  document.body.append(el); await el.updateComplete;
  el.instanceId = 1; el.activeTab = 'storage'; el.storageSection = 'capacity';
  const body = deferred<any>(); const json = vi.fn(() => body.promise);
  authFetch.mockImplementation(async (u: string) => { expect(u).not.toContain('/capacity/history'); return { ok: true, status: 200, json }; });
  const pending = el.loadTabData(); await settle(); expect(json).toHaveBeenCalledOnce();
  if (action === 'switch') { el.instanceId = 2; el._resetEvidence(); }
  if (action === 'revoke') window.dispatchEvent(new CustomEvent('slide-permissions-loaded'));
  if (action === 'disconnect') { el.remove(); el._resetEvidence(); }
  body.resolve({ total_size_gb: 999, name: 'old-instance1' }); await pending;
  expect(el.capacity).toBeNull();
});

it('commits capacity without /capacity/history, avoids implicit diagnostics GETs, and handles explicit POST/403', async () => {
  const inst = document.createElement('instance-detail-page') as any;
  inst.instanceId = 1; inst.activeTab = 'storage'; inst.storageSection = 'capacity';
  authFetch.mockImplementation(async (u: string) => { expect(u).not.toContain('/capacity/history'); return jsonResponse({ total_size_gb: 42 }); });
  await inst.loadTabData();
  expect([inst.capacity.total_size_gb, authFetch.mock.calls.length]).toEqual([42, 1]);

  // Never requests diagnostics on entry/tabs/refresh/switch
  history.replaceState({}, '', '/server-detail?id=1&detailTab=logs');
  const el = await mountServer(); const root = el.shadowRoot as ShadowRoot;
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const selected = () => root.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();
  expect([el.server.os_type, selected(), el.diagnosticSection]).toEqual(['rhel', '诊断', 'logs']);
  const reads = () => authFetch.mock.calls.filter(([u]) => u === '/api/servers/1').length;
  for (const [key, label] of [['metrics', '监控数据'], ['diagnostics', '诊断'], ['related', '关联资源']]) {
    tabs.find(t => t.textContent?.trim() === label)!.click(); await el.updateComplete;
    expect([selected(), new URLSearchParams(location.search).get('detailTab')]).toEqual([label, key]);
    const before = reads(); root.querySelector<HTMLButtonElement>('.rd-header .btn-refresh')!.click(); await settle(); await el.updateComplete;
    expect([reads(), selected()]).toEqual([before + 1, label]);
  }
  tabs.find(t => t.textContent?.trim() === '诊断')!.click(); await el.updateComplete;
  const diagBtns = [...root.querySelectorAll<HTMLButtonElement>('[role="group"] button')];
  for (const l of ['全部', '网络现场', '进程', '服务', '日志']) { diagBtns.find(b => b.textContent?.trim() === l)!.click(); await el.updateComplete; }
  const panel = root.querySelector('server-diagnostic-panel') as any; await panel.updateComplete;
  expect(panel.shadowRoot?.textContent).toContain('未取得近期系统日志，样本数量未知');
  history.replaceState({}, '', '/server-detail?id=2'); el.serverId = 2; await settle(); await el.updateComplete;
  expect([el.server.id, selected(), el.diagnostics, authFetch.mock.calls.filter(([u]) => /diagnostics/.test(u))]).toEqual([2, '监控数据', null, []]);
  el.remove();

  // Explicit POST evidence once, and 403 clears without fallback GET
  history.replaceState({}, '', '/');
  const el2 = await mountServer();
  const evidence = { serverId: 1, quality: 'partial', sections: { logs: { items: [{ message: 'explicit-only' }] } } };
  authFetch.mockResolvedValue(jsonResponse({ success: true, diagnostics: evidence })); authFetch.mockClear();
  await el2.collectDiagnostics();
  expect(authFetch.mock.calls).toEqual([['/api/servers/1/collect-diagnostics', { method: 'POST' }]]);
  expect(el2.diagnostics).toEqual(evidence); expect(showToast).toHaveBeenCalledWith('诊断证据已更新', 'success');

  authFetch.mockClear(); showToast.mockReset();
  authFetch.mockResolvedValue(jsonResponse({ error: 'PERMISSION_DENIED' }, 403));
  await el2.collectDiagnostics();
  expect([authFetch.mock.calls.length, el2.diagnostics]).toEqual([1, null]);
  expect(showToast).toHaveBeenCalledWith('没有采集诊断证据的权限', 'error');
});

it.each([{ unexpected: 'not a hosted-instance response' }, { instances: [{ instanceId: 2, name: '缺少类型的实例' }] }])(
  'keeps malformed hosted instances in local error state and retries',
  async body => {
    const el = await mountServer(); const root = el.shadowRoot as ShadowRoot;
    [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.trim() === '关联资源')!.click();
    authFetch.mockResolvedValueOnce(jsonResponse(body)); await el.loadHostedInstances(1); await el.updateComplete;
    const err = root.querySelector('.hosted-error')!;
    expect([err.getAttribute('role'), err.textContent?.includes('托管数据库实例返回格式异常'), root.querySelector('app-empty-state[title="暂无托管实例"]')]).toEqual(['alert', true, null]);
    err.querySelector('button')!.click(); await settle(); await el.updateComplete;
    expect([root.querySelector('.hosted-error'), root.querySelector('app-empty-state[title="暂无托管实例"]') !== null]).toEqual([null, true]);
  },
);

for (const kind of ['diagnostics', 'server', 'instances'] as const) {
  it.each(['switch', 'revoke', 'disconnect'])(`rejects a delayed ${kind} body after %s`, async action => {
    const el = await mountServer(); const body = deferred<any>(); const json = vi.fn(() => body.promise);
    authFetch.mockResolvedValueOnce({ ok: true, status: 200, json });
    const pending = kind === 'diagnostics' ? el.collectDiagnostics() : kind === 'server' ? el.loadServer(1) : el.loadHostedInstances(1);
    await settle(); expect(json).toHaveBeenCalledOnce();
    if (action === 'switch') { el.serverId = 2; await settle(); }
    if (action === 'revoke') window.dispatchEvent(new CustomEvent(kind === 'diagnostics' ? 'slide-session-expired' : 'slide-permissions-loaded'));
    if (action === 'disconnect') el.remove();
    const before = kind === 'diagnostics' ? null : kind === 'server' ? el.server : el.hostedInstances;
    body.resolve(kind === 'diagnostics' ? { success: true, diagnostics: { serverId: 1, val: 'old' } } : kind === 'server' ? { id: 1, host: 'OLD' } : { instances: [{ instanceId: 999 }] });
    await pending;
    expect(kind === 'diagnostics' ? el.diagnostics : kind === 'server' ? el.server : el.hostedInstances).toBe(before);
    if (kind === 'diagnostics') expect(showToast).not.toHaveBeenCalled();
  });
}
