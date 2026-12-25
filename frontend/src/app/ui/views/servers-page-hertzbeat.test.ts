import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast, readCurrentPermissions } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn(), readCurrentPermissions: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
vi.mock('../permissions.js', async orig => ({ ...await orig<typeof import('../permissions.js')>(), readCurrentPermissions }));
import './servers-page.js';

const makeServer = (id: number, label: string, syncStatus: 'none' | 'creating' | 'synced' | 'sync_failed' | 'remote_missing', extra: Record<string, unknown> = {}) => ({
  id, host: `192.0.2.${id}`, port: 22, label, os_type: 'rhel', credential_type: 'password' as const, status: 'online' as const,
  last_check_at: null, collection_enabled: true, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z',
  host_key_fingerprint: '', hasCredential: true, credentialUsable: true,
  hertzbeat: { monitorId: syncStatus === 'synced' ? 500 + id : null, app: syncStatus === 'none' ? null : 'linux', syncStatus, ownership: syncStatus === 'none' ? 'none' : 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: syncStatus === 'sync_failed' ? 'HERTZBEAT_UPSTREAM_UNAVAILABLE' : null },
  ...extra,
});
const flush = async (el: any) => { await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };
const mount = async () => { const p = document.createElement('servers-page') as any; document.body.append(p); await flush(p); return p; };
const tblRoot = (p: any) => p.shadowRoot.querySelector('resource-metrics-table').shadowRoot as ShadowRoot;

describe('servers-page HertzBeat list sync retry (#1267)', () => {
  beforeEach(() => {
    authFetch.mockReset(); showToast.mockReset(); readCurrentPermissions.mockReset().mockResolvedValue(['servers:view', 'servers:manage']);
    localStorage.setItem('permissions', JSON.stringify(['servers:view', 'servers:manage']));
  });
  afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

  it('renders retry/check sync buttons, guards concurrent clicks, toasts results, and refreshes', async () => {
    let listReads = 0, syncCalls = 0;
    const dSync = deferred<Response>();
    authFetch.mockImplementation(async (u: string, i?: RequestInit) => {
      if (u === '/api/servers') { listReads += 1; return jsonResponse([makeServer(11, 'srv-failed', 'sync_failed'), makeServer(12, 'srv-creating', 'creating'), makeServer(13, 'srv-unbound', 'none'), makeServer(14, 'srv-synced', 'synced')]); }
      if (u === '/api/monitoring/hertzbeat/capabilities') return jsonResponse({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      if (u.endsWith('/monitoring-summary')) return jsonResponse({ items: [] });
      if (u === '/api/monitoring/hertzbeat/resources/server/11/sync' && i?.method === 'POST') { syncCalls += 1; return dSync.promise; }
      if (u === '/api/monitoring/hertzbeat/resources/server/12/sync' && i?.method === 'POST') return jsonResponse({ synced: false, syncStatus: 'sync_failed', warning: 'HERTZBEAT_AUTH_FAILED' });
      return jsonResponse({});
    });
    const page = await mount();
    await vi.waitFor(() => expect(tblRoot(page).querySelector('[data-resource-sync-id="11"]')).toBeTruthy());
    const btn = (id: number) => tblRoot(page).querySelector<HTMLButtonElement>(`[data-resource-sync-id="${id}"]`);
    expect([btn(11)?.textContent?.trim(), btn(12)?.textContent?.trim(), btn(13), btn(14)]).toEqual(['重试同步', '核对监控', null, null]);

    const readsBefore = listReads;
    btn(11)!.click(); await flush(page);
    await vi.waitFor(() => expect(btn(11)!.textContent?.trim()).toBe('同步中…'));
    expect([btn(11)!.disabled, btn(12)!.disabled]).toEqual([true, true]);
    btn(11)!.click(); expect(syncCalls).toBe(1);

    dSync.resolve(jsonResponse({ synced: true, syncStatus: 'synced', monitorId: 511 }));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('监控状态已核对，已同步至 HertzBeat', 'success'));
    expect(listReads).toBeGreaterThan(readsBefore);
    expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/server/11/sync', { method: 'POST' });

    await flush(page); btn(12)!.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith('监控同步核对未完成，但 HertzBeat 认证失败，请在系统设置中核对账号密码或 API Token。', 'warning'));
  });

  it('gates sync buttons by managedInventory & permissions, and renders 待补凭据 badges without 已导入', async () => {
    let managedInventory = false;
    authFetch.mockImplementation(async (u: string) => u === '/api/servers' ? jsonResponse([makeServer(21, 'srv-failed', 'sync_failed')])
      : u === '/api/monitoring/hertzbeat/capabilities' ? jsonResponse({ configured: managedInventory, managedInventory, uiOrigin: null })
      : u.endsWith('/monitoring-summary') ? jsonResponse({ items: [] }) : jsonResponse({}));

    const p1 = await mount();
    await vi.waitFor(() => expect(tblRoot(p1).querySelector('[data-resource-detail-id="21"]')).toBeTruthy());
    expect(tblRoot(p1).querySelector('[data-resource-sync-id="21"]')).toBeNull();
    p1.remove();

    managedInventory = true; localStorage.setItem('permissions', JSON.stringify(['servers:view']));
    readCurrentPermissions.mockResolvedValue(['servers:view']);
    const p2 = await mount();
    await vi.waitFor(() => expect(tblRoot(p2).querySelector('[data-resource-sync-id="21"]')).toBeTruthy());
    const dis = tblRoot(p2).querySelector<HTMLButtonElement>('[data-resource-sync-id="21"]')!;
    expect([dis.disabled, dis.title]).toEqual([true, expect.stringContaining('服务器管理权限')]);
    dis.click(); await flush(p2);
    expect(authFetch.mock.calls.some(([u]) => String(u).endsWith('/sync'))).toBe(false);
    p2.remove();

    // Missing/unusable credential inline badge
    const rows = [
      makeServer(31, 'srv-missing', 'synced', { hasCredential: false, credentialUsable: false, hertzbeat: { ...makeServer(31, 'srv-missing', 'synced').hertzbeat, ownership: 'adopted' } }),
      makeServer(32, 'srv-unusable', 'synced', { hasCredential: true, credentialUsable: false }),
      makeServer(33, 'srv-healthy', 'synced', { hasCredential: true, credentialUsable: true, hertzbeat: { ...makeServer(33, 'srv-healthy', 'synced').hertzbeat, ownership: 'adopted' } }),
    ];
    authFetch.mockImplementation(async (u: string) => u === '/api/servers' ? jsonResponse(rows)
      : u === '/api/monitoring/hertzbeat/capabilities' ? jsonResponse({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' })
      : u.endsWith('/monitoring-summary') ? jsonResponse({ items: [] }) : jsonResponse({}));
    const p3 = await mount();
    await vi.waitFor(() => expect(tblRoot(p3).querySelectorAll('tbody tr').length).toBe(3));
    const names = [...tblRoot(p3).querySelectorAll('tbody tr')].map(r => r.querySelector('.resource-name-cell')?.textContent ?? '');
    expect(names[0]).toContain('待补凭据'); expect(names[0]).not.toContain('已导入');
    expect(names[1]).toContain('待补凭据');
    expect(names[2]).not.toMatch(/待补凭据|已导入/);
  });
});
