import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast, readCurrentPermissions } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  showToast: vi.fn(),
  readCurrentPermissions: vi.fn(),
}));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
vi.mock('../permissions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../permissions.js')>();
  return { ...actual, readCurrentPermissions };
});

import './servers-page.js';

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function makeServer(id: number, label: string, syncStatus: 'none' | 'creating' | 'synced' | 'sync_failed' | 'remote_missing') {
  return {
    id,
    host: `192.0.2.${id}`,
    port: 22,
    label,
    os_type: 'rhel',
    credential_type: 'password' as const,
    status: 'online' as const,
    last_check_at: null,
    collection_enabled: true,
    created_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    host_key_fingerprint: '',
    hasCredential: true,
    credentialUsable: true,
    hertzbeat: {
      monitorId: syncStatus === 'synced' ? 500 + id : null,
      app: syncStatus === 'none' ? null : 'linux',
      syncStatus,
      ownership: syncStatus === 'none' ? 'none' : 'managed',
      collectionInterval: 60,
      monitorHost: null,
      monitorPort: null,
      lastError: syncStatus === 'sync_failed' ? 'HERTZBEAT_UPSTREAM_UNAVAILABLE' : null,
    },
  };
}

async function settle(element: HTMLElement & { updateComplete: Promise<unknown> }) {
  await element.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await element.updateComplete;
}

describe('servers-page HertzBeat list sync retry (#1267)', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
    readCurrentPermissions.mockReset();
    readCurrentPermissions.mockResolvedValue(['servers:view', 'servers:manage']);
    localStorage.setItem('permissions', JSON.stringify(['servers:view', 'servers:manage']));
  });

  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it('renders retry/check buttons for sync_failed and creating rows, guards concurrent clicks, calls /sync, shows describeSyncToast feedback, and refreshes', async () => {
    const failedSrv = makeServer(11, 'srv-failed', 'sync_failed');
    const creatingSrv = makeServer(12, 'srv-creating', 'creating');
    const unboundSrv = makeServer(13, 'srv-unbound', 'none');
    const syncedSrv = makeServer(14, 'srv-synced', 'synced');

    let listReads = 0;
    let resolveSync!: (v: unknown) => void;
    let syncCalls = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/servers') {
        listReads += 1;
        return jsonRes([failedSrv, creatingSrv, unboundSrv, syncedSrv]);
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      }
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      if (url === '/api/monitoring/hertzbeat/resources/server/11/sync' && init?.method === 'POST') {
        syncCalls += 1;
        return new Promise((resolve) => { resolveSync = resolve; });
      }
      if (url === '/api/monitoring/hertzbeat/resources/server/12/sync' && init?.method === 'POST') {
        return jsonRes({ synced: false, syncStatus: 'sync_failed', warning: 'HERTZBEAT_AUTH_FAILED' });
      }
      return jsonRes({});
    });

    const page = document.createElement('servers-page') as any;
    document.body.append(page);
    await settle(page);

    const tableRoot = () => page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot().querySelector('[data-resource-sync-id="11"]')).toBeTruthy());

    const retryBtn = tableRoot().querySelector('[data-resource-sync-id="11"]') as HTMLButtonElement;
    const checkBtn = tableRoot().querySelector('[data-resource-sync-id="12"]') as HTMLButtonElement;
    expect(retryBtn.textContent?.trim()).toBe('重试同步');
    expect(checkBtn.textContent?.trim()).toBe('核对监控');
    expect(tableRoot().querySelector('[data-resource-sync-id="13"]')).toBeNull();
    expect(tableRoot().querySelector('[data-resource-sync-id="14"]')).toBeNull();

    const readsBefore = listReads;
    retryBtn.click();
    await settle(page);
    await vi.waitFor(() => expect((tableRoot().querySelector('[data-resource-sync-id="11"]') as HTMLButtonElement).textContent?.trim()).toBe('同步中…'));
    expect((tableRoot().querySelector('[data-resource-sync-id="11"]') as HTMLButtonElement).disabled).toBe(true);
    expect((tableRoot().querySelector('[data-resource-sync-id="12"]') as HTMLButtonElement).disabled).toBe(true);
    // Second click while busy does not re-invoke /sync
    (tableRoot().querySelector('[data-resource-sync-id="11"]') as HTMLButtonElement).click();
    expect(syncCalls).toBe(1);

    resolveSync(jsonRes({ synced: true, syncStatus: 'synced', monitorId: 511 }));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('监控状态已核对，已同步至 HertzBeat', 'success'));
    expect(listReads).toBeGreaterThan(readsBefore);
    expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/server/11/sync', { method: 'POST' });

    // Warning toast on sync_failed response
    await settle(page);
    (tableRoot().querySelector('[data-resource-sync-id="12"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith(
      '监控同步核对未完成，但 HertzBeat 认证失败，请在系统设置中核对账号密码或 API Token。',
      'warning',
    ));
  });

  it('hides list-row sync buttons when managedInventory=false and disables them when lacking servers:manage permission', async () => {
    const failedSrv = makeServer(21, 'srv-failed', 'sync_failed');
    let managedInventory = false;
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/servers') return jsonRes([failedSrv]);
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: managedInventory, managedInventory, uiOrigin: null });
      }
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      return jsonRes({});
    });

    // Case 1: managedInventory=false -> button not rendered
    const page = document.createElement('servers-page') as any;
    document.body.append(page);
    await settle(page);
    const tableRoot = () => page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot().querySelector('[data-resource-detail-id="21"]')).toBeTruthy());
    expect(tableRoot().querySelector('[data-resource-sync-id="21"]')).toBeNull();
    page.remove();

    // Case 2: managedInventory=true, read-only servers:view -> button disabled and click is a no-op
    managedInventory = true;
    localStorage.setItem('permissions', JSON.stringify(['servers:view']));
    readCurrentPermissions.mockResolvedValue(['servers:view']);
    const readonlyPage = document.createElement('servers-page') as any;
    document.body.append(readonlyPage);
    await settle(readonlyPage);
    const roRoot = () => readonlyPage.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(roRoot().querySelector('[data-resource-sync-id="21"]')).toBeTruthy());
    const disabledBtn = roRoot().querySelector('[data-resource-sync-id="21"]') as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(disabledBtn.title).toContain('服务器管理权限');
    disabledBtn.click();
    await settle(readonlyPage);
    expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/sync'))).toBe(false);
  });

  it('shows inline 待补凭据 badge when server credentials are missing or unusable and never shows 已导入', async () => {
    const adoptedMissing = {
      ...makeServer(31, 'srv-missing', 'synced'),
      hasCredential: false,
      credentialUsable: false,
      hertzbeat: {
        ...makeServer(31, 'srv-missing', 'synced').hertzbeat,
        ownership: 'adopted',
      },
    };
    const unusableCred = {
      ...makeServer(32, 'srv-unusable', 'synced'),
      hasCredential: true,
      credentialUsable: false,
    };
    const healthyAdopted = {
      ...makeServer(33, 'srv-healthy', 'synced'),
      hasCredential: true,
      credentialUsable: true,
      hertzbeat: {
        ...makeServer(33, 'srv-healthy', 'synced').hertzbeat,
        ownership: 'adopted',
      },
    };
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/servers') return jsonRes([adoptedMissing, unusableCred, healthyAdopted]);
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      }
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      return jsonRes({});
    });

    const page = document.createElement('servers-page') as any;
    document.body.append(page);
    await settle(page);

    const tableRoot = () => page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot().querySelectorAll('tbody tr').length).toBe(3));
    const rows = [...tableRoot().querySelectorAll('tbody tr')];
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).toContain('待补凭据');
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
    expect(rows[1].querySelector('.resource-name-cell')?.textContent).toContain('待补凭据');
    expect(rows[2].querySelector('.resource-name-cell')?.textContent).not.toContain('待补凭据');
    expect(rows[2].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
  });
});
