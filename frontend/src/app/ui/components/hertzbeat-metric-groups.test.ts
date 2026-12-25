import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatMetricValue, selectVisibleMetricGroups,
  type HertzBeatMetricGroup, type HertzBeatMetricGroupFetchResult, type HertzbeatMetricGroups,
} from './hertzbeat-metric-groups.js';
import './hertzbeat-metric-groups.js';

function makeGroup(id: string, overrides: Partial<HertzBeatMetricGroup> = {}): HertzBeatMetricGroup {
  return {
    id, label: `组 ${id}`,
    columns: [{ id: 'value', label: '数值', unit: null, type: 'number' }, { id: 'note', label: '说明', unit: null, type: 'text' }],
    ...overrides,
  };
}

function mountGroups(props: Partial<HertzbeatMetricGroups>) {
  const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
  Object.assign(el, props);
  document.body.append(el);
  return el;
}

describe('hertzbeat-metric-groups helpers', () => {
  it('formats byte/duration/percent units honestly and filters/sorts visible groups', () => {
    for (const [args, match] of [
      [[0, 'number', 'B'], { text: '0 B', isNumeric: true }],
      [[512, 'number', 'B'], { text: '512 B', isNumeric: true }],
      [[16_384, 'number', 'B'], { text: '16 KiB', title: '原始值：16384 B' }],
      [[2_048, 'number', 'KB'], { text: '2 MiB', title: '原始值：2048 KB' }],
      [[1_536, 'number', 'MB'], { text: '1.5 GiB', title: '原始值：1536 MB' }],
      [['16384', 'text', 'Mb'], { text: '16 GiB', title: '原始值：16384 Mb' }],
      [[0, 'number', 's'], { text: '0 秒', title: '原始值：0 s' }],
      [[42.5, 'number', 's'], { text: '42.5 秒' }],
      [[3_660, 'number', 's'], { text: '1 小时 1 分', title: '原始值：3660 s' }],
      [[90_061, 'number', 's'], { text: '1 天 1 小时 1 分' }],
      [['42.5%', 'number', '%'], { text: '42.5%', percent: 42.5, rawPercent: 42.5 }],
      [[105, 'number', '%'], { text: '105%', percent: 100, rawPercent: 105 }],
      [['12345678901234567890', 'number', null], { text: '12345678901234567890' }],
    ] as const) {
      expect(formatMetricValue(args[0], args[1], args[2])).toMatchObject(match);
    }
    for (const raw of [null, undefined, '', '   ', '&nbsp;']) {
      expect(formatMetricValue(raw, 'number', '%')).toEqual({ text: '未采集', missing: true });
      expect(formatMetricValue(raw, 'number', '%', '未知')).toEqual({ text: '未知', missing: true });
    }
    expect(formatMetricValue('NaN', 'number', '%')).toEqual({ text: '未知', missing: true });
    expect(formatMetricValue('not-a-number', 'number', null)).toMatchObject({ text: '未知', missing: true });

    const groups = [
      makeGroup('c', { priority: 10 }), makeGroup('a', { priority: 0 }),
      makeGroup('hidden-vis', { priority: 1, visible: false }), makeGroup('hidden-id', { priority: 2 }),
      makeGroup('b1', { priority: 5 }), makeGroup('b2', { priority: 5 }), makeGroup('default-prio'),
    ];
    expect(selectVisibleMetricGroups(groups, new Set(['hidden-id'])).map(g => g.id)).toEqual(['a', 'b1', 'b2', 'c', 'default-prio']);
  });
});

describe('<hertzbeat-metric-groups>', () => {
  afterEach(() => document.body.replaceChildren());

  it('caps in-flight concurrency (and clamps >6 to 6), stream-renders settled groups, and isolates failures with retry', async () => {
    const resolvers = new Map<string, (r: HertzBeatMetricGroupFetchResult) => void>();
    const rejectors = new Map<string, (e: Error) => void>();
    let inFlight = 0, peak = 0;
    const requested: string[] = [];
    const now = Date.now() - 5_000;

    const el = mountGroups({
      concurrency: 4, catalogRevision: 'a'.repeat(64),
      groups: Array.from({ length: 10 }, (_, i) => makeGroup(`g${i}`, { priority: i })),
      fetcher: vi.fn(async (id: string) => {
        requested.push(id); inFlight += 1; peak = Math.max(peak, inFlight);
        try { return await new Promise<HertzBeatMetricGroupFetchResult>((res, rej) => { resolvers.set(id, res); rejectors.set(id, rej); }); }
        finally { inFlight -= 1; }
      }),
    });

    await vi.waitFor(() => expect(resolvers.size).toBe(4));
    expect([peak, requested]).toEqual([4, ['g0', 'g1', 'g2', 'g3']]);

    resolvers.get('g0')!({ status: 'available', time: now, rows: [{ dimension: null, values: [12, 'ok'] }] });
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g0"] .kv-value')?.textContent).toBe('12'));
    expect(el.shadowRoot?.querySelector('[data-group-id="g1"] [role="status"]')).not.toBeNull();
    await vi.waitFor(() => expect(requested).toContain('g4'));
    expect(peak).toBe(4);

    rejectors.get('g1')!(new Error('HTTP 502'));
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g1"] [role="alert"]')?.textContent).toContain('HTTP 502'));

    for (let i = 2; i < 10; i++) {
      await vi.waitFor(() => expect(resolvers.has(`g${i}`)).toBe(true));
      resolvers.get(`g${i}`)!({ status: 'available', time: now + i, rows: [{ dimension: null, values: [i, 'ok'] }] });
    }
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g9"] .kv-value')?.textContent).toBe('9'));
    expect([peak, requested.length]).toEqual([4, 10]);

    resolvers.delete('g1');
    el.shadowRoot!.querySelector<HTMLButtonElement>('[data-group-id="g1"] button')!.click();
    await vi.waitFor(() => expect(resolvers.has('g1')).toBe(true));
    resolvers.get('g1')!({ status: 'available', time: now + 100, rows: [{ dimension: null, values: [99, 'recovered'] }] });
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-group-id="g1"] .kv-value')?.textContent).toBe('99'));
    el.remove();

    // Concurrency >6 clamped to 6
    let cFlight = 0, cPeak = 0;
    const cRes: Array<(r: HertzBeatMetricGroupFetchResult) => void> = [];
    mountGroups({
      concurrency: 99, groups: Array.from({ length: 10 }, (_, i) => makeGroup(`c${i}`)),
      fetcher: vi.fn(async () => { cFlight++; cPeak = Math.max(cPeak, cFlight); try { return await new Promise<HertzBeatMetricGroupFetchResult>(r => cRes.push(r)); } finally { cFlight--; } }),
    });
    await vi.waitFor(() => expect(cRes).toHaveLength(6)); expect(cPeak).toBe(6);
    while (cRes.length) cRes.shift()!({ status: 'empty', time: null, rows: [] });
    await vi.waitFor(() => expect(cRes).toHaveLength(4)); expect(cPeak).toBe(6);
    while (cRes.length) cRes.shift()!({ status: 'empty', time: null, rows: [] });
  });

  it('renders KV grid, multi-row table, honest empty/stale/unknown states, and packs compact single-value grids', async () => {
    const now = Date.now() - 10_000;
    const sampleTimes: Array<number | null> = [];
    const el = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el.addEventListener('sample-time-change', e => sampleTimes.push((e as CustomEvent<number | null>).detail));
    Object.assign(el, {
      concurrency: 99, hiddenGroupIds: ['unknown-hidden'],
      groups: [
        { id: 'basic', label: '基础信息', priority: 0, columns: [{ id: 'mem', label: '内存', unit: 'MB', type: 'number' }, { id: 'zero', label: '等待数', unit: null, type: 'number' }, { id: 'missing', label: '缺失项', unit: '%', type: 'number' }] },
        { id: 'disk-free', label: '文件系统', priority: 1, columns: [{ id: 'mounted', label: '挂载点', unit: null, type: 'text' }, { id: 'used', label: '已用', unit: 'Mb', type: 'number' }, { id: 'usage', label: '使用率', unit: '%', type: 'number' }] },
        makeGroup('empty-grp', { priority: 2 }), makeGroup('stale-grp', { priority: 3 }),
        makeGroup('unknown-grp', { priority: 4 }), makeGroup('hidden-grp', { priority: 5, visible: false }),
      ],
      fetcher: vi.fn(async (id: string): Promise<HertzBeatMetricGroupFetchResult> => {
        if (id === 'basic') return { status: 'available', time: now, rows: [{ dimension: null, values: [2048, 0, null] }] };
        if (id === 'disk-free') return { status: 'available', time: now + 1000, rows: [{ dimension: '/', values: ['/', 1024, 55] }, { dimension: '/data', values: ['/data', 2048, 88.5] }] };
        if (id === 'empty-grp') return { status: 'empty', time: null, rows: [] };
        if (id === 'stale-grp') return { status: 'stale', time: now - 300_000, rows: [{ dimension: null, values: [7, 'old'] }] };
        return { status: 'unknown', time: null, rows: [] };
      }),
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
    expect(el.shadowRoot?.querySelector('[data-group-id="stale-grp"]')?.textContent).toMatch(/已过期.*7/s);
    expect(el.shadowRoot?.querySelector('[data-group-id="unknown-grp"]')?.textContent).toContain('未知');
    expect(sampleTimes.at(-1)).toBe(now + 1000);
    el.remove();

    // Compact single-value adaptive grid
    const singleCol = (id: string, label: string, unit: string | null = null) => [{ id, label, unit, type: 'number' as const }];
    const el2 = mountGroups({
      compactSingleMetrics: true,
      groups: [
        { id: 'basic', label: '基本信息', priority: 0, columns: [{ id: 'version', label: '版本', unit: null, type: 'text' }, { id: 'max-connections', label: '最大连接数', unit: null, type: 'number' }] },
        { id: 'connection', label: '连接信息', priority: 1, columns: singleCol('active', '活动连接') },
        { id: 'connection-state', label: '连接状态', priority: 2, columns: [{ id: 'state', label: '状态', unit: null, type: 'text' }, { id: 'num', label: '数量', unit: null, type: 'number' }] },
        { id: 'activity', label: '活动信息', priority: 4, columns: singleCol('running', '运行中') },
        { id: 'instance-uptime', label: '实例运行时长', priority: 91, columns: singleCol('uptime-seconds', '实例运行时长', 's') },
      ],
      fetcher: vi.fn(async (id: string): Promise<HertzBeatMetricGroupFetchResult> => {
        if (id === 'basic') return { status: 'available', time: now, rows: [{ dimension: null, values: ['16.4', 200] }] };
        if (id === 'connection') return { status: 'available', time: now, rows: [{ dimension: null, values: [12] }] };
        if (id === 'connection-state') return { status: 'available', time: now, rows: [{ dimension: 'active', values: ['active', 3] }, { dimension: 'idle', values: ['idle', 9] }] };
        if (id === 'activity') return { status: 'empty', time: null, rows: [] };
        return { status: 'available', time: now, rows: [{ dimension: null, values: [7200] }] };
      }),
    });
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('[data-group-id="instance-uptime"] .kv-value')?.textContent).toBe('2 小时'));
    expect(Array.from(el2.shadowRoot!.querySelector('.groups-stack')!.children).map(n => n.getAttribute('data-group-id') ?? n.className))
      .toEqual(['basic', 'groups-compact-grid', 'connection-state']);
    expect(Array.from(el2.shadowRoot!.querySelectorAll<HTMLElement>('.groups-compact-grid .group--compact'), g => g.dataset.groupId))
      .toEqual(['connection', 'activity', 'instance-uptime']);
    expect(el2.shadowRoot!.querySelector('[data-group-id="basic"]')?.classList.contains('group--compact')).toBe(false);
    expect(el2.shadowRoot!.querySelector('[data-group-id="connection-state"]')?.getAttribute('data-group-layout')).toBe('table');
    expect(el2.shadowRoot!.querySelector('[data-group-id="activity"]')?.textContent).toContain('未采集');
    const css = (el2.constructor as typeof HertzbeatMetricGroups).styles.map(s => s.cssText).join('\n');
    expect(css).toContain('repeat(auto-fit, minmax(min(200px, 100%), 1fr))');
    expect(css).toContain('.group--compact .group-time');

    el2.compactSingleMetrics = false; await el2.updateComplete;
    expect(el2.shadowRoot!.querySelector('.groups-compact-grid')).toBeNull();
    expect(Array.from(el2.shadowRoot!.querySelectorAll<HTMLElement>('.group'), g => g.dataset.groupId))
      .toEqual(['basic', 'connection', 'connection-state', 'activity', 'instance-uptime']);
  });

  it('aborts on catalog-changed once, marks sibling pending groups stale on retry catalogChanged, clears sample time on error, and guards __proto__', async () => {
    // Emit catalog-changed once and abort remaining
    const signals: AbortSignal[] = [];
    const r1 = new Map<string, (r: HertzBeatMetricGroupFetchResult) => void>();
    let c1 = 0;
    const el1 = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el1.addEventListener('catalog-changed', () => { c1 += 1; });
    Object.assign(el1, {
      concurrency: 2, groups: [makeGroup('g0'), makeGroup('g1'), makeGroup('g2'), makeGroup('g3')],
      fetcher: vi.fn(async (id: string, ctx: { signal: AbortSignal }) => { signals.push(ctx.signal); return new Promise<HertzBeatMetricGroupFetchResult>(r => { r1.set(id, r); }); }),
    });
    document.body.append(el1);
    await vi.waitFor(() => expect(r1.size).toBe(2));
    r1.get('g0')!({ catalogChanged: true }); r1.get('g1')!({ catalogChanged: true });
    await vi.waitFor(() => expect(c1).toBe(1));
    await new Promise(r => setTimeout(r, 10));
    expect([c1, signals.every(s => s.aborted), r1.has('g2'), r1.has('g3')]).toEqual([1, true, false, false]);
    el1.remove();

    // Retry hitting catalogChanged marks pending sibling stale, soft refresh error clears sample time, __proto__ guarded
    const r2 = new Map<string, (r: HertzBeatMetricGroupFetchResult) => void>();
    const j2 = new Map<string, (e: Error) => void>();
    let c2 = 0;
    const sampleTimes: Array<number | null> = [];
    const el2 = document.createElement('hertzbeat-metric-groups') as HertzbeatMetricGroups;
    el2.addEventListener('catalog-changed', () => { c2 += 1; });
    el2.addEventListener('sample-time-change', e => sampleTimes.push((e as CustomEvent<number | null>).detail));
    Object.assign(el2, {
      concurrency: 2, groups: [makeGroup('g0'), makeGroup('g1')],
      fetcher: vi.fn(async (id: string) => new Promise<HertzBeatMetricGroupFetchResult>((res, rej) => { r2.set(id, res); j2.set(id, rej); })),
    });
    document.body.append(el2);
    await vi.waitFor(() => expect(r2.size).toBe(2));
    j2.get('g0')!(new Error('HTTP 502'));
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('[data-group-id="g0"] button')).toBeTruthy());
    r2.delete('g0'); el2.shadowRoot!.querySelector<HTMLButtonElement>('[data-group-id="g0"] button')!.click();
    await vi.waitFor(() => expect(r2.has('g0')).toBe(true));
    r2.get('g0')!({ catalogChanged: true });
    await vi.waitFor(() => expect(c2).toBe(1));
    expect(el2.shadowRoot?.querySelector('[data-group-id="g1"] [role="alert"]')?.textContent).toContain('监控模板已变更');
    expect(el2.shadowRoot?.querySelector('[data-group-id="g1"] [role="status"]')).toBeNull();

    const t1 = Date.now() - 1000;
    let mode: 'ok' | 'fail' = 'ok';
    Object.assign(el2, {
      groups: [makeGroup('single')], resetKey: 2, fetchKey: 1,
      fetcher: vi.fn(async () => { if (mode === 'fail') throw new Error('HTTP 503'); return { status: 'available' as const, time: t1, rows: [{ dimension: null, values: [1, 'ok'] }] }; }),
    });
    await vi.waitFor(() => expect(sampleTimes.at(-1)).toBe(t1));
    mode = 'fail'; el2.fetchKey = 2;
    await vi.waitFor(() => expect(sampleTimes.at(-1)).toBeNull());

    Object.assign(el2, {
      groups: [{ id: 'proto-tbl', label: '原型防护表', columns: [{ id: '__proto__', label: '危险列', unit: null, type: 'text' }, { id: 'name', label: '名称', unit: null, type: 'text' }] }],
      resetKey: 3, fetchKey: 3,
      fetcher: vi.fn(async () => ({ status: 'available' as const, time: t1, rows: [{ dimension: 'a', values: ['val-a', 'row-a'] }, { dimension: 'b', values: ['val-b', 'row-b'] }] })),
    });
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('[data-group-id="proto-tbl"] app-data-table')?.textContent).toContain('row-b'));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });
});
