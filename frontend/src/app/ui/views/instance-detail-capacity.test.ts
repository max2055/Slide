import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { authFetch } from '../../../api/index.js';
import { InstanceDetailPage } from './instance-detail.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
const fetchMock = vi.mocked(authFetch);
const capacity = { total_size_gb: 10, top_tables: [] };
const page = () => { const el = new InstanceDetailPage() as any; el.instanceId = 1; el.activeTab = 'capacity'; return el; };
const content = (el: any) => { const root = document.createElement('div'); render(el._renderCapacity(), root, { host: el }); return root; };
const assertNoHistory = () => expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/capacity/history'))).toEqual([]);

afterEach(() => fetchMock.mockReset());

describe('instance detail capacity and diagnosis history', () => {
  it('avoids retired /capacity/history, renders HertzBeat guidance, handles unknown total, loading/empty, retry, and race invalidation', async () => {
    fetchMock.mockImplementation(async u => String(u).includes('/capacity/history') ? jsonResponse({ error: 'SLIDE_MONITORING_CUTOVER' }, 410) : jsonResponse(capacity));
    const e1 = page(); await e1.loadTabData(); assertNoHistory();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/database/instances/1/capacity', { refreshAccess: true });
    const r1 = content(e1);
    expect(r1.textContent).toMatch(/10\.00 GiB.*HertzBeat.*退役|10\.00 GiB/s);
    for (const s of ['10.00 GiB', 'HertzBeat', '退役']) expect(r1.textContent).toContain(s);
    expect(r1.textContent).not.toMatch(/HTTP 410|容量历史读取失败/); expect(r1.querySelector('metric-chart')).toBeNull();

    // HertzBeat-bound database shows scope & link
    fetchMock.mockReset().mockResolvedValue(jsonResponse({ ...capacity, scope: '当前连接容器，含系统表空间' }));
    const e2 = page(); e2.hertzbeatBound = true; await e2.loadTabData(); assertNoHistory();
    const r2 = content(e2);
    for (const s of ['10.00 GiB', '当前连接容器，含系统表空间', '查看监控数据', 'HertzBeat']) expect(r2.textContent).toContain(s);
    expect(r2.querySelector('metric-chart')).toBeNull();

    // Unknown total never fakes 0 while preserving known table detail
    fetchMock.mockReset().mockResolvedValue(jsonResponse({ ...capacity, total_size_gb: undefined, details_unavailable: true, top_tables: [{ name: 'known-detail', size_gb: 0 }] }));
    const e3 = page(); await e3.loadTabData(); assertNoHistory();
    const t3 = content(e3).textContent ?? '';
    for (const s of ['容量总量未知', '监控未采集表结构、索引或对象容量明细', 'HertzBeat', 'known-detail', '0.00 GiB']) expect(t3).toContain(s);

    // Network failure + retry recovery
    fetchMock.mockReset().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const e4 = page(); await e4.loadTabData(); assertNoHistory();
    expect(content(e4).textContent).toContain('网络或服务');
    fetchMock.mockResolvedValueOnce(jsonResponse(capacity));
    content(e4).querySelector('button')!.click();
    await vi.waitFor(() => expect(e4.capacityLoading).toBe(false)); assertNoHistory();
    expect([content(e4).textContent?.includes('10.00 GiB'), content(e4).textContent?.includes('失败')]).toEqual([true, false]);

    // Loading -> empty success
    fetchMock.mockReset(); const dEmpty = deferred<Response>(); fetchMock.mockImplementationOnce(() => dEmpty.promise);
    const e5 = page(); const p5 = e5.loadTabData();
    expect(content(e5).textContent).toContain('加载中');
    dEmpty.resolve(jsonResponse(null)); await p5; assertNoHistory();
    expect([content(e5).querySelector('app-empty-state')?.getAttribute('title'), e5.capacityError]).toEqual(['暂无容量数据', '']);

    // Ignores superseded and different-instance responses
    fetchMock.mockReset(); const d1 = deferred<Response>(), d2 = deferred<Response>();
    fetchMock.mockImplementationOnce(() => d1.promise).mockImplementation(async () => jsonResponse(capacity));
    const e6 = page(); const pOld = e6.loadCapacity(); await e6.loadCapacity();
    d1.resolve(jsonResponse({}, 500)); await pOld; assertNoHistory(); expect(e6.capacityError).toBe('');
    fetchMock.mockImplementationOnce(() => d2.promise);
    const pOther = e6.loadCapacity(); e6.instanceId = 2; e6.contextVersion++; e6._resetEvidence();
    d2.resolve(jsonResponse({}, 403)); await pOther; assertNoHistory();
    expect([e6.capacity, e6.capacityError]).toEqual([null, '']);
  });

  it.each([401, 403, 500])('HTTP %s is a visible failure with retry', async status => {
    fetchMock.mockResolvedValue(jsonResponse({}, status));
    const el = page(); await el.loadTabData(); assertNoHistory();
    const r = content(el);
    expect(r.textContent).toContain([401, 403].includes(status) ? '无权读取容量明细' : `HTTP ${status}`);
    expect(r.textContent).not.toContain('暂无容量数据');
    expect(r.querySelector('button')?.textContent).toContain('重试');
  });
});
