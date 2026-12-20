import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { authFetch } from '../../../api/index.js';
import { InstanceDetailPage } from './instance-detail.js';
vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
const fetchMock = vi.mocked(authFetch);
const roots: HTMLElement[] = [];
function page(tab = 'topsql') {
  const el = new InstanceDetailPage() as any;
  el.instanceId = 1;
  if (tab === 'topsql' || tab === 'sessions') {
    el.activeTab = 'performance';
    el.performanceSection = tab;
  } else {
    el.activeTab = tab;
  }
  return el;
}
async function text(el: any) {
  const root = document.createElement('div'); roots.push(root); document.body.append(root);
  render(el.performanceSection === 'sessions' ? el._renderSessions() : el._renderTopSQL(), root);
  await Promise.all(Array.from(root.querySelectorAll('app-empty-state'), (e: any) => e.updateComplete));
  return root.textContent ?? '';
}
afterEach(() => { vi.restoreAllMocks(); fetchMock.mockReset(); roots.forEach(r => r.remove()); roots.length = 0; });
describe('instance query read states', () => {
  it('shows a deleted identity without mounting live operations and keeps historical metrics readable', async () => {
    const el = page('collection');
    const diagnosis = vi.spyOn(el, 'loadDiagnosisHistory');
    fetchMock.mockImplementation(async url => new Response(JSON.stringify(url === '/api/database/instances/1'
      ? { name: 'removed instance', lifecycle_state: 'deleted', removed_at: '2026-11-25T03:00:00Z' }
      : { items: [] })));
    await el.loadData();

    const root = document.createElement('div'); roots.push(root); document.body.append(root);
    render(el.render(), root);
    expect(root.textContent).toContain('实例已删除');
    expect(root.textContent).toContain('removed instance');
    expect(root.textContent).not.toContain('一键诊断');
    expect(root.querySelector('resource-collection-section')).toBeNull();
    expect(diagnosis).not.toHaveBeenCalled();

    el.activeTab = 'metrics'; render(el.render(), root);
    expect(root.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控');
    expect(root.querySelector('resource-metric-browser')).toBeNull();
  });

  it('MAX-396 shows Oracle average 2000ms as slow and unknown maximum explicitly', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([{ id: 'oracle', sql_text: 'SELECT fixture', avg_time_ms: 2000, max_time_ms: null, execution_count: 5, last_seen: new Date().toISOString() }])));
    const el = page(); await el.loadTabData();
    const content = await text(el);
    expect(content).toContain('2000.00 ms');
    expect(content).toContain('未知');
    const duration = roots[0].querySelector('tbody td:nth-child(2) span') as HTMLElement;
    expect(duration.style.color).toBe('var(--danger)');
    expect(roots[0].querySelector('tbody td:nth-child(3)')?.textContent).not.toContain('0.00');
  });

  it('does not infer health before any read', async () => {
    const content = await text(page());
    expect(content).not.toContain('数据库运行良好'); expect(content).toContain('尚未读取');
  });
  it.each(['topsql', 'sessions'])('%s empty success retains source and window without health inference', async tab => {
    fetchMock.mockResolvedValue(new Response('[]'));
    const el = page(tab); await el.loadTabData();
    const content = await text(el);
    expect(content).toContain('未返回'); expect(content).toContain('来源'); expect(content).toContain('时间范围');
    expect(content).not.toContain('数据库运行良好'); expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([403, 404, 500])('HTTP %s does not become an empty success', async status => {
    const body = status === 404 ? { code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' } : {};
    fetchMock.mockResolvedValue(Response.json(body, { status }));
    const el = page(); await el.loadTabData();
    const content = await text(el);
    expect(content).toContain(status === 403 ? '无权' : status === 404 ? 'Slide 诊断连接未建立' : '失败');
    expect(content).not.toContain('暂无慢查询'); expect(content).not.toContain('数据库运行良好');
  });
  it.each(['null', '{}', '{"error":"unavailable"}'])('rejects malformed success %s', async body => {
    fetchMock.mockResolvedValue(new Response(body));
    const el = page('sessions'); await el.loadTabData(); expect(await text(el)).toContain('失败');
  });
  it('shows loading and a network failure rather than old data', async () => {
    let fail!: (error: Error) => void;
    fetchMock.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    const el = page('sessions'); const pending = el.loadTabData();
    expect(await text(el)).toContain('加载'); fail(new Error('offline')); await pending;
    expect(await text(el)).toContain('失败');
  });
  it('labels an aged read as expired without implying health', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(new Response('[]')); const el = page(); await el.loadTabData();
      vi.setSystemTime(Date.now() + 120_000);
      expect(await text(el)).toContain('已过期'); expect(await text(el)).not.toContain('数据库运行良好');
    } finally { vi.useRealTimers(); }
  });
  it('ignores an older response and a response for a different instance', async () => {
    let finish!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = page(); const first = el.loadTabData();
    el.instanceId = 2; fetchMock.mockResolvedValue(new Response('[]')); await el.loadTabData();
    finish(new Response('[{"id":"old","sql_text":"old instance SQL"}]')); await first;
    expect(await text(el)).not.toContain('old instance SQL');
  });
  it.each(['topsql', 'sessions'])('%s renders successful data, then clears it when access is revoked', async tab => {
    const data = tab === 'topsql' ? [{ id: 'q1', sql_text: 'SELECT sensitive_record', last_seen: new Date().toISOString() }] : [{ id: 1, query: 'SELECT sensitive_record' }];
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(data)));
    const el = page(tab); await el.loadTabData(); expect(await text(el)).toContain('SELECT sensitive_record');
    fetchMock.mockResolvedValue(new Response('{}', { status: 403 })); await el.loadTabData();
    expect(await text(el)).toContain('无权'); expect(await text(el)).not.toContain('sensitive_record');
  });
  it('invalidates cached lists when the detail refresh fails before querying the tab', async () => {
    fetchMock.mockResolvedValueOnce(new Response('[]')); const el = page(); await el.loadTabData();
    fetchMock.mockRejectedValueOnce(new Error('offline')); await el.refreshCurrentTab();
    expect(await text(el)).toContain('失败');
  });
  it('keeps the latest request when two reads for the same instance finish out of order', async () => {
    let finish!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = page(); const old = el.loadTabData();
    fetchMock.mockResolvedValueOnce(new Response('[]')); await el.loadTabData();
    finish(new Response('[{"id":"old","sql_text":"obsolete SQL","last_seen":"2026-10-15"}]')); await old;
    expect(await text(el)).not.toContain('obsolete SQL'); expect(await text(el)).toContain('未返回');
  });

});

it('does not confuse an unrecognized missing resource with a connection failure', async () => {
  fetchMock.mockResolvedValue(Response.json({ error: '实例不存在' }, { status: 404 }));
  const el = page();
  await el.loadTabData();
  expect(await text(el)).toContain('读取失败');
  expect(await text(el)).not.toContain('Slide 诊断连接未建立');
});

it.each([
  ['mysql', 'mysql_error', 'available', false, '错误日志'],
  ['postgresql', 'pg_log', 'available', false, '数据库异常信号'],
  ['oracle', null, 'not-configured', false, ''],
  ['dameng', null, 'not-configured', true, '日志历史'],
] as const)('labels %s log tabs from confirmed source or history', async (db_type, source, sourceStatus, hasHistory, label) => {
  localStorage.setItem('permissions', JSON.stringify(['log:view']));
  const el = page('logs');
  el.instance = { db_type };
  fetchMock.mockResolvedValue(Response.json({ source, sourceStatus, hasHistory }));
  try {
    await el.loadLogAvailability();
    expect(el.logTabLabel).toBe(label);
    expect(fetchMock).toHaveBeenCalledWith('/api/logs/availability?instanceId=1', expect.anything());
    localStorage.removeItem('permissions');
    expect(el.logTabLabel).toBe('');
  } finally { localStorage.removeItem('permissions'); }
});

describe('monitoring snapshot rendering across all four database engines', () => {
  const observedAt = '2026-12-20T12:00:00.000Z';

  it.each([
    ['oracle', 'monitoring-oracle', '5ms6rbzdnq16t', '当前实例'],
    ['dameng', 'monitoring-dm', '0861c1e83c955ce176cb9159865c193d', '当前实例'],
    ['mysql', 'monitoring-mysql', 'a'.repeat(64), '当前库'],
    ['postgresql', 'monitoring-postgres', '-2285054456886491654', '当前库'],
  ] as const)('renders monitoring TopSQL table with total_time_ms and %s scope wording', async (db_type, source, fingerprint, expectedScope) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([
      {
        id: fingerprint,
        sql_text: `指纹 ${fingerprint}`,
        execution_count: 188,
        avg_time_ms: 9.61,
        total_time_ms: 1805.93,
        min_time_ms: null,
        max_time_ms: null,
        first_seen: null,
        last_seen: null,
      },
    ]), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-slide-query-source': source,
        'x-slide-observed-at': observedAt,
      },
    }));

    const el = page('topsql');
    el.instance = { db_type };
    await el.loadTabData();
    const content = await text(el);

    expect(content).toContain('高耗时 SQL 排行');
    expect(content).toContain('语句指纹');
    expect(content).toContain('累计耗时');
    expect(content).toContain(fingerprint);
    expect(content).toContain('1805.93 ms');
    expect(content).toContain('9.61 ms');
    expect(content).toContain(`${expectedScope}按语句指纹归并，按累计耗时排序`);
    expect(content).not.toContain('慢查询列表');
    expect(content).not.toContain('最大耗时');
  });

  it.each([
    ['oracle', 'monitoring-oracle', 53, 'APP_SCHEMA', '', '持续时间', '当前实例'],
    ['dameng', 'monitoring-dm', 281472703024296, 'APP_SCHEMA', 'trx_wait', '持续时间', '当前实例'],
    ['mysql', 'monitoring-mysql', 101, 'orders', 'wait/io/table', '当前状态时长', '当前库'],
  ] as const)('renders monitoring Sessions table without legacy undefined columns for %s', async (db_type, source, sid, dbName, waitKind, expectedDurationCol, expectedScope) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([
      {
        id: sid,
        database: dbName,
        state: 'active',
        wait_kind: waitKind,
        time_seconds: 12.5,
        query: null,
      },
    ]), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-slide-query-source': source,
        'x-slide-observed-at': observedAt,
      },
    }));

    const el = page('sessions');
    el.instance = { db_type };
    await el.loadTabData();
    const content = await text(el);

    expect(content).toContain('活跃会话快照');
    expect(content).toContain('会话 ID');
    expect(content).toContain('等待类型');
    expect(content).toContain(expectedDurationCol);
    expect(content).toContain(String(sid));
    expect(content).toContain(dbName);
    expect(content).toContain('活跃');
    expect(content).toContain(waitKind || '—');
    expect(content).toContain('12.5 s');
    expect(content).toContain(`${expectedScope}活跃会话快照，最多 25 条`);
    expect(content).not.toContain('undefined');
    expect(content).not.toContain('来源');
    expect(content).not.toContain('当前查询');
  });

  it.each([
    ['topsql', 'oracle', 'monitoring-oracle', '此次采样无语句统计', '本次查询未返回慢查询记录'],
    ['topsql', 'dameng', 'monitoring-dm', '此次采样无语句统计', '本次查询未返回慢查询记录'],
    ['sessions', 'oracle', 'monitoring-oracle', '此次采样无活跃会话', '本次查询未返回活跃会话'],
    ['sessions', 'dameng', 'monitoring-dm', '此次采样无活跃会话', '本次查询未返回活跃会话'],
  ] as const)('renders monitoring empty state for %s on %s instead of legacy empty state', async (tab, db_type, source, expectedTitle, legacyTitle) => {
    fetchMock.mockResolvedValue(new Response('[]', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-slide-query-source': source,
        'x-slide-observed-at': observedAt,
      },
    }));

    const el = page(tab);
    el.instance = { db_type };
    await el.loadTabData();
    const content = await text(el);

    expect(content).toContain(expectedTitle);
    expect(content).toContain('当前实例');
    expect(content).not.toContain(legacyTitle);
  });
});
