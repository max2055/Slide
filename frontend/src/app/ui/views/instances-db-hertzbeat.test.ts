import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './instances-db.js';
import { formatHertzBeatSyncError } from '../components/hertzbeat-resource-helpers.js';

const jsonRes = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const boundMysql = {
  id: 12, name: 'mysql3306', db_type: 'mysql', db_version: '9.6.0', host: '192.168.1.10', port: 3306,
  database_name: 'app', username: 'monitor', environment: 'production', description: '',
  health_status: 'healthy', health_score: 90, status: 'active', created_at: '2026-12-17T00:00:00Z',
  hasCredential: true, credentialVersion: 1,
  hertzbeat: { monitorId: 77, app: 'mysql', syncStatus: 'synced' as const, ownership: 'adopted' as const, collectionInterval: 120, monitorHost: 'host.docker.internal', monitorPort: 3306, lastError: null },
};

async function mountPage() {
  const page = document.createElement('instances-page') as any;
  document.body.append(page);
  await new Promise(r => setTimeout(r, 0));
  await settle(page);
  return page;
}

describe('instances-page HertzBeat v3 integration', () => {
  beforeEach(() => {
    authFetch.mockReset(); showToast.mockReset();
    localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:create', 'instance:update', 'instance:delete', 'instance:manage']));
  });
  afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

  it('uses unified edit form, locks bound identity, checks 90-byte UTF-8 password, keeps details open, and maps error codes', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return jsonRes([boundMysql]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 12, source: 'none' }] });
      return jsonRes({});
    });
    const page = await mountPage();
    await vi.waitFor(() => expect(page.shadowRoot.querySelector('resource-metrics-table')).not.toBeNull());
    expect(page.shadowRoot.textContent).not.toContain('从 HertzBeat 导入');
    const tableRoot = page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot.textContent).toContain('mysql3306'));
    expect(tableRoot.textContent).not.toMatch(/已导入|待补凭据/);
    expect(authFetch.mock.calls.some(([u]) => String(u).includes('/managed-monitor'))).toBe(false);

    page._editInstance(boundMysql); await settle(page);
    for (const sel of ['select[aria-label="数据库类型"]', 'input[aria-label="主机地址"]', 'input[aria-label="端口"]', 'input[aria-label="数据库名"]']) {
      expect(page.shadowRoot.querySelector(sel).disabled).toBe(true);
    }
    expect(page.shadowRoot.querySelector('input[name="username"]')).not.toBeNull();
    expect(page.shadowRoot.querySelector('input[aria-label="密码"]')).not.toBeNull();
    expect(page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    expect(page.shadowRoot.querySelector('[data-schedule-ownership="hertzbeat"]')?.textContent).toContain('HertzBeat');
    expect(page.shadowRoot.querySelector('input[aria-label="采集主机覆盖"]').value).toBe('host.docker.internal');
    expect(page.shadowRoot.textContent).toContain('未实机验证');

    page._updateForm('password', '密'.repeat(31));
    await page._handleSubmit(true); await settle(page);
    expect(page.formErrors.password).toContain('90 字节');
    expect(authFetch.mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(false);

    // Advanced monitor details stays open when clearing override
    page._addInstance(); await settle(page);
    const details = page.shadowRoot.querySelector('details.advanced-monitor') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    details.open = true; details.dispatchEvent(new Event('toggle')); await settle(page);
    const hostIn = page.shadowRoot.querySelector('input[aria-label="采集主机覆盖"]') as HTMLInputElement;
    hostIn.value = 'a'; hostIn.dispatchEvent(new Event('input')); await settle(page);
    hostIn.value = ''; hostIn.dispatchEvent(new Event('input')); await settle(page);
    expect(details.open).toBe(true);

    for (const [code, sub] of [
      ['DATABASE_PASSWORD_TOO_LONG', '90 字节'], ['DB_TARGET_DENIED', 'host.docker.internal'],
      ['MONITOR_UNSUPPORTED_OR_INCOMPLETE', '不受支持'], ['CREDENTIAL_REQUIRED_FOR_MONITOR', '缺少可用的监控凭据'],
      ['HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV', 'authPriv'], ['SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES', 'authPriv'],
      ['HERTZBEAT_ALERT_RULE_CONFIG_INVALID', 'JSON'],
    ] as const) expect(formatHertzBeatSyncError(code)).toContain(sub);
  });

  it('supports deleteRemote=false and forceLocal=true retry after 409 HERTZBEAT_REMOTE_DELETE_FAILED', async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances') return jsonRes([boundMysql]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 12, source: 'none' }] });
      if (init?.method === 'DELETE' && url === '/api/database/instances/12') return jsonRes({ error: 'HERTZBEAT_REMOTE_DELETE_FAILED', lifecycle_state: 'available' }, 409);
      if (init?.method === 'DELETE') return jsonRes({ message: '删除成功', lifecycle_state: 'deleted' });
      return jsonRes({});
    });
    const page = await mountPage();
    page._deleteInstance(boundMysql); await settle(page);
    expect((page.shadowRoot.querySelector('app-dialog input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
    expect(page.shadowRoot.querySelector('app-dialog')?.textContent).toContain('#77');

    await page._handleDelete(false); await settle(page);
    const forceBtn = [...page.shadowRoot.querySelectorAll('app-dialog button')].find((b: any) => b.textContent.includes('仅删除本地记录')) as HTMLButtonElement;
    expect(forceBtn).toBeTruthy(); forceBtn.click();
    await vi.waitFor(() => expect(page.showDeleteDialog).toBe(false));
    expect(authFetch).toHaveBeenCalledWith('/api/database/instances/12?forceLocal=true', { method: 'DELETE' });

    page._deleteInstance(boundMysql); await settle(page);
    const cb2 = page.shadowRoot.querySelector('app-dialog input[type="checkbox"]') as HTMLInputElement;
    cb2.checked = false; cb2.dispatchEvent(new Event('change', { bubbles: true })); await settle(page);
    await page._handleDelete(false);
    await vi.waitFor(() => expect(page.showDeleteDialog).toBe(false));
    expect(authFetch).toHaveBeenCalledWith('/api/database/instances/12?deleteRemote=false', { method: 'DELETE' });
  });

  it('omits locked fields/interval on bound edits and keeps them editable on unbound edits (#1254, #1265)', async () => {
    let current = {
      ...boundMysql, id: 88, name: 'test-db-sync', host: '192.0.2.200', database_name: null as string | null,
      hertzbeat: { ...boundMysql.hertzbeat, monitorId: 701, ownership: 'managed' as const, collectionInterval: 3600, monitorHost: null as string | null, monitorPort: null as number | null },
    };
    const unbound = { ...boundMysql, id: 89, database_name: null, hertzbeat: { monitorId: null, app: null, syncStatus: 'none' as const, ownership: 'none' as const, collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null } };
    const puts: Array<Record<string, unknown>> = [];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances' && !init?.method) return jsonRes([current, unbound]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push(body);
        if (url.endsWith('/88')) current = { ...current, ...(typeof body.name === 'string' ? { name: body.name } : {}), ...(typeof body.description === 'string' ? { description: body.description } : {}) };
        return jsonRes({ message: '更新成功', hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 701 } });
      }
      return jsonRes({});
    });
    const page = await mountPage();

    page._editInstance(current); await settle(page);
    expect(page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    page.monitorInterval = '3000';
    page._updateForm('name', 'test-db-sync-renamed'); page._updateForm('description', 'renamed cleanly');
    await page._handleSubmit(true); await settle(page);
    expect(puts[0]).toEqual({ name: 'test-db-sync-renamed', environment: 'production', username: 'monitor', description: 'renamed cleanly' });

    const rotatedVal = ['rotated', 'pass', 'value'].join('-');
    page._editInstance(current); await settle(page);
    page.monitorHost = 'host.docker.internal'; page.monitorPort = '13306'; page._updateForm('password', rotatedVal);
    await page._handleSubmit(true); await settle(page);
    expect(puts[1]).toEqual({ name: 'test-db-sync-renamed', environment: 'production', username: 'monitor', password: rotatedVal, description: 'renamed cleanly', hertzbeat_monitor_host: 'host.docker.internal', hertzbeat_monitor_port: 13306 });

    page._editInstance(unbound); await settle(page);
    expect(page.shadowRoot.querySelector('input[aria-label="主机地址"]').disabled).toBe(false);
    const intIn = page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]') as HTMLInputElement;
    intIn.value = '120'; intIn.dispatchEvent(new Event('input'));
    page._updateForm('host', '192.0.2.210'); page._updateForm('port', 3307); page._updateForm('database_name', 'orders');
    await page._handleSubmit(true); await settle(page);
    expect(puts[2]).toMatchObject({ db_type: 'mysql', host: '192.0.2.210', port: 3307, database_name: 'orders', hertzbeat_collection_interval: 120 });
  });

  it('renders list-row sync retry/check buttons and inline 待补凭据 badge when credentials missing/unusable (#1267)', async () => {
    const failedInst = { ...boundMysql, id: 91, name: 'db-failed', hertzbeat: { ...boundMysql.hertzbeat, monitorId: null, syncStatus: 'sync_failed' as const, lastError: 'HERTZBEAT_AUTH_FAILED' } };
    const creatingInst = { ...boundMysql, id: 92, name: 'db-creating', hertzbeat: { ...boundMysql.hertzbeat, monitorId: null, syncStatus: 'creating' as const, lastError: null } };
    let managedInventory = true, listReads = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances') { listReads += 1; return jsonRes([failedInst, creatingInst, boundMysql]); }
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: managedInventory, managedInventory, uiOrigin: null });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      if (url === '/api/monitoring/hertzbeat/resources/instance/91/sync' && init?.method === 'POST') return jsonRes({ synced: true, syncStatus: 'synced', monitorId: 801 });
      return jsonRes({});
    });
    const page = await mountPage();
    const tr = () => page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tr().querySelector('[data-resource-sync-id="91"]')).toBeTruthy());
    expect(tr().querySelector('[data-resource-sync-id="91"]').textContent.trim()).toBe('重试同步');
    expect(tr().querySelector('[data-resource-sync-id="92"]').textContent.trim()).toBe('核对监控');
    expect(tr().querySelector('[data-resource-sync-id="12"]')).toBeNull();

    const before = listReads;
    (tr().querySelector('[data-resource-sync-id="91"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('监控状态已核对，已同步至 HertzBeat', 'success'));
    expect(listReads).toBeGreaterThan(before);
    expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/instance/91/sync', { method: 'POST' });

    managedInventory = false;
    await page.loadInstances(); await settle(page);
    expect(tr().querySelector('[data-resource-sync-id="91"]')).toBeNull();
    expect(tr().querySelector('[data-resource-sync-id="92"]')).toBeNull();
    page.remove();

    // Missing/unusable cred badges
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return jsonRes([boundMysql, { ...boundMysql, id: 95, name: 'adopted-no-cred', hasCredential: false, credentialUsable: false }, { ...boundMysql, id: 96, name: 'rotated-unusable', hasCredential: true, credentialUsable: false }]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      return jsonRes({ items: [] });
    });
    const p2 = await mountPage();
    const tr2 = p2.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tr2.querySelectorAll('tbody tr')).toHaveLength(3));
    const rows = [...tr2.querySelectorAll('tbody tr')];
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).not.toMatch(/已导入|待补凭据/);
    for (const row of [rows[1], rows[2]]) {
      expect(row.querySelector('.resource-name-cell app-badge')?.getAttribute('variant')).toBe('warn');
      expect(row.querySelector('.resource-name-cell app-badge')?.textContent).toContain('待补凭据');
    }
  });
});
