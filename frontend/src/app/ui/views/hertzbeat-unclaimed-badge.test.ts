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

function findImportButton(root: DocumentFragment | HTMLElement): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
    btn.textContent?.includes('从 HertzBeat 导入'),
  );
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
    viewPerms: ['instance:view'],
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
    },
    managePerms: ['servers:view', 'servers:manage'],
    viewPerms: ['servers:view'],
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
    },
    managePerms: ['network_devices:view', 'network_devices:manage'],
    viewPerms: ['network_devices:view'],
  },
] as const;

describe('HertzBeat unclaimed count badge on resource list pages (#1194)', () => {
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

  it.each(pageCases)('$tag displays badge when total > 0, includes paused hint, refreshes on delete/adopt, and hides on 0 or 503', async (tc) => {
    localStorage.setItem('permissions', JSON.stringify(tc.managePerms));
    readCurrentPermissions.mockResolvedValue([...tc.managePerms]);

    let countResponse: () => Promise<unknown> | unknown = () => jsonRes({ [tc.kind]: { total: 3, paused: 1 } });
    authFetch.mockImplementation(async (url: string) => {
      if (url === tc.listUrl) return jsonRes([tc.entry]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url === '/api/monitoring/hertzbeat/unclaimed/counts') return countResponse();
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 1, source: 'none' }] });
      return jsonRes({});
    });

    const page = document.createElement(tc.tag) as HTMLElement & { renderRoot: DocumentFragment | HTMLElement };
    document.body.append(page);

    await vi.waitFor(() => {
      const btn = findImportButton(page.renderRoot);
      expect(btn).toBeTruthy();
      expect(badgeLabel(btn!.querySelector('app-badge'))).toBe('3');
      expect(btn!.getAttribute('title')).toContain('含 1 个已暂停');
    });

    // After deleting an unclaimed monitor -> badge refreshes to 2 (0 paused)
    countResponse = () => jsonRes({ [tc.kind]: { total: 2, paused: 0 } });
    const adoptDialog = page.renderRoot.querySelector('hertzbeat-adopt-dialog')!;
    adoptDialog.dispatchEvent(new CustomEvent('unclaimed-deleted', { detail: { monitorId: 10 }, bubbles: true, composed: true }));
    await vi.waitFor(() => {
      const btn = findImportButton(page.renderRoot)!;
      expect(badgeLabel(btn.querySelector('app-badge'))).toBe('2');
      expect(btn.getAttribute('title')).not.toContain('已暂停');
    });

    // On failure (503) -> clears badge, never shows 0
    countResponse = () => jsonRes({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, 503);
    adoptDialog.dispatchEvent(new CustomEvent('unclaimed-deleted', { detail: { monitorId: 11 }, bubbles: true, composed: true }));
    await vi.waitFor(() => {
      const btn = findImportButton(page.renderRoot)!;
      expect(btn.querySelector('app-badge')).toBeNull();
      expect(btn.textContent).not.toContain('0');
    });

    // After adopt -> total === 0 hides badge
    countResponse = () => jsonRes({ [tc.kind]: { total: 0, paused: 0 } });
    adoptDialog.dispatchEvent(new CustomEvent('adopted', { detail: {}, bubbles: true, composed: true }));
    await vi.waitFor(() => {
      const calls = authFetch.mock.calls.filter(([u]) => u === '/api/monitoring/hertzbeat/unclaimed/counts');
      expect(calls.length).toBeGreaterThanOrEqual(4);
    });
    expect(findImportButton(page.renderRoot)!.querySelector('app-badge')).toBeNull();
  });

  it.each(pageCases)('$tag does not fetch unclaimed counts without manage permission or when managedInventory is false', async (tc) => {
    localStorage.setItem('permissions', JSON.stringify(tc.viewPerms));
    readCurrentPermissions.mockResolvedValue([...tc.viewPerms]);

    authFetch.mockImplementation(async (url: string) => {
      if (url === tc.listUrl) return jsonRes([tc.entry]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true });
      if (url === '/api/monitoring/hertzbeat/unclaimed/counts') throw new Error('must not fetch counts without permission');
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 1, source: 'none' }] });
      return jsonRes({});
    });

    const page = document.createElement(tc.tag) as HTMLElement & { renderRoot: DocumentFragment | HTMLElement };
    document.body.append(page);
    await vi.waitFor(() => expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/capabilities')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(findImportButton(page.renderRoot)).toBeUndefined();
    expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/unclaimed/counts')).toBe(false);

    // Also verify managedInventory: false does not fetch counts even with manage permission
    page.remove();
    authFetch.mockClear();
    localStorage.setItem('permissions', JSON.stringify(tc.managePerms));
    readCurrentPermissions.mockResolvedValue([...tc.managePerms]);
    authFetch.mockImplementation(async (url: string) => {
      if (url === tc.listUrl) return jsonRes([tc.entry]);
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: false, managedInventory: false });
      if (url === '/api/monitoring/hertzbeat/unclaimed/counts') throw new Error('must not fetch counts when disabled');
      if (url.endsWith('/monitoring-summary')) return jsonRes({ items: [{ id: 1, source: 'none' }] });
      return jsonRes({});
    });
    const page2 = document.createElement(tc.tag) as HTMLElement & { renderRoot: DocumentFragment | HTMLElement };
    document.body.append(page2);
    await vi.waitFor(() => expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/capabilities')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(findImportButton(page2.renderRoot)).toBeUndefined();
    expect(authFetch.mock.calls.some(([u]) => u === '/api/monitoring/hertzbeat/unclaimed/counts')).toBe(false);
  });
});
