import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock("../../../api/index.js", async orig => ({ ...await orig<typeof import("../../../api/index.js")>(), authFetch }));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));

import { NetworkDeviceDetail } from "./network-device-detail.js";

const device = {
  id: 4, name: "edge-4", label: "Edge 4", host: "10.0.0.4", site: "dc-a", vendor: "huawei", model: "CE",
  os_version: "V300R", serial_number: "SN-4", snmp_port: 161, ssh_port: 22, status: "online",
  last_check_at: "2026-08-26T00:00:00.000Z", collection_enabled: true,
  created_at: "2026-08-25T00:00:00.000Z", updated_at: "2026-08-26T00:00:00.000Z",
  hasSnmpCredential: true, hasSshCredential: false,
};
const res = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => body });
const tabBtn = (el: Element, label: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === label);
const expectMetricsInactive = (el: HTMLElement) => {
  const s = el.querySelector("hertzbeat-kpi-summary");
  expect([s?.hasAttribute("active"), s?.shadowRoot?.querySelector("iframe, resource-metric-browser")]).toEqual([false, null]);
};
const settle = async (el: { updateComplete: Promise<unknown> }) => {
  await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete;
};
async function mount(): Promise<any> {
  const el = new NetworkDeviceDetail() as any;
  el.deviceId = 4; document.body.append(el); await settle(el);
  return el;
}

describe("network-device-detail", () => {
  beforeEach(() => {
    localStorage.setItem("permissions", '["*"]');
    authFetch.mockReset(); showToast.mockReset();
    authFetch.mockImplementation(async (url: string) => {
      if (url === "/api/network-devices/4") return res(device);
      if (url.endsWith("/hertzbeat/metrics")) return res(null, false, 404);
      if (url.endsWith("/metrics")) return res({ deviceId: 4, metrics: [
        { metricId: "device_cpu_percent", value: 12, quality: "good", source: "snmpv3", observedAt: "2026-08-26T00:00:00.000Z" },
      ] });
      if (url.endsWith("/interfaces")) return res({ interfaces: [{ id: 1, deviceId: 4, ifIndex: 1, ifName: "GigabitEthernet0/0/1", ifAlias: "uplink", speedBps: 1000000000, adminStatus: "up", operStatus: "up", lastSeenAt: "2026-08-26T00:00:00.000Z" }] });
      if (url.endsWith("/capabilities")) return res({ capabilities: [{ key: "metrics", state: "verified", evidence: null, reason: null, checkedAt: null, validUntil: null }] });
      if (url.endsWith("/backup-schedule")) return res({ enabled: true, dailyTime: "00:00", timeZone: "Asia/Shanghai", lastRun: null });
      if (url.endsWith("/relations")) return res({ relations: [] });
      if (url.endsWith("/config-backups")) return res({ backups: [{ id: 8, deviceId: 4, versionNo: 1, contentSha256: "a".repeat(64), sourceProtocol: "ssh", collectedAt: "2026-08-26T00:00:00.000Z", sizeBytes: 20, redactionStatus: "redacted" }] });
      if (url.endsWith("/config-backups/8")) return res({ id: 8, deviceId: 4, versionNo: 1, contentSha256: "a".repeat(64), sourceProtocol: "ssh", collectedAt: "2026-08-26T00:00:00.000Z", sizeBytes: 20, redactionStatus: "redacted", preview: "username <redacted>" });
      throw new Error(`unexpected request: ${url}`);
    });
  });
  afterEach(() => { document.body.replaceChildren(); history.replaceState({}, "", "/"); });

  it("keeps overview HertzBeat-only, handles legacy metric URLs, renders monitoring summary, and lazy-loads interface/backup tabs", async () => {
    const el = await mount();
    expect(el.textContent).toContain("Edge 4");
    const summary = el.querySelector("hertzbeat-kpi-summary");
    await vi.waitFor(() => expect(summary?.shadowRoot?.querySelector("app-empty-state")?.getAttribute("title")).toBe("未关联监控"));
    expect(summary?.shadowRoot?.querySelector("resource-metric-browser")).toBeNull();
    expect(authFetch.mock.calls.some(([u]) => String(u) === "/api/resources/network-device/4/hertzbeat/metrics")).toBe(true);
    expect(authFetch.mock.calls.some(([u]) => String(u) === "/api/network-devices/4/metrics" || String(u).endsWith("/interfaces"))).toBe(false);
    expect(el.textContent).not.toContain("兼容采集");

    tabBtn(el, "关联资源")?.click(); await settle(el); expectMetricsInactive(el);
    tabBtn(el, "接口")?.click(); await settle(el); expectMetricsInactive(el);
    expect(el.textContent).toContain("GigabitEthernet0/0/1");
    expect(authFetch.mock.calls.some(([u]) => String(u).endsWith("/interfaces"))).toBe(true);
    expect(authFetch.mock.calls.some(([u]) => String(u) === "/api/network-devices/4/metrics" || String(u) === "/api/metrics/latest")).toBe(false);

    tabBtn(el, "配置备份")?.click(); await settle(el);
    expect(el.textContent).toMatch(/加密配置备份.*已脱敏|已脱敏.*加密配置备份/s);
    const viewBtn = [...el.querySelectorAll("button")].find((b: HTMLButtonElement) => b.textContent?.includes("查看摘要")) as HTMLButtonElement | undefined;
    viewBtn?.click(); await settle(el);
    expect(authFetch.mock.calls.some(([u]) => String(u).includes("raw=true"))).toBe(false);
    expect(el.textContent).toContain("username <redacted>");
    el.remove();

    // Legacy metric URL does not mount legacy reader
    authFetch.mockClear();
    history.replaceState({}, "", "/network-device-detail?networkDeviceId=4&metricResource=network_device:4&metric=network.interface.oper_up");
    const el2 = await mount();
    await vi.waitFor(() => expect(el2.querySelector("hertzbeat-kpi-summary")?.shadowRoot?.querySelector("app-empty-state")?.getAttribute("title")).toBe("未关联监控"));
    expect(authFetch.mock.calls.some(([u]) => String(u).startsWith("/api/metrics/"))).toBe(false);
    el2.remove();

    // HertzBeat monitoring summary & discovered interfaces without /api/metrics/latest
    const orig = authFetch.getMockImplementation()!;
    const row = (ifIndex: number, ifName: string) => ({ id: ifIndex, ifIndex, ifName, deviceId: 4, ifAlias: null, speedBps: null, adminStatus: "up", operStatus: "up", lastSeenAt: "2026-08-26T00:00:00.000Z" });
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/monitoring-summary")) return res({ items: [{ id: 4, source: "hertzbeat", task: "up", sample: "stale", sampleAt: Date.now() - 60_000, alert: "unknown" }] });
      if (url.endsWith("/interfaces")) return res({ interfaces: [row(1, "record-old"), row(2, "record-new")] });
      return orig(url, init);
    });
    authFetch.mockClear();
    const el3 = await mount();
    expect(el3.querySelector(".rd-title-row app-badge")?.textContent).toContain("待检查");
    expect(el3.querySelector(".rd-meta")?.textContent).toContain("最近有效样本");
    expect(el3.querySelector(".rd-actions")?.textContent).not.toContain("Slide 采集配置");
    expect(authFetch.mock.calls.some(([u]) => String(u).endsWith("/overview"))).toBe(false);
    tabBtn(el3, "接口")!.click(); await settle(el3);
    for (const name of ["record-old", "record-new"]) {
      expect([...el3.querySelectorAll("tbody tr")].find(r => r.querySelector("strong")?.textContent === name)?.textContent).toContain("已启用 / 链路正常");
    }
    expect(authFetch.mock.calls.some(([u]) => String(u) === "/api/metrics/latest")).toBe(false);
  });

  it("saves backup schedule, handles 403 error, missing SSH credential, and audit-failed backup without repeating capture", async () => {
    const orig = authFetch.getMockImplementation()!;
    let schedule = { enabled: true, dailyTime: "00:00", timeZone: "Asia/Shanghai", lastRun: null };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/backup-schedule")) {
        if (init?.method === "PUT") schedule = { ...schedule, ...JSON.parse(String(init.body)) };
        return res(schedule);
      }
      return orig(url, init);
    });
    const el = await mount();
    tabBtn(el, "配置备份")!.click(); await settle(el);
    const time = el.querySelector('input[type="time"]') as HTMLInputElement;
    expect(time.value).toBe("00:00");
    time.value = "03:45"; time.dispatchEvent(new Event("input", { bubbles: true })); await settle(el);
    const enabled = el.querySelector('input[type="checkbox"]') as HTMLInputElement;
    enabled.checked = false; enabled.dispatchEvent(new Event("change", { bubbles: true })); await settle(el);
    el.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await settle(el);
    expect(schedule).toMatchObject({ enabled: false, dailyTime: "03:45" });
    expect(showToast).toHaveBeenCalledWith("定时备份设置已保存", "success");
    await el.loadContext(); await settle(el);
    expect([el.querySelector('input[type="time"]').value, el.querySelector('input[type="checkbox"]').checked]).toEqual(["03:45", false]);

    // 403 schedule save preserves draft
    showToast.mockReset();
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => init?.method === "PUT" ? res({ error: "权限不足" }, false, 403) : orig(url, init));
    el.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await settle(el);
    expect(el.querySelector('[role="alert"]').textContent).toContain("权限不足");
    expect(showToast).not.toHaveBeenCalledWith("定时备份设置已保存", "success");
    expect(el.querySelector('button[type="submit"]').disabled).toBe(false);
    el.remove();

    // Missing SSH credential disables backup & reveals SSH setup link
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices/4") return res({ ...device, hasSshCredential: true });
      if (url.endsWith("/config-backups") && init?.method === "POST") return res({ error: "SSH_CREDENTIAL_REQUIRED" }, false, 400);
      if (url.endsWith("/config-backups")) return res({ backups: [] });
      return orig(url, init);
    });
    const el2 = await mount();
    const b2 = tabBtn(el2, "立即备份")!; b2.click(); await settle(el2);
    expect(showToast).toHaveBeenCalledWith("请先编辑网络设备并配置 SSH 用户名和密码或私钥", "error");
    expect(b2.disabled).toBe(true);
    tabBtn(el2, "配置备份")?.click(); await settle(el2);
    expect(el2.textContent).toContain("配置 SSH 连接");
    el2.remove();

    // Audit failure rereads saved backups without retrying capture
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices/4") return res({ ...device, hasSshCredential: true });
      if (url.endsWith("/config-backups") && init?.method === "POST") return res({ error: "CONFIG_BACKUP_SAVED_AUDIT_FAILED", backupSaved: true, retryable: false }, false, 409);
      return orig(url, init);
    });
    const el3 = await mount();
    authFetch.mockClear();
    tabBtn(el3, "立即备份")?.click(); await settle(el3);
    expect(authFetch.mock.calls).toEqual([["/api/network-devices/4/config-backups", { method: "POST" }], ["/api/network-devices/4/config-backups", undefined]]);
    expect(showToast).toHaveBeenCalledWith("备份已保存，审计记录写入失败。请先核对备份记录。", "error");
  });

  it.each([
    ["CONFIG_BACKUP_RESULT_UNCONFIRMED", "备份结果未确认。备份可能已保存，请先核对备份记录或审计日志。"],
    ["CONFIG_BACKUP_INTERRUPTED", "失败 · 备份执行中断，请检查后手动重试"],
    ["SSH_COMMAND_FAILED", "失败 · SSH 备份命令执行失败"],
  ])("shows the latest automatic backup outcome for %s", async (errorCode, expected) => {
    const orig = authFetch.getMockImplementation()!;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => url.endsWith("/backup-schedule")
      ? res({ enabled: true, dailyTime: "00:00", timeZone: "Asia/Shanghai", lastRun: { date: "2026-08-26", status: "failed", errorCode } }) : orig(url, init));
    const el = await mount();
    tabBtn(el, "配置备份")!.click(); await settle(el);
    expect([...el.querySelectorAll("p.meta")].find(p => p.textContent?.startsWith("最近自动备份："))?.textContent)
      .toBe(`最近自动备份：2026-08-26 北京时间（UTC+8） · ${expected}`);
  });
});
