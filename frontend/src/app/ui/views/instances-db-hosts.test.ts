import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, settle } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './instances-db.js';

const res = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => body });

const instance = {
  id: 41, name: 'prod-db', db_type: 'mysql', host: '10.0.0.41', port: 3306,
  database_name: 'prod', username: 'dba', health_status: 'healthy', health_score: 99,
  status: 'active', created_at: '2026-08-10T00:00:00.000Z', environment: 'production',
  description: '', hasCredential: true, credentialVersion: 1,
};

async function mountPage() {
  const page = document.createElement('instances-page') as any;
  document.body.append(page);
  await new Promise(r => setTimeout(r, 0));
  await settle(page);
  return page;
}

function mockStandardEditRoutes(opts: {
  hosts?: unknown[]; hostsRes?: () => ReturnType<typeof res>; putRes?: () => ReturnType<typeof res>;
  putHostsRes?: () => ReturnType<typeof res>; instances?: unknown[];
} = {}) {
  authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url === '/api/database/instances' && !options?.method) return res(opts.instances ?? []);
    if (url === '/api/servers') return res([]);
    if (url === '/api/database/instances/41/hosts' && !options?.method) return opts.hostsRes ? opts.hostsRes() : res({ hosts: opts.hosts ?? [{ serverId: 7, role: 'primary' }] });
    if (url === '/api/database/instances/41' && options?.method === 'PUT') return opts.putRes ? opts.putRes() : res({ ok: true });
    if (url === '/api/database/instances/41/hosts' && options?.method === 'PUT') return opts.putHostsRes ? opts.putHostsRes() : res({ ok: true, hosts: [] });
    throw new Error(`unexpected request: ${options?.method ?? 'GET'} ${url}`);
  });
}

const callsMatching = (url: string, method?: string) =>
  authFetch.mock.calls.filter(([u, o]) => u === url && (method ? o?.method === method : !o?.method));

describe('database instance host relation form', () => {
  beforeEach(() => {
    authFetch.mockReset(); showToast.mockReset();
    localStorage.setItem('permissions', JSON.stringify(['*']));
  });
  afterEach(() => {
    vi.restoreAllMocks(); localStorage.removeItem('permissions'); document.body.replaceChildren();
  });

  it('filters confirmed alerts and unknown samples using the resource monitoring status', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return res([{ ...instance, name: 'unknown-db', id: 1 }, { ...instance, name: 'alert-db', id: 2 }]);
      if (url.endsWith('/monitoring-summary')) return res({ items: [
        { id: 1, source: 'hertzbeat', task: 'up', sample: 'unknown', alert: 'unknown', sampleAt: null },
        { id: 2, source: 'hertzbeat', task: 'up', sample: 'fresh', alert: 'firing', sampleAt: Date.now() },
      ] });
      return res([]);
    });
    const page = await mountPage();
    const select = page.shadowRoot.querySelector('select[aria-label="监控状态筛选"]') as HTMLSelectElement;
    const table = page.shadowRoot.querySelector('resource-metrics-table');
    const names = () => [...table.shadowRoot.querySelectorAll('tbody .resource-name button')].map((b: Element) => b.textContent?.trim());
    await vi.waitFor(() => expect(names()).toHaveLength(2));
    for (const [state, expected] of [['warning', 'alert-db'], ['unknown', 'unknown-db']]) {
      select.value = state; select.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(names()).toEqual([expected]));
    }
  });

  it('retries only the host PUT after a created instance relation save fails', async () => {
    let relationWrites = 0;
    const order: string[] = [];
    authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/database/instances' && !options?.method) return res([]);
      if (url === '/api/servers') return res([{ id: 7, host: 'db-host', port: 22, label: 'DB host', os_type: 'RHEL 8', status: 'online', collection_enabled: true }]);
      if (url === '/api/database/instances' && options?.method === 'POST') { order.push('POST'); return res({ id: 73, message: '创建成功' }); }
      if (url === '/api/database/instances/73/hosts' && options?.method === 'PUT') {
        order.push('PUT_HOSTS');
        return ++relationWrites === 1 ? res({ error: 'RELATION_WRITE_FAILED' }, false) : res({ ok: true, hosts: [] });
      }
      throw new Error(`unexpected request: ${options?.method ?? 'GET'} ${url}`);
    });

    const page = await mountPage();
    page._addInstance();
    page.formData = { name: 'new-db', environment: 'production', db_type: 'mysql', host: '10.0.0.73', port: 3306, username: 'dba', ['pass' + 'word']: 'secret', database_name: 'prod', description: '' };
    await page.updateComplete;
    page.shadowRoot.querySelector('instance-host-field').dispatchEvent(new CustomEvent('instance-host-change', { detail: { hosts: [{ serverId: 7, role: 'primary' }] }, bubbles: true, composed: true }));

    await page._handleSubmit(false);
    expect(page.pendingCreatedInstanceId).toBe(73);
    expect(page.showAddDialog).toBe(true);
    expect(order).toEqual(['POST', 'PUT_HOSTS']);

    await page.updateComplete;
    const root = page.shadowRoot as ShadowRoot;
    const dialog = root.querySelector('.resource-editor') as HTMLElement;
    const controls = Array.from(dialog.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea'));
    expect(controls.length).toBeGreaterThan(0);
    expect(controls.every(c => c.disabled)).toBe(true);
    const relationField = root.querySelector('instance-host-field') as any;
    expect(relationField.disabled).toBe(false);
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.find(b => b.textContent?.trim() === '测试连接')).toBeUndefined();
    expect(buttons.find(b => b.classList.contains('btn-primary'))?.textContent?.trim()).toBe('重试关联');

    relationField.dispatchEvent(new CustomEvent('instance-host-change', { detail: { hosts: [{ serverId: 7, role: 'replica' }] }, bubbles: true, composed: true }));
    await page._handleSubmit(false);

    expect(order).toEqual(['POST', 'PUT_HOSTS', 'PUT_HOSTS']);
    expect(JSON.parse(callsMatching('/api/database/instances/73/hosts', 'PUT')[1][1].body)).toEqual({ hosts: [{ serverId: 7, role: 'replica' }] });
    expect(page.pendingCreatedInstanceId).toBeNull();
    expect(page.showAddDialog).toBe(false);
  });

  it.each([
    { label: 'no relation perms', stored: JSON.stringify(['instance:update']) },
    { label: 'missing', stored: null },
    { label: 'malformed JSON', stored: '{not-json' },
    { label: 'non-array value', stored: JSON.stringify({ permissions: ['*'] }) },
    { label: 'storage throw', stored: 'THROW' },
  ])('fails closed for $label permissions while allowing the base edit', async ({ stored }) => {
    if (stored === 'THROW') vi.spyOn(Storage.prototype, 'getItem').mockImplementation(k => { if (k === 'permissions') throw new Error('storage unavailable'); return null; });
    else if (stored === null) localStorage.removeItem('permissions');
    else localStorage.setItem('permissions', stored);
    mockStandardEditRoutes();

    const page = await mountPage();
    page._editInstance(instance); await settle(page); await page._handleSubmit(true);
    expect(page.shadowRoot.querySelector('instance-host-field')).toBeNull();
    expect(callsMatching('/api/database/instances/41/hosts')).toHaveLength(0);
    expect(callsMatching('/api/database/instances/41', 'PUT')).toHaveLength(1);
    expect(callsMatching('/api/database/instances/41/hosts', 'PUT')).toHaveLength(0);
  });

  it.each([
    { label: 'servers:view only', permissions: ['instance:update', 'servers:view'], hostsRes: undefined },
    { label: 'servers:manage without instance:manage', permissions: ['servers:view', 'servers:manage'], hostsRes: undefined },
    { label: 'read-only relation 403', permissions: ['instance:update', 'servers:view'], hostsRes: () => res({ error: 'RESOURCE_FORBIDDEN' }, false, 403) },
  ])('keeps host relations read-only and saves base edit for $label', async ({ permissions, hostsRes }) => {
    localStorage.setItem('permissions', JSON.stringify(permissions));
    mockStandardEditRoutes({ hostsRes });
    const page = await mountPage();
    page._editInstance(instance); await settle(page);
    const field = page.shadowRoot.querySelector('instance-host-field') as any;
    await page._handleSubmit(true);
    if (!hostsRes) { expect(field).toBeTruthy(); expect(field.disabled).toBe(true); }
    expect(callsMatching('/api/database/instances/41', 'PUT')).toHaveLength(1);
    expect(callsMatching('/api/database/instances/41/hosts', 'PUT')).toHaveLength(0);
  });

  it.each([
    { label: 'exact permissions', permissions: ['instance:manage', 'servers:view', 'servers:manage'] },
    { label: 'resource wildcard', permissions: ['instance:*', 'servers:*'] },
    { label: 'global wildcard', permissions: ['*'] },
  ])('treats $label as full host relation permission', async ({ permissions }) => {
    localStorage.setItem('permissions', JSON.stringify(permissions));
    mockStandardEditRoutes();
    const page = await mountPage();
    page._editInstance(instance); await settle(page); await page._handleSubmit(true);
    expect(callsMatching('/api/database/instances/41/hosts')).toHaveLength(1);
    expect(callsMatching('/api/database/instances/41/hosts', 'PUT')).toHaveLength(1);
  });

  it('reloads authorized inventory on permissions event, removes listener on disconnect, and discards stale inventory (#MAX-717)', async () => {
    localStorage.removeItem('permissions');
    mockStandardEditRoutes({ instances: [instance] });
    const page = await mountPage();
    page._editInstance(instance); await settle(page);
    expect(page.shadowRoot.querySelector('instance-host-field')).toBeNull();

    const perms = ['instance:view', 'instance:manage', 'servers:view', 'servers:manage'];
    localStorage.setItem('permissions', JSON.stringify(perms));
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: perms } }));
    await settle(page);
    expect(page.editingInstance).toBeNull();
    page._editInstance(page.instances[0]); await settle(page);
    const field = page.shadowRoot.querySelector('instance-host-field') as any;
    expect(field).toBeTruthy(); expect(field.disabled).toBe(false);
    expect(callsMatching('/api/database/instances/41/hosts')).toHaveLength(1);

    page.remove(); authFetch.mockClear();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: perms } }));
    expect(authFetch).not.toHaveBeenCalled();

    // MAX-717: discard late inventory from previous authority
    let reads = 0;
    const oldInv = deferred<ReturnType<typeof res>>();
    const current = { ...instance, id: 99, name: 'authorized-db' };
    authFetch.mockImplementation(async (url: string) => {
      if (url !== '/api/database/instances') return res([]);
      if (++reads === 2) return oldInv.promise;
      return res([reads === 1 ? instance : current]);
    });
    const page2 = await mountPage();
    const oldRead = page2.refreshReadData();
    await vi.waitFor(() => expect(reads).toBe(2));
    localStorage.setItem('permissions', JSON.stringify(['instance:view']));
    window.dispatchEvent(new Event('slide-permissions-loaded'));
    expect(page2.instances).toEqual([]);
    await vi.waitFor(() => expect(page2.instances).toEqual([current]));
    oldInv.resolve(res([instance]));
    await oldRead; await settle(page2);
    expect(page2.instances).toEqual([current]);
    expect(page2.shadowRoot.querySelector('resource-metrics-table').entries.map((e: { id: number }) => e.id)).toEqual([current.id]);
  });

  it('skips host write on 403 base update, locks editor during in-flight edit, and keeps failed relation unknown until reload', async () => {
    // 403 base update stops host write
    mockStandardEditRoutes({ putRes: () => res({ error: 'RESOURCE_FORBIDDEN' }, false, 403) });
    const p1 = await mountPage();
    p1._editInstance(instance); await settle(p1); await p1._handleSubmit(true);
    expect(callsMatching('/api/database/instances/41', 'PUT')).toHaveLength(1);
    expect(callsMatching('/api/database/instances/41/hosts', 'PUT')).toHaveLength(0);
    p1.remove();

    // Editor locked & original hosts submitted during in-flight edit
    const baseWrite = deferred<ReturnType<typeof res>>();
    authFetch.mockReset();
    authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/database/instances' && !options?.method) return res([]);
      if (url === '/api/servers') return res([]);
      if (url === '/api/database/instances/41/hosts' && !options?.method) return res({ hosts: [{ serverId: 7, role: 'primary' }] });
      if (url === '/api/database/instances/41' && options?.method === 'PUT') return baseWrite.promise;
      if (url === '/api/database/instances/41/hosts' && options?.method === 'PUT') return res({ ok: true, hosts: [] });
      throw new Error(`unexpected: ${url}`);
    });
    const p2 = await mountPage();
    p2._editInstance(instance); await settle(p2);
    const submit = p2._handleSubmit(true); await p2.updateComplete;
    const root2 = p2.shadowRoot as ShadowRoot;
    const back = Array.from(root2.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === '返回资源列表')!;
    const cancel = Array.from(root2.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === '取消');
    p2.formData = { ...p2.formData, name: 'mutated-after-submit' };
    p2.instanceHosts[0].role = 'replica';
    back.click(); await p2.updateComplete;
    expect({ open: p2.showEditDialog, backDisabled: back.disabled, cancelDisabled: cancel?.disabled }).toEqual({ open: true, backDisabled: true, cancelDisabled: true });
    baseWrite.resolve(res({ ok: true })); await submit;
    expect(JSON.parse(callsMatching('/api/database/instances/41/hosts', 'PUT')[0][1].body)).toEqual({ hosts: [{ serverId: 7, role: 'primary' }] });
    p2.remove();

    // Failed edit relation stays unknown, blocks save, and reloads explicitly
    authFetch.mockClear();
    let relationReads = 0;
    mockStandardEditRoutes({
      hostsRes: () => ++relationReads === 1
        ? res({ error: 'RESOURCE_FORBIDDEN' }, false, 403)
        : res({ hosts: [{ serverId: 7, role: 'primary', host: 'db-host', port: 22, label: null, osType: 'RHEL 8', status: 'online', collectionEnabled: true, validFrom: '2026-08-10T00:00:00.000Z' }] }),
    });
    const p3 = await mountPage();
    p3._editInstance(instance); await settle(p3);
    expect(p3.instanceHosts).toBeNull(); expect(p3.hostRelationError).toBeTruthy();
    const root3 = p3.shadowRoot as ShadowRoot;
    const field = root3.querySelector('instance-host-field') as any;
    expect(field.value).toBeNull();
    const formFields = Array.from(root3.querySelectorAll('app-form-field')) as Array<HTMLElement & { label: string }>;
    const val = (label: string) => formFields.find(f => f.label === label)?.querySelector<HTMLInputElement>('input')?.value;
    expect([val('实例名称'), val('主机地址'), val('用户名'), val('数据库名')]).toEqual(['prod-db', '10.0.0.41', 'dba', 'prod']);
    expect(Array.from(root3.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('保存修改'))?.disabled).toBe(true);
    await p3._handleSubmit(true);
    expect(callsMatching('/api/database/instances/41', 'PUT')).toHaveLength(0);
    expect(callsMatching('/api/database/instances/41/hosts', 'PUT')).toHaveLength(0);
    (field.shadowRoot as ShadowRoot).querySelector<HTMLButtonElement>('[data-action="reload"]')?.click();
    await settle(p3);
    expect(relationReads).toBe(2);
    expect(p3.instanceHosts).toEqual([{ serverId: 7, role: 'primary' }]);
  });

  it.each(['取消', '返回资源列表'])('refreshes instances and warns when %s abandons a partial create', async (btnLabel) => {
    let instanceReads = 0;
    authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/database/instances' && !options?.method) { instanceReads += 1; return res([]); }
      if (url === '/api/servers') return res([]);
      if (url === '/api/database/instances' && options?.method === 'POST') return res({ id: 73 });
      if (url === '/api/database/instances/73/hosts' && options?.method === 'PUT') return res({ error: 'RELATION_WRITE_FAILED' }, false);
      throw new Error(`unexpected: ${url}`);
    });
    const page = await mountPage();
    page._addInstance();
    page.formData = { name: 'new-db', environment: 'production', db_type: 'mysql', host: '10.0.0.73', port: 3306, username: 'dba', ['pass' + 'word']: 'secret', database_name: 'prod', description: '' };
    await page._handleSubmit(false); await page.updateComplete;
    expect(page.pendingCreatedInstanceId).toBe(73);
    Array.from((page.shadowRoot as ShadowRoot).querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === btnLabel)?.click();
    await settle(page);
    expect(instanceReads).toBe(2);
    expect(showToast).toHaveBeenCalledWith('实例已创建但主机关联未保存', 'warning');
    expect(page.showAddDialog).toBe(false);
  });
});
