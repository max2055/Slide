import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatMetricValue,
  selectVisibleMetricGroups,
  type HertzBeatMetricGroup,
  type HertzBeatMetricGroupFetchResult,
  type HertzbeatMetricGroups,
} from './hertzbeat-metric-groups.js';
import './hertzbeat-metric-groups.js';

function makeGroup(id: string, overrides: Partial<HertzBeatMetricGroup> = {}): HertzBeatMetricGroup {
  return {
    id,
    label: `组 ${id}`,
    columns: [
      { id: 'value', label: '数值', unit: null, type: 'number' },
      { id: 'note', label: '说明', unit: null, type: 'text' },
    ],
    ...overrides,
  };
}

describe('hertzbeat-metric-groups helpers', () => {
  it('formats common byte, duration, and percent units honestly without fabricating 0 or 100%', () => {
    expect(formatMetricValue(0, 'number', 'B')).toMatchObject({ text: '0 B', isNumeric: true });
    expect(formatMetricValue(512, 'number', 'B')).toEqual({ text: '512 B', isNumeric: true });
    expect(formatMetricValue(16_384, 'number', 'B')).toMatchObject({ text: '16 KiB', title: '原始值：16384 B' });
    expect(formatMetricValue(2_048, 'number', 'KB')).toMatchObject({ text: '2 MiB', title: '原始值：2048 KB' });
    expect(formatMetricValue(1_536, 'number', 'MB')).toMatchObject({ text: '1.5 GiB', title: '原始值：1536 MB' });
    expect(formatMetricValue('16384', 'text', 'Mb')).toMatchObject({ text: '16 GiB', title: '原始值：16384 Mb' });
    expect(formatMetricValue(0, 'number', 's')).toMatchObject({ text: '0 秒', title: '原始值：0 s' });
    expect(formatMetricValue(42.5, 'number', 's')).toMatchObject({ text: '42.5 秒' });
    expect(formatMetricValue(3_660, 'number', 's')).toMatchObject({ text: '1 小时 1 分', title: '原始值：3660 s' });
    expect(formatMetricValue(90_061, 'number', 's')).toMatchObject({ text: '1 天 1 小时 1 分' });
    expect(formatMetricValue('42.5%', 'number', '%')).toMatchObject({ text: '42.5%', percent: 42.5, rawPercent: 42.5 });
    expect(formatMetricValue(105, 'number', '%')).toMatchObject({ text: '105%', percent: 100, rawPercent: 105 });
    expect(formatMetricValue('12345678901234567890', 'number', null)).toMatchObject({ text: '12345678901234567890' });

    // Missing/empty/placeholder values never become 0 or 100%.
    for (const raw of [null, undefined, '', '   ', '&nbsp;']) {
      expect(formatMetricValue(raw, 'number', '%')).toEqual({ text: '未采集', missing: true });
      expect(formatMetricValue(raw, 'number', '%', '未知')).toEqual({ text: '未知', missing: true });
    }
    expect(formatMetricValue('NaN', 'number', '%')).toEqual({ text: '未知', missing: true });
    expect(formatMetricValue('not-a-number', 'number', null)).toMatchObject({ text: '未知', missing: true });
  });

  it('filters visible === false and hiddenGroupIds and stably sorts by priority ascending', () => {
    const groups = [
      makeGroup('c', { priority: 10 }),
      makeGroup('a', { priority: 0 }),
      makeGroup('hidden-vis', { priority: 1, visible: false }),
      makeGroup('hidden-id', { priority: 2 }),
      makeGroup('b1', { priority: 5 }),
      makeGroup('b2', { priority: 5 }),
      makeGroup('default-prio'),
    ];
    const selected = selectVisibleMetricGroups(groups, new Set(['hidden-id']));
    expect(selected.map((g) => g.id)).toEqual(['a', 'b1', 'b2', 'c', 'default-prio']);
  });
});

describe('<hertzbeat-metric-groups>', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('caps in-flight concurrency, stream-renders settled groups while keeping skeletons, and isolates failures with retry', async () => {
    const resolvers = new Map<string, (res: HertzBeatMetricGroupFetchResult) => void>();
    const rejectors = new Map<string, (err: Error) => void>();
    let inFlight = 0;
    let peakInFlight = 0;
    const requested: string[] = [];
    const now = Date.now() - 5_000;

    const fetcher = vi.fn(async (groupId: string) => {
      requested.push(groupId);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        return await new Promise<HertzBeatMetricGroupFetchResult>((resolve, reject) => {
          resolvers.set(groupId, resolve);
          rejectors.set(groupId, reject);
        });
      } finally {
        inFlight -= 1;
      }
    });

    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.concurrency = 4;
    el.catalogRevision = 'a'.repeat(64);
    el.groups = Array.from({ length: 10 }, (_, idx) => makeGroup(`g${idx}`, { priority: idx }));
    el.fetcher = fetcher;
    document.body.append(el);

    await vi.waitFor(() => expect(resolvers.size).toBe(4));
    expect(peakInFlight).toBe(4);
    expect(requested).toEqual(['g0', 'g1', 'g2', 'g3']);

    // Resolve g0 while g1-g3 remain pending: g0 renders immediately, g1 still shows skeleton.
    resolvers.get('g0')!({ status: 'available', time: now, rows: [{ dimension: null, values: [12, 'ok'] }] });
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g0"] .kv-value')?.textContent).toBe('12'));
    expect(el.shadowRoot?.querySelector('[data-group-id="g1"] [role="status"]')).not.toBeNull();
    // Completing g0 launches g4 without exceeding concurrency 4.
    await vi.waitFor(() => expect(requested).toContain('g4'));
    expect(peakInFlight).toBe(4);

    // Reject g1; it shows an isolated error while g2 still renders.
    rejectors.get('g1')!(new Error('HTTP 502'));
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g1"] [role="alert"]')?.textContent).toContain('HTTP 502'));

    // Settle remaining groups.
    for (let i = 2; i < 10; i++) {
      await vi.waitFor(() => expect(resolvers.has(`g${i}`)).toBe(true));
      resolvers.get(`g${i}`)!({ status: 'available', time: now + i, rows: [{ dimension: null, values: [i, 'ok'] }] });
    }
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g9"] .kv-value')?.textContent).toBe('9'));
    expect(peakInFlight).toBe(4);
    expect(requested).toHaveLength(10);

    // Retry g1 individually.
    resolvers.delete('g1');
    const retryBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-group-id="g1"] button')!;
    retryBtn.click();
    await vi.waitFor(() => expect(resolvers.has('g1')).toBe(true));
    resolvers.get('g1')!({ status: 'available', time: now + 100, rows: [{ dimension: null, values: [99, 'recovered'] }] });
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g1"] .kv-value')?.textContent).toBe('99'));
  });

  it('clamps configured concurrency to 6 and renders single-row KV grid, multi-row scrollable table, and honest empty/stale/unknown states', async () => {
    const now = Date.now() - 10_000;
    const sampleTimes: Array<number | null> = [];
    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.addEventListener('sample-time-change', (e) => sampleTimes.push((e as CustomEvent<number | null>).detail));
    el.concurrency = 99;
    el.groups = [
      {
        id: 'basic',
        label: '基础信息',
        priority: 0,
        columns: [
          { id: 'mem', label: '内存', unit: 'MB', type: 'number' },
          { id: 'zero', label: '等待数', unit: null, type: 'number' },
          { id: 'missing', label: '缺失项', unit: '%', type: 'number' },
        ],
      },
      {
        id: 'disk-free',
        label: '文件系统',
        priority: 1,
        columns: [
          { id: 'mounted', label: '挂载点', unit: null, type: 'text' },
          { id: 'used', label: '已用', unit: 'Mb', type: 'number' },
          { id: 'usage', label: '使用率', unit: '%', type: 'number' },
        ],
      },
      makeGroup('empty-grp', { priority: 2 }),
      makeGroup('stale-grp', { priority: 3 }),
      makeGroup('unknown-grp', { priority: 4 }),
      makeGroup('hidden-grp', { priority: 5, visible: false }),
    ];
    el.hiddenGroupIds = ['unknown-hidden'];
    el.fetcher = vi.fn(async (groupId: string): Promise<HertzBeatMetricGroupFetchResult> => {
      switch (groupId) {
        case 'basic':
          return { status: 'available', time: now, rows: [{ dimension: null, values: [2048, 0, null] }] };
        case 'disk-free':
          return {
            status: 'available',
            time: now + 1000,
            rows: [
              { dimension: '/', values: ['/', 1024, 55] },
              { dimension: '/data', values: ['/data', 2048, 88.5] },
            ],
          };
        case 'empty-grp':
          return { status: 'empty', time: null, rows: [] };
        case 'stale-grp':
          return { status: 'stale', time: now - 300_000, rows: [{ dimension: null, values: [7, 'old'] }] };
        default:
          return { status: 'unknown', time: null, rows: [] };
      }
    });
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="basic"]')?.textContent).toContain('2 GiB'));
    expect(el.shadowRoot?.querySelector('[data-group-id="hidden-grp"]')).toBeNull();
    expect(el.shadowRoot?.querySelector('[data-group-id="basic"]')?.getAttribute('data-group-layout')).toBe('kv');
    expect(el.shadowRoot?.querySelector('[data-group-id="basic"] [data-column-id="zero"] .kv-value')?.textContent).toBe('0');
    expect(el.shadowRoot?.querySelector('[data-group-id="basic"] [data-column-id="missing"] .kv-value')?.textContent).toBe('未采集');
    expect(el.shadowRoot?.querySelector('[data-group-id="basic"] [data-column-id="missing"] .kv-bar')).toBeNull();

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="disk-free"] app-data-table')?.textContent).toContain('/data'));
    expect(el.shadowRoot?.querySelector('[data-group-id="disk-free"]')?.getAttribute('data-group-layout')).toBe('table');
    expect(el.shadowRoot?.querySelector('[data-group-id="disk-free"] .table-scroll')).not.toBeNull();
    expect(el.shadowRoot?.querySelector('[data-group-id="disk-free"] app-data-table')?.textContent).toContain('1 GiB');

    expect(el.shadowRoot?.querySelector('[data-group-id="empty-grp"]')?.textContent).toContain('未采集');
    expect(el.shadowRoot?.querySelector('[data-group-id="empty-grp"] .group-body')?.textContent).not.toMatch(/\b0\b|100%/);
    expect(el.shadowRoot?.querySelector('[data-group-id="stale-grp"]')?.textContent).toContain('已过期');
    expect(el.shadowRoot?.querySelector('[data-group-id="stale-grp"]')?.textContent).toContain('7');
    expect(el.shadowRoot?.querySelector('[data-group-id="unknown-grp"]')?.textContent).toContain('未知');
    expect(sampleTimes.at(-1)).toBe(now + 1000);
  });

  it('emits catalog-changed once and aborts remaining in-flight group fetches', async () => {
    const signals: AbortSignal[] = [];
    const resolvers = new Map<string, (res: HertzBeatMetricGroupFetchResult) => void>();
    let changedEvents = 0;
    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.addEventListener('catalog-changed', () => { changedEvents += 1; });
    el.concurrency = 2;
    el.groups = [makeGroup('g0'), makeGroup('g1'), makeGroup('g2'), makeGroup('g3')];
    el.fetcher = vi.fn(async (groupId: string, ctx) => {
      signals.push(ctx.signal);
      return new Promise<HertzBeatMetricGroupFetchResult>((resolve) => { resolvers.set(groupId, resolve); });
    });
    document.body.append(el);

    await vi.waitFor(() => expect(resolvers.size).toBe(2));
    resolvers.get('g0')!({ catalogChanged: true });
    resolvers.get('g1')!({ catalogChanged: true });
    await vi.waitFor(() => expect(changedEvents).toBe(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(changedEvents).toBe(1);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(resolvers.has('g2')).toBe(false);
    expect(resolvers.has('g3')).toBe(false);
  });

  it('clamps concurrency above 6 down to 6', async () => {
    let inFlight = 0;
    let peak = 0;
    const resolvers: Array<(res: HertzBeatMetricGroupFetchResult) => void> = [];
    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.concurrency = 99;
    el.groups = Array.from({ length: 10 }, (_, idx) => makeGroup(`c${idx}`));
    el.fetcher = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await new Promise<HertzBeatMetricGroupFetchResult>((resolve) => resolvers.push(resolve));
      } finally {
        inFlight -= 1;
      }
    });
    document.body.append(el);
    await vi.waitFor(() => expect(resolvers).toHaveLength(6));
    expect(peak).toBe(6);
    while (resolvers.length) resolvers.shift()!({ status: 'empty', time: null, rows: [] });
    await vi.waitFor(() => expect(resolvers).toHaveLength(4));
    expect(peak).toBe(6);
    while (resolvers.length) resolvers.shift()!({ status: 'empty', time: null, rows: [] });
  });

  it('marks sibling pending groups stale when retryGroup hits catalogChanged, updates sample time on error, and guards __proto__ table columns', async () => {
    const resolvers = new Map<string, (res: HertzBeatMetricGroupFetchResult) => void>();
    const rejectors = new Map<string, (err: Error) => void>();
    let changedEvents = 0;
    const sampleTimes: Array<number | null> = [];
    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.addEventListener('catalog-changed', () => { changedEvents += 1; });
    el.addEventListener('sample-time-change', (e) => sampleTimes.push((e as CustomEvent<number | null>).detail));
    el.concurrency = 2;
    el.groups = [makeGroup('g0'), makeGroup('g1')];
    el.fetcher = vi.fn(async (groupId: string) => new Promise<HertzBeatMetricGroupFetchResult>((resolve, reject) => {
      resolvers.set(groupId, resolve);
      rejectors.set(groupId, reject);
    }));
    document.body.append(el);

    // g0 fails while g1 stays pending; retrying g0 returns catalogChanged and must not leave g1 stuck on skeleton.
    await vi.waitFor(() => expect(resolvers.size).toBe(2));
    rejectors.get('g0')!(new Error('HTTP 502'));
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g0"] button')).toBeTruthy());
    resolvers.delete('g0');
    el.shadowRoot!.querySelector<HTMLButtonElement>('[data-group-id="g0"] button')!.click();
    await vi.waitFor(() => expect(resolvers.has('g0')).toBe(true));
    resolvers.get('g0')!({ catalogChanged: true });
    await vi.waitFor(() => expect(changedEvents).toBe(1));
    expect(el.shadowRoot?.querySelector('[data-group-id="g1"] [role="alert"]')?.textContent).toContain('监控模板已变更');
    expect(el.shadowRoot?.querySelector('[data-group-id="g1"] [role="status"]')).toBeNull();

    // Soft refresh error clears stale sample time via sample-time-change.
    const t1 = Date.now() - 1000;
    let mode: 'ok' | 'fail' = 'ok';
    el.groups = [makeGroup('single')];
    el.resetKey = 2;
    el.fetchKey = 1;
    el.fetcher = vi.fn(async () => {
      if (mode === 'fail') throw new Error('HTTP 503');
      return { status: 'available' as const, time: t1, rows: [{ dimension: null, values: [1, 'ok'] }] };
    });
    await vi.waitFor(() => expect(sampleTimes.at(-1)).toBe(t1));
    mode = 'fail';
    el.fetchKey = 2;
    await vi.waitFor(() => expect(sampleTimes.at(-1)).toBeNull());

    // Table rendering with a `__proto__` column ID never pollutes Object.prototype.
    el.groups = [{
      id: 'proto-tbl',
      label: '原型防护表',
      columns: [
        { id: '__proto__', label: '危险列', unit: null, type: 'text' },
        { id: 'name', label: '名称', unit: null, type: 'text' },
      ],
    }];
    el.resetKey = 3;
    el.fetchKey = 3;
    el.fetcher = vi.fn(async () => ({
      status: 'available' as const,
      time: t1,
      rows: [
        { dimension: 'a', values: ['val-a', 'row-a'] },
        { dimension: 'b', values: ['val-b', 'row-b'] },
      ],
    }));
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="proto-tbl"] app-data-table')?.textContent).toContain('row-b'));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it('packs scattered single-value groups into one adaptive grid when compactSingleMetrics is enabled while keeping multi-column and multi-row groups full width', async () => {
    const now = Date.now() - 5_000;
    const singleCol = (id: string, label: string, unit: string | null = null) => [{ id, label, unit, type: 'number' as const }];
    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.compactSingleMetrics = true;
    // Mirrors multi-DB priority shapes (e.g. PostgreSQL / Oracle / Dameng) where single-value
    // groups are separated by multi-row tables or placed at higher priority numbers.
    el.groups = [
      {
        id: 'basic',
        label: '基本信息',
        priority: 0,
        columns: [
          { id: 'version', label: '版本', unit: null, type: 'text' },
          { id: 'max-connections', label: '最大连接数', unit: null, type: 'number' },
        ],
      },
      { id: 'connection', label: '连接信息', priority: 1, columns: singleCol('active', '活动连接') },
      {
        id: 'connection-state',
        label: '连接状态',
        priority: 2,
        columns: [
          { id: 'state', label: '状态', unit: null, type: 'text' },
          { id: 'num', label: '数量', unit: null, type: 'number' },
        ],
      },
      { id: 'activity', label: '活动信息', priority: 4, columns: singleCol('running', '运行中') },
      { id: 'instance-uptime', label: '实例运行时长', priority: 91, columns: singleCol('uptime-seconds', '实例运行时长', 's') },
    ];
    el.fetcher = vi.fn(async (groupId: string): Promise<HertzBeatMetricGroupFetchResult> => {
      switch (groupId) {
        case 'basic':
          return { status: 'available', time: now, rows: [{ dimension: null, values: ['16.4', 200] }] };
        case 'connection':
          return { status: 'available', time: now, rows: [{ dimension: null, values: [12] }] };
        case 'connection-state':
          return {
            status: 'available',
            time: now,
            rows: [
              { dimension: 'active', values: ['active', 3] },
              { dimension: 'idle', values: ['idle', 9] },
            ],
          };
        case 'activity':
          return { status: 'empty', time: null, rows: [] };
        default:
          return { status: 'available', time: now, rows: [{ dimension: null, values: [7200] }] };
      }
    });
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="instance-uptime"] .kv-value')?.textContent).toBe('2 小时'));

    const stackChildren = Array.from(el.shadowRoot!.querySelector('.groups-stack')!.children);
    expect(stackChildren.map((node) => node.getAttribute('data-group-id') ?? node.className)).toEqual([
      'basic',
      'groups-compact-grid',
      'connection-state',
    ]);
    const compactGrid = el.shadowRoot!.querySelector('.groups-compact-grid')!;
    const compactIds = Array.from(compactGrid.querySelectorAll<HTMLElement>('.group--compact'), (g) => g.dataset.groupId);
    expect(compactIds).toEqual(['connection', 'activity', 'instance-uptime']);
    expect(el.shadowRoot!.querySelector('[data-group-id="basic"]')?.classList.contains('group--compact')).toBe(false);
    expect(el.shadowRoot!.querySelector('[data-group-id="connection-state"]')?.classList.contains('group--compact')).toBe(false);
    expect(el.shadowRoot!.querySelector('[data-group-id="connection-state"]')?.getAttribute('data-group-layout')).toBe('table');
    expect(el.shadowRoot!.querySelector('[data-group-id="activity"]')?.textContent).toContain('未采集');

    // Narrow-screen safety: grid uses min(..., 100%) and compact timestamps wrap cleanly.
    const stylesText = (el.constructor as typeof HertzbeatMetricGroups).styles.map((s) => s.cssText).join('\n');
    expect(stylesText).toContain('repeat(auto-fit, minmax(min(200px, 100%), 1fr))');
    expect(stylesText).toContain('.group--compact .group-time');

    // Turning off compactSingleMetrics restores the untouched full-width stack (server/network/Tier 2 behavior).
    el.compactSingleMetrics = false;
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector('.groups-compact-grid')).toBeNull();
    expect(el.shadowRoot!.querySelectorAll('.group--compact')).toHaveLength(0);
    expect(Array.from(el.shadowRoot!.querySelectorAll<HTMLElement>('.group'), (g) => g.dataset.groupId)).toEqual([
      'basic',
      'connection',
      'connection-state',
      'activity',
      'instance-uptime',
    ]);
  });
});
