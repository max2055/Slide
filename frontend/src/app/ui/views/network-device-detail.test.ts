import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock("../../../api/index.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../api/index.js")>(), authFetch,
}));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));

import { NetworkDeviceDetail } from "./network-device-detail.js";

const device = { id: 4, name: "edge-4", label: "Edge 4", host: "10.0.0.4", site: "dc-a", vendor: "huawei", model: "CE", os_version: "V300R", serial_number: "SN-4", snmp_port: 161, ssh_port: 22, status: "online", last_check_at: "2026-08-26T00:00:00.000Z", collection_enabled: true, created_at: "2026-08-25T00:00:00.000Z", updated_at: "2026-08-26T00:00:00.000Z", hasSnmpCredential: true, hasSshCredential: false };
const response = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => body });

async function settle(element: HTMLElement & { updateComplete: Promise<unknown> }) {
  await element.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await element.updateComplete;
}

function expectMetricsInactive(element: HTMLElement) {
  const viewer = element.querySelector('hertzbeat-viewer');
  expect(viewer?.getAttribute('mode')).toBe('inactive');
  expect(viewer?.shadowRoot?.querySelector('iframe, resource-metric-browser')).toBeNull();
}

describe("network-device-detail", () => {
  it('keeps overview separate from metric queries', async () => {
    const element = document.createElement('network-device-detail') as any;
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);

    expect(element.querySelector('hertzbeat-viewer')?.shadowRoot?.querySelector('resource-metric-browser')).not.toBeNull();
    expect(authFetch.mock.calls.some(([url]) => String(url) === '/api/resources/network-device/4/hertzbeat/metrics')).toBe(true);
    expect(authFetch.mock.calls.some(([url]) => String(url) === '/api/network-devices/4/metrics')).toBe(false);
    expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/interfaces'))).toBe(false);
    expect(element.textContent).not.toContain('兼容采集');

    Array.from(element.querySelectorAll('button[role="tab"]') as NodeListOf<HTMLButtonElement>)
      .find((button) => button.textContent?.trim() === '关联资源')?.click();
    await settle(element);
    expectMetricsInactive(element);
  });
  it('shows the same HertzBeat summary as the inventory and keeps Slide collection configuration separate', async () => {
    const original = authFetch.getMockImplementation()!;
    const sampleAt = Date.now() - 60_000;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => url.endsWith('/monitoring-summary')
      ? response({ items: [{ id: 4, source: 'hertzbeat', task: 'up', sample: 'stale', sampleAt, alert: 'unknown' }] })
      : original(url, init));
    const element = new NetworkDeviceDetail();
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);
    expect(element.querySelector('.rd-title-row app-badge')?.textContent).toContain('待检查');
    expect(element.querySelector('.rd-meta')?.textContent).toContain('最近有效样本');
    expect(element.querySelector('.rd-actions')?.textContent).toContain('Slide 采集配置');
    expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/overview'))).toBe(false);
  });

  it('opens an unassociated device from a legacy metric URL without mounting the legacy reader', async () => {
    history.replaceState({}, '', '/network-device-detail?networkDeviceId=4&metricResource=network_device:4&metric=network.interface.oper_up');
    try {
      const element = new NetworkDeviceDetail();
      element.slideMonitoring = false;
      element.deviceId = 4;
      document.body.append(element);
      await settle(element);
      const viewer = element.querySelector('hertzbeat-viewer');
      await vi.waitFor(() => expect(viewer?.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
      expect(viewer?.shadowRoot?.querySelector('resource-metric-browser')).toBeNull();
      expect(authFetch.mock.calls.some(([url]) => String(url).startsWith('/api/metrics/'))).toBe(false);
    } finally {
      history.replaceState({}, '', '/');
    }
  });

  it('saves a changed daily time and disabled switch, then renders the persisted values on reload', async () => {
    const original = authFetch.getMockImplementation()!;
    let schedule = { enabled: true, dailyTime: '00:00', timeZone: 'Asia/Shanghai', lastRun: null };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/backup-schedule')) {
        if (init?.method === 'PUT') schedule = { ...schedule, ...JSON.parse(String(init.body)) };
        return response(schedule);
      }
      return original(url, init);
    });
    const element = document.createElement('network-device-detail') as any;
    element.deviceId = 4; document.body.append(element); await settle(element);
    const tab = () => Array.from(element.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b => b.textContent?.trim() === '配置备份')!;
    tab().click(); await settle(element);
    const time = element.querySelector('input[type="time"]') as HTMLInputElement;
    expect(time.value).toBe('00:00');
    time.value = '03:45'; time.dispatchEvent(new Event('input', { bubbles: true })); await settle(element);
    const enabled = element.querySelector('input[type="checkbox"]') as HTMLInputElement;
    enabled.checked = false; enabled.dispatchEvent(new Event('change', { bubbles: true })); await settle(element);
    element.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await settle(element);
    expect(schedule).toMatchObject({ enabled: false, dailyTime: '03:45' });
    expect(showToast).toHaveBeenCalledWith('定时备份设置已保存', 'success');
    await element.loadContext(); await settle(element);
    expect(element.querySelector('input[type="time"]').value).toBe('03:45');
    expect(element.querySelector('input[type="checkbox"]').checked).toBe(false);
  });

  it.each([
    ['CONFIG_BACKUP_RESULT_UNCONFIRMED', '备份结果未确认。备份可能已保存，请先核对备份记录或审计日志。'],
    ['CONFIG_BACKUP_INTERRUPTED', '失败 · 备份执行中断，请检查后手动重试'],
    ['SSH_COMMAND_FAILED', '失败 · SSH 备份命令执行失败'],
  ])('shows the latest automatic backup outcome for %s', async (errorCode, expected) => {
    const original = authFetch.getMockImplementation()!;
    const date = '2026-08-26';
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => url.endsWith('/backup-schedule')
      ? response({ enabled: true, dailyTime: '00:00', timeZone: 'Asia/Shanghai', lastRun: { date, status: 'failed', errorCode } })
      : original(url, init));
    const element = new NetworkDeviceDetail();
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);

    const backupsTab = Array.from(element.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
      .find(button => button.textContent?.trim() === '配置备份');
    expect(backupsTab).toBeDefined();
    backupsTab!.click();
    await settle(element);

    const summary = Array.from(element.querySelectorAll('p.meta'))
      .find(paragraph => paragraph.textContent?.startsWith('最近自动备份：'));
    expect(summary?.textContent).toBe(`最近自动备份：${date} 北京时间（UTC+8） · ${expected}`);
  });

  it('keeps unsaved schedule edits and shows a Chinese error when saving is forbidden', async () => {
    const original = authFetch.getMockImplementation()!;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => init?.method === 'PUT'
      ? response({ error: '权限不足' }, false, 403) : original(url, init));
    const element = document.createElement('network-device-detail') as any;
    element.deviceId = 4; document.body.append(element); await settle(element);
    element.activeTab = 'backups'; await settle(element);
    element.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await settle(element);
    expect(element.querySelector('[role="alert"]').textContent).toContain('权限不足');
    expect(showToast).not.toHaveBeenCalledWith('定时备份设置已保存', 'success');
    expect(element.querySelector('button[type="submit"]').disabled).toBe(false);
  });
  beforeEach(() => {
    localStorage.setItem('permissions', '["*"]');
    authFetch.mockReset();
    showToast.mockReset();
    authFetch.mockImplementation(async (url: string) => {
      if (url === "/api/network-devices/4") return response(device);
      if (url.endsWith("/hertzbeat/metrics")) return response(null, false, 404);
      if (url.endsWith("/metrics")) return response({ deviceId: 4, metrics: [
        { metricId: "device_cpu_percent", value: 12, quality: "good", source: "snmpv3", observedAt: "2026-08-26T00:00:00.000Z" },
        { metricId: "interface_in_bps", value: 1000000, quality: "good", source: "snmpv3", dimensions: { if_index: "1", direction: "in" }, observedAt: "2026-08-26T00:00:00.000Z" },
        { metricId: "interface_out_bps", value: 2000000, quality: "good", source: "snmpv3", dimensions: { if_index: "1", direction: "out" }, observedAt: "2026-08-26T00:00:00.000Z" },
        { metricId: "interface_error_rate", value: 3, quality: "good", source: "snmpv3", dimensions: { if_index: "1", direction: "in" }, observedAt: "2026-08-26T00:00:00.000Z" },
        { metricId: "interface_error_rate", value: 6, quality: "good", source: "snmpv3", dimensions: { if_index: "1", direction: "out" }, observedAt: "2026-08-26T00:00:00.000Z" },
        { metricId: "interface_drop_rate", value: 4, quality: "good", source: "snmpv3", dimensions: { if_index: "1", direction: "in" }, observedAt: "2026-08-26T00:00:00.000Z" },
        { metricId: "interface_drop_rate", value: 8, quality: "good", source: "snmpv3", dimensions: { if_index: "1", direction: "out" }, observedAt: "2026-08-26T00:00:00.000Z" },
      ] });
      if (url.endsWith("/interfaces")) return response({ interfaces: [{ id: 1, deviceId: 4, ifIndex: 1, ifName: "GigabitEthernet0/0/1", ifAlias: "uplink", speedBps: 1000000000, adminStatus: "up", operStatus: "up", lastSeenAt: "2026-08-26T00:00:00.000Z" }] });
      if (url.endsWith("/capabilities")) return response({ capabilities: [{ key: "metrics", state: "verified", evidence: null, reason: null, checkedAt: null, validUntil: null }] });
      if (url.endsWith("/backup-schedule")) return response({ enabled: true, dailyTime: "00:00", timeZone: "Asia/Shanghai", lastRun: null });
      if (url.endsWith("/relations")) return response({ relations: [] });
      if (url.endsWith("/config-backups")) return response({ backups: [{ id: 8, deviceId: 4, versionNo: 1, contentSha256: "a".repeat(64), sourceProtocol: "ssh", collectedAt: "2026-08-26T00:00:00.000Z", sizeBytes: 20, redactionStatus: "redacted" }] });
      if (url.endsWith("/config-backups/8")) return response({ id: 8, deviceId: 4, versionNo: 1, contentSha256: "a".repeat(64), sourceProtocol: "ssh", collectedAt: "2026-08-26T00:00:00.000Z", sizeBytes: 20, redactionStatus: "redacted", preview: "username <redacted>" });
      throw new Error(`unexpected request: ${url}`);
    });
  });
  afterEach(() => document.body.replaceChildren());

  it("loads the overview and exposes interface inventory and backup tabs", async () => {
    const element = document.createElement("network-device-detail") as any;
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);

    expect(element.textContent).toContain("Edge 4");

    const buttons = () => Array.from(element.querySelectorAll("button") as NodeListOf<HTMLButtonElement>);
    const tab = (label: string) => buttons().find((button) => button.textContent?.trim() === label);
    tab("接口")?.click();
    await settle(element);
    expectMetricsInactive(element);
    expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/interfaces'))).toBe(true);

    tab("配置备份")?.click();
    await settle(element);
    expect(element.textContent).toContain("加密配置备份");
    expect(element.textContent).toContain("已脱敏");
  });

  it("requests ordinary backup detail without raw=true and renders preview as text", async () => {
    const element = document.createElement("network-device-detail") as any;
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);

    const buttons = () => Array.from(element.querySelectorAll("button") as NodeListOf<HTMLButtonElement>);
    const backupsTab = buttons().find((button) => button.textContent?.trim() === "配置备份");
    backupsTab?.click();
    await settle(element);
    const viewButton = buttons().find((button) => button.textContent?.includes("查看摘要"));
    expect(viewButton).toBeTruthy();
    viewButton?.click();
    await settle(element);

    expect(authFetch.mock.calls.some(([url]) => String(url).includes("raw=true"))).toBe(false);
    expect(element.textContent).toContain("username <redacted>");
  });

  it("shows the SSH configuration action when explicit backup confirms a missing credential", async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices/4") return response({ ...device, hasSshCredential: true });
      if (url.endsWith("/hertzbeat/metrics")) return response(null, false, 404);
      if (url.endsWith("/metrics")) return response({ deviceId: 4, metrics: [] });
      if (url.endsWith("/interfaces")) return response({ interfaces: [] });
      if (url.endsWith("/capabilities")) return response({ capabilities: [] });
      if (url.endsWith("/backup-schedule")) return response({ enabled: true, dailyTime: "00:00", timeZone: "Asia/Shanghai", lastRun: null });
      if (url.endsWith("/relations")) return response({ relations: [] });
      if (url.endsWith("/config-backups") && init?.method === "POST") {
        return response({ error: "SSH_CREDENTIAL_REQUIRED" }, false, 400);
      }
      if (url.endsWith("/config-backups")) return response({ backups: [] });
      throw new Error(`unexpected request: ${url}`);
    });
    const element = document.createElement("network-device-detail") as any;
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);

    const button = Array.from(element.querySelectorAll("button") as NodeListOf<HTMLButtonElement>)
      .find((item) => item.textContent?.trim() === "立即备份");
    button?.click();
    await settle(element);

    expect(showToast).toHaveBeenCalledWith("请先编辑网络设备并配置 SSH 用户名和密码或私钥", "error");
    expect(button?.disabled).toBe(true);
    Array.from(element.querySelectorAll('button[role="tab"]') as NodeListOf<HTMLButtonElement>)
      .find(tab => tab.textContent?.trim() === '配置备份')?.click();
    await settle(element);
    expect(element.textContent).toContain('配置 SSH 连接');
  });

  it('rereads saved versions after an audit write failure without repeating capture', async () => {
    const original = authFetch.getMockImplementation()!;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices/4') return response({ ...device, hasSshCredential: true });
      if (url.endsWith('/config-backups') && init?.method === 'POST') {
        return response({ error: 'CONFIG_BACKUP_SAVED_AUDIT_FAILED', backupSaved: true, retryable: false }, false, 409);
      }
      return original(url, init);
    });
    const element = new NetworkDeviceDetail();
    element.deviceId = 4; document.body.append(element); await settle(element);
    authFetch.mockClear();
    Array.from(element.querySelectorAll('button')).find(button => button.textContent?.trim() === '立即备份')?.click();
    await settle(element);
    expect(authFetch.mock.calls).toEqual([
      ['/api/network-devices/4/config-backups', { method: 'POST' }],
      ['/api/network-devices/4/config-backups', undefined],
    ]);
    expect(showToast).toHaveBeenCalledWith('备份已保存，审计记录写入失败。请先核对备份记录。', 'error');
  });

  it("binds the interface inventory to the selected network device", async () => {
    const element = document.createElement("network-device-detail") as any;
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);

    const buttons = () => Array.from(element.querySelectorAll("button") as NodeListOf<HTMLButtonElement>);
    buttons().find((button) => button.textContent?.trim() === "接口")?.click();
    await settle(element);

    expectMetricsInactive(element);
    expect(element.textContent).toContain('GigabitEthernet0/0/1');
    expect(authFetch.mock.calls.some(([url]) => String(url) === '/api/network-devices/4/metrics')).toBe(false);
    expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/interfaces'))).toBe(true);
  });

  it('distinguishes expired discovery records from records without matching freshness evidence', async () => {
    const original = authFetch.getMockImplementation()!;
    const at = '2026-08-26T00:00:00.000Z';
    const row = (ifIndex: number, ifName: string) => ({ id: ifIndex, ifIndex, ifName, deviceId: 4,
      ifAlias: null, speedBps: null, adminStatus: 'up', operStatus: 'up', lastSeenAt: at });
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/interfaces')) return response({ interfaces: [row(1, 'record-old'), row(2, 'record-new'), row(3, 'record-without-evidence')] });
      if (url === '/api/metrics/latest') return response({ resource: { type: 'network_device', id: 4 }, metrics: [{
        definition: { id: 'network.interface.oper_up' }, series: [
          { dimensions: { if_index: '1' }, observed_at: '2026-08-26T00:00:00.250Z', freshness: 'stale' },
          { dimensions: { if_index: '2' }, observed_at: at, freshness: 'fresh' },
          { dimensions: { if_index: '3' }, observed_at: '2026-08-26T00:05:00.000Z', freshness: 'fresh' },
        ],
      }] });
      return original(url, init);
    });
    const element = new NetworkDeviceDetail();
    element.deviceId = 4;
    document.body.append(element);
    await settle(element);
    Array.from(element.querySelectorAll('button')).find(button => button.textContent?.trim() === '接口')!.click();
    await settle(element);

    const port = (name: string) => [...element.querySelectorAll('tbody tr')].find(row => row.querySelector('strong')?.textContent === name);
    expect(port('record-old')?.textContent).toContain('发现记录已过期');
    expect(port('record-old')?.textContent).toContain('已启用 / 链路正常');
    expect(port('record-new')?.textContent).not.toContain('发现记录已过期');
    expect(port('record-without-evidence')?.textContent).toContain('发现时效待确认');
  });
});
