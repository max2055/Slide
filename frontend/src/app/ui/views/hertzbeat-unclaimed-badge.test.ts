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

import './instances-db.js';
import './servers-page.js';
import './network-devices-page.js';
import './hertzbeat-unclaimed-import.js';
import {
  fetchHertzBeatUnclaimedCounts,
  formatUnclaimedCountHint,
} from '../components/hertzbeat-resource-helpers.js';

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function badgeLabel(badge: Element | null): string {
  if (!badge) return '';
  return [...badge.childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join('')
    .trim();
}

const pageCases = [
  {
    tag: 'instances-page',
    kind: 'instance' as const,
    listUrl: '/api/database/instances',
    entry: {
      id: 1,
      name: 'db-1',
      db_type: 'mysql',
      host: '192.0.2.1',
      port: 3306,
      database_name: 'app',
      health_status: 'healthy',
      health_score: 90,
      status: 'active',
      created_at: '2026-12-17T00:00:00Z',
      hasCredential: true,
      credentialVersion: 1,
    },
    managePerms: ['instance:view', 'instance:create', 'instance:manage'],
  },
  {
    tag: 'servers-page',
    kind: 'server' as const,
    listUrl: '/api/servers',
    entry: {
      id: 1,
      host: '192.0.2.2',
      port: 22,
      label: 'srv-1',
      os_type: 'linux',
      status: 'online',
      hasCredential: true,
      credentialUsable: true,
    },
    managePerms: ['servers:view', 'servers:manage'],
  },
  {
    tag: 'network-devices-page',
    kind: 'network-device' as const,
    listUrl: '/api/network-devices',
    entry: {
      id: 1,
      name: 'sw-1',
      host: '192.0.2.3',
      vendor: 'huawei',
      snmp_port: 161,
      ssh_port: 22,
      status: 'online',
      collection_enabled: true,
      hasSnmpCredential: true,
    },
    managePerms: ['network_devices:view', 'network_devices:manage'],
  },
] as const;

describe('HertzBeat unclaimed import in settings and cleanup on resource list pages (#1194)', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
    readCurrentPermissions.mockReset();
    localStorage.clear();
  });

  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it('formats hints with and without paused counts and returns null on invalid/failed count fetches', async () => {
    expect(formatUnclaimedCountHint(null)).toBe('');
    expect(formatUnclaimedCountHint({ total: 0, paused: 0 })).toBe('');
    expect(formatUnclaimedCountHint({ total: 2, paused: 0 })).toBe('有 2 个未纳管监控任务');
    expect(formatUnclaimedCountHint({ total: 4, paused: 2 })).toBe('有 4 个未纳管监控任务（含 2 个已暂停）');

    authFetch.mockResolvedValueOnce(jsonRes({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, 503));
    expect(await fetchHertzBeatUnclaimedCounts()).toBeNull();

    authFetch.mockRejectedValueOnce(new Error('timeout'));
    expect(await fetchHertzBeatUnclaimedCounts()).toBeNull();

    authFetch.mockResolvedValueOnce(jsonRes({ instance: { total: -1, paused: 0 } }));
    expect(await fetchHertzBeatUnclaimedCounts()).toBeNull();

    authFetch.mockResolvedValueOnce(jsonRes({ instance: { total: 3, paused: 1 } }));
    expect(await fetchHertzBeatUnclaimedCounts()).toEqual({ instance: { total: 3, paused: 1 } });
  });

  it('displays unclaimed count badges per manageable kind in settings, opens adopt dialog, and refreshes on delete/adopt/503', async () => {
    let countsBody: () => unknown = () => ({
      instance: { total: 3, paused: 1 },
      server: { total: 2, paused: 0 },
      'network-device': { total: 0, paused: 0 },
    });
    let countsStatus = 200;

    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/monitoring/hertzbeat/unclaimed/counts') {
        return jsonRes(countsBody(), countsStatus);
      }
      if (url === '/api/servers') {
        return jsonRes([pageCases[1].entry]);
      }
      if (url.startsWith('/api/monitoring/hertzbeat/unclaimed?')) {
        return jsonRes({ items: [] });
      }
      return jsonRes({});
    });

    const el = document.createElement('hertzbeat-unclaimed-import') as HTMLElement & {
      permissions: Set<string> | null;
      enabled: boolean;
      shadowRoot: ShadowRoot;
    };
    el.permissions = new Set(['admin:*']);
    el.enabled = true;
    document.body.append(el);

    await vi.waitFor(() => {
      const instanceRow = el.shadowRoot.querySelector('[data-import-kind="instance"]')!;
      expect(badgeLabel(instanceRow.querySelector('app-badge'))).toBe('3');
      expect(instanceRow.querySelector('button[data-action="open-import"]')?.getAttribute('title')).toContain('含 1 个已暂停');
    });
    expect(badgeLabel(el.shadowRoot.querySelector('[data-import-kind="server"] app-badge'))).toBe('2');
    expect(el.shadowRoot.querySelector('[data-import-kind="network-device"] app-badge')).toBeNull();

    // Opening server import loads existing servers and opens adopt dialog
    const openServerBtn = el.shadowRoot.querySelector<HTMLButtonElement>('button[data-action="open-import"][data-kind="server"]')!;
    openServerBtn.click();
    await vi.waitFor(() => {
      const dialog = el.shadowRoot.querySelector('hertzbeat-adopt-dialog') as any;
      expect(dialog.open).toBe(true);
      expect(dialog.resourceKind).toBe('server');
      expect(dialog.existingResources).toHaveLength(1);
    });

    // After deleting an unclaimed monitor -> badge refreshes
    countsBody = () => ({ instance: { total: 2, paused: 0 }, server: { total: 1, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    const adoptDialog = el.shadowRoot.querySelector('hertzbeat-adopt-dialog')!;
    adoptDialog.dispatchEvent(new CustomEvent('unclaimed-deleted', { detail: { monitorId: 10 }, bubbles: true, composed: true }));
    await vi.waitFor(() => {
      expect(badgeLabel(el.shadowRoot.querySelector('[data-import-kind="instance"] app-badge'))).toBe('2');
    });

    // On failure (503) -> clears badges, never shows 0
    countsStatus = 503;
    countsBody = () => ({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    adoptDialog.dispatchEvent(new CustomEvent('unclaimed-deleted', { detail: { monitorId: 11 }, bubbles: true, composed: true }));
    await vi.waitFor(() => {
      expect(el.shadowRoot.querySelector('[data-import-kind="instance"] app-badge')).toBeNull();
    });

    // After adopt -> total === 0 hides badges and emits hertzbeat-adopted
    let adoptedEvents = 0;
    el.addEventListener('hertzbeat-adopted', () => { adoptedEvents += 1; });
    countsStatus = 200;
    countsBody = () => ({ instance: { total: 0, paused: 0 }, server: { total: 0, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    adoptDialog.dispatchEvent(new CustomEvent('adopted', { detail: {}, bubbles: true, composed: true }));
    await vi.waitFor(() => expect(adoptedEvents).toBe(1));
    expect(el.shadowRoot.querySelectorAll('.count-badge')).toHaveLength(0);
  });

  it('scopes import rows by resource manage permission and skips fetches when disabled or lacking permissions', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/monitoring/hertzbeat/unclaimed/counts') {
        return jsonRes({ server: { total: 1, paused: 0 } });
      }
      return jsonRes({});
    });

    const el = document.createElement('hertzbeat-unclaimed-import') as HTMLElement & {
      permissions: Set<string> | null;
      enabled: boolean;
      shadowRoot: ShadowRoot;
    };
    el.permissions = new Set(['config:view']);
    el.enabled = true;
    document.body.append(el);
    await new Promise((r) => setTimeout(r, 20));
    expect(authFetch).not.toHaveBeenCalled();
    expect(el.shadowRoot.textContent).toContain('缺少数据库、服务器或网络设备的管理权限');

    el.permissions = new Set(['config:view', 'servers:manage']);
    await vi.waitFor(() => expect(el.shadowRoot.querySelectorAll('[data-import-kind]')).toHaveLength(1));
    expect(el.shadowRoot.querySelector('[data-import-kind="server"]')).not.toBeNull();
    expect(el.shadowRoot.querySelector('[data-import-kind="instance"]')).toBeNull();

    // Disabled integration clears counts without fetching
    authFetch.mockClear();
    el.enabled = false;
    await new Promise((r) => setTimeout(r, 20));
    expect(authFetch).not.toHaveBeenCalled();
    expect(el.shadowRoot.textContent).toContain('启用并保存上方 HertzBeat 集成配置');
  });

  it.each(pageCases)('$tag no longer renders import button or fetches unclaimed counts on the list page', async (tc) => {
    localStorage.setItem('permissions', JSON.stringify(tc.managePerms));
    readCurrentPermissions.mockResolvedValue([...tc.managePerms]);

    authFetch.mockImplementation(async (url: string) => {
      if (url === tc.listUrl) return jsonRes([tc.entry]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url === '/api/monitoring/hertzbeat/unclaimed/counts') throw new Error('list page must not fetch unclaimed counts');
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 1, source: 'none' }] });
      return jsonRes({});
    });

    const page = document.createElement(tc.tag) as HTMLElement & { renderRoot: DocumentFragment | HTMLElement };
    document.body.append(page);
    await vi.waitFor(() => expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/capabilities')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(page.renderRoot.textContent).not.toContain('从 HertzBeat 导入');
    expect(page.renderRoot.querySelector('hertzbeat-adopt-dialog')).toBeNull();
    expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/unclaimed/counts')).toBe(false);
  });
});
