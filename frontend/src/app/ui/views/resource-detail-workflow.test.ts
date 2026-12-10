import "./audit-center.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("../../../api/index.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../api/index.js")>(),
  authFetch,
  apiClient: {
    get: async () => ({ items: [], total: 0 }),
    getSessionContext: () => 1,
    getToken: () => null,
  },
}));
import "./network-device-detail.js";
import "./instance-detail.js";
import "./server-detail.js";
import "../components/resource-collection-section.js";
import "../components/resource-event-context.js";
import type { HertzbeatViewer } from "../components/hertzbeat-viewer.js";
const response = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});
async function settle(el: any) {
  await el.updateComplete;
  await new Promise((r) => setTimeout(r, 0));
  await el.updateComplete;
}
beforeEach(() => {
  history.replaceState({}, "", "/network-device-detail?networkDeviceId=4");
  localStorage.setItem("permissions", '["network_devices:view"]');
  authFetch.mockReset();
});
afterEach(() => document.body.replaceChildren());
it("retains the full network identity when a professional module fails and keeps backup writes disabled for a viewer", async () => {
  authFetch.mockImplementation(async (url: string) =>
    url === "/api/network-devices/4"
      ? response({ id: 4, name: "protected identity", host: "192.0.2.4", vendor: "huawei" })
      : url.endsWith("/relations")
        ? response({ error: "关系读取失败" }, 503)
        : url.endsWith("/config-backups")
          ? response({ backups: [] })
          : url.endsWith("/backup-schedule")
            ? response({ enabled: false, dailyTime: "01:00" })
            : response({ items: [] }),
  );
  const el = document.createElement("network-device-detail") as any;
  el.deviceId = 4;
  document.body.append(el);
  await settle(el);
  expect(el.textContent).toContain("protected identity");
  expect(el.querySelectorAll('[role="tab"]')).toHaveLength(4);
  const backup = [...el.querySelectorAll("button")].find((b: any) =>
    b.textContent.includes("立即备份"),
  ) as HTMLButtonElement;
  expect(backup.disabled).toBe(true);
  el.activeTab = "relations";
  await settle(el);
  expect(el.querySelector('[role="alert"]').textContent).toContain("关系读取失败");
  expect(el.textContent).toContain("protected identity");
  window.dispatchEvent(new Event("slide-permissions-loaded"));
  await settle(el);
  expect(el.textContent).not.toContain("protected identity");
  expect(el.querySelector('[role="tablist"]')).toBeNull();
});
it("preserves interface filters and open monitoring config dialog when refreshing a network device", async () => {
  authFetch.mockImplementation(async (url: string) =>
    url === "/api/network-devices/4"
      ? response({ id: 4, name: "core-sw", host: "192.0.2.4", vendor: "huawei" })
      : url.endsWith("/interfaces")
        ? response({ interfaces: [{ ifIndex: 1, ifName: "GE0/0/1", ifAlias: "uplink", adminStatus: "up", operStatus: "up", speedBps: 1000000000, lastSeenAt: "2026-11-26T00:00:00Z" }] })
        : url.endsWith("/relations")
          ? response({ relations: [] })
          : url.endsWith("/config-backups")
            ? response({ backups: [] })
            : url.endsWith("/backup-schedule")
              ? response({ enabled: false, dailyTime: "01:00", timeZone: "Asia/Shanghai", lastRun: null })
              : response({ item: null }),
  );
  const el = document.createElement("network-device-detail") as any;
  el.deviceId = 4;
  document.body.append(el);
  await settle(el);
  el.activeTab = "interfaces";
  el.interfaceSearch = "uplink";
  el.interfaceStatus = "up";
  el.showCollectionDialog = true;
  await settle(el);

  const refreshBtn = el.querySelector(".rd-header .btn-refresh") as HTMLButtonElement;
  refreshBtn.click();
  await settle(el);

  expect(el.interfaceSearch).toBe("uplink");
  expect(el.interfaceStatus).toBe("up");
  expect(el.showCollectionDialog).toBe(true);
  expect(el.device?.name).toBe("core-sw");
});
it("opens the existing configuration source inside the same resource instead of navigating to the list", async () => {
  authFetch.mockResolvedValue(response({}, 503));
  const el = document.createElement("resource-collection-section") as any;
  el.resourceType = "server";
  el.resourceId = 11;
  document.body.append(el);
  await settle(el);
  const navigate = vi.fn();
  window.addEventListener("slide-navigate", navigate);
  el.openEditor();
  await settle(el);
  const editor = el.shadowRoot.querySelector("metric-configuration");
  expect(editor.resourceId).toBe(11);
  expect(editor.resourceType).toBe("server");
  expect(navigate).not.toHaveBeenCalled();
  window.removeEventListener("slide-navigate", navigate);
});
it("rejects invalid resource event scope without falling back to global or stale events", async () => {
  history.replaceState({}, "", "/events?resource=server:9&from=invalid&to=invalid");
  const el = document.createElement("resource-event-context") as any;
  document.body.append(el);
  await settle(el);
  expect(authFetch).not.toHaveBeenCalled();
  expect(el.shadowRoot.querySelector('[role="alert"]').textContent).toContain("无效");
});

it('mixes scoped monitor alerts and historical events without sharing snapshot evidence by numeric ID', async () => {
  const from = '2026-10-31T00:00:00.000Z';
  const to = '2026-10-31T01:00:00.000Z';
  const query = new URLSearchParams({ resource: 'server:9', from, to });
  history.replaceState({}, '', '/events?' + query);
  authFetch.mockImplementation(async (path: string) => {
    if (path === '/api/metrics/query') return response({ history_context: { events: [{ event_id: 7 }], events_readable: true } });
    if (path.startsWith('/api/monitoring/hertzbeat/events?')) {
      return response({ enabled: true, upstreamStatus: 'fresh', total: 1, nextOffset: null, items: [{
        id: 7, kind: 'alert', title: '窗口中的监控告警', status: 'firing',
        startedAt: Date.parse(to) - 5_000, endedAt: null, resource: { type: 'server', id: 9 },
      }] });
    }
    if (path.startsWith('/api/alerts/events?')) {
      return response({ total: 1, items: [{ id: 7, title: '旧事件', status: 'open', created_at: from }] });
    }
    return response({}, 404);
  });
  const element = document.body.appendChild(document.createElement('resource-event-context'));
  await vi.waitFor(() => expect(element.shadowRoot?.querySelectorAll('details')).toHaveLength(2));
  const rows = [...element.shadowRoot!.querySelectorAll('details')];
  expect(rows.map(row => row.querySelector('summary')?.getAttribute('data-event-key'))).toEqual(['hertzbeat:alert:7', 'slide:group:7']);
  expect(rows[0].querySelector('a')?.href).toContain('hertzbeat=alert%3A7');
  expect(rows[1].querySelector('a')?.href).toContain('eventId=7');
  expect(rows[0].querySelector('template-event-evidence')).toBeNull();
  expect(rows[1].querySelector('template-event-evidence')).not.toBeNull();
  expect(element.shadowRoot?.textContent).toContain('共 2 项');
  expect([...element.shadowRoot!.querySelectorAll('a')].find(link => link.textContent === '返回资源详情')?.getAttribute('href'))
    .toBe('/?tab=server-detail&id=9');
  for (const [path] of authFetch.mock.calls.filter(([path]) => path.includes('?'))) {
    const params = new URL(path, location.origin).searchParams;
    for (const [key, value] of query) expect(params.get(key)).toBe(value);
  }
  window.dispatchEvent(new Event('slide-session-expired'));
  await vi.waitFor(() => expect(element.shadowRoot?.querySelectorAll('details')).toHaveLength(0));
});

it('keeps scoped audits on the filtered system view instead of widening into agent audits',async()=>{
 history.replaceState({},'','/audit-center?resource=server:25&from=2026-10-31T00:00:00.000Z&to=2026-10-31T01:00:00.000Z&view=agent');
 const el=document.createElement('audit-center-page') as any;document.body.append(el);await settle(el);
 expect(el.shadowRoot.querySelector('system-audit-page')).not.toBeNull();expect(el.shadowRoot.querySelector('agent-tool-audit-page')).toBeNull();
 expect([...el.shadowRoot.querySelectorAll('button')].find((b:any)=>b.textContent.includes('Agent')).disabled).toBe(true);
});

const monitor = {
  source: 'hertzbeat', profileVersion: 1, viewerOrigin: 'https://hertzbeat.example',
  metrics: [{ id: 'activity.total', label: '活动总量', unit: '个', valueType: 'number', dimension: null, history: true }],
};

function mockDetails(bound = true) {
  authFetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/hertzbeat/metrics')) return bound ? response(monitor) : response({}, 404);
    if (url === '/api/database/instances/4') return response({ id: 4, name: 'Database', db_type: 'postgresql', lifecycle_state: 'active' });
    if (url === '/api/servers/4') return response({ id: 4, label: 'Server', host: '192.0.2.4', port: 22, os_type: 'Linux' });
    if (url === '/api/network-devices/4') return response({ id: 4, name: 'Switch', host: '192.0.2.8' });
    return response({ item: null, items: [], instances: [], relations: [], backups: [] });
  });
}

it.each(['instance-detail', 'server-detail', 'network-device-detail'])('makes live and history primary tabs on bound %s', async tag => {
  history.replaceState(null, '', `/${tag}?id=4&detailTab=metrics`);
  mockDetails();
  const el = document.body.appendChild(document.createElement(tag === 'instance-detail' ? 'instance-detail-page' : tag));
  const root = () => el.shadowRoot ?? el;
  const selectedTab = () => root().querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();
  await vi.waitFor(() => expect(selectedTab()).toBe('实时数据'));
  expect([...root().querySelectorAll('[role="tab"]')].slice(0, 2).map(button => button.textContent?.trim())).toEqual(['实时数据', '历史趋势']);
  expect(root().querySelector('[role="tablist"]')?.textContent).not.toContain('指标与趋势');
  const viewer = root().querySelector<HertzbeatViewer>('hertzbeat-viewer')!;
  expect(viewer.mode).toBe('live');
  const frame = viewer.shadowRoot!.querySelector('iframe');
  expect(frame).not.toBeNull();

  const range = { metricId: monitor.metrics[0].id, range: '6h', dimension: 'fixture-row' };
  viewer.dispatchEvent(new CustomEvent('hertzbeat-open-history', { detail: range }));
  await vi.waitFor(() => expect(selectedTab()).toBe('历史趋势'));
  expect(viewer.mode).toBe('history');
  expect(viewer.shadowRoot!.querySelector('iframe')).toBe(frame);
  expect(new URLSearchParams(location.search).get('detailTab')).toBe('history');
  expect(history.state.hertzbeatViewerSelection.history).toEqual(range);

  history.back();
  await vi.waitFor(() => expect(selectedTab()).toBe('实时数据'));
  expect(viewer.mode).toBe('live');
  history.forward();
  await vi.waitFor(() => expect(selectedTab()).toBe('历史趋势'));
  expect(viewer.mode).toBe('history');
  expect(history.state.hertzbeatViewerSelection.history).toEqual(range);
});

it('retains native metric deep links and unbound details', async () => {
  history.replaceState(null, '', '/instance-detail?id=4&metricResource=instance%3A4&metric=old.metric&detailTab=metrics');
  mockDetails();
  const linked = document.body.appendChild(document.createElement('instance-detail-page'));
  const viewer = await vi.waitFor(() => {
    const component = linked.shadowRoot?.querySelector<HertzbeatViewer>('hertzbeat-viewer');
    expect(component?.shadowRoot?.querySelector('resource-metric-browser')).not.toBeNull();
    expect(component?.mode).toBe('native');
    return component!;
  });
  expect(viewer.shadowRoot!.querySelector('iframe')).toBeNull();
  const liveTab = await vi.waitFor(() => {
    const tab = [...linked.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent?.trim() === '实时数据');
    expect(tab).toBeDefined();
    return tab!;
  });
  liveTab.click();
  await vi.waitFor(() => expect(viewer.shadowRoot!.querySelector('iframe')).not.toBeNull());
  linked.remove();

  history.replaceState(null, '', '/instance-detail?id=4');
  mockDetails(false);
  const unbound = document.body.appendChild(document.createElement('instance-detail-page'));
  await vi.waitFor(() => expect(unbound.shadowRoot?.querySelector('hertzbeat-viewer')?.shadowRoot?.querySelector('resource-metric-browser')).toBeTruthy());
  expect(unbound.shadowRoot?.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe('指标与趋势');
});

it.each(['detailTab=diagnosis&detailSection=sqlaudit', 'detailTab=performance&detailSection=sqlaudit', 'detailTab=sqlaudit'])(
  'opens SQL console audit from the legacy %s route',
  async params => {
    history.replaceState(null, '', `/instance-detail?id=4&${params}`);
    mockDetails();
    const view = document.body.appendChild(document.createElement('instance-detail-page'));
    await vi.waitFor(() => expect(location.pathname).toBe('/sql-console'));
    const destination = new URL(location.href);
    expect(destination.searchParams.get('instanceId')).toBe('4');
    expect(destination.searchParams.get('view')).toBe('audit');
    expect(destination.searchParams.get('returnTo')).toBe('/instance-detail?id=4&detailTab=performance&detailSection=topsql');
    expect(view.shadowRoot?.querySelector('sql-audit-tab')).toBeNull();
  },
);
