import { afterEach, expect, it, vi } from 'vitest';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, readCurrentPermissions } = vi.hoisted(() => ({ authFetch: vi.fn(), readCurrentPermissions: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../permissions.js', async orig => ({ ...await orig<typeof import('../permissions.js')>(), readCurrentPermissions }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
import './instances-db.js';
import './servers-page.js';
import './network-devices-page.js';

readCurrentPermissions.mockResolvedValue([]);
afterEach(() => {
  document.body.replaceChildren(); sessionStorage.clear(); localStorage.removeItem('permissions');
  authFetch.mockReset(); readCurrentPermissions.mockReset().mockResolvedValue([]);
});

const cases = [
  ['instances-page', '/api/database/instances', { id: 1, name: 'db', host: 'db.invalid', db_type: 'mysql', health_status: 'unknown' }],
  ['servers-page', '/api/servers', { id: 1, label: '192.0.2.1', host: '192.0.2.1', os_type: 'kylin', status: 'offline' }],
  ['network-devices-page', '/api/network-devices', { id: 1, name: 'switch', host: 'switch.invalid', status: 'unknown' }],
] as const;

it.each(cases)('%s uses one refresh for inventory & HertzBeat summary, fixed columns, and compact add button', async (tag, endpoint, entry) => {
  let held: ReturnType<typeof deferred<Response>> | undefined;
  let holdMetrics = false;
  authFetch.mockImplementation(async (u: string) => {
    if (u === '/api/monitoring/hertzbeat/capabilities') return jsonResponse({ configured: false, managedInventory: false });
    if (u.endsWith('/monitoring-summary')) return holdMetrics ? (held = deferred<Response>()).promise : jsonResponse({ items: [{ id: entry.id, source: 'none' }] });
    if (u === endpoint) return jsonResponse([entry]);
    throw new Error(`Unexpected request ${u}`);
  });
  const page = document.createElement(tag) as any; document.body.append(page);
  const root = page.renderRoot;
  await vi.waitFor(() => expect(root.querySelector('resource-metrics-table')?.shadowRoot.querySelector('.desktop-resources app-data-table')?.rows).toHaveLength(1));
  const refresh = root.querySelector('.btn-refresh') as HTMLButtonElement;
  await vi.waitFor(() => expect(refresh.disabled).toBe(false));
  const table = root.querySelector('resource-metrics-table');
  expect(table.shadowRoot.querySelector('.toolbar, .btn-refresh, #resource-scroll-help')).toBeNull();
  expect(root.querySelector('.resource-toolbar-meta')).toBeNull();
  expect([...root.querySelectorAll('.resource-toolbar button')].some((el: any) => el.textContent.trim() === '列设置')).toBe(false);
  expect(root.querySelector('.resource-action--add')?.textContent?.trim()).toBe('添加');
  for (const s of [...root.querySelectorAll('.resource-toolbar select')] as HTMLSelectElement[]) expect(s.options[0]?.textContent?.trim().startsWith('全部')).toBe(false);

  authFetch.mockClear(); holdMetrics = true; refresh.click();
  await vi.waitFor(() => expect(held).toBeDefined());
  expect([root.querySelector('resource-metrics-table'), refresh.disabled]).toEqual([table, true]);
  held!.resolve(jsonResponse({ items: [{ id: entry.id, source: 'none' }] }));
  await vi.waitFor(() => expect(refresh.disabled).toBe(false));
  const type = tag === 'instances-page' ? 'instance' : tag === 'servers-page' ? 'server' : 'network-device';
  expect(authFetch.mock.calls.map(c => c[0]).sort()).toEqual([endpoint, '/api/monitoring/hertzbeat/capabilities', `/api/resources/${type}/hertzbeat/monitoring-summary`].sort());
  expect(table.shadowRoot.querySelector('.desktop-resources app-data-table').columns[0].label).toBe('序号');
  if (tag === 'servers-page') {
    const cell = table.shadowRoot.querySelector('.desktop-resources app-data-table tbody td:nth-child(2)');
    expect([cell.querySelector('button').textContent, cell.querySelector('small')]).toEqual(['192.0.2.1', null]);
  }
  if (tag === 'network-devices-page') expect(table.shadowRoot.querySelector('.desktop-resources app-data-table tbody .btn-ghost')).toBeTruthy();
});

it.each([[...cases[1], 'servers'], [...cases[2], 'network_devices']] as const)('%s uses live management permission for actions and resets editor on slide-nav-reset', async (tag, endpoint, entry, prefix) => {
  const prev = location.href; history.replaceState(null, '', '?edit=1');
  localStorage.setItem('permissions', JSON.stringify([`${prefix}:view`, `${prefix}:manage`]));
  const dOld = deferred<string[]>();
  readCurrentPermissions.mockReturnValueOnce(dOld.promise).mockResolvedValue([`${prefix}:view`]);
  authFetch.mockImplementation(async (u: string) => u === endpoint ? jsonResponse([entry]) : u === `${endpoint}/1` ? jsonResponse({ ...entry, credential_username: 'fixture' }) : u === '/api/resources/overview' ? jsonResponse({ items: [] }) : jsonResponse({}, 503));
  const page = document.createElement(tag) as HTMLElement & { renderRoot: HTMLElement; refreshReadData(): Promise<void> };
  try {
    document.body.append(page); await vi.waitFor(() => expect(readCurrentPermissions).toHaveBeenCalledTimes(1));
    await page.refreshReadData();
    const editBtn = () => page.renderRoot.querySelector('resource-metrics-table')?.shadowRoot?.querySelector<HTMLButtonElement>('button[data-resource-edit-id="1"]');
    await vi.waitFor(() => expect(editBtn()?.disabled).toBe(true));
    expect(new URL(location.href).searchParams.has('edit')).toBe(false);
    dOld.resolve([`${prefix}:manage`]); await dOld.promise;
    expect([editBtn()?.disabled, page.renderRoot.querySelector('resource-editor-shell')]).toEqual([true, null]);

    readCurrentPermissions.mockResolvedValue(['*:manage']); await page.refreshReadData();
    await vi.waitFor(() => expect(editBtn()?.disabled).toBe(false));
    editBtn()?.click(); await vi.waitFor(() => expect(page.renderRoot.querySelector('resource-editor-shell')).toBeTruthy());
    window.dispatchEvent(new CustomEvent('slide-nav-reset', { detail: { tab: tag === 'servers-page' ? 'servers' : 'network-devices' } }));
    await vi.waitFor(() => expect(page.renderRoot.querySelector('resource-editor-shell')).toBeNull());
  } finally { history.replaceState(null, '', prev); }
});

it('closes instances-page inline edit view on slide-nav-reset', async () => {
  localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:update']));
  readCurrentPermissions.mockResolvedValue(['instance:view', 'instance:update']);
  authFetch.mockImplementation(async (u: string) => u === '/api/database/instances' ? jsonResponse([{ id: 1, name: 'oracle1521', host: '192.0.2.1', port: 1521, db_type: 'oracle', health_status: 'unknown' }])
    : u === '/api/monitoring/hertzbeat/capabilities' ? jsonResponse({ configured: true, managedInventory: true })
    : u.endsWith('/monitoring-summary') ? jsonResponse({ items: [{ id: 1, source: 'none' }] })
    : u === '/api/database/instances/1/hosts' ? jsonResponse({ hosts: [] }) : jsonResponse({}));
  const page = document.createElement('instances-page') as any; document.body.append(page);
  const editBtn = () => page.shadowRoot?.querySelector('resource-metrics-table')?.shadowRoot?.querySelector('button[data-resource-edit-id="1"]') as HTMLButtonElement | null;
  await vi.waitFor(() => expect(editBtn()).toBeTruthy()); editBtn()!.click();
  await vi.waitFor(() => expect(page.shadowRoot?.textContent).toContain('编辑数据库实例'));
  window.dispatchEvent(new CustomEvent('slide-nav-reset', { detail: { tab: 'instances-db' } }));
  await vi.waitFor(() => expect(page.shadowRoot?.querySelector('resource-metrics-table')).toBeTruthy());
  expect(page.shadowRoot?.textContent).not.toContain('编辑数据库实例');
});
