import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast, readCurrentPermissions } = vi.hoisted(() => ({
  authFetch: vi.fn(), showToast: vi.fn(), readCurrentPermissions: vi.fn(),
}));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
vi.mock('../permissions.js', async orig => ({ ...await orig<typeof import('../permissions.js')>(), readCurrentPermissions }));

import './instances-db.js';
import './servers-page.js';
import './network-devices-page.js';
import './hertzbeat-unclaimed-import.js';
import { fetchHertzBeatUnclaimedCounts, formatUnclaimedCountHint } from '../components/hertzbeat-resource-helpers.js';

const badgeLabel = (b: Element | null) => b ? [...b.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent ?? '').join('').trim() : '';

const pageCases = [
  { tag: 'instances-page', kind: 'instance' as const, listUrl: '/api/database/instances', entry: { id: 1, name: 'db-1', db_type: 'mysql', host: '192.0.2.1', port: 3306, database_name: 'app', health_status: 'healthy', health_score: 90, status: 'active', created_at: '2026-12-17T00:00:00Z', hasCredential: true, credentialVersion: 1 }, managePerms: ['instance:view', 'instance:create', 'instance:manage'] },
  { tag: 'servers-page', kind: 'server' as const, listUrl: '/api/servers', entry: { id: 1, host: '192.0.2.2', port: 22, label: 'srv-1', os_type: 'linux', status: 'online', hasCredential: true, credentialUsable: true }, managePerms: ['servers:view', 'servers:manage'] },
  { tag: 'network-devices-page', kind: 'network-device' as const, listUrl: '/api/network-devices', entry: { id: 1, name: 'sw-1', host: '192.0.2.3', vendor: 'huawei', snmp_port: 161, ssh_port: 22, status: 'online', collection_enabled: true, hasSnmpCredential: true }, managePerms: ['network_devices:view', 'network_devices:manage'] },
] as const;

describe('HertzBeat unclaimed import in settings and cleanup on resource list pages (#1194)', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); readCurrentPermissions.mockReset(); localStorage.clear(); });
  afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

  it('formats count hints, handles invalid/failed fetches, manages settings badges/dialog/refresh, and scopes by permissions', async () => {
    expect([formatUnclaimedCountHint(null), formatUnclaimedCountHint({ total: 0, paused: 0 }), formatUnclaimedCountHint({ total: 2, paused: 0 }), formatUnclaimedCountHint({ total: 4, paused: 2 })])
      .toEqual(['', '', '有 2 个未纳管监控任务', '有 4 个未纳管监控任务（含 2 个已暂停）']);

    authFetch.mockResolvedValueOnce(jsonResponse({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, 503));
    expect(await fetchHertzBeatUnclaimedCounts()).toBeNull();
    authFetch.mockRejectedValueOnce(new Error('timeout'));
    expect(await fetchHertzBeatUnclaimedCounts()).toBeNull();
    authFetch.mockResolvedValueOnce(jsonResponse({ instance: { total: -1, paused: 0 } }));
    expect(await fetchHertzBeatUnclaimedCounts()).toBeNull();
    authFetch.mockResolvedValueOnce(jsonResponse({ instance: { total: 3, paused: 1 } }));
    expect(await fetchHertzBeatUnclaimedCounts()).toEqual({ instance: { total: 3, paused: 1 } });

    let countsBody: () => unknown = () => ({ instance: { total: 3, paused: 1 }, server: { total: 2, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    let countsStatus = 200;
    authFetch.mockImplementation(async (u: string) => u === '/api/monitoring/hertzbeat/unclaimed/counts' ? jsonResponse(countsBody(), countsStatus)
      : u === '/api/servers' ? jsonResponse([pageCases[1].entry]) : u.startsWith('/api/monitoring/hertzbeat/unclaimed?') ? jsonResponse({ items: [] }) : jsonResponse({}));

    const el = document.createElement('hertzbeat-unclaimed-import') as any;
    el.permissions = new Set(['admin:*']); el.enabled = true; document.body.append(el);
    await vi.waitFor(() => {
      const row = el.shadowRoot.querySelector('[data-import-kind="instance"]')!;
      expect(badgeLabel(row.querySelector('app-badge'))).toBe('3');
      expect(row.querySelector('button[data-action="open-import"]')?.getAttribute('title')).toContain('含 1 个已暂停');
    });
    expect(badgeLabel(el.shadowRoot.querySelector('[data-import-kind="server"] app-badge'))).toBe('2');
    expect(el.shadowRoot.querySelector('[data-import-kind="network-device"] app-badge')).toBeNull();

    el.shadowRoot.querySelector('button[data-action="open-import"][data-kind="server"]')!.click();
    await vi.waitFor(() => expect(el.shadowRoot.querySelector('hertzbeat-adopt-dialog')).toMatchObject({ open: true, resourceKind: 'server', existingResources: [expect.anything()] }));

    const dlg = el.shadowRoot.querySelector('hertzbeat-adopt-dialog')!;
    countsBody = () => ({ instance: { total: 2, paused: 0 }, server: { total: 1, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    dlg.dispatchEvent(new CustomEvent('unclaimed-deleted', { detail: { monitorId: 10 }, bubbles: true, composed: true }));
    await vi.waitFor(() => expect(badgeLabel(el.shadowRoot.querySelector('[data-import-kind="instance"] app-badge'))).toBe('2'));

    countsStatus = 503; countsBody = () => ({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    dlg.dispatchEvent(new CustomEvent('unclaimed-deleted', { detail: { monitorId: 11 }, bubbles: true, composed: true }));
    await vi.waitFor(() => expect(el.shadowRoot.querySelector('[data-import-kind="instance"] app-badge')).toBeNull());

    let adopted = 0; el.addEventListener('hertzbeat-adopted', () => { adopted += 1; });
    countsStatus = 200; countsBody = () => ({ instance: { total: 0, paused: 0 }, server: { total: 0, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    dlg.dispatchEvent(new CustomEvent('adopted', { detail: {}, bubbles: true, composed: true }));
    await vi.waitFor(() => expect(adopted).toBe(1));
    expect(el.shadowRoot.querySelectorAll('.count-badge')).toHaveLength(0);
    el.remove();

    // Permission scoping & disabled integration
    authFetch.mockReset().mockImplementation(async (u: string) => jsonResponse(u === '/api/monitoring/hertzbeat/unclaimed/counts' ? { server: { total: 1, paused: 0 } } : {}));
    const el2 = document.createElement('hertzbeat-unclaimed-import') as any;
    el2.permissions = new Set(['config:view']); el2.enabled = true; document.body.append(el2);
    await new Promise(r => setTimeout(r, 20));
    expect(authFetch).not.toHaveBeenCalled();
    expect(el2.shadowRoot.textContent).toContain('缺少数据库、服务器或网络设备的管理权限');

    el2.permissions = new Set(['config:view', 'servers:manage']);
    await vi.waitFor(() => expect(el2.shadowRoot.querySelectorAll('[data-import-kind]')).toHaveLength(1));
    expect([el2.shadowRoot.querySelector('[data-import-kind="server"]') !== null, el2.shadowRoot.querySelector('[data-import-kind="instance"]')]).toEqual([true, null]);

    authFetch.mockClear(); el2.enabled = false; await new Promise(r => setTimeout(r, 20));
    expect(authFetch).not.toHaveBeenCalled();
    expect(el2.shadowRoot.textContent).toContain('启用并保存上方 HertzBeat 集成配置');
  });

  it.each(pageCases)('$tag no longer renders import button or fetches unclaimed counts on the list page', async tc => {
    localStorage.setItem('permissions', JSON.stringify(tc.managePerms));
    readCurrentPermissions.mockResolvedValue([...tc.managePerms]);
    authFetch.mockImplementation(async (u: string) => {
      if (u === tc.listUrl) return jsonResponse([tc.entry]);
      if (u === '/api/monitoring/hertzbeat/capabilities') return jsonResponse({ configured: true, managedInventory: true });
      if (u === '/api/monitoring/hertzbeat/unclaimed/counts') throw new Error('list page must not fetch unclaimed counts');
      if (u.endsWith('/monitoring-summary')) return jsonResponse({ items: [{ id: 1, source: 'none' }] });
      return jsonResponse({});
    });
    const page = document.createElement(tc.tag) as HTMLElement & { renderRoot: DocumentFragment | HTMLElement };
    document.body.append(page);
    await vi.waitFor(() => expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/capabilities')).toBe(true));
    await new Promise(r => setTimeout(r, 20));
    expect(page.renderRoot.textContent).not.toContain('从 HertzBeat 导入');
    expect(page.renderRoot.querySelector('hertzbeat-adopt-dialog')).toBeNull();
    expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/unclaimed/counts')).toBe(false);
  });
});
