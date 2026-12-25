import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', async orig => ({ ...await orig<typeof import('../../../api/index.js')>(), authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './server-detail.js';

const server = (id: number) => ({ id, host: `host-${id}.internal`, port: 22, label: `Host ${id}`, os_type: 'RHEL 8', credential_type: 'key', status: 'online', last_check_at: '2026-08-10T00:00:00.000Z', collection_enabled: 1, created_at: '2026-08-10T00:00:00.000Z', updated_at: '2026-08-10T00:00:00.000Z' });
const hosted = (instanceId: number) => ({ serverId: 9, role: 'primary', instanceId, name: `instance-${instanceId}`, dbType: 'mysql', environment: 'production', status: 'active', healthStatus: 'healthy', validFrom: '2026-08-10T00:00:00.000Z' });
const settle = async (el: any) => { await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };
const mount = async (id = 9) => { const el = document.createElement('server-detail') as any; el.serverId = id; document.body.append(el); await settle(el); return el; };

describe('server hosted database instances', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); });

  it('loads hosted instances once per server, navigates to detail, keeps errors independent, normalizes tabs, and keeps 390px layout', async () => {
    authFetch.mockImplementation(async (u: string) => {
      const id = Number(u.match(/\/api\/servers\/(\d+)/)?.[1] ?? 0);
      if (u.endsWith('/instances')) return jsonResponse({ instances: [hosted(id + 100)] });
      if (/\/api\/servers\/\d+$/.test(u)) return jsonResponse(server(id));
      throw new Error(`unexpected request: ${u}`);
    });
    const e1 = await mount(9); e1._setTab('related'); await settle(e1);
    expect([authFetch.mock.calls.filter(([u]) => u === '/api/servers/9/instances').length, e1.shadowRoot.textContent.includes('instance-109')]).toEqual([1, true]);
    const nav = vi.fn(); window.addEventListener('slide-navigate', nav, { once: true });
    e1.shadowRoot.querySelector('[data-instance-id="109"]')?.click();
    expect((nav.mock.calls[0][0] as CustomEvent).detail).toEqual({ tab: 'instance-detail', id: 109 });
    e1.serverId = 10; await settle(e1);
    expect(authFetch.mock.calls.filter(([u]) => u === '/api/servers/10/instances')).toHaveLength(1);
    e1.remove();

    // Independent 403 hosted-instance error & refresh
    let reads = 0;
    authFetch.mockImplementation(async (u: string) => u === '/api/servers/9' ? jsonResponse(server(9))
      : u === '/api/servers/9/instances' ? (++reads === 1 ? jsonResponse({ error: 'RESOURCE_FORBIDDEN' }, 403) : jsonResponse({ instances: [] }))
      : jsonResponse({ item: null }));
    const e2 = await mount(9); e2._setTab('related'); await settle(e2);
    expect([e2.error, Boolean(e2.server), e2.shadowRoot.textContent.includes('Host 9'), e2.shadowRoot.textContent.includes('权限')]).toEqual([null, true, true, true]);
    await e2.refreshCurrentTab(); await e2.updateComplete;
    expect([reads, Boolean(e2.shadowRoot.querySelector('app-empty-state'))]).toEqual([2, true]);
    e2.remove();

    // 3 top-level tabs + legacy diagnostic detailTab routing + 390px responsive CSS
    history.replaceState({}, '', '/server-detail?id=9&detailTab=logs');
    authFetch.mockImplementation(async (u: string) => u === '/api/servers/9' ? jsonResponse(server(9))
      : u === '/api/servers/9/instances' ? jsonResponse({ instances: [] }) : jsonResponse({ items: [{ id: 9, source: 'none' }] }));
    const e3 = await mount(9);
    expect([[...e3.shadowRoot.querySelectorAll('[role="tab"]')].map((t: Element) => t.textContent?.trim()), e3.activeTab, e3.diagnosticSection]).toEqual([['监控数据', '诊断', '关联资源'], 'diagnostics', 'logs']);
    const src = fs.readFileSync(path.resolve(__dirname, './server-detail.ts'), 'utf8');
    expect(src).toContain('@media (max-width: 600px)'); expect(src).toContain('minmax(0, 1fr)');
    expect(src).toMatch(/\.page\s*\{[^}]*overflow-x:\s*hidden/s);
    expect(src).toMatch(/\.header[^}]*flex-wrap:\s*wrap/s);
  });

  it.each([
    { summary: { id: 9, source: 'none' }, badge: '未监控' },
    { summary: { id: 9, source: 'hertzbeat', task: 'up', sample: 'empty', sampleAt: null, alert: 'clear' }, badge: '待检查' },
    { summary: { id: 9, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'firing' }, badge: '有告警' },
  ])('uses HertzBeat monitoring summary to display $badge independently of server offline field', async ({ summary, badge }) => {
    authFetch.mockImplementation(async (u: string) => u === '/api/servers/9' ? jsonResponse({ ...server(9), status: 'offline', last_check_at: null })
      : u === '/api/servers/9/instances' ? jsonResponse({ instances: [] }) : jsonResponse({ items: [summary] }));
    const el = await mount(9);
    const label = [...(el.shadowRoot?.querySelector('.rd-title-row app-badge')?.childNodes ?? [])].filter((n: Node) => n.nodeType === Node.TEXT_NODE).map((n: Node) => n.textContent).join('').trim();
    expect(label).toBe(badge);
  });
});
