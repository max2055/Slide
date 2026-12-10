import { html } from 'lit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ACCESS_TOKEN_REFRESHED_EVENT, apiClient, authFetch, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { maxViewerContentHeight, protocolVersion, type HistoryData, type LatestData, type MetricResult, type ViewerGroup, type ViewerMetric } from './hertzbeat-viewer-protocol.js';
import { HertzbeatViewer } from './hertzbeat-viewer.js';

vi.mock('../../../api/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api/index.js')>(), authFetch: vi.fn(),
}));

const fetchMock = vi.mocked(authFetch);
const viewerOrigin = 'https://hertzbeat.example';
const ready = { type: 'slide-hertzbeat-viewer:ready', version: protocolVersion };
const metrics: ViewerMetric[] = [
  { id: 'postgresql.connections.by-database', label: '按库连接数', unit: '个', valueType: 'number', dimension: { id: 'db_name', label: '数据库' }, history: true },
  { id: 'postgresql.connections.total', label: '实例连接总数', unit: '个', valueType: 'number', dimension: null, history: false },
];
const latest = { id: 'latest-1', operation: 'latest', metricId: metrics[0].id };
const history = { id: 'history-1', operation: 'history', metricId: metrics[0].id, range: '6h' };
const latestResult: MetricResult<LatestData> = { code: 0, data: { operation: 'latest', metricId: latest.metricId, time: null, staleAfterMs: null, status: 'empty', rows: [] } };
const historyResult: MetricResult<HistoryData> = { code: 0, data: { operation: 'history', metricId: history.metricId, status: 'empty', series: [] } };
const discovery = { source: 'hertzbeat', profileVersion: 1, viewerOrigin, metrics };

class TestPort {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  postMessage = vi.fn();
  close = vi.fn();

  receive(data: unknown) { this.onmessage?.(new MessageEvent('message', { data })); }
}

function channel() {
  const port1 = new TestPort();
  const port2 = new TestPort();
  vi.stubGlobal('MessageChannel', class { port1 = port1; port2 = port2; });
  return { port1, port2 };
}

async function mount(
  response = Response.json(discovery),
  resourceKind: HertzbeatViewer['resourceKind'] = 'instance',
  container: HTMLElement = document.body,
) {
  fetchMock.mockResolvedValueOnce(response);
  const viewer = new HertzbeatViewer();
  viewer.resourceId = 7;
  viewer.resourceKind = resourceKind;
  viewer.fallback = html`<p>Slide 指标</p>`;
  container.append(viewer);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/resources/${resourceKind}/7/hertzbeat/metrics`, expect.anything()));
  await viewer.updateComplete;
  return viewer;
}

function dispatchReady(source: Window | null, origin = viewerOrigin, data: unknown = ready) {
  window.dispatchEvent(new MessageEvent('message', { source, origin, data }));
}

async function connect(viewer: HertzbeatViewer) {
  const { port1 } = channel();
  const { frameWindow, send } = await mockFrame(viewer);
  dispatchReady(frameWindow);
  expect(send).toHaveBeenCalledOnce();
  expect(port1.postMessage).toHaveBeenCalledWith({ type: 'slide-hertzbeat-viewer:profile', version: protocolVersion, metrics });
  expect(port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'slide-hertzbeat-viewer:presentation', view: viewer.mode }));
  port1.postMessage.mockClear();
  await viewer.updateComplete;
  return port1;
}

async function mockFrame(viewer: HertzbeatViewer) {
  const frame = await vi.waitFor(() => {
    const result = viewer.shadowRoot!.querySelector('iframe');
    expect(result).not.toBeNull();
    return result!;
  });
  const remote = document.body.appendChild(document.createElement('iframe'));
  const frameWindow = remote.contentWindow!;
  vi.spyOn(frame, 'contentWindow', 'get').mockReturnValue(frameWindow);
  const send = vi.spyOn(frameWindow, 'postMessage').mockImplementation(() => undefined);
  return { frame, frameWindow, send };
}

beforeEach(() => apiClient.setToken('fixture-session'));
afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('uses Slide metrics when the pilot is disabled or unbound', async () => {
  const viewer = await mount(new Response(null, { status: 404 }));
  expect(viewer.shadowRoot!.textContent).toContain('Slide 指标');
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
});

it('opens a saved Slide metric link and reuses the discovered binding when navigating back', async () => {
  window.history.replaceState(null, '', '/network-device-detail?id=7&metricResource=network_device%3A7&metric=interface.errors');
  const viewer = await mount(undefined, 'network-device');
  expect(viewer.shadowRoot!.textContent).toContain('Slide 指标');
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();

  window.history.replaceState(null, '', '/network-device-detail?id=7');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await mockFrame(viewer);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('sizes the iframe only from a bounded message on the connected port', async () => {
  const viewer = await mount();
  const port = await connect(viewer);
  const frame = viewer.shadowRoot!.querySelector('iframe')!;
  const resize = { type: 'slide-hertzbeat-viewer:resize', version: protocolVersion, height: 681 };
  port.receive({ ...resize, height: maxViewerContentHeight + 1 });
  port.receive({ ...resize, height: '681' });
  port.receive({ ...resize, version: 1 });
  await viewer.updateComplete;
  expect(frame.style.height).toBe('');
  port.receive(resize);
  await viewer.updateComplete;
  expect(frame.style.height).toBe('683px');
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('refreshes a changed source catalog in the current frame and binds queries to its revision', async () => {
  const before = 'a'.repeat(64);
  const after = 'b'.repeat(64);
  const monitor = {
    id: 150, name: '数据库验收', intervalSeconds: null, cronExpression: '0/30 * * * * ?', status: 'up',
    instance: 'monitor.test:5432',
    labels: [{ name: 'environment', value: 'test' }],
    annotations: [{ name: 'summary', value: '定时检查数据库' }],
    description: '数据库只读监控\n测试任务',
    createdAt: '2026-12-09 00:01:00',
    updatedAt: '2026-12-09 00:02:00',
  };
  const viewer = await mount(Response.json({ ...discovery, catalogRevision: before, monitor }));
  const { port1 } = channel();
  const { frame, frameWindow } = await mockFrame(viewer);
  dispatchReady(frameWindow);
  port1.postMessage.mockClear();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
  const groups: ViewerGroup[] = [{ id: 'new-group', label: '源端新增组', columns: [
    { id: 'column', label: '样本数', type: 'number', unit: '个' },
  ] }];
  fetchMock.mockResolvedValueOnce(Response.json({ ...discovery, groups, catalogRevision: after, monitor }));
  port1.receive({ type: 'slide-hertzbeat-viewer:request-refresh', version: protocolVersion });
  await vi.waitFor(() => expect(port1.postMessage).toHaveBeenCalledWith({
    type: 'slide-hertzbeat-viewer:profile', version: protocolVersion, metrics, groups, monitor,
  }));
  expect(viewer.shadowRoot!.querySelector('iframe')).toBe(frame);
  port1.receive({ id: 'group-forged-revision', operation: 'latest-group', metricId: groups[0].id, catalogRevision: before });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  fetchMock.mockResolvedValueOnce(Response.json({
    code: 0, data: { operation: 'latest-group', metricId: groups[0].id, status: 'empty', rows: [], time: null, staleAfterMs: null },
  }));
  port1.receive({ id: 'group-new', operation: 'latest-group', metricId: groups[0].id });
  await vi.waitFor(() => expect(port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'group-new', ok: true })));
  expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
    operation: 'latest-group', metricId: groups[0].id, catalogRevision: after,
  });
});

it.each([403, 503])('shows discovery HTTP %s without mounting either viewer', async status => {
  const viewer = await mount(new Response(null, { status }));
  expect(viewer.shadowRoot!.querySelector('[role=alert]')?.textContent).toContain(status === 403 ? '无权' : '暂不可用');
  expect(viewer.shadowRoot!.textContent).not.toContain('Slide 指标');
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
});

it.each(['http://hertzbeat.example', `${viewerOrigin}/?token=extra`])('rejects a non-origin viewer URL %s', async supplied => {
  const viewer = await mount(Response.json({ ...discovery, viewerOrigin: supplied }));
  await vi.waitFor(() => expect(viewer.shadowRoot!.querySelector('[role=alert]')).not.toBeNull());
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
});

it('rejects a viewer on the Slide origin before creating the sandboxed frame', async () => {
  vi.stubGlobal('location', new URL(viewerOrigin));
  const viewer = await mount();
  await vi.waitFor(() => expect(viewer.shadowRoot!.querySelector('[role=alert]')).not.toBeNull());
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
});

it('connects once, only to the configured origin and current iframe window', async () => {
  const { port2 } = channel();
  const viewer = await mount();
  const { frame, frameWindow, send } = await mockFrame(viewer);
  const src = new URL(frame.src);
  expect(src.origin).toBe(viewerOrigin);
  expect(src.pathname).toBe('/');
  expect([...src.searchParams]).toEqual([['parentOrigin', location.origin]]);
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-downloads');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(frame.hasAttribute('credentialless')).toBe(true);

  dispatchReady(frameWindow, 'https://untrusted.example');
  dispatchReady(window);
  dispatchReady(frameWindow, viewerOrigin, { ...ready, version: String(protocolVersion) });
  dispatchReady(frameWindow, viewerOrigin, { ...ready, context: 7 });
  expect(send).not.toHaveBeenCalled();
  dispatchReady(frameWindow);
  dispatchReady(frameWindow);
  expect(send.mock.calls).toEqual([[{ type: 'slide-hertzbeat-viewer:connect', version: protocolVersion }, viewerOrigin, [port2]]]);
});

it.each(['instance', 'server', 'network-device'] as const)('limits latest/history to the discovered %s metric IDs and time ranges', async kind => {
  const port = await connect(await mount(undefined, kind));
  fetchMock.mockResolvedValueOnce(Response.json(latestResult));
  fetchMock.mockResolvedValueOnce(Response.json(historyResult));
  port.receive({ ...latest, id: 'extra', monitorId: 999 });
  port.receive({ ...history, id: 'range', range: '1y' });
  port.receive({ ...latest, id: 'forged', metricId: 'other.metric' });
  port.receive({ ...history, id: 'history-disabled', metricId: metrics[1].id });
  port.receive({ ...latest, id: 'cross-kind', resourceKind: 'server' });
  port.receive({ ...latest, id: 'x'.repeat(65) });
  port.receive(latest);
  port.receive(history);

  expect(fetchMock.mock.calls.slice(1).map(([url, options]) => [url, options?.method, options?.refreshAccess, JSON.parse(String(options?.body))])).toEqual([
    [`/api/resources/${kind}/7/hertzbeat/metrics/query`, 'POST', false, { operation: 'latest', metricId: latest.metricId }],
    [`/api/resources/${kind}/7/hertzbeat/metrics/query`, 'POST', false, { operation: 'history', metricId: history.metricId, range: '6h' }],
  ]);
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ id: latest.id, ok: true, result: latestResult }));
  expect(port.postMessage).toHaveBeenCalledWith({ id: history.id, ok: true, result: historyResult });
});

it('refreshes the current iframe on explicit request and stops after session replacement', async () => {
  const viewer = await mount();
  const port = await connect(viewer);
  const frame = viewer.shadowRoot!.querySelector('iframe');

  await viewer.refresh(false);
  await viewer.refresh(true);
  const refresh = { type: 'slide-hertzbeat-viewer:refresh', version: protocolVersion };
  expect(port.postMessage.mock.calls).toEqual([[refresh]]);
  expect(viewer.shadowRoot!.querySelector('iframe')).toBe(frame);
  expect(fetchMock).toHaveBeenCalledOnce();

  apiClient.setToken('new-session');
  await viewer.refresh(true);
  expect(port.postMessage).toHaveBeenCalledTimes(1);
  expect(port.close).toHaveBeenCalledOnce();
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
});

it.each(['resource', 'resource-kind', 'session', 'permissions', 'expired', 'refreshed', 'unauthenticated', 'forbidden', 'unbound'])(
  'closes the old port and suppresses delayed success after %s changes', async change => {
    const viewer = await mount();
    const port = await connect(viewer);
    let finish!: (value: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    port.receive(latest);
    const signal = fetchMock.mock.lastCall?.[1]?.signal;
    if (change === 'resource' || change === 'resource-kind') {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
      if (change === 'resource') viewer.resourceId = 8;
      else viewer.resourceKind = 'server';
    } else if (change === 'session') {
      apiClient.setToken('new-session');
    } else if (change === 'permissions') {
      window.dispatchEvent(new Event('slide-permissions-loaded'));
    } else if (change === 'expired') {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    } else if (change === 'refreshed') {
      window.dispatchEvent(new Event(ACCESS_TOKEN_REFRESHED_EVENT));
    } else {
      const status = { unauthenticated: 401, forbidden: 403, unbound: 404 }[change];
      fetchMock.mockResolvedValueOnce(new Response(null, { status }));
      port.receive(history);
    }
    // A replacement request or revocation may have invalidated the original port before it settles.
    if (change !== 'session') await vi.waitFor(() => expect(port.close).toHaveBeenCalledOnce());
    finish(Response.json(latestResult));
    await vi.waitFor(() => expect(port.close).toHaveBeenCalledOnce());
    expect(signal?.aborted).toBe(true);
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
    const requests = fetchMock.mock.calls.length;
    port.receive(latest);
    expect(fetchMock).toHaveBeenCalledTimes(requests);
  },
);

it('closes an idle connected viewer at the access token expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const expiresAt = Date.now() + 10_000;
  apiClient.setToken(`fixture.${btoa(JSON.stringify({ exp: expiresAt / 1000 }))}.fixture`);
  const viewer = await mount();
  const port = await connect(viewer);
  expect(port.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(expiresAt - Date.now());
  expect(port.close).toHaveBeenCalledOnce();
  await viewer.updateComplete;
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
});

it('reveals the laid-out history after a live value opens it and restores the per-tab selection', async () => {
  const container = document.body.appendChild(document.createElement('section'));
  const scroll = vi.fn();
  container.scrollIntoView = scroll;
  const viewer = await mount(undefined, 'instance', container);
  const port = await connect(viewer);
  const frame = viewer.shadowRoot!.querySelector('iframe');
  const openHistory = vi.fn();
  viewer.addEventListener('hertzbeat-open-history', openHistory);
  const row = { type: 'slide-hertzbeat-viewer:open-history', version: protocolVersion, metricId: metrics[0].id, range: '6h', dimension: 'analytics' };
  window.history.replaceState({ hertzbeatViewerSelection: { resource: 'instance:7', range: '1h' } }, '', '/');
  port.receive({ ...row, metricId: metrics[1].id });
  port.receive({ ...row, target: 'other-site' });
  expect(openHistory).not.toHaveBeenCalled();

  port.receive(row);
  expect(openHistory).toHaveBeenCalledOnce();
  viewer.mode = 'history';
  await viewer.updateComplete;
  expect(viewer.shadowRoot!.querySelector('iframe')).toBe(frame);
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'history' }));
  const size = { type: 'slide-hertzbeat-viewer:resize', version: protocolVersion, height: 681 };
  port.receive({ ...size, view: 'live' });
  port.receive({ ...size, view: 'history', selector: 'other-site' });
  await viewer.updateComplete;
  expect(scroll).not.toHaveBeenCalled();
  port.receive({ ...size, view: 'history' });
  await vi.waitFor(() => expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: 'start' }));
  port.receive({ ...size, view: 'history' });
  await viewer.updateComplete;
  expect(scroll).toHaveBeenCalledOnce();
  port.receive({ ...row, type: 'slide-hertzbeat-viewer:selection' });
  viewer.mode = 'live';
  await viewer.updateComplete;
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'live', range: '1h', dimension: undefined }));
  viewer.mode = 'history';
  await viewer.updateComplete;
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'history', metricId: metrics[0].id, range: '6h', dimension: 'analytics' }));
});

it('stops querying and releases the frame when leaving the metric tabs', async () => {
  const viewer = await mount();
  const port = await connect(viewer);
  let finish!: (value: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  port.receive(latest);
  const signal = fetchMock.mock.lastCall?.[1]?.signal;
  viewer.mode = 'inactive';
  await viewer.updateComplete;
  expect(signal?.aborted).toBe(true);
  expect(port.close).toHaveBeenCalledOnce();
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
  await viewer.refresh(true);
  finish(Response.json(latestResult));
  expect(port.postMessage).not.toHaveBeenCalled();

  viewer.mode = 'history';
  await mockFrame(viewer);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('allows latest-group queries only for configured groups', async () => {
  const groups: ViewerGroup[] = [{ id: 'postgresql.connections', label: '连接', columns: [
    { id: 'count', label: '连接数', unit: '个', type: 'number', historyMetricId: metrics[0].id },
  ] }];
  const viewer = await mount(Response.json({ ...discovery, groups }));
  const { port1 } = channel();
  const { frameWindow } = await mockFrame(viewer);
  dispatchReady(frameWindow);
  expect(port1.postMessage).toHaveBeenCalledWith({ type: 'slide-hertzbeat-viewer:profile', version: protocolVersion, metrics, groups });
  const data = { operation: 'latest-group', metricId: groups[0].id, status: 'empty', time: null, staleAfterMs: null, rows: [] };
  fetchMock.mockResolvedValueOnce(Response.json({ code: 0, data }));
  port1.receive({ id: 'group-bad', operation: 'latest-group', metricId: metrics[0].id });
  port1.receive({ id: 'group-good', operation: 'latest-group', metricId: groups[0].id });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(port1.postMessage).toHaveBeenCalledWith({ id: 'group-good', ok: true, result: { code: 0, data } }));
});
