import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { authFetch } from '../../../api/index.js';
import { InstanceDetailPage } from './instance-detail.js';
vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
const fetchMock = vi.mocked(authFetch);
const capacity = { total_size_gb: 10, top_tables: [] };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function page() { const el = new InstanceDetailPage() as any; el.instanceId = 1; el.activeTab = 'capacity'; return el; }
function content(el: any, diagnosis = false) {
  const root = document.createElement('div');
  render(diagnosis ? el._renderDiagnosisHistory() : el._renderCapacity(), root, { host: el });
  return root;
}
function assertNoCapacityHistoryCalls() {
  const historyCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/capacity/history'));
  expect(historyCalls).toEqual([]);
}
afterEach(() => fetchMock.mockReset());

describe('instance detail capacity and diagnosis history', () => {
  it('makes zero requests to retired /capacity/history and displays truthful retired-history notice', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/capacity/history')) {
        return response({ error: 'SLIDE_MONITORING_CUTOVER' }, 410);
      }
      return response(capacity);
    });
    const el = page();
    await el.loadTabData();
    assertNoCapacityHistoryCalls();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/database/instances/1/capacity', { refreshAccess: true });

    const root = content(el);
    expect(root.textContent).toContain('10.00 GiB');
    expect(root.textContent).toContain('HertzBeat');
    expect(root.textContent).toContain('退役');
    expect(root.textContent).not.toContain('HTTP 410');
    expect(root.textContent).not.toContain('容量历史读取失败');
    expect(root.querySelector('metric-chart')).toBeNull();
  });

  it.each([401, 403, 500])('HTTP %s is a visible failure with retry', async status => {
    fetchMock.mockResolvedValue(response({}, status));
    const el = page(); await el.loadTabData();
    assertNoCapacityHistoryCalls();
    expect(content(el).textContent).toContain([401, 403].includes(status) ? '无权读取容量明细' : `HTTP ${status}`);
    expect(content(el).textContent).not.toContain('暂无容量数据');
    expect(content(el).querySelector('button')?.textContent).toContain('重试');
    await el.loadDiagnosisHistory();
    expect(content(el, true).textContent).toContain(`HTTP ${status}`);
    expect(content(el, true).querySelector('button')?.textContent).toContain('重试');
  });

  it('network failures are visible and retries recover both reads', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const el = page(); await el.loadTabData(); await el.loadDiagnosisHistory();
    assertNoCapacityHistoryCalls();
    expect(content(el).textContent).toContain('网络或服务');
    expect(content(el, true).textContent).toContain('网络或服务');
    fetchMock.mockImplementation(async url => String(url).includes('/analysis/history') ? response({ records: [] }) : response(capacity));
    content(el).querySelector('button')!.click();
    content(el, true).querySelector('button')!.click();
    await vi.waitFor(() => { expect(el.capacityLoading).toBe(false); expect(el.diagnosisHistoryLoading).toBe(false); });
    assertNoCapacityHistoryCalls();
    expect(content(el).textContent).toContain('10.00 GiB');
    expect(content(el).textContent).not.toContain('失败');
    expect(el.diagnosisHistoryError).toBe('');
  });

  it('keeps a verified detail visible when current total is unknown without faking 0', async () => {
    fetchMock.mockResolvedValue(response({
      ...capacity,
      total_size_gb: undefined,
      details_unavailable: true,
      top_tables: [{ name: 'known-detail', size_gb: 0 }],
    }));
    const el = page(); await el.loadTabData();
    assertNoCapacityHistoryCalls();
    const text = content(el).textContent ?? '';
    expect(text).toContain('容量总量未知');
    expect(text).toContain('监控未采集表结构、索引或对象容量明细');
    expect(text).toContain('HertzBeat');
    expect(text).toContain('known-detail');
    expect(text).toContain('0.00 GiB');
  });

  it('shows loading before an empty successful response, with no false error', async () => {
    let finish!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = page(); const pending = el.loadTabData();
    expect(content(el).textContent).toContain('加载中');
    finish(response(null)); await pending;
    assertNoCapacityHistoryCalls();
    expect(content(el).querySelector('app-empty-state')?.getAttribute('title')).toBe('暂无容量数据');
    expect(el.capacityError).toBe('');
  });

  it.each(['loadCapacity', 'loadDiagnosisHistory'])('%s ignores superseded and different-instance responses', async method => {
    let finish!: (r: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockImplementation(async () => method === 'loadCapacity' ? response(capacity) : response({ records: [] }));
    const el = page(); const pending = el[method]();
    await el[method](); finish(response({}, 500)); await pending;
    assertNoCapacityHistoryCalls();
    expect(method === 'loadCapacity' ? el.capacityError : el.diagnosisHistoryError).toBe('');
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const other = el[method](); el.instanceId = 2; el.contextVersion++; el._resetEvidence();
    finish(response({}, 403)); await other;
    assertNoCapacityHistoryCalls();
    expect(el.capacity).toBeNull(); expect(el.diagnosisHistory).toEqual([]);
    expect(el.capacityError).toBe(''); expect(el.diagnosisHistoryError).toBe('');
  });

  it('guides a HertzBeat-bound database to the history tab without requesting retired /capacity/history', async () => {
    fetchMock.mockResolvedValue(response({ ...capacity, scope: '当前连接容器，含系统表空间' }));
    const el = page();
    el.hertzbeatBound = true;
    await el.loadTabData();
    assertNoCapacityHistoryCalls();
    const root = content(el);
    expect(root.textContent).toContain('10.00 GiB');
    expect(root.textContent).toContain('当前连接容器，含系统表空间');
    expect(root.textContent).toContain('查看历史趋势');
    expect(root.textContent).toContain('HertzBeat');
    expect(root.querySelector('metric-chart')).toBeNull();
  });
});
