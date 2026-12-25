import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { authFetch } from '../../../api/index.js';
import { InstanceDetailPage } from './instance-detail.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
const fetchMock = vi.mocked(authFetch);
const roots: HTMLElement[] = [];
const page = (tab = 'topsql') => {
  const el = new InstanceDetailPage() as any; el.instanceId = 1;
  if (tab === 'topsql' || tab === 'sessions') { el.activeTab = 'performance'; el.performanceSection = tab; }
  else el.activeTab = tab;
  return el;
};
async function text(el: any) {
  const root = document.createElement('div'); roots.push(root); document.body.append(root);
  render(el.performanceSection === 'sessions' ? el._renderSessions() : el._renderTopSQL(), root);
  await Promise.all(Array.from(root.querySelectorAll('app-empty-state'), (e: any) => e.updateComplete));
  return root.textContent ?? '';
}
const monRes = (body: unknown, source: string) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json', 'x-slide-query-source': source, 'x-slide-observed-at': '2026-12-20T12:00:00.000Z' },
});

afterEach(() => { vi.restoreAllMocks(); fetchMock.mockReset(); roots.forEach(r => r.remove()); roots.length = 0; });

describe('instance query read states', () => {
  it('renders deleted identity, Oracle slow/unknown metrics (#MAX-396), unread/loading/aged/out-of-order states, and invalidation on failure', async () => {
    const del = page('collection');
    fetchMock.mockImplementation(async u => jsonResponse(u === '/api/database/instances/1'
      ? { name: 'removed instance', lifecycle_state: 'deleted', removed_at: '2026-11-25T03:00:00Z' } : { items: [] }));
    await del.loadData();
    const r0 = document.createElement('div'); roots.push(r0); document.body.append(r0);
    render(del.render(), r0);
    expect(r0.textContent).toMatch(/实例已删除.*removed instance|removed instance.*实例已删除/s);
    expect(r0.textContent).not.toContain('一键诊断');
    expect(r0.querySelector('resource-collection-section')).toBeNull();
    del.activeTab = 'metrics'; render(del.render(), r0);
    expect(r0.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控');
    expect(r0.querySelector('resource-metric-browser')).toBeNull();

    // Oracle slow avg & unknown max (#MAX-396)
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'oracle', sql_text: 'SELECT fixture', avg_time_ms: 2000, max_time_ms: null, execution_count: 5, last_seen: new Date().toISOString() }]));
    const ora = page(); await ora.loadTabData();
    const oraText = await text(ora);
    expect(oraText).toContain('2000.00 ms'); expect(oraText).toContain('未知');
    const oraRoot = roots.at(-1)!;
    expect((oraRoot.querySelector('tbody td:nth-child(2) span') as HTMLElement).style.color).toBe('var(--danger)');
    expect(oraRoot.querySelector('tbody td:nth-child(3)')?.textContent).not.toContain('0.00');

    // Unread state does not infer health
    const unread = await text(page());
    expect(unread).toContain('尚未读取'); expect(unread).not.toContain('数据库运行良好');

    // Loading -> network failure
    const dFail = deferred<Response>();
    fetchMock.mockImplementationOnce(() => dFail.promise);
    const loadEl = page('sessions'); const pending = loadEl.loadTabData();
    expect(await text(loadEl)).toContain('加载');
    dFail.reject(new Error('offline')); await pending;
    expect(await text(loadEl)).toContain('失败');

    // Aged read labeled expired without implying health
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(new Response('[]'));
      const aged = page(); await aged.loadTabData();
      vi.setSystemTime(Date.now() + 120_000);
      const t = await text(aged); expect(t).toContain('已过期'); expect(t).not.toContain('数据库运行良好');
    } finally { vi.useRealTimers(); }

    // Ignores response from previous instance & out-of-order older read + invalidates on refresh failure
    const dInst = deferred<Response>();
    fetchMock.mockImplementationOnce(() => dInst.promise);
    const sw = page(); const first = sw.loadTabData();
    sw.instanceId = 2; fetchMock.mockResolvedValueOnce(new Response('[]')); await sw.loadTabData();
    dInst.resolve(new Response('[{"id":"old","sql_text":"old instance SQL"}]')); await first;
    expect(await text(sw)).not.toContain('old instance SQL');

    const dOrder = deferred<Response>();
    fetchMock.mockImplementationOnce(() => dOrder.promise);
    const ooo = page(); const old = ooo.loadTabData();
    fetchMock.mockResolvedValueOnce(new Response('[]')); await ooo.loadTabData();
    dOrder.resolve(new Response('[{"id":"old","sql_text":"obsolete SQL","last_seen":"2026-10-15"}]')); await old;
    const oooText = await text(ooo); expect(oooText).not.toContain('obsolete SQL'); expect(oooText).toContain('未返回');

    fetchMock.mockRejectedValueOnce(new Error('offline')); await ooo.refreshCurrentTab();
    expect(await text(ooo)).toContain('失败');

    // Unrecognized 404 is not misclassified as connection failure
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: '实例不存在' }, 404));
    const missing = page(); await missing.loadTabData();
    const mText = await text(missing);
    expect(mText).toContain('读取失败'); expect(mText).not.toContain('Slide 诊断连接未建立');
  });

  it.each(['topsql', 'sessions'])('%s empty success retains source/window and revokes cached data on 403', async tab => {
    fetchMock.mockResolvedValueOnce(new Response('[]'));
    const e1 = page(tab); await e1.loadTabData();
    const c1 = await text(e1);
    expect(c1).toContain('未返回'); expect(c1).toContain('来源'); expect(c1).toContain('时间范围');
    expect(c1).not.toContain('数据库运行良好'); expect(fetchMock).toHaveBeenCalledTimes(1);

    const data = tab === 'topsql' ? [{ id: 'q1', sql_text: 'SELECT sensitive_record', last_seen: new Date().toISOString() }] : [{ id: 1, query: 'SELECT sensitive_record' }];
    fetchMock.mockResolvedValueOnce(jsonResponse(data));
    const e2 = page(tab); await e2.loadTabData(); expect(await text(e2)).toContain('SELECT sensitive_record');
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 403)); await e2.loadTabData();
    const c2 = await text(e2); expect(c2).toContain('无权'); expect(c2).not.toContain('sensitive_record');
  });

  it.each([403, 404, 500])('HTTP %s does not become an empty success', async status => {
    fetchMock.mockResolvedValue(jsonResponse(status === 404 ? { code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' } : {}, status));
    const el = page(); await el.loadTabData();
    const content = await text(el);
    expect(content).toContain(status === 403 ? '无权' : status === 404 ? 'Slide 诊断连接未建立' : '失败');
    expect(content).not.toMatch(/暂无慢查询|数据库运行良好/);
  });

  it.each(['null', '{}', '{"error":"unavailable"}'])('rejects malformed success %s', async body => {
    fetchMock.mockResolvedValue(new Response(body));
    const el = page('sessions'); await el.loadTabData(); expect(await text(el)).toContain('失败');
  });
});

it.each([
  ['mysql', 'mysql_error', 'available', false, '错误日志'],
  ['postgresql', 'pg_log', 'available', false, '数据库异常信号'],
  ['oracle', null, 'not-configured', false, ''],
  ['dameng', null, 'not-configured', true, '日志历史'],
] as const)('labels %s log tabs from confirmed source or history', async (db_type, source, sourceStatus, hasHistory, label) => {
  localStorage.setItem('permissions', JSON.stringify(['log:view']));
  const el = page('logs'); el.instance = { db_type };
  fetchMock.mockResolvedValue(jsonResponse({ source, sourceStatus, hasHistory }));
  try {
    await el.loadLogAvailability();
    expect(el.logTabLabel).toBe(label);
    expect(fetchMock).toHaveBeenCalledWith('/api/logs/availability?instanceId=1', expect.anything());
    localStorage.removeItem('permissions'); expect(el.logTabLabel).toBe('');
  } finally { localStorage.removeItem('permissions'); }
});

describe('monitoring snapshot rendering across all four database engines', () => {
  it.each([
    ['oracle', 'monitoring-oracle', '5ms6rbzdnq16t', '当前实例'],
    ['dameng', 'monitoring-dm', '0861c1e83c955ce176cb9159865c193d', '当前实例'],
    ['mysql', 'monitoring-mysql', 'a'.repeat(64), '当前库'],
    ['postgresql', 'monitoring-postgres', '-2285054456886491654', '当前库'],
  ] as const)('renders monitoring TopSQL table with total_time_ms and %s scope wording', async (db_type, source, fp, scope) => {
    fetchMock.mockResolvedValue(monRes([{ id: fp, sql_text: `指纹 ${fp}`, execution_count: 188, avg_time_ms: 9.61, total_time_ms: 1805.93, min_time_ms: null, max_time_ms: null, first_seen: null, last_seen: null }], source));
    const el = page('topsql'); el.instance = { db_type }; await el.loadTabData();
    const content = await text(el);
    for (const s of ['高耗时 SQL 排行', '语句指纹', '累计耗时', fp, '1805.93 ms', '9.61 ms', `${scope}按语句指纹归并，按累计耗时排序`]) expect(content).toContain(s);
    expect(content).not.toMatch(/慢查询列表|最大耗时/);
  });

  it.each([
    ['oracle', 'monitoring-oracle', 53, 'APP_SCHEMA', '', '持续时间', '当前实例'],
    ['dameng', 'monitoring-dm', 281472703024296, 'APP_SCHEMA', 'trx_wait', '持续时间', '当前实例'],
    ['mysql', 'monitoring-mysql', 101, 'orders', 'wait/io/table', '当前状态时长', '当前库'],
  ] as const)('renders monitoring Sessions table without legacy undefined columns for %s', async (db_type, source, sid, dbName, waitKind, durCol, scope) => {
    fetchMock.mockResolvedValue(monRes([{ id: sid, database: dbName, state: 'active', wait_kind: waitKind, time_seconds: 12.5, query: null }], source));
    const el = page('sessions'); el.instance = { db_type }; await el.loadTabData();
    const content = await text(el);
    for (const s of ['活跃会话快照', '会话 ID', '等待类型', durCol, String(sid), dbName, '活跃', waitKind || '—', '12.5 s', `${scope}活跃会话快照，最多 25 条`]) expect(content).toContain(s);
    expect(content).not.toMatch(/undefined|来源|当前查询/);
  });

  it.each([
    ['topsql', 'oracle', 'monitoring-oracle', '此次采样无语句统计', '本次查询未返回慢查询记录'],
    ['topsql', 'dameng', 'monitoring-dm', '此次采样无语句统计', '本次查询未返回慢查询记录'],
    ['sessions', 'oracle', 'monitoring-oracle', '此次采样无活跃会话', '本次查询未返回活跃会话'],
    ['sessions', 'dameng', 'monitoring-dm', '此次采样无活跃会话', '本次查询未返回活跃会话'],
  ] as const)('renders monitoring empty state for %s on %s', async (tab, db_type, source, expectedTitle, legacyTitle) => {
    fetchMock.mockResolvedValue(monRes([], source));
    const el = page(tab); el.instance = { db_type }; await el.loadTabData();
    const content = await text(el);
    expect(content).toContain(expectedTitle); expect(content).toContain('当前实例'); expect(content).not.toContain(legacyTitle);
  });
});
