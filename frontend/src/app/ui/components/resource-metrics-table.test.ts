import { afterEach, expect, it, vi } from 'vitest';
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import { readHertzBeatListMetrics } from './hertzbeat-list-metrics.js';
import { bulkSelection } from './metric-bulk-selection.js';
import { ResourceMetricsTable } from './resource-metrics-table.js';
import { collectionState, metricSummary, diskSummary } from './resource-metric-summary.js';
import { collectionStatus } from './metric-test-fixtures.js';
import { coverageAvailability } from './metric-api.js';
const sample = (value: number | null = 0, state = 'available'): any => ({ profile: { columns: [] }, window: { from: '2026-09-20T00:00:00Z', to: '2026-09-20T00:01:00Z' }, metrics: [{ definition: { id: 'db.uptime_seconds', unit: 's' }, state, series: [{ dimensions: {}, buckets: [{ value: value == null ? null : { value }, unit: 's', quality: { status: 'good' }, coverage: 1, freshness: 'fresh' }] }] }] });
const response = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => data });
const mount = async (count = 1) => { const el = new ResourceMetricsTable(); el.entries = Array.from({ length: count }, (_, i) => ({ id: i + 1, type: i % 2 ? null : 'MySQL', version: '8' })); document.body.append(el); await el.updateComplete; return el as any; };
afterEach(() => { document.body.replaceChildren(); authFetch.mockReset(); bulkSelection.clear(); sessionStorage.clear(); history.replaceState({}, '', '/'); });
it('loads optional metrics only for visible columns and associated resources in cutover mode', async () => {
  const time = Date.now() - 1000;
  const revision = '1'.repeat(64);
  authFetch.mockImplementation(async (path: string) => {
    if (path.endsWith('/monitoring-summary')) return response({ items: [
      { id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: time, alert: 'clear' }, { id: 2, source: 'none' },
    ] });
    if (path.endsWith('/1/hertzbeat/metrics')) return response({ source: 'hertzbeat', catalogRevision: revision,
      groups: [{ id: 'status', label: '状态', columns: [{ id: 'uptime', label: '运行时间', unit: 's', type: 'number' }] }] });
    if (path.endsWith('/1/hertzbeat/metrics/query')) return response({ code: 0, data: {
      operation: 'latest-group', metricId: 'status', status: 'stale', time, rows: [{ dimension: null, values: [0] }],
    } });
    throw Error(`unexpected request: ${path}`);
  });
  const el = new ResourceMetricsTable();
  el.slideMonitoring = false;
  el.entries = [{ id: 1, type: 'MySQL', version: '8' }, { id: 2 }];
  document.body.append(el);
  const table = () => el.shadowRoot!.querySelector('app-data-table')!;
  await vi.waitFor(() => expect(table().textContent).toContain('采集正常'));
  expect(authFetch.mock.calls.map(([path]) => path)).toEqual(['/api/resources/instance/hertzbeat/monitoring-summary']);
  expect(el.shadowRoot?.querySelector('[aria-label="批量采集配置"]')).toBeNull();
  expect(el.shadowRoot?.textContent).not.toContain('Slide 采集配置');
  el.openColumnSettings();
  await el.updateComplete;
  for (const label of Array.from(el.shadowRoot!.querySelectorAll('.column-choice'))) {
    if (['数据库大小', '运行时长'].includes(label.textContent!.trim())) label.querySelector('input')!.click();
  }
  await vi.waitFor(() => expect(table().textContent).toContain('0 秒（已过期）'));
  const rows = table().querySelectorAll('tbody tr');
  expect(rows[0].textContent).toContain('未采集此项');
  expect(rows[1].lastElementChild?.textContent).toContain('未监控');
  expect(authFetch.mock.calls.map(([path]) => path)).toEqual([
    '/api/resources/instance/hertzbeat/monitoring-summary', '/api/resources/instance/1/hertzbeat/metrics',
    '/api/resources/instance/1/hertzbeat/metrics/query',
  ]);
  expect(JSON.parse(String(authFetch.mock.calls.at(-1)?.[1].body))).toEqual({
    operation: 'latest-group', metricId: 'status', catalogRevision: revision,
  });
});
it('projects approved database summaries using byte and second units', async () => {
  const time = Date.now() - 1000;
  const fields = [
    { id: 'database-size', label: '当前数据库大小', columns: [{ id: 'size-bytes', label: '大小', type: 'number', unit: 'B' }] },
    { id: 'instance-uptime', label: '实例运行时长', columns: [{ id: 'uptime-seconds', label: '时长', type: 'number', unit: 's' }] },
  ];
  authFetch.mockImplementation(async (path: string, init: RequestInit) => {
    if (!path.endsWith('/query')) return response({ source: 'hertzbeat', catalogRevision: '1'.repeat(64), groups: fields });
    const { metricId } = JSON.parse(String(init.body));
    return response({ code: 0, data: { operation: 'latest-group', metricId, status: 'available', time,
      rows: [{ dimension: null, values: [metricId === 'database-size' ? '16384' : '3660'] }] } });
  });
  const cells = await readHertzBeatListMetrics('instance', 1, ['database_size', 'uptime'], new AbortController().signal);
  expect(cells.database_size).toMatchObject({ text: '16 KiB', title: expect.stringContaining('当前数据库大小'), sample: true });
  expect(cells.uptime).toMatchObject({ text: '1 小时 1 分钟', sample: true });
});
it('distinguishes zero from missing and retains stale and partial evidence', () => {
  expect(metricSummary(sample(), 'db.uptime_seconds')).toBe('0 天 0 小时');
  expect(collectionState(sample())).toBe('available');
  expect(collectionState(sample(null))).toBe('partial');
  for (const state of ['not_configured', 'disabled', 'permission_denied', 'temporary_failure', 'capability_unknown']) expect(collectionState(sample(null, state))).toBe(state);
  const stale = sample(); stale.metrics[0].series[0].buckets[0].freshness = 'stale';
  expect(metricSummary(stale, 'db.uptime_seconds')).toContain('已过期');
});
it('does not turn counters into rates or unknown interfaces into healthy interfaces', () => {
  const data = sample(123); data.metrics[0].definition.id = 'host.network.bytes_total'; data.metrics[0].series[0].buckets[0].unit = 'By';
  expect(metricSummary(data, 'host.network.bytes_total')).toBe('等待速率计算');
  data.metrics[0].definition.id = 'network.interface.oper_up'; data.metrics[0].series[0].buckets[0].value = null;
  expect(metricSummary(data, 'network.interface.oper_up')).toContain('在线 0 / 1，离线 0，未知 1');
});
it('bounds visible-page work, updates independent rows, and discards old page responses', async () => {
  let release!: (r: unknown) => void;
  authFetch.mockImplementation(async (url: string, init: any) => {
    if (url.endsWith('/status')) return response({});
    const id = JSON.parse(init.body).resource.id;
    if (id === 1) return new Promise(resolve => { release = resolve; });
    return response(sample(id));
  });
  const el = await mount(25);
  await vi.waitFor(() => expect(el.rows.has(20)).toBe(true));
  expect(el.rows.has(1)).toBe(false); expect(el.rows.has(21)).toBe(false);
  expect(authFetch.mock.calls.filter(c => c[0].endsWith('/query'))).toHaveLength(20);
  el.page = 2; await el.load();
  release(response(sample(999))); await new Promise(r => setTimeout(r, 0));
  expect(el.rows.has(1)).toBe(false); expect(el.rows.has(25)).toBe(true);
});
it('keeps failures visible, clears revoked values and leaves health untouched', async () => {
  authFetch.mockImplementation(async (url: string) => response(url.endsWith('/status') ? [] : sample()));
  const el = await mount(); await vi.waitFor(() => expect(el.rows.get(1)?.result).toBeDefined());
  el.entries[0].health = '健康'; authFetch.mockResolvedValue(response({}, 403)); await el.load(true);
  expect(el.rows.get(1)).toEqual({ state: 'forbidden' }); expect(el.visible).toHaveLength(1); expect(el.entries[0].health).toBe('健康');
});
it('unknown type and collection filters cover all pages, including failed rows', async () => {
  authFetch.mockImplementation(async (url: string, init: any) => url.endsWith('/status') ? response([]) : JSON.parse(init.body).resource.id === 24 ? response({}, 503) : response(sample()));
  const el = await mount(25); await vi.waitFor(() => expect(el.pending).toBe(false));
  el.search = '指标加载失败'; await el.updateComplete; await vi.waitFor(() => expect(el.pending).toBe(false)); expect(el.filtered.map((r: any) => r.id)).toEqual([24]);
  el.search = '未知 指标加载失败'; await el.updateComplete; await vi.waitFor(() => expect(el.pending).toBe(false)); expect(el.filtered.map((r: any) => r.id)).toEqual([24]);
});
it('success-time transport errors do not erase successful metric evidence', async () => {
  authFetch.mockImplementation(async (url: string) => { if (url.endsWith('/status')) throw new Error('network'); return response(sample()); });
  const el = await mount(); await vi.waitFor(() => expect(el.pending).toBe(false)); expect(el.rows.get(1).state).toBe('available'); expect(el.rows.get(1).timeUnavailable).toBe(true);
});
it('clears cached values immediately when permissions change and rejects in-flight responses', async () => {
  authFetch.mockImplementation(async (url: string) => response(url.endsWith('/status') ? collectionStatus() : sample()));
  const el = await mount(); await vi.waitFor(() => expect(el.pending).toBe(false));
  expect(el.rows.get(1).result).toBeDefined();
  let release!: (value: unknown) => void;
  authFetch.mockImplementation((url: string) => url === '/api/metrics/query' ? new Promise(resolve => { release = resolve; }) : Promise.resolve(response({items: []})));
  const loading = el.load(true);
  window.dispatchEvent(new Event('slide-permissions-loaded'));
  release(response(sample(999))); await loading;
  expect(el.rows.get(1)).toEqual({ state: 'forbidden' });
});
it('requests stored latest capacity and renders its own timestamp independently of uptime', async () => {
  const data = sample();
  data.profile.columns = [{ key: 'database_size', metric: { id: 'postgresql.database.disk_bytes' }, label: '数据库大小' }];
  const size = structuredClone(data.metrics[0]); size.definition = { id: 'postgresql.database.disk_bytes', unit: 'By', meaning: 'Current database physical files' };
  size.observed_at = '2026-09-19T23:59:00Z'; size.series[0].dimensions = { database: 'orders' };
  size.series[0].buckets[0].value.value = '8192'; size.series[0].buckets[0].unit = 'By'; size.series[0].buckets[0].freshness = 'stale';
  data.metrics.push(size);
  authFetch.mockImplementation(async (url: string) => response(url.endsWith('/status') ? [] : data));
  const el = await mount(); await vi.waitFor(() => expect(el.pending).toBe(false)); await el.updateComplete;
  el.hiddenColumns = el.hiddenColumns.filter((key: string) => key !== 'database_size'); await el.updateComplete;
  const table = el.shadowRoot.querySelector('.desktop-resources app-data-table');
  expect(table.columns.some((c: any) => c.key === 'database_size')).toBe(true);
  await table.updateComplete;
  expect(table.textContent).toContain('8.00 KiB · 已过期');
  expect(table.querySelector('time[datetime="2026-09-19T23:59:00Z"]')).not.toBeNull();
  await el.load(true);
  expect(authFetch.mock.calls.filter(c => c[0].endsWith('/query')).every(c => JSON.parse(c[1].body).latest_capacity === true)).toBe(true);
});

it('disk maximum requires complete matching dimensions and sample windows', () => {
  const data = sample(0); const used = data.metrics[0]; used.definition.id = 'host.filesystem.used_bytes'; used.series[0].dimensions = { mount: '/' }; const a = used.series[0].buckets[0]; a.unit = 'By'; a.window = data.window;
  const size = structuredClone(used); size.definition.id = 'host.filesystem.size_bytes'; size.series[0].buckets[0].value.value = 100; data.metrics.push(size);
  expect(diskSummary(data)).toContain('最高 0.0%');
  size.series[0].buckets[0].window.to = '2026-09-20T00:02:00Z'; expect(diskSummary(data)).toContain('缺少同窗口完整容量');
});

it('combines search terms across metadata and ignores obsolete saved filters', async () => {
  sessionStorage.setItem('resource-list:instance', JSON.stringify({ filters: { type: 'PostgreSQL' }, collection: 'disabled', hiddenColumns: ['version'] }));
  authFetch.mockResolvedValue(response(sample()));
  const el = await mount(25);
  el.search = 'mysql 8'; await el.updateComplete;
  expect(el.filtered).toHaveLength(13);
  expect(el.hiddenColumns).not.toContain('version');
  expect(el.shadowRoot.querySelectorAll('select')).toHaveLength(0);
  el.search = '未知'; await el.updateComplete;
  expect(el.filtered).toHaveLength(12);
  el.search = 'unknown-no-match'; await el.updateComplete;
  expect(el.filtered).toHaveLength(0);
  el.page = 2; el.search = ''; await el.updateComplete;
  expect(el.page).toBe(1);
});

it('numbers filtered rows continuously across pages and keeps the number column fixed', async () => {
  authFetch.mockResolvedValue(response({}, 503));
  const el = await mount(25);
  await vi.waitFor(() => expect(el.pending).toBe(false));
  let table = el.shadowRoot.querySelector('.desktop-resources app-data-table');
  expect(table.rows.map((r: any) => r.row_number)).toEqual(Array.from({length: 20}, (_, i) => i + 1));
  el.page = 2; await el.load(); await el.updateComplete;
  expect(table.rows.map((r: any) => r.row_number)).toEqual([21, 22, 23, 24, 25]);
  el.search = 'mysql'; await el.updateComplete; await el.updateComplete;
  expect(table.rows.map((r: any) => r.row_number)).toEqual(Array.from({length: 13}, (_, i) => i + 1));
  expect(table.rows.map((r: any) => r.id)).toEqual(Array.from({length: 13}, (_, i) => 2 * i + 1));
  el.openColumnSettings(); await el.updateComplete;
  expect([...el.shadowRoot.querySelectorAll('.column-choice')].some((label: any) => label.textContent.includes('序号'))).toBe(false);
});

it('keeps an actually bound linux-basic object bound when its core columns are not covered', async () => {
  const status = collectionStatus(); status.resource.type = 'server'; status.binding.package!.id = 'linux-basic';
  status.coverage = [{ metric: { id: 'host.filesystem.used_bytes', semantic_version: '1.0.0' }, state: 'not_covered', reason: 'PACKAGE_NOT_COVERED' }];
  const result = sample(null, 'not_configured'); result.metrics[0].definition.id = 'host.filesystem.used_bytes';
  authFetch.mockImplementation(async (url: string) => response(url.endsWith('/status') ? status : result));
  const el = await mount(); el.resourceType = 'server'; await el.updateComplete;
  await vi.waitFor(() => expect(el.pending).toBe(false)); await el.updateComplete;
  const table = el.shadowRoot.querySelector('.desktop-resources app-data-table'); await table.updateComplete;
  el.hiddenColumns = el.hiddenColumns.filter((key: string) => key !== 'binding'); await el.updateComplete; await table.updateComplete;
  expect(table.textContent).toContain('已绑定'); expect(table.textContent).toContain('Slide 采集配置'); expect(table.textContent).not.toContain('未绑定');
});

it('marks capacity unsupported only when all providers reject the actual version', () => {
  const status = collectionStatus(); const metric = { id: 'mysql.tables.estimated_allocated_bytes', semantic_version: '1.0.0' };
  status.coverage = [{ metric, state: 'not_covered', reason: 'PACKAGE_NOT_COVERED' }];
  const data: any = { packages: [{ compatibility: 'incompatible', coverage: [metric], checks: [{ attribute: 'db.version', status: 'unsupported' }] }] };
  expect(coverageAvailability(status, data).coverage[0].state).toBe('unsupported');
  data.packages[0].compatibility = 'unknown'; expect(coverageAvailability(status, data).coverage[0].state).toBe('not_covered');
  data.packages[0].compatibility = 'compatible'; expect(coverageAvailability(status, data).coverage[0].state).toBe('not_covered');
  expect(status.coverage[0].state).toBe('not_covered');
});


it('keeps the eight business columns fixed even with obsolete hidden-column choices', async () => {
  authFetch.mockResolvedValue(response({}, 503));
  const el = await mount();
  el.columns = [{ key: 'name', label: '实例' }, { key: 'address', label: '地址' }, { key: 'version', label: '版本' }, { key: 'health', label: '观测健康' }, { key: 'actions', label: '操作' }];
  el.entries = [{ id: 101, type: 'MySQL', version: null, address: 'database.example:3306', name: '长名称-生产订单数据库', health: '未知 · 已过期', actions: '详情 编辑 测试 删除' }];
  el.hiddenColumns = ['name', 'version', 'address', 'health', 'collection', 'last_collection', 'actions', ...el.defaultHiddenColumns];
  await el.updateComplete; await vi.waitFor(() => expect(el.pending).toBe(false)); await el.updateComplete;
  const table = el.shadowRoot.querySelector('app-data-table'); await table.updateComplete;
  expect(table.columns.map((c: any) => c.label)).toEqual(['选择', '序号', '实例', '地址', '版本', '监控状态', '最近有效样本', '操作']);
  expect(table.querySelector('tbody td:nth-child(5)').textContent).toContain('未知');
  expect(table.textContent).toContain('待检查');
  expect(el.shadowRoot.querySelector('.mobile-resources')).toBeNull();
  expect(el.shadowRoot.querySelector('.scroll').getAttribute('tabindex')).toBe('0');
});

it('uses an authorized HertzBeat sample time without reusing Slide collection success or attempt time', async () => {
  const status = collectionStatus();
  status.collection = { state: 'failed', in_flight: false, last_success_at: '2026-10-20T03:04:05Z', last_attempt_at: '2026-10-21T05:06:07Z' };
  const sampleAt = Date.parse('2026-10-21T05:00:00Z');
  authFetch.mockImplementation(async (url: string) => url.endsWith('/status') ? response(status)
    : url.endsWith('/monitoring-summary') ? response({ items: [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'stale', sampleAt, alert: 'unknown' }] })
      : response({}, 503));
  const el = await mount(); await vi.waitFor(() => expect(el.pending).toBe(false)); await el.updateComplete;
  const table = el.shadowRoot.querySelector('app-data-table'); await table.updateComplete;
  expect(table.querySelector('time')?.getAttribute('datetime')).toBe(new Date(sampleAt).toISOString());
  expect(table.textContent).toContain('样本已过期');
  expect(table.textContent).not.toContain('HertzBeat');
  expect(table.querySelectorAll('time')).toHaveLength(1);
  expect(table.rows[0].row_number).toBe(1);
});

it('requires observation evidence for server health and renders the unified 4-state badges', async () => {
  const freshAt = new Date().toISOString();
  const staleAt = new Date(Date.now() - 600_000).toISOString();
  const items = [
    { resource: { type: 'server', id: 1 }, status: 'online', observedAt: staleAt, freshness: 'stale', quality: 'good', gaps: [], unresolvedAlerts: 0 },
    { resource: { type: 'server', id: 2 }, status: 'offline', observedAt: freshAt, freshness: 'fresh', quality: 'good', gaps: [], unresolvedAlerts: 0 },
    { resource: { type: 'server', id: 3 }, status: 'warning', observedAt: freshAt, freshness: 'fresh', quality: 'good', gaps: [], unresolvedAlerts: 1, alertSeverity: 'warning' },
    { resource: { type: 'server', id: 4 }, status: 'critical', observedAt: staleAt, freshness: 'stale', quality: 'good', gaps: [], unresolvedAlerts: 2, alertSeverity: 'critical' },
  ];
  authFetch.mockImplementation(async (url: string) => url.endsWith('/overview') ? response({ items })
    : url.endsWith('/monitoring-summary') ? response({ items: items.map(item => ({ id: item.resource.id, source: 'slide' })) }) : response({}, 503));
  const el = await mount(4); el.resourceType = 'server'; el.columns = [{ key: 'health', label: '观测健康' }];
  await el.updateComplete; await vi.waitFor(() => { expect(el.observations.size).toBe(4); expect(el.monitoring.size).toBe(4); }); await el.updateComplete;
  const table = el.shadowRoot.querySelector('app-data-table'); await table.updateComplete;
  const badges = [...table.querySelectorAll('app-badge')];
  const badgeText = (el: Element) => [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent ?? '').join('').trim();
  expect(badges.map((b: Element) => [b.getAttribute('variant'), badgeText(b)])).toEqual([
    ['warn', '样本已过期'],
    ['ok', '正常'],
    ['warn', '警告 (1)'],
    ['danger', '严重告警 (2)'],
  ]);
  window.dispatchEvent(new Event('slide-permissions-loaded')); await el.updateComplete; await table.updateComplete;
  expect(el.observations.size).toBe(0);
  expect(table.querySelector('.cell-value').getAttribute('aria-label')).toContain('待检查');
});

it('expands tools for selections across pages and resource types, then collapses after clearing', async () => {
  authFetch.mockResolvedValue(response({}, 503));
  const el = await mount(25); await vi.waitFor(() => expect(el.pending).toBe(false)); await el.updateComplete;
  const tools = () => el.shadowRoot.querySelector('.bulk-tools');
  expect(tools().textContent).not.toContain('清空选择');
  (tools().querySelector('button') as HTMLButtonElement).click(); await el.updateComplete;
  expect(bulkSelection.values()).toHaveLength(20);
  el.page = 2; await el.load(); await el.updateComplete;
  bulkSelection.toggle({ type: 'server', id: 1, label: '另一类型' }); await el.updateComplete;
  expect(tools().textContent).toContain('已选 21 个对象');
  expect(tools().textContent).toContain('批量绑定采集模板');
  const clear = [...tools().querySelectorAll('button')].find((b: any) => b.textContent.includes('清空选择')) as HTMLButtonElement;
  clear.click(); await el.updateComplete;
  expect(bulkSelection.values()).toHaveLength(0);
  expect(tools().textContent).not.toContain('批量绑定采集模板');
});


it('upgrades the old automatic all-column default while retaining explicit current column choices', async () => {
  authFetch.mockResolvedValue(response({}, 503));
  sessionStorage.setItem('resource-list:instance', JSON.stringify({ page: 1, hiddenColumns: [] }));
  const legacy = await mount(); await legacy.updateComplete;
  expect(legacy.hiddenColumns).toContain('uptime');
  legacy.remove();
  sessionStorage.setItem('resource-list:instance', JSON.stringify({ page: 1, hiddenColumns: [], densityVersion: 2 }));
  const current = await mount(); await current.updateComplete;
  expect(current.hiddenColumns).toEqual([]);
});

it('filters all inventory pages by simplified monitoring status with compact authorized batches', async () => {
  const batches: number[][] = [];
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/monitoring-summary')) {
      const { ids } = JSON.parse(String(init?.body));
      batches.push(ids);
      return response({ items: ids.map((id: number) => ({ id, source: 'hertzbeat', task: 'up',
        sample: id === 24 ? 'unknown' : 'fresh', sampleAt: id === 24 ? null : Date.now(), alert: 'unknown' })) });
    }
    return response({}, 503);
  });
  const el = await mount(25);
  await vi.waitFor(() => expect(el.pending).toBe(false));
  el.statusFilter = 'unknown';
  await el.updateComplete;
  await vi.waitFor(() => expect(el.filtered.map((entry: { id: number }) => entry.id)).toEqual([24]));
  const table = el.shadowRoot.querySelector('app-data-table'); await table.updateComplete;
  expect(table.textContent).toContain('待检查');
  expect(table.querySelector('.cell-value').getAttribute('title')).toContain('样本状态未知');
  expect(batches).toHaveLength(2);
  expect(batches.map(ids => ids.length)).toEqual([20, 5]);
});

it('shows an unassociated resource after cutover without a legacy Slide state or sample', async () => {
  authFetch.mockImplementation(async (url: string) => url.endsWith('/monitoring-summary')
    ? response({ items: [{ id: 1, source: 'none' }] })
    : url.endsWith('/overview') ? response({ items: [{ resource: { id: 1, type: 'instance' }, status: 'online',
      observedAt: new Date().toISOString(), freshness: 'fresh', quality: 'good', gaps: [], unresolvedAlerts: 0 }] }) : response({}, 503));
  const el = await mount(); await vi.waitFor(() => expect(el.pending).toBe(false)); await el.updateComplete;
  const table = el.shadowRoot.querySelector('app-data-table'); await table.updateComplete;
  expect(table.textContent).toContain('未监控');
  expect(table.querySelector('.cell-value').getAttribute('title')).toContain('未关联监控任务');
  expect(table.textContent).not.toContain('Slide');
  expect(table.querySelector('time')).toBeNull();
  expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/overview'))).toBe(false);
});
