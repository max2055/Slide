import { afterEach, expect, it, vi } from 'vitest';
import { deferred } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));

import { readHertzBeatListMetrics } from './hertzbeat-list-metrics.js';
import { ResourceMetricsTable } from './resource-metrics-table.js';

const res = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => data });
const mount = async (count = 1) => {
  const el = new ResourceMetricsTable();
  el.entries = Array.from({ length: count }, (_, i) => ({ id: i + 1, type: i % 2 ? null : 'MySQL', version: '8' }));
  document.body.append(el); await el.updateComplete; return el as any;
};
const mon = (id: number, overrides: Record<string, unknown> = {}) => ({ id, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now() - 1000, alert: 'clear', ...overrides });

afterEach(() => { document.body.replaceChildren(); authFetch.mockReset(); sessionStorage.clear(); history.replaceState({}, '', '/'); });

it('loads HertzBeat version & metric columns for associated resources only and projects DB/Linux/network summaries', async () => {
  const time = Date.now() - 1000;
  const rev = '1'.repeat(64);
  authFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/monitoring-summary')) return res({ items: [mon(1, { sampleAt: time }), { id: 2, source: 'none' }] });
    if (path.endsWith('/1/hertzbeat/metrics')) return res({ source: 'hertzbeat', catalogRevision: rev, groups: [
      { id: 'basic', label: '基础信息', columns: [{ id: 'version', label: '版本', unit: null, type: 'text' }] },
      { id: 'status', label: '状态', columns: [{ id: 'uptime', label: '运行时间', unit: 's', type: 'number' }] },
    ] });
    if (path.endsWith('/1/hertzbeat/metrics/query')) {
      const { metricId } = JSON.parse(String(init?.body));
      return res({ code: 0, data: metricId === 'basic'
        ? { operation: 'latest-group', metricId: 'basic', status: 'available', time, rows: [{ dimension: null, values: ['8.4.3_Linux_x86_64'] }] }
        : { operation: 'latest-group', metricId: 'status', status: 'stale', time, rows: [{ dimension: null, values: [0] }] } });
    }
    throw Error(`unexpected: ${path}`);
  });
  const el = new ResourceMetricsTable();
  el.columns = [{ key: 'name', label: '实例' }, { key: 'version', label: '版本' }, { key: 'actions', label: '操作' }];
  el.entries = [{ id: 1, type: 'MySQL', name: 'db-1', actions: '详情' }, { id: 2, name: 'db-2', actions: '详情' }];
  document.body.append(el);
  const table = () => el.shadowRoot!.querySelector('app-data-table')!;
  await vi.waitFor(() => expect(table().textContent).toContain('0 秒（已过期）'));
  expect([el.shadowRoot?.querySelector('app-dialog[title="列设置"]'), el.shadowRoot?.querySelector('[aria-label="批量采集配置"]')]).toEqual([null, null]);
  expect(el.shadowRoot?.textContent).not.toContain('Slide 采集配置');
  const rows = table().querySelectorAll('tbody tr');
  expect(rows[0].querySelector('td:nth-child(3) .truncated')?.textContent?.trim()).toBe('8.4.3');
  expect(rows[0].querySelector('td:nth-child(3) .full-value')?.textContent).toMatch(/8\.4\.3_Linux_x86_64.*采集时间|采集时间.*8\.4\.3_Linux_x86_64/s);
  expect(rows[0].textContent).toContain('未采集此项');
  expect(rows[1].querySelector('td:nth-child(3)')?.textContent?.trim()).toBe('');
  expect(rows[1].textContent).toContain('未监控');
  const queried = authFetch.mock.calls.filter(([p]) => String(p).endsWith('/query')).map(([, i]) => JSON.parse(String(i?.body)));
  expect(queried).toEqual(expect.arrayContaining([
    { operation: 'latest-group', metricId: 'basic', catalogRevision: rev },
    { operation: 'latest-group', metricId: 'status', catalogRevision: rev },
  ]));

  // Version projections across DB/Linux + missing version blank
  for (const tc of [
    { kind: 'instance' as const, col: { id: 'version', label: '版本', type: 'text' as const, unit: null }, raw: '9.6.0_Linux_aarch64', expected: '9.6.0', title: '9.6.0_Linux_aarch64' },
    { kind: 'instance' as const, col: { id: 'server-version', label: '服务器版本', type: 'text' as const, unit: null }, raw: '16.4 (Debian 16.4-1)', expected: '16.4 (Debian 16.4-1)', title: '采集时间' },
    { kind: 'instance' as const, col: { id: 'database-version', label: '数据库版本', type: 'text' as const, unit: null }, raw: '19.0.0.0.0', expected: '19.0.0.0.0', title: '采集时间' },
    { kind: 'server' as const, col: { id: 'version', label: '操作系统版本', type: 'text' as const, unit: null }, raw: 'Ubuntu 22.04.5 LTS', expected: 'Ubuntu 22.04.5 LTS', title: '采集时间' },
  ]) {
    authFetch.mockImplementation(async (p: string) => !p.endsWith('/query')
      ? res({ source: 'hertzbeat', catalogRevision: rev, groups: [{ id: 'basic', label: '基本信息', columns: [tc.col] }] })
      : res({ code: 0, data: { operation: 'latest-group', metricId: 'basic', status: 'available', time, rows: [{ dimension: null, values: [tc.raw] }] } }));
    expect((await readHertzBeatListMetrics(tc.kind, 1, ['version'], new AbortController().signal)).version).toMatchObject({ text: tc.expected, title: expect.stringContaining(tc.title), sample: true });
    authFetch.mockReset();
  }
  authFetch.mockResolvedValueOnce(res({ source: 'hertzbeat', catalogRevision: '2'.repeat(64), groups: [{ id: 'basic', label: '基本信息', columns: [{ id: 'port-num', label: '端口号', type: 'text', unit: null }] }] }));
  expect((await readHertzBeatListMetrics('instance', 1, ['version'], new AbortController().signal)).version).toEqual({ text: '' });

  // DB size & uptime summaries
  authFetch.mockImplementation(async (p: string, init: RequestInit) => !p.endsWith('/query')
    ? res({ source: 'hertzbeat', catalogRevision: rev, groups: [{ id: 'database-size', label: '当前数据库大小', columns: [{ id: 'size-bytes', label: '大小', type: 'number', unit: 'B' }] }, { id: 'instance-uptime', label: '实例运行时长', columns: [{ id: 'uptime-seconds', label: '时长', type: 'number', unit: 's' }] }] })
    : res({ code: 0, data: { operation: 'latest-group', metricId: JSON.parse(String(init.body)).metricId, status: 'available', time, rows: [{ dimension: null, values: [JSON.parse(String(init.body)).metricId === 'database-size' ? '16384' : '3660'] }] } }));
  const dbCells = await readHertzBeatListMetrics('instance', 1, ['database_size', 'uptime'], new AbortController().signal);
  expect(dbCells.database_size).toMatchObject({ text: '16 KiB', title: expect.stringContaining('当前数据库大小'), sample: true });
  expect(dbCells.uptime).toMatchObject({ text: '1 小时 1 分钟', sample: true });

  // Server interface MB / Mb vs unsupported KB
  for (const unit of ['MB', 'Mb'] as const) {
    authFetch.mockImplementation(async (p: string) => !p.endsWith('/query')
      ? res({ source: 'hertzbeat', catalogRevision: '2'.repeat(64), groups: [{ id: 'interface', label: '网卡信息', columns: [{ id: 'interface-name', label: '网卡名称', type: 'text', unit: null }, { id: 'receive-bytes', label: '入站', type: 'number', unit }, { id: 'transmit-bytes', label: '出站', type: 'number', unit }] }] })
      : res({ code: 0, data: { operation: 'latest-group', metricId: 'interface', status: 'available', time, rows: [{ dimension: 'eth0:', values: ['eth0:', '12.5', '3.25'] }] } }));
    expect((await readHertzBeatListMetrics('server', 7, ['network'], new AbortController().signal)).network)
      .toMatchObject({ text: '1 个接口', title: expect.stringContaining('eth0 收 12.5 MiB / 发 3.25 MiB'), sample: true });
    authFetch.mockReset();
  }
  authFetch.mockResolvedValueOnce(res({ source: 'hertzbeat', catalogRevision: '3'.repeat(64), groups: [{ id: 'interface', label: '网卡信息', columns: [{ id: 'interface-name', label: '网卡名称', type: 'text', unit: null }, { id: 'receive-bytes', label: '入站', type: 'number', unit: 'KB' }, { id: 'transmit-bytes', label: '出站', type: 'number', unit: 'KB' }] }] }));
  expect((await readHertzBeatListMetrics('server', 7, ['network'], new AbortController().signal)).network).toEqual({ text: '未采集此项' });
});

it('discards stale page/permission monitoring responses and filters inventory with compact batches', async () => {
  const slow = deferred<unknown>();
  authFetch.mockImplementation(async (url: string, init: any) => {
    if (!url.endsWith('/monitoring-summary')) throw Error(`unexpected: ${url}`);
    const ids: number[] = JSON.parse(init.body).ids;
    return ids.includes(1) ? slow.promise : res({ items: ids.map(id => mon(id)) });
  });
  const el1 = await mount(25);
  el1.page = 2; await el1.load();
  await vi.waitFor(() => expect(el1.monitoring.has(25)).toBe(true));
  expect(el1.monitoring.has(1)).toBe(false);
  slow.resolve(res({ items: [mon(1)] })); await new Promise(r => setTimeout(r, 0));
  expect([el1.monitoring.has(1), el1.monitoring.has(25)]).toEqual([false, true]);
  el1.remove();

  // Permission change clears & rejects in-flight
  authFetch.mockResolvedValue(res({ items: [mon(1)] }));
  const el2 = await mount();
  await vi.waitFor(() => expect(el2.monitoring.get(1)?.source).toBe('hertzbeat'));
  const d2 = deferred<unknown>(); authFetch.mockImplementation(() => d2.promise);
  const loading = el2.load(true);
  window.dispatchEvent(new Event('slide-permissions-loaded'));
  expect(el2.monitoring.get(1)).toBeNull();
  d2.resolve(res({ items: [mon(1)] })); await loading;
  expect(el2.monitoring.get(1)).toBeNull();
  el2.remove();

  // Status filter batches across all pages
  const batches: number[][] = [];
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/monitoring-summary')) return res({}, 503);
    const { ids } = JSON.parse(String(init?.body));
    batches.push(ids);
    return res({ items: ids.map((id: number) => mon(id, { sample: id === 24 ? 'unknown' : 'fresh', sampleAt: id === 24 ? null : Date.now(), alert: 'unknown' })) });
  });
  const el3 = await mount(25);
  await vi.waitFor(() => expect(el3.pending).toBe(false));
  el3.statusFilter = 'unknown'; await el3.updateComplete;
  await vi.waitFor(() => expect(el3.filtered.map((e: { id: number }) => e.id)).toEqual([24]));
  const tbl = el3.shadowRoot.querySelector('app-data-table'); await tbl.updateComplete;
  expect(tbl.textContent).toContain('待检查');
  expect(tbl.querySelector('.cell-value').getAttribute('title')).toContain('样本状态未知');
  expect(batches.map(ids => ids.length)).toEqual([20, 5]);
});

it('handles search, pagination numbering, default columns, monitoring badges, unassociated resources, and min-width calculation', async () => {
  sessionStorage.setItem('resource-list:instance', JSON.stringify({ filters: { type: 'PostgreSQL' }, collection: 'disabled', hiddenColumns: ['version'] }));
  authFetch.mockResolvedValue(res({}, 503));
  const el1 = await mount(25);
  await vi.waitFor(() => expect(el1.pending).toBe(false));
  const t1 = el1.shadowRoot.querySelector('.desktop-resources app-data-table');
  expect(t1.rows.map((r: any) => r.row_number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  el1.page = 2; await el1.load(); await el1.updateComplete;
  expect(t1.rows.map((r: any) => r.row_number)).toEqual([21, 22, 23, 24, 25]);
  el1.search = 'mysql'; await el1.updateComplete; await el1.updateComplete;
  expect(el1.filtered).toHaveLength(13);
  expect(el1.shadowRoot.querySelectorAll('select')).toHaveLength(0);
  expect(t1.rows.map((r: any) => r.id)).toEqual(Array.from({ length: 13 }, (_, i) => 2 * i + 1));
  el1.search = '未知'; await el1.updateComplete; expect(el1.filtered).toHaveLength(12);
  el1.search = 'unknown-no-match'; await el1.updateComplete; expect(el1.filtered).toHaveLength(0);
  el1.page = 2; el1.search = ''; await el1.updateComplete; expect(el1.page).toBe(1);
  el1.remove();

  // Default columns + uncollected version blank + sample time + unassociated resource
  const sampleAt = Date.parse('2026-10-21T05:00:00Z');
  authFetch.mockImplementation(async (u: string) => u.endsWith('/monitoring-summary') ? res({ items: [mon(101, { sample: 'stale', sampleAt, alert: 'unknown' })] }) : res({}, 503));
  const el2 = await mount();
  el2.columns = [{ key: 'name', label: '实例' }, { key: 'address', label: '地址' }, { key: 'version', label: '版本' }, { key: 'health', label: '观测健康' }, { key: 'actions', label: '操作' }];
  el2.entries = [{ id: 101, type: 'MySQL', version: null, address: 'database.example:3306', name: '长名称', health: '未知', actions: '详情' }];
  await el2.updateComplete; await vi.waitFor(() => expect(el2.pending).toBe(false)); await el2.updateComplete;
  const t2 = el2.shadowRoot.querySelector('app-data-table'); await t2.updateComplete;
  expect(t2.columns.map((c: any) => c.label)).toEqual(['序号', '实例', '地址', '版本', '监控状态', '最近有效样本', '数据库大小', '运行时长', '操作']);
  expect(t2.querySelector('tbody td:nth-child(4)').textContent.trim()).toBe('');
  expect(t2.querySelector('time')?.getAttribute('datetime')).toBe(new Date(sampleAt).toISOString());
  expect(t2.textContent).toContain('样本已过期'); expect(t2.textContent).not.toContain('HertzBeat');
  expect(el2.shadowRoot.querySelector('.mobile-resources')).toBeNull();
  expect(el2.shadowRoot.querySelector('.scroll').getAttribute('tabindex')).toBe('0');
  el2.remove();

  // Monitoring badges + permission clear
  const time = Date.now() - 1000;
  authFetch.mockImplementation(async (u: string) => u.endsWith('/monitoring-summary') ? res({ items: [
    mon(1, { sample: 'stale', sampleAt: time - 600_000 }), mon(2, { sampleAt: time }),
    mon(3, { sampleAt: time, alert: 'firing' }), { id: 4, source: 'none' },
  ] }) : res({}, 503));
  const el3 = await mount(4); el3.resourceType = 'server'; el3.columns = [{ key: 'health', label: '观测健康' }];
  await el3.updateComplete; await vi.waitFor(() => expect(el3.monitoring.size).toBe(4)); await el3.updateComplete;
  const t3 = el3.shadowRoot.querySelector('app-data-table'); await t3.updateComplete;
  const badgeText = (n: Element) => [...n.childNodes].filter(x => x.nodeType === Node.TEXT_NODE).map(x => x.textContent ?? '').join('').trim();
  expect([...t3.querySelectorAll('app-badge')].map((b: Element) => [b.getAttribute('variant'), badgeText(b)])).toEqual([
    ['muted', '待检查'], ['ok', '采集正常'], ['warn', '有告警'], ['muted', '未监控'],
  ]);
  window.dispatchEvent(new Event('slide-permissions-loaded')); await el3.updateComplete; await t3.updateComplete;
  expect([...el3.monitoring.values()].every(v => v === null)).toBe(true);
  expect(t3.querySelector('.cell-value').getAttribute('aria-label')).toContain('待检查');
  el3.remove();

  // Server columns + obsolete sessionStorage + min-width + unassociated without /overview
  sessionStorage.setItem('resource-list:server', JSON.stringify({ page: 1, hiddenColumns: ['disk', 'network'], densityVersion: 2 }));
  authFetch.mockResolvedValue(res({ items: [{ id: 1, source: 'none' }] }));
  const el4 = new ResourceMetricsTable();
  el4.resourceType = 'server';
  el4.columns = [{ key: 'host', label: '主机名称', width: '16rem' }, { key: 'address', label: '地址', width: '11.5rem' }, { key: 'version', label: '系统版本', width: '13rem' }, { key: 'actions', label: '操作', width: '15rem' }];
  el4.entries = [{ id: 1, host: 'srv-1', address: '192.0.2.1:22', actions: '详情' }];
  document.body.append(el4); await el4.updateComplete; await vi.waitFor(() => expect((el4 as any).pending).toBe(false)); await el4.updateComplete;
  const t4 = el4.shadowRoot!.querySelector('app-data-table') as any; await t4.updateComplete;
  expect(t4.columns.map((c: any) => c.label)).toEqual(['序号', '主机名称', '地址', '系统版本', '监控状态', '最近有效样本', '磁盘（挂载点）', '网络累计流量（逐接口）', '操作']);
  expect(t4.getAttribute('style')).toContain('min-width:102.5rem');
  expect(t4.textContent).toContain('未监控'); expect(t4.textContent).not.toContain('Slide'); expect(t4.querySelector('time')).toBeNull();
  expect(authFetch.mock.calls.some(([u]) => String(u).endsWith('/overview'))).toBe(false);
});
