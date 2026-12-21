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
    await vi.waitFor(() => expect(page.shadowRoot.textContent).toContain('从 HertzBeat 导入'));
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
    expect(page.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]').value).toBe('120');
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
});
