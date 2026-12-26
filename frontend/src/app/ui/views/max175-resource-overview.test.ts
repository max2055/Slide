import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { authFetch } from '../../../api/index.js';
import { cleanupMounted, deferred, jsonResponse } from '../../../testing/test-harness.ts';
import { InstanceDetailPage } from './instance-detail.js';
import './server-detail.js';
import { evidenceTime } from './health-score-state.js';

vi.mock('../../../api/index.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../../../api/index.js')>(), authFetch: vi.fn() }));
const fetchMock = vi.mocked(authFetch);
const renderDetached = (el: any) => { const root = document.createElement('div'); render(el.render(), root); return root; };

function mkPage(kind: 'instance' | 'server' = 'instance') {
  if (kind === 'server') {
    const el = document.createElement('server-detail') as any;
    el.serverId = 1; el.server = { id: 1, host: 'server.test', port: 22, label: '托管服务器' }; el.loading = false;
    return el;
  }
  const el = new InstanceDetailPage() as any;
  el.instanceId = 1; el.monitoring = { id: 1, source: 'none' }; el.loading = false;
  el.instance = { name: '订单库', db_type: 'mysql', host: 'local', port: 3306, status: 'active', health_status: 'healthy', hasCredential: true, last_health_check_at: new Date().toISOString() };
  return el;
}

afterEach(() => { fetchMock.mockReset(); cleanupMounted(); document.body.replaceChildren(); localStorage.removeItem('permissions'); });

it('renders unassociated HertzBeat monitoring state without falling back to Slide metrics or SQL workbench', async () => {
  localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:query']));
  fetchMock.mockImplementation(async () => new Response(null, { status: 404 }));
  const root = renderDetached(mkPage());
  expect(root.textContent).toContain('未监控');
  expect(root.textContent).not.toContain('Slide 采集配置');
  expect(root.textContent).not.toContain('SQL 控制台');
  document.body.append(root);
  const summary = root.querySelector('hertzbeat-kpi-summary');
  await vi.waitFor(() => expect(summary?.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
  expect(summary?.shadowRoot?.querySelector('resource-metric-browser')).toBeNull();
  expect(fetchMock).toHaveBeenCalledWith('/api/resources/instance/1/hertzbeat/metrics', expect.anything());
});

it.each([
  [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'stale', sampleAt: Date.now() - 600_000, alert: 'clear' }, '待检查'],
  [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'empty', sampleAt: null, alert: 'clear' }, '待检查'],
  [{ id: 1, source: 'hertzbeat', task: 'down', sample: 'fresh', sampleAt: Date.now(), alert: 'clear' }, '待检查'],
  [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'firing' }, '有告警'],
  [{ id: 1, source: 'none' }, '未监控'],
])('never promotes incomplete or alerting HertzBeat summary to normal: %j', (summary, label) => {
  const el = mkPage(); el.monitoring = summary;
  const content = renderDetached(el).textContent!;
  expect(content).toContain(label);
  expect(content).not.toContain('采集正常');
});

it('clears previous monitoring summary on failed, forbidden or malformed responses', async () => {
  const el = mkPage(), healthy = { id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'clear' };
  for (const res of [jsonResponse({}, 403), jsonResponse({}, 503), jsonResponse({})]) {
    el.monitoring = healthy; fetchMock.mockResolvedValue(res);
    await el.loadMonitoring(1, el.contextVersion);
    expect(el.monitoring).toBeNull();
    expect(renderDetached(el).textContent).not.toContain('采集正常');
  }
});

it.each(['instance', 'server'] as const)('uses the authorized %s title summary, skips legacy reads and rejects stale responses', async (kind) => {
  const el = mkPage(kind), endpoint = `/api/resources/${kind}/hertzbeat/monitoring-summary`;
  const sampleAt = Date.now() - 86_400_000, stale = { id: 1, source: 'hertzbeat', task: 'up', sample: 'stale', sampleAt, alert: 'unknown' };
  const gate = deferred<Response>();
  fetchMock.mockImplementationOnce(() => gate.promise).mockResolvedValueOnce(jsonResponse({ items: [stale] }));
  const old = el.loadMonitoring(1, el.contextVersion);
  await el.loadMonitoring(1, el.contextVersion, false);
  expect(fetchMock.mock.calls[1][1]?.refreshAccess).toBe(kind !== 'instance');
  const root1 = renderDetached(el);
  expect(root1.textContent).toContain('待检查');
  expect(root1.querySelector('.rd-title-row app-badge')?.getAttribute('title')).toContain('样本已过期');
  expect(root1.querySelector('.rd-meta')?.textContent).toContain(`最近有效样本 ${evidenceTime(new Date(sampleAt).toISOString())} · 已过期`);
  gate.resolve(jsonResponse({ items: [{ id: 1, source: 'slide' }] }));
  await old;
  expect([fetchMock.mock.calls.map(([u]) => u), el.monitoring]).toEqual([[endpoint, endpoint], stale]);

  fetchMock.mockResolvedValueOnce(jsonResponse({ items: [{ id: 1, source: 'none' }] }));
  await el.loadMonitoring(1, el.contextVersion);
  const root2 = renderDetached(el);
  expect(root2.textContent).toContain('未监控');
  expect(root2.querySelector('.rd-meta')?.textContent).not.toContain('最近有效样本');
});

it.each(['instance', 'server'] as const)('discards an in-flight %s heading when access changes', async (kind) => {
  const el = mkPage(kind), gate = deferred<Response>();
  fetchMock.mockImplementationOnce(() => gate.promise);
  const pending = el.loadMonitoring(1, el.contextVersion);
  el.onPermissionsChanged();
  gate.resolve(jsonResponse({ items: [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'clear' }] }));
  await pending;
  expect(el.monitoring).toBeNull();
  expect(renderDetached(el).textContent).not.toContain('采集正常');
});
