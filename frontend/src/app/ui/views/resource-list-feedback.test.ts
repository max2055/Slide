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

it.each(cases)('%s has one refresh for inventory and stored metrics, and columns in the search toolbar', async (tag, endpoint, entry) => {
  let finish: ((value: unknown) => void) | undefined;
  let holdMetrics = false;
  authFetch.mockImplementation(async (url: string) => {
    if (url === '/api/resources/overview') return response({ items: [] });
    if (url.endsWith('/monitoring-summary')) return response({ items: [{ id: entry.id, source: 'slide' }] });
    if (url === endpoint) return response([entry]);
    if (url === '/api/metrics/query') return holdMetrics ? new Promise(resolve => { finish = resolve; }) : response({}, 503);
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
  const columns = [...root.querySelectorAll('.resource-toolbar button')].find((el: any) => el.textContent.trim() === '列设置') as HTMLButtonElement;
  expect(columns).toBeTruthy();
  expect(columns.closest('.resource-toolbar')?.querySelector('input')).toBeTruthy();
  // Same IDs and metadata must still re-read stored metrics, without remounting.
  authFetch.mockClear(); holdMetrics = true;
  refresh.click();
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(root.querySelector('resource-metrics-table')).toBe(table);
  expect(refresh.disabled).toBe(true);
  finish!(response({}, 503));
  await vi.waitFor(() => expect(refresh.disabled).toBe(false));
  const type = tag === 'instances-page' ? 'instance' : tag === 'servers-page' ? 'server' : 'network_device';
  expect(authFetch.mock.calls.map(call => call[0]).sort()).toEqual([
    endpoint, ...(tag === 'instances-page' ? ['/api/monitoring/hertzbeat/capabilities'] : []), '/api/resources/overview', `/api/resources/${type.replace('_', '-')}/hertzbeat/monitoring-summary`,
    '/api/metrics/query', `/api/metrics/config/resources/${type}/1/status`,
  ].sort());
  expect(table.shadowRoot.querySelector('.desktop-resources app-data-table').columns.slice(0, 2).map((c: any) => c.label)).toEqual(['选择', '序号']);
  if (tag === 'servers-page') {
    const cell = table.shadowRoot.querySelector('.desktop-resources app-data-table tbody td:nth-child(3)');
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
  } finally {
    history.replaceState(null, '', previousUrl);
  }
});
