import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './instances-db.js';
import { formatHertzBeatSyncError } from '../components/hertzbeat-resource-helpers.js';

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const boundMysql = {
  id: 12,
  name: 'mysql3306',
  db_type: 'mysql',
  db_version: '9.6.0',
  host: '192.168.1.10',
  port: 3306,
  database_name: 'app',
  username: 'monitor',
  environment: 'production',
  description: '',
  health_status: 'healthy',
  health_score: 90,
  status: 'active',
  created_at: '2026-12-17T00:00:00Z',
  hasCredential: true,
  credentialVersion: 1,
  hertzbeat: {
    monitorId: 77,
    app: 'mysql',
    syncStatus: 'synced',
    ownership: 'adopted',
    collectionInterval: 120,
    monitorHost: 'host.docker.internal',
    monitorPort: 3306,
    lastError: null,
  },
};

const settle = async (el: any) => {
  await el.updateComplete;
  await new Promise((r) => setTimeout(r, 0));
  await el.updateComplete;
};

describe('instances-page HertzBeat v3 integration', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
    localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:create', 'instance:update', 'instance:delete', 'instance:manage']));
  });
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it('uses a single unified edit form, avoids N+1 managed-monitor calls, locks bound identity, and checks 90-byte UTF-8 password', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return jsonRes([boundMysql]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 12, source: 'none' }] });
      return jsonRes({});
    });

    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);
    await vi.waitFor(() => expect(page.shadowRoot.querySelector('resource-metrics-table')).not.toBeNull());
    expect(page.shadowRoot.textContent).not.toContain('从 HertzBeat 导入');
    const tableRoot = page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot.textContent).toContain('mysql3306'));
    expect(tableRoot.textContent).not.toContain('已导入');
    expect(tableRoot.textContent).not.toContain('待补凭据');
    expect(authFetch.mock.calls.some(([url]) => String(url).includes('/managed-monitor'))).toBe(false);

    page._editInstance(boundMysql);
    await settle(page);

    expect(page.shadowRoot.querySelector('select[aria-label="数据库类型"]').disabled).toBe(true);
    expect(page.shadowRoot.querySelector('input[aria-label="主机地址"]').disabled).toBe(true);
    expect(page.shadowRoot.querySelector('input[aria-label="端口"]').disabled).toBe(true);
    expect(page.shadowRoot.querySelector('input[aria-label="数据库名"]').disabled).toBe(true);
    // Username and credential input stay visible on edit (no dual-form hiding)
    expect(page.shadowRoot.querySelector('input[name="username"]')).not.toBeNull();
    expect(page.shadowRoot.querySelector('input[aria-label="密码"]')).not.toBeNull();
    // Schedule is owned by HertzBeat on bound instances: no editable collection interval input (#1265)
    expect(page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    expect(page.shadowRoot.querySelector('[data-schedule-ownership="hertzbeat"]')?.textContent).toContain('HertzBeat');
    expect(page.shadowRoot.querySelector('input[aria-label="采集主机覆盖"]').value).toBe('host.docker.internal');
    expect(page.shadowRoot.textContent).toContain('未实机验证');

    // 31 CJK chars = 93 UTF-8 bytes > 90
    const tooLong = '密'.repeat(31);
    page._updateForm('password', tooLong);
    await page._handleSubmit(true);
    await settle(page);
    expect(page.formErrors.password).toContain('90 字节');
    expect(authFetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('supports deleteRemote=false and forceLocal=true retry after 409 HERTZBEAT_REMOTE_DELETE_FAILED', async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances') return jsonRes([boundMysql]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 12, source: 'none' }] });
      if (init?.method === 'DELETE' && url === '/api/database/instances/12?deleteRemote=false') {
        return jsonRes({ message: '删除成功', lifecycle_state: 'deleted' });
      }
      if (init?.method === 'DELETE' && url === '/api/database/instances/12') {
        return jsonRes({ error: 'HERTZBEAT_REMOTE_DELETE_FAILED', lifecycle_state: 'available' }, 409);
      }
      if (init?.method === 'DELETE' && url === '/api/database/instances/12?forceLocal=true') {
        return jsonRes({ message: '删除成功', lifecycle_state: 'deleted' });
      }
      return jsonRes({});
    });

    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);

    page._deleteInstance(boundMysql);
    await settle(page);
    const checkbox = page.shadowRoot.querySelector('app-dialog input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(page.shadowRoot.querySelector('app-dialog')?.textContent).toContain('#77');

    // First try default delete -> 409 remote delete failed -> shows force local button
    await page._handleDelete(false);
    await settle(page);
    const forceBtn = [...page.shadowRoot.querySelectorAll('app-dialog button')].find((b: any) => b.textContent.includes('仅删除本地记录')) as HTMLButtonElement;
    expect(forceBtn).toBeTruthy();

    // Retry with forceLocal=true
    forceBtn.click();
    await vi.waitFor(() => expect(page.showDeleteDialog).toBe(false));
    expect(authFetch).toHaveBeenCalledWith('/api/database/instances/12?forceLocal=true', { method: 'DELETE' });

    // Also verify unchecked deleteRemote=false
    page._deleteInstance(boundMysql);
    await settle(page);
    const cb2 = page.shadowRoot.querySelector('app-dialog input[type="checkbox"]') as HTMLInputElement;
    cb2.checked = false;
    cb2.dispatchEvent(new Event('change', { bubbles: true }));
    await settle(page);
    await page._handleDelete(false);
    await vi.waitFor(() => expect(page.showDeleteDialog).toBe(false));
    expect(authFetch).toHaveBeenCalledWith('/api/database/instances/12?deleteRemote=false', { method: 'DELETE' });
  });

  it('keeps advanced monitor details open when clearing override inputs and maps backend error codes accurately', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return jsonRes([]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      return jsonRes({ items: [] });
    });
    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);
    page._addInstance();
    await settle(page);

    const details = page.shadowRoot.querySelector('details.advanced-monitor') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    await settle(page);

    const hostInput = page.shadowRoot.querySelector('input[aria-label="采集主机覆盖"]') as HTMLInputElement;
    hostInput.value = 'a';
    hostInput.dispatchEvent(new Event('input'));
    await settle(page);
    hostInput.value = '';
    hostInput.dispatchEvent(new Event('input'));
    await settle(page);
    expect(details.open).toBe(true);

    expect(formatHertzBeatSyncError('DATABASE_PASSWORD_TOO_LONG')).toContain('90 字节');
    expect(formatHertzBeatSyncError('DB_TARGET_DENIED')).toContain('host.docker.internal');
    expect(formatHertzBeatSyncError('MONITOR_UNSUPPORTED_OR_INCOMPLETE')).toContain('不受支持');
    expect(formatHertzBeatSyncError('CREDENTIAL_REQUIRED_FOR_MONITOR')).toContain('缺少可用的监控凭据');
    expect(formatHertzBeatSyncError('HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV')).toContain('authPriv');
    expect(formatHertzBeatSyncError('SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES')).toContain('authPriv');
    expect(formatHertzBeatSyncError('HERTZBEAT_ALERT_RULE_CONFIG_INVALID')).toContain('JSON');
  });

  it('omits locked identity fields and collection interval on bound instance edit while supporting consecutive name and monitor-override edits (#1254, #1265)', async () => {
    let current = {
      ...boundMysql,
      id: 88,
      name: 'test-db-sync',
      host: '192.0.2.200',
      database_name: null as string | null,
      description: '',
      hertzbeat: {
        ...boundMysql.hertzbeat,
        monitorId: 701,
        ownership: 'managed',
        collectionInterval: 3600,
        monitorHost: null as string | null,
        monitorPort: null as number | null,
      },
    };
    const putPayloads: Array<Record<string, unknown>> = [];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances' && !init?.method) return jsonRes([current]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 88, source: 'hertzbeat' }] });
      if (url === '/api/database/instances/88' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        putPayloads.push(body);
        current = {
          ...current,
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          hertzbeat: {
            ...current.hertzbeat,
            ...(Object.prototype.hasOwnProperty.call(body, 'hertzbeat_monitor_host') ? { monitorHost: body.hertzbeat_monitor_host as string | null } : {}),
            ...(Object.prototype.hasOwnProperty.call(body, 'hertzbeat_monitor_port') ? { monitorPort: body.hertzbeat_monitor_port as number | null } : {}),
          },
        };
        return jsonRes({ message: '更新成功', hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 701 } });
      }
      return jsonRes({});
    });

    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);

    // Consecutive edit 1: bound form has no editable interval input and never sends hertzbeat_collection_interval
    page._editInstance(current);
    await settle(page);
    expect(page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    expect(page.shadowRoot.querySelector('[data-schedule-ownership="hertzbeat"]')?.textContent).toContain('HertzBeat');
    page.monitorInterval = '3000'; // defensive check: even programmatic mutation is ignored for bound resources
    page._updateForm('name', 'test-db-sync-renamed');
    page._updateForm('description', 'renamed cleanly');
    await page._handleSubmit(true);
    await settle(page);

    expect(putPayloads[0]).toEqual({
      name: 'test-db-sync-renamed',
      environment: 'production',
      username: 'monitor',
      description: 'renamed cleanly',
    });
    expect(putPayloads[0]).not.toHaveProperty('hertzbeat_collection_interval');
    expect(putPayloads[0]).not.toHaveProperty('db_type');
    expect(putPayloads[0]).not.toHaveProperty('host');
    expect(putPayloads[0]).not.toHaveProperty('port');
    expect(putPayloads[0]).not.toHaveProperty('database_name');
    expect(putPayloads[0]).not.toHaveProperty('password');

    // Consecutive edit 2: update monitor host/port overrides and supply rotated password
    const rotatedVal = ['rotated', 'pass', 'value'].join('-');
    page._editInstance(current);
    await settle(page);
    page.monitorHost = 'host.docker.internal';
    page.monitorPort = '13306';
    page._updateForm('password', rotatedVal);
    await page._handleSubmit(true);
    await settle(page);

    expect(putPayloads[1]).toEqual({
      name: 'test-db-sync-renamed',
      environment: 'production',
      username: 'monitor',
      password: rotatedVal,
      description: 'renamed cleanly',
      hertzbeat_monitor_host: 'host.docker.internal',
      hertzbeat_monitor_port: 13306,
    });
    expect(putPayloads[1]).not.toHaveProperty('hertzbeat_collection_interval');
    expect(putPayloads[1]).not.toHaveProperty('host');
    expect(putPayloads[1]).not.toHaveProperty('port');
    expect(putPayloads[1]).not.toHaveProperty('db_type');
    expect(putPayloads[1]).not.toHaveProperty('database_name');
  });

  it('still submits identity fields when editing an unbound database instance (#1254)', async () => {
    const unboundMysql = {
      ...boundMysql,
      id: 89,
      database_name: null,
      hertzbeat: {
        monitorId: null,
        app: null,
        syncStatus: 'none',
        ownership: 'none',
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: null,
      },
    };
    const putPayloads: Array<Record<string, unknown>> = [];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances' && !init?.method) return jsonRes([unboundMysql]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 89, source: 'none' }] });
      if (url === '/api/database/instances/89' && init?.method === 'PUT') {
        putPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonRes({ message: '更新成功' });
      }
      return jsonRes({});
    });

    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);

    page._editInstance(unboundMysql);
    await settle(page);
    expect(page.shadowRoot.querySelector('input[aria-label="主机地址"]').disabled).toBe(false);
    // Unbound edit retains editable initial interval input (#1265)
    const unboundInterval = page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]') as HTMLInputElement;
    expect(unboundInterval).not.toBeNull();
    unboundInterval.value = '120';
    unboundInterval.dispatchEvent(new Event('input'));
    page._updateForm('host', '192.0.2.210');
    page._updateForm('port', 3307);
    page._updateForm('database_name', 'orders');
    await page._handleSubmit(true);
    await settle(page);

    expect(putPayloads).toHaveLength(1);
    expect(putPayloads[0]).toMatchObject({
      db_type: 'mysql',
      host: '192.0.2.210',
      port: 3307,
      database_name: 'orders',
      hertzbeat_collection_interval: 120,
    });
  });

  it('renders list-row sync retry/check buttons for sync_failed and creating only when managedInventory=true, calls /sync, shows describeSyncToast feedback, and refreshes (#1267)', async () => {
    const failedInst = {
      ...boundMysql,
      id: 91,
      name: 'db-failed',
      hertzbeat: { ...boundMysql.hertzbeat, monitorId: null, syncStatus: 'sync_failed' as const, lastError: 'HERTZBEAT_AUTH_FAILED' },
    };
    const creatingInst = {
      ...boundMysql,
      id: 92,
      name: 'db-creating',
      hertzbeat: { ...boundMysql.hertzbeat, monitorId: null, syncStatus: 'creating' as const, lastError: null },
    };
    let managedInventory = true;
    let listReads = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/database/instances') {
        listReads += 1;
        return jsonRes([failedInst, creatingInst, boundMysql]);
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: managedInventory, managedInventory, uiOrigin: null });
      }
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      if (url === '/api/monitoring/hertzbeat/resources/instance/91/sync' && init?.method === 'POST') {
        return jsonRes({ synced: true, syncStatus: 'synced', monitorId: 801 });
      }
      return jsonRes({});
    });

    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);

    const tableRoot = () => page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot().querySelector('[data-resource-sync-id="91"]')).toBeTruthy());

    const retryBtn = tableRoot().querySelector('[data-resource-sync-id="91"]') as HTMLButtonElement;
    const checkBtn = tableRoot().querySelector('[data-resource-sync-id="92"]') as HTMLButtonElement;
    expect(retryBtn.textContent?.trim()).toBe('重试同步');
    expect(checkBtn.textContent?.trim()).toBe('核对监控');
    expect(tableRoot().querySelector('[data-resource-sync-id="12"]')).toBeNull();

    const beforeReads = listReads;
    retryBtn.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('监控状态已核对，已同步至 HertzBeat', 'success'));
    expect(listReads).toBeGreaterThan(beforeReads);
    expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/instance/91/sync', { method: 'POST' });

    // When managedInventory=false, list-row retry/check buttons are hidden
    managedInventory = false;
    await page.loadInstances();
    await settle(page);
    expect(tableRoot().querySelector('[data-resource-sync-id="91"]')).toBeNull();
    expect(tableRoot().querySelector('[data-resource-sync-id="92"]')).toBeNull();
  });

  it('shows inline 待补凭据 badge when credentials are missing or unusable, never 已导入', async () => {
    const missingCredInst = {
      ...boundMysql,
      id: 95,
      name: 'adopted-no-cred',
      hasCredential: false,
      credentialUsable: false,
    };
    const unusableCredInst = {
      ...boundMysql,
      id: 96,
      name: 'rotated-unusable',
      hasCredential: true,
      credentialUsable: false,
    };
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return jsonRes([boundMysql, missingCredInst, unusableCredInst]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [] });
      return jsonRes({});
    });

    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await settle(page);

    const tableRoot = page.shadowRoot.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot.querySelectorAll('tbody tr')).toHaveLength(3));
    const rows = [...tableRoot.querySelectorAll('tbody tr')];
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).not.toContain('待补凭据');
    expect(rows[1].querySelector('.resource-name-cell app-badge')?.getAttribute('variant')).toBe('warn');
    expect(rows[1].querySelector('.resource-name-cell app-badge')?.textContent).toContain('待补凭据');
    expect(rows[2].querySelector('.resource-name-cell app-badge')?.getAttribute('variant')).toBe('warn');
    expect(rows[2].querySelector('.resource-name-cell app-badge')?.textContent).toContain('待补凭据');
  });
});
