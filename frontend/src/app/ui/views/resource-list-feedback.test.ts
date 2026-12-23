import { afterEach, expect, it, vi } from 'vitest';
const { authFetch, readCurrentPermissions } = vi.hoisted(() => ({ authFetch: vi.fn(), readCurrentPermissions: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../permissions.js', async importOriginal => ({ ...await importOriginal<typeof import('../permissions.js')>(), readCurrentPermissions }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
import './instances-db.js';
import './servers-page.js';
import './network-devices-page.js';

const response = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => data });
afterEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  localStorage.removeItem('permissions');
  authFetch.mockReset();
  readCurrentPermissions.mockReset();
  readCurrentPermissions.mockResolvedValue([]);
});
readCurrentPermissions.mockResolvedValue([]);
const cases = [
  ['instances-page', '/api/database/instances', { id: 1, name: 'db', host: 'db.invalid', db_type: 'mysql', health_status: 'unknown' }],
  ['servers-page', '/api/servers', { id: 1, label: '192.0.2.1', host: '192.0.2.1', os_type: 'kylin', status: 'offline' }],
  ['network-devices-page', '/api/network-devices', { id: 1, name: 'switch', host: 'switch.invalid', status: 'unknown' }],
] as const;

it.each(cases)('%s has one refresh for inventory and HertzBeat monitoring summary, always-visible HertzBeat columns, and compact add button', async (tag, endpoint, entry) => {
  let finish: ((value: unknown) => void) | undefined;
  let holdMetrics = false;
  authFetch.mockImplementation(async (url: string) => {
    if (url === '/api/monitoring/hertzbeat/capabilities') return response({ configured: false, managedInventory: false });
    if (url.endsWith('/monitoring-summary')) {
      return holdMetrics ? new Promise(resolve => { finish = resolve; }) : response({ items: [{ id: entry.id, source: 'none' }] });
    }
    if (url === endpoint) return response([entry]);
    throw new Error(`Unexpected request ${url}`);
  });
  const page = document.createElement(tag) as any;
  document.body.append(page);
  const root = page.renderRoot;
  await vi.waitFor(() => expect(root.querySelector('resource-metrics-table')?.shadowRoot.querySelector('.desktop-resources app-data-table')?.rows).toHaveLength(1));
  const refresh = root.querySelector('.btn-refresh') as HTMLButtonElement;
  await vi.waitFor(() => expect(refresh.disabled).toBe(false));
  const table = root.querySelector('resource-metrics-table');
  expect(table.shadowRoot.querySelector('.toolbar')).toBeNull();
  expect(table.shadowRoot.querySelector('.btn-refresh')).toBeNull();
  expect(table.shadowRoot.querySelector('#resource-scroll-help')).toBeNull();
  expect(root.querySelector('.resource-toolbar-meta')).toBeNull();
  const columns = [...root.querySelectorAll('.resource-toolbar button')].find((el: any) => el.textContent.trim() === '列设置');
  expect(columns).toBeUndefined();
  const addBtn = root.querySelector('.resource-action--add') as HTMLButtonElement;
  expect(addBtn.textContent?.trim()).toBe('添加');
  for (const select of [...root.querySelectorAll('.resource-toolbar select')] as HTMLSelectElement[]) {
    expect(select.options[0]?.textContent?.trim().startsWith('全部')).toBe(false);
  }
  // Same IDs and metadata must still re-read HertzBeat monitoring summary, without remounting.
  authFetch.mockClear(); holdMetrics = true;
  refresh.click();
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(root.querySelector('resource-metrics-table')).toBe(table);
  expect(refresh.disabled).toBe(true);
  finish!(response({ items: [{ id: entry.id, source: 'none' }] }));
  await vi.waitFor(() => expect(refresh.disabled).toBe(false));
  const type = tag === 'instances-page' ? 'instance' : tag === 'servers-page' ? 'server' : 'network_device';
  expect(authFetch.mock.calls.map(call => call[0]).sort()).toEqual([
    endpoint, '/api/monitoring/hertzbeat/capabilities',
    `/api/resources/${type.replace('_', '-')}/hertzbeat/monitoring-summary`,
  ].sort());
  expect(table.shadowRoot.querySelector('.desktop-resources app-data-table').columns[0].label).toBe('序号');
  if (tag === 'servers-page') {
    const cell = table.shadowRoot.querySelector('.desktop-resources app-data-table tbody td:nth-child(2)');
    expect(cell.querySelector('button').textContent).toBe('192.0.2.1');
    expect(cell.querySelector('small')).toBeNull();
  }
  if (tag === 'network-devices-page') expect(table.shadowRoot.querySelector('.desktop-resources app-data-table tbody .btn-ghost')).toBeTruthy();
});

it.each([
  [...cases[1], 'servers'],
  [...cases[2], 'network_devices'],
] as const)('%s uses current management permission for list actions and copied edits', async (tag, endpoint, entry, permissionPrefix) => {
  const previousUrl = location.href;
  history.replaceState(null, '', '?edit=1');
  localStorage.setItem('permissions', JSON.stringify([`${permissionPrefix}:view`, `${permissionPrefix}:manage`]));
  let resolveOldPermissions!: (permissions: string[]) => void;
  const oldPermissions = new Promise<string[]>(resolve => { resolveOldPermissions = resolve; });
  readCurrentPermissions.mockReturnValueOnce(oldPermissions).mockResolvedValue([`${permissionPrefix}:view`]);
  authFetch.mockImplementation(async (url: string) => {
    if (url === endpoint) return response([entry]);
    if (url === `${endpoint}/1`) return response({ ...entry, credential_username: 'fixture' });
    if (url === '/api/resources/overview') return response({ items: [] });
    return response({}, 503);
  });
  const page = document.createElement(tag) as HTMLElement & { renderRoot: HTMLElement; refreshReadData(): Promise<void> };
  try {
    document.body.append(page);
    await vi.waitFor(() => expect(readCurrentPermissions).toHaveBeenCalledTimes(1));
    await page.refreshReadData();
    const editButton = () => page.renderRoot.querySelector('resource-metrics-table')?.shadowRoot
      ?.querySelector<HTMLButtonElement>('button[data-resource-edit-id="1"]');
    await vi.waitFor(() => expect(editButton()?.disabled).toBe(true));
    expect(new URL(location.href).searchParams.has('edit')).toBe(false);
    resolveOldPermissions([`${permissionPrefix}:manage`]);
    await oldPermissions;
    expect(editButton()?.disabled).toBe(true);
    expect(page.renderRoot.querySelector('resource-editor-shell')).toBeNull();

    readCurrentPermissions.mockResolvedValue(['*:manage']);
    await page.refreshReadData();
    await vi.waitFor(() => expect(editButton()?.disabled).toBe(false));
    editButton()?.click();
    await vi.waitFor(() => expect(page.renderRoot.querySelector('resource-editor-shell')).toBeTruthy());

    // Clicking the active sidebar menu item dispatches slide-nav-reset and returns to the list.
    const tab = tag === 'servers-page' ? 'servers' : 'network-devices';
    window.dispatchEvent(new CustomEvent('slide-nav-reset', { detail: { tab } }));
    await vi.waitFor(() => expect(page.renderRoot.querySelector('resource-editor-shell')).toBeNull());
  } finally {
    history.replaceState(null, '', previousUrl);
  }
});

it('closes instances-page inline edit view when clicking the active sidebar menu item', async () => {
  localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:update']));
  readCurrentPermissions.mockResolvedValue(['instance:view', 'instance:update']);
  authFetch.mockImplementation(async (url: string) => {
    if (url === '/api/database/instances') return response([{ id: 1, name: 'oracle1521', host: '192.0.2.1', port: 1521, db_type: 'oracle', health_status: 'unknown' }]);
    if (url === '/api/monitoring/hertzbeat/capabilities') return response({ configured: true, managedInventory: true });
    if (url.endsWith('/monitoring-summary')) return response({ items: [{ id: 1, source: 'none' }] });
    if (url === '/api/database/instances/1/hosts') return response({ hosts: [] });
    return response({});
  });
  const page = document.createElement('instances-page') as any;
  document.body.append(page);
  const editButton = () => page.shadowRoot?.querySelector('resource-metrics-table')?.shadowRoot
    ?.querySelector('button[data-resource-edit-id="1"]') as HTMLButtonElement | null;
  await vi.waitFor(() => expect(editButton()).toBeTruthy());
  editButton()!.click();
  await vi.waitFor(() => expect(page.shadowRoot?.textContent).toContain('编辑数据库实例'));
  window.dispatchEvent(new CustomEvent('slide-nav-reset', { detail: { tab: 'instances-db' } }));
  await vi.waitFor(() => expect(page.shadowRoot?.querySelector('resource-metrics-table')).toBeTruthy());
  expect(page.shadowRoot?.textContent).not.toContain('编辑数据库实例');
});
