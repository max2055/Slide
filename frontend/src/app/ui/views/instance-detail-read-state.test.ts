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
    expect(root.querySelector('resource-metric-browser')).toBeTruthy();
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
    fetchMock.mockResolvedValue(new Response('{}', { status }));
    const el = page(); await el.loadTabData();
    const content = await text(el);
    expect(content).toContain(status === 403 ? '无权' : status === 404 ? '实例未连接' : '失败');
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
