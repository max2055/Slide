import "./audit-center.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jsonResponse } from "../../../testing/test-harness.ts";

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("../../../api/index.js", async orig => ({
  ...await orig<typeof import("../../../api/index.js")>(),
  authFetch, apiClient: { get: async () => ({ items: [], total: 0 }), getSessionContext: () => 1, getToken: () => null },
}));
import "./network-device-detail.js";
import "./instance-detail.js";
import "./server-detail.js";
import "../components/resource-event-context.js";
import type { HertzbeatKpiSummary } from "../components/hertzbeat-kpi-summary.js";

const settle = async (el: any) => { await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };
const monitor = {
  source: "hertzbeat", profileVersion: 1, viewerOrigin: "https://hertzbeat.example", catalogRevision: "a".repeat(64),
  metrics: [{ id: "activity.total", label: "活动总量", unit: "个", valueType: "number", dimension: null, history: true }],
  groups: [{ id: "activity", label: "活动信息", columns: [{ id: "total", label: "活动总量", unit: "个", type: "number" }] }],
};
function mockDetails(bound = true) {
  authFetch.mockImplementation(async (u: string) => {
    if (u.endsWith("/hertzbeat/metrics")) return bound ? jsonResponse(monitor) : jsonResponse({}, 404);
    if (u === "/api/database/instances/4") return jsonResponse({ id: 4, name: "Database", db_type: "postgresql", lifecycle_state: "active" });
    if (u === "/api/servers/4") return jsonResponse({ id: 4, label: "Server", host: "192.0.2.4", port: 22, os_type: "Linux" });
    if (u === "/api/network-devices/4") return jsonResponse({ id: 4, name: "Switch", host: "192.0.2.8" });
    return jsonResponse({ item: null, items: [], instances: [], relations: [], backups: [] });
  });
}

beforeEach(() => { history.replaceState({}, "", "/network-device-detail?networkDeviceId=4"); localStorage.setItem("permissions", '["network_devices:view"]'); authFetch.mockReset(); });
afterEach(() => document.body.replaceChildren());

it("retains network identity across module errors, preserves interface filters on refresh, and scopes events/audits safely", async () => {
  authFetch.mockImplementation(async (u: string) => u === "/api/network-devices/4" ? jsonResponse({ id: 4, name: "protected identity", host: "192.0.2.4", vendor: "huawei" })
    : u.endsWith("/relations") ? jsonResponse({ error: "关系读取失败" }, 503) : u.endsWith("/config-backups") ? jsonResponse({ backups: [] })
    : u.endsWith("/backup-schedule") ? jsonResponse({ enabled: false, dailyTime: "01:00" }) : jsonResponse({ items: [] }));
  const d1 = document.createElement("network-device-detail") as any; d1.deviceId = 4; document.body.append(d1); await settle(d1);
  expect([d1.textContent.includes("protected identity"), d1.querySelectorAll('[role="tab"]').length]).toEqual([true, 4]);
  expect(([...d1.querySelectorAll("button")].find((b: any) => b.textContent.includes("立即备份")) as HTMLButtonElement).disabled).toBe(true);
  d1.activeTab = "relations"; await settle(d1);
  expect([d1.querySelector('[role="alert"]').textContent.includes("关系读取失败"), d1.textContent.includes("protected identity")]).toEqual([true, true]);
  window.dispatchEvent(new Event("slide-permissions-loaded")); await settle(d1);
  expect([d1.textContent.includes("protected identity"), d1.querySelector('[role="tablist"]')]).toEqual([false, null]);
  d1.remove();

  // Interface filter & dialog preserved across refresh
  authFetch.mockImplementation(async (u: string) => u === "/api/network-devices/4" ? jsonResponse({ id: 4, name: "core-sw", host: "192.0.2.4", vendor: "huawei" })
    : u.endsWith("/interfaces") ? jsonResponse({ interfaces: [{ ifIndex: 1, ifName: "GE0/0/1", ifAlias: "uplink", adminStatus: "up", operStatus: "up", speedBps: 1000000000, lastSeenAt: "2026-11-26T00:00:00Z" }] })
    : u.endsWith("/relations") ? jsonResponse({ relations: [] }) : u.endsWith("/config-backups") ? jsonResponse({ backups: [] })
    : u.endsWith("/backup-schedule") ? jsonResponse({ enabled: false, dailyTime: "01:00", timeZone: "Asia/Shanghai", lastRun: null }) : jsonResponse({ item: null }));
  const d2 = document.createElement("network-device-detail") as any; d2.deviceId = 4; document.body.append(d2); await settle(d2);
  Object.assign(d2, { activeTab: "interfaces", interfaceSearch: "uplink", interfaceStatus: "up", showCollectionDialog: true }); await settle(d2);
  (d2.querySelector(".rd-header .btn-refresh") as HTMLButtonElement).click(); await settle(d2);
  expect([d2.interfaceSearch, d2.interfaceStatus, d2.showCollectionDialog, d2.device?.name]).toEqual(["uplink", "up", true, "core-sw"]);
  d2.remove();

  // Invalid event scope rejected; valid HertzBeat event scope clears on session expiry; scoped audit locks to system view
  authFetch.mockReset();
  history.replaceState({}, "", "/events?resource=server:9&from=invalid&to=invalid");
  const evBad = document.createElement("resource-event-context") as any; document.body.append(evBad); await settle(evBad);
  expect(authFetch).not.toHaveBeenCalled(); expect(evBad.shadowRoot.querySelector('[role="alert"]').textContent).toContain("无效");
  evBad.remove();

  const from = "2026-10-31T00:00:00.000Z", to = "2026-10-31T01:00:00.000Z";
  const query = new URLSearchParams({ resource: "server:9", from, to });
  history.replaceState({}, "", "/events?" + query);
  authFetch.mockImplementation(async (p: string) => p.startsWith("/api/monitoring/hertzbeat/events?")
    ? jsonResponse({ enabled: true, upstreamStatus: "fresh", total: 1, nextOffset: null, items: [{ id: 7, kind: "alert", title: "窗口中的监控告警", status: "firing", startedAt: Date.parse(to) - 5_000, endedAt: null, resource: { type: "server", id: 9 } }] })
    : jsonResponse({}, 404));
  const evOk = document.body.appendChild(document.createElement("resource-event-context"));
  await vi.waitFor(() => expect(evOk.shadowRoot?.querySelectorAll("details")).toHaveLength(1));
  const rows = [...evOk.shadowRoot!.querySelectorAll("details")];
  expect(rows.map(r => r.querySelector("summary")?.getAttribute("data-event-key"))).toEqual(["hertzbeat:alert:7"]);
  expect([rows[0].querySelector("a")?.href.includes("hertzbeat=alert%3A7"), rows[0].querySelector("template-event-evidence"), evOk.shadowRoot?.textContent?.includes("共 1 项")]).toEqual([true, null, true]);
  expect([...evOk.shadowRoot!.querySelectorAll("a")].find(a => a.textContent === "返回资源详情")?.getAttribute("href")).toBe("/?tab=server-detail&id=9");
  expect(authFetch.mock.calls.every(([p]) => String(p).startsWith("/api/monitoring/hertzbeat/events?"))).toBe(true);
  for (const [p] of authFetch.mock.calls.filter(([p]) => p.includes("?"))) {
    const params = new URL(p, location.origin).searchParams;
    for (const [k, v] of query) expect(params.get(k)).toBe(v);
  }
  window.dispatchEvent(new Event("slide-session-expired"));
  await vi.waitFor(() => expect(evOk.shadowRoot?.querySelectorAll("details")).toHaveLength(0));
  evOk.remove();

  history.replaceState({}, "", `/audit-center?resource=server:25&from=${from}&to=${to}&view=agent`);
  const audit = document.createElement("audit-center-page") as any; document.body.append(audit); await settle(audit);
  expect([audit.shadowRoot.querySelector("system-audit-page") !== null, audit.shadowRoot.querySelector("agent-tool-audit-page")]).toEqual([true, null]);
  expect(([...audit.shadowRoot.querySelectorAll("button")].find((b: any) => b.textContent.includes("Agent")) as HTMLButtonElement).disabled).toBe(true);
});

it.each(["instance-detail", "server-detail", "network-device-detail"])("collapses metrics into a single leading tab on bound %s and normalizes legacy detailTab", async tag => {
  history.replaceState(null, "", `/${tag}?id=4&detailTab=live`);
  mockDetails();
  const el = document.body.appendChild(document.createElement(tag === "instance-detail" ? "instance-detail-page" : tag));
  const root = () => el.shadowRoot ?? el;
  const selected = () => root().querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();
  await vi.waitFor(() => expect(selected()).toBe("监控数据"));
  const labels = [...root().querySelectorAll('[role="tab"]')].map(b => b.textContent?.trim());
  expect(labels[0]).toBe("监控数据");
  for (const legacy of ["实时数据", "历史趋势", "指标与趋势"]) expect(labels).not.toContain(legacy);
  const summary = root().querySelector<HertzbeatKpiSummary>("hertzbeat-kpi-summary")!;
  expect([summary.active, summary.shadowRoot?.querySelector("iframe")]).toEqual([true, null]);
  root().querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!.click();
  await vi.waitFor(() => expect(summary.active).toBe(false));
  history.back();
  await vi.waitFor(() => expect(summary.active).toBe(true));
  expect(selected()).toBe("监控数据");
});

it("ignores legacy native metric deep links and falls back safely on retired sqlaudit detailTab params", async () => {
  history.replaceState(null, "", "/instance-detail?id=4&metricResource=instance%3A4&metric=old.metric&detailTab=history");
  mockDetails();
  const linked = document.body.appendChild(document.createElement("instance-detail-page"));
  const summary = await vi.waitFor(() => {
    const c = linked.shadowRoot?.querySelector<HertzbeatKpiSummary>("hertzbeat-kpi-summary");
    expect(c?.active).toBe(true);
    expect(c?.shadowRoot?.querySelector("hertzbeat-metric-groups")?.shadowRoot?.querySelector('[data-group-id="activity"]')).not.toBeNull();
    return c!;
  });
  expect(summary.shadowRoot!.querySelector("iframe, resource-metric-browser")).toBeNull();
  linked.remove();

  history.replaceState(null, "", "/instance-detail?id=4"); mockDetails(false);
  const unbound = document.body.appendChild(document.createElement("instance-detail-page"));
  await vi.waitFor(() => expect(unbound.shadowRoot?.querySelector("hertzbeat-kpi-summary")?.shadowRoot?.querySelector("app-empty-state")?.getAttribute("title")).toBe("未关联监控"));
  expect([unbound.shadowRoot?.querySelector("hertzbeat-kpi-summary")?.shadowRoot?.querySelector("resource-metric-browser"), unbound.shadowRoot?.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()]).toEqual([null, "监控数据"]);
  unbound.remove();

  mockDetails();
  for (const params of ["detailTab=diagnosis&detailSection=sqlaudit", "detailTab=performance&detailSection=sqlaudit", "detailTab=sqlaudit"]) {
    history.replaceState(null, "", `/instance-detail?id=4&${params}`);
    const v = document.body.appendChild(document.createElement("instance-detail-page"));
    await vi.waitFor(() => expect(v.shadowRoot?.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe("监控数据"));
    expect([location.pathname, v.shadowRoot?.querySelector("sql-audit-tab")]).toEqual(["/instance-detail", null]);
    v.remove();
  }
});
