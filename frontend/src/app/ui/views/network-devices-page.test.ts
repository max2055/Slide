import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupMounted, mountLit, settle } from "../../../testing/test-harness.ts";

const { authFetch, showToast, readCurrentPermissions } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  showToast: vi.fn(),
  readCurrentPermissions: vi.fn(async () => [] as string[]),
}));
vi.mock("../../../api/index.js", () => ({ authFetch }));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));
vi.mock("../permissions.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../permissions.js")>(),
  readCurrentPermissions,
}));

import "./network-devices-page.js";

const res = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => body });

function makeDevice(overrides: Record<string, unknown> = {}) {
  return {
    id: 7, name: "switch-01", host: "192.0.2.7", snmp_port: 161, ssh_port: 22,
    vendor: "huawei", snmpVersion: 2, status: "online", collection_enabled: true,
    hasSnmpCredential: true, hasSshCredential: false, last_check_at: null,
    ...overrides,
  };
}

function makeHb(overrides: Record<string, unknown> = {}) {
  return {
    monitorId: 305, app: "huawei_switch", syncStatus: "synced", ownership: "managed",
    collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null,
    ...overrides,
  };
}

async function mountPage() {
  const { el } = await mountLit<any>("network-devices-page");
  await new Promise(r => setTimeout(r, 0));
  await settle(el);
  return el;
}

describe("network-devices-page", () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { cleanupMounted(); document.body.replaceChildren(); });

  it("renders empty state, API error alert, and shared four-action order with monitoring status filter", async () => {
    authFetch.mockResolvedValue(res([]));
    const empty = await mountPage();
    expect(empty.textContent).toContain("暂无网络设备");
    expect(authFetch).toHaveBeenCalledWith("/api/network-devices");

    authFetch.mockResolvedValue(res({ error: "NETWORK_DEVICE_OPERATION_FAILED" }, false, 503));
    const errored = await mountPage();
    expect(errored.textContent).toContain("NETWORK_DEVICE_OPERATION_FAILED");
    expect(errored.querySelector('[role="alert"]')).toBeTruthy();

    authFetch.mockResolvedValue(res([makeDevice({ label: "核心交换机", host: "10.0.0.7", site: "机房", model: "S5735" })]));
    const list = await mountPage();
    expect([...list.querySelector("resource-metrics-table").shadowRoot.querySelectorAll("app-data-table .btn-sm")].map((b: HTMLButtonElement) => b.textContent?.trim()))
      .toEqual(["详情", "编辑", "探测连接", "删除"]);
    expect(list.textContent).not.toContain("指标由后台按计划自动采集");
    expect(list.querySelector('select[aria-label="监控状态筛选"]')).not.toBeNull();
  });

  it("confirms and deletes a device, and distinguishes unknown receipt vs known 409 conflict", async () => {
    const device = makeDevice({ label: "核心交换机", host: "10.0.0.7", site: "机房", model: "S5735" });
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices" && !init) return res([device]);
      if (url === "/api/network-devices/7" && init?.method === "DELETE") return res({ ok: true });
      throw new Error(`unexpected request: ${url}`);
    });
    const el = await mountPage();
    el.confirmDelete(device);
    await el.updateComplete;
    expect(el.querySelector('app-dialog[title="确认删除网络设备"]')).toBeTruthy();
    await el.deleteDevice();
    expect(authFetch).toHaveBeenCalledWith("/api/network-devices/7", { method: "DELETE" });
    expect(showToast).toHaveBeenCalledWith("网络设备已删除", "success");

    const open = () => { el.confirmDelete({ id: 7, name: "switch-01" }); return el.updateComplete; };
    const notice = () => el.querySelector('app-dialog [role="alert"]')?.textContent;
    await open();
    authFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await el.deleteDevice(); await el.updateComplete;
    expect(notice()).toContain("删除结果尚未确认，请刷新列表核对后再重试");
    expect(authFetch.mock.calls.filter(([, o]) => o?.method === "DELETE")).toHaveLength(2);

    el.closeDeleteDialog(); await open();
    expect(notice()).toBeUndefined();
    authFetch.mockResolvedValueOnce(res({ error: "NETWORK_DEVICE_HAS_RELATIONS" }, false, 409));
    await el.deleteDevice(); await el.updateComplete;
    expect(notice()).toContain("NETWORK_DEVICE_HAS_RELATIONS");
    expect(notice()).not.toContain("结果尚未确认");
  });

  it("probes SNMPv3/Cisco v2c/SSH read-only, renders inline SNMPv2c defaults, and saves SSH without host-key fingerprint", async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices" && init?.method === "POST") return res({ id: 7 }, true, 201);
      if (url === "/api/network-devices") return res([]);
      if (url === "/api/network-devices/test-connection") return res({ success: true });
      throw new Error(`unexpected request: ${url}`);
    });
    const el = await mountPage();
    el.openCreate();
    await settle(el);

    // Defaults & inline layout
    expect(el.querySelector('app-form-field[label="SSH 用户名"]')).toBeTruthy();
    expect(el.querySelector('app-ssh-auth-selector')).toBeTruthy();
    expect(el.querySelector('app-form-field[label="Community"]')).toBeTruthy();
    expect((el.querySelector('app-form-field[label="SNMP 版本"] select') as HTMLSelectElement)?.value).toBe("2");
    expect(el.querySelector('app-form-field[label="标签"]')).toBeNull();
    expect(el.querySelector('app-form-field[label="站点"]')).toBeNull();
    expect(el.textContent).not.toContain("主机密钥指纹");
    expect(el.querySelector('app-form-field[label="型号（可选）"]')).toBeTruthy();
    expect(el.querySelector('app-form-field[label="OS 版本（可选）"]')).toBeTruthy();
    expect(el.querySelector('.credential-section')).toBeTruthy();
    const fields = [...el.querySelectorAll('resource-editor-shell app-form-field')] as any[];
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every(f => f.inline)).toBe(true);
    expect(el.querySelectorAll(".device-form-section")).toHaveLength(3);

    // SNMPv3 probe
    el.form = { ...el.form, host: "10.0.0.8", snmpVersion: 3, username: "readonly", authSecret: "secret123", privacySecret: "private123" };
    await el.testConnection();
    expect(JSON.parse(authFetch.mock.calls.at(-1)?.[1]?.body).version).toBe(3);
    expect(el.textContent).not.toMatch(/restore|config push|SNMP SET|任意命令/i);

    // Independent SSH probe
    el.form = { ...el.form, host: "10.0.0.8", sshUsername: "ops", sshCredentialValue: "secret" };
    await el.testSshConnection();
    expect(JSON.parse(authFetch.mock.calls.at(-1)?.[1]?.body)).toEqual({
      mode: "ssh", host: "10.0.0.8", sshPort: 22,
      ssh: { protocol: "ssh", credentialType: "password", username: "ops", credentialValue: "secret" },
    });
    expect(showToast).toHaveBeenCalledWith("SSH 连接成功", "success");
    expect(el.formError).toBeNull();

    // Cisco SNMPv2c probe without v3 fields
    el.form = { ...el.form, host: "10.0.0.9", vendor: "cisco", snmpVersion: 2, community: "readonly" };
    await el.testConnection();
    const ciscoBody = JSON.parse(authFetch.mock.calls.at(-1)?.[1]?.body);
    expect(ciscoBody).toMatchObject({ vendor: "cisco", version: 2, snmpv2c: { version: 2, community: "readonly" } });
    expect(ciscoBody.snmpv3).toBeUndefined();

    // Save SSH without host-key fingerprint
    el.openCreate();
    el.form = { ...el.form, name: "edge-1", host: "10.0.0.8", snmpVersion: 3, username: "monitor", securityLevel: "noAuthNoPriv", sshUsername: "ops", sshCredentialValue: "secret" };
    await el.saveDevice();
    const post = authFetch.mock.calls.find(([u, i]) => u === "/api/network-devices" && i?.method === "POST");
    expect(JSON.parse(post?.[1]?.body).ssh).toEqual({ protocol: "ssh", credentialType: "password", username: "ops", credentialValue: "secret" });
  });
});

describe('SNMP editor credential intent', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); authFetch.mockResolvedValue(res([])); });
  afterEach(() => { cleanupMounted(); document.body.replaceChildren(); });
  const device = makeDevice({ name: 'switch', snmpVersion: 3 });
  const editor = async () => { const el = await mountPage(); await el.openEdit(device); return el; };

  it('loads saved protocol, leaves blank credentials untouched, retains on metadata edits, and submits replacement preserving whitespace', async () => {
    const el = await editor();
    expect(el.form.snmpVersion).toBe(3);
    expect(el.requestPayload().snmpv3).toBeUndefined();

    el.form = { ...el.form, username: 'monitor', securityLevel: 'noAuthNoPriv' };
    await el.saveDevice();
    await el.openEdit(device);
    el.form = { ...el.form, site: 'dc-b', username: '', authSecret: '', privacySecret: '' };
    await el.saveDevice();
    expect(el.formError).toBeNull();
    const writes = authFetch.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[1][1].body).snmpv3).toBeUndefined();

    el.form = { ...el.form, username: 'monitor', authSecret: '  auth-secret  ', privacySecret: 'priv-secret' };
    const payload = el.requestPayload();
    expect(payload.snmpv3).toMatchObject({ username: 'monitor', authSecret: '  auth-secret  ', privacySecret: 'priv-secret' });
    expect(payload.snmpv2c).toBeUndefined();
  });

  it.each([
    { snmpVersion: 3, authSecret: 'auth-secret' },
    { snmpVersion: 3, privacySecret: 'priv-secret' },
    { snmpVersion: 3, username: 'monitor' },
    { snmpVersion: 2 },
    { snmpVersion: 3, securityLevel: 'authNoPriv' },
    { snmpVersion: 3, authProtocol: 'MD5' },
  ])('blocks incomplete modification %j before PUT', async changes => {
    const el = await editor();
    el.form = { ...el.form, ...changes };
    await el.saveDevice();
    expect(el.formError).toMatch(/SNMP/);
    expect(authFetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });
});

describe('network device port editing', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { cleanupMounted(); document.body.replaceChildren(); });
  async function editor(editing: boolean) {
    authFetch.mockImplementation(async (_u: string, init?: RequestInit) => res(init?.method === 'POST' ? { id: 7 } : []));
    const el = await mountPage();
    if (editing) await el.openEdit(makeDevice({ name: 'edge', host: '192.0.2.10', snmp_port: 1161, ssh_port: 2222 }));
    else { el.openCreate(); el.form = { ...el.form, name: 'edge', host: '192.0.2.10', community: 'readonly' }; }
    await settle(el);
    return el;
  }
  async function fill(el: any, label: string, value: string) {
    const input = el.querySelector(`app-form-field[label="${label} 端口"] input`) as HTMLInputElement;
    input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(el);
    return input;
  }

  it.each([true, false])('preserves empty/zero/intermediate values and blocks invalid saves (editing=%s)', async editing => {
    const el = await editor(editing);
    for (const label of ['SNMP', 'SSH']) {
      for (const value of ['', '0', '70000', '-1', '1.5']) {
        expect((await fill(el, label, value)).value).toBe(value);
        await el.saveDevice();
        expect(el.formError).toContain(`${label} 端口`);
        expect(authFetch.mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method))).toHaveLength(0);
      }
      await fill(el, label, label === 'SNMP' ? '1161' : '2222');
    }
    await el.saveDevice();
    const writes = authFetch.mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method));
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0][1].body)).toMatchObject({ snmpPort: 1161, sshPort: 2222 });
  });

  it.each(['1', '65535'])('saves valid boundary port %s as a number', async value => {
    const el = await editor(true);
    await fill(el, 'SNMP', value); await fill(el, 'SSH', value);
    await el.saveDevice();
    expect(JSON.parse(authFetch.mock.calls.find(([, init]) => init?.method === 'PUT')?.[1].body))
      .toMatchObject({ snmpPort: Number(value), sshPort: Number(value) });
  });

  it('omits locked host, vendor, snmpPort, and collection interval when editing a HertzBeat-bound network device (#1254, #1265)', async () => {
    authFetch.mockImplementation(async (_u: string, init?: RequestInit) => res(init?.method === 'PUT' ? { id: 9 } : []));
    const el = await mountPage();
    el.openEdit(makeDevice({ id: 9, name: 'core-sw', host: '192.0.2.90', hertzbeat: makeHb() }));
    await settle(el);
    expect(el.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    expect(el.querySelector('[data-schedule-ownership="hertzbeat"]')?.textContent).toContain('HertzBeat');
    el.updateForm('name', 'core-sw-renamed');
    el.monitorInterval = '120';
    el.monitorHost = '10.0.0.90';
    await el.saveDevice();

    const body = JSON.parse(authFetch.mock.calls.find(([u, i]) => u === '/api/network-devices/9' && i?.method === 'PUT')?.[1].body);
    expect(body).toMatchObject({ name: 'core-sw-renamed', sshPort: 22, hertzbeat_monitor_host: '10.0.0.90' });
    for (const k of ['hertzbeat_collection_interval', 'host', 'vendor', 'snmpPort']) expect(body).not.toHaveProperty(k);
  });

  it('distinguishes saved vs unsaved SNMP/SSH credential placeholders and SNMPv2c->v3 version switch (#1256)', async () => {
    authFetch.mockResolvedValue(res([]));
    const el = await mountPage();

    el.openEdit(makeDevice({ id: 10, name: 'adopted-sw', host: '192.0.2.91', hasSnmpCredential: false, hasSshCredential: false }));
    await settle(el);
    expect(el.textContent).toContain('尚未保存 SNMP 凭据，请补录');
    expect(el.textContent).toContain('尚未保存 SSH 凭据');
    expect((el.querySelector('app-form-field[label="Community"] input') as HTMLInputElement).placeholder).toBe('尚未保存凭据，请补录');
    expect((el.querySelector('app-form-field[label="SSH 密码"] input') as HTMLInputElement).placeholder).toBe('尚未保存凭据，如需配置备份请补录');

    el.openEdit(makeDevice({ id: 11, name: 'managed-sw', host: '192.0.2.92', snmpVersion: 3, hasSnmpCredential: true, hasSshCredential: true, sshCredentialType: 'password' }));
    await settle(el);
    expect(el.textContent).toContain('已保存 SNMP 凭据，全部留空沿用');
    expect(el.textContent).toContain('已保存 SSH 凭据，全部留空沿用');
    expect((el.querySelector('app-form-field[label="认证密钥"] input') as HTMLInputElement).placeholder).toBe('已保存凭据，留空沿用');
    expect((el.querySelector('app-form-field[label="SSH 密码"] input') as HTMLInputElement).placeholder).toBe('已保存凭据，留空沿用');

    el.querySelector('app-ssh-auth-selector').dispatchEvent(new CustomEvent('ssh-auth-change', { detail: { value: 'key' } }));
    await settle(el);
    expect((el.querySelector('app-form-field[label="SSH 私钥"] textarea') as HTMLTextAreaElement).placeholder).toBe('已切换认证方式，请输入新的 SSH 私钥');

    el.openEdit(makeDevice({ id: 12, name: 'v2-switch', host: '192.0.2.93', snmpVersion: 2, hasSnmpCredential: true, hasSshCredential: false }));
    await settle(el);
    const versionSelect = el.querySelector('app-form-field[label="SNMP 版本"] select') as HTMLSelectElement;
    versionSelect.value = '3';
    versionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle(el);
    const usernameInput = el.querySelector('app-form-field[label="SNMPv3 用户名"] input') as HTMLInputElement;
    expect(usernameInput.placeholder).toBe('已切换 SNMP 版本，请输入用户名');
    expect(usernameInput.placeholder).not.toContain('留空沿用');
    await el.saveDevice();
    expect(el.formError).toMatch(/SNMP/);
  });
});

describe('HertzBeat save sync toasts (#1266)', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { cleanupMounted(); document.body.replaceChildren(); });

  it.each([
    { label: 'Cisco SNMPv2c template restriction', vendor: 'cisco' as const, snmpVersion: 2 as const, extra: { community: 'readonly' }, warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES', expected: 'snmp_if_mib' },
    { label: 'Huawei SNMPv3 non-authPriv restriction', vendor: 'huawei' as const, snmpVersion: 3 as const, extra: { username: 'monitor', securityLevel: 'authNoPriv' as const, authSecret: 'auth-secret-123' }, warning: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV', expected: 'huawei_switch' },
    { label: 'missing SNMP credential warning', vendor: 'huawei' as const, snmpVersion: 2 as const, extra: { community: 'readonly' }, warning: 'SNMP_CREDENTIAL_REQUIRED', expected: '缺少有效的 SNMP 凭据' },
    { label: 'monitor host denied warning', vendor: 'huawei' as const, snmpVersion: 2 as const, extra: { community: 'readonly' }, warning: 'MONITOR_HOST_DENIED', expected: '安全策略拒绝' },
  ])('shows a warning toast on create when API returns $label', async ({ vendor, snmpVersion, extra, warning, expected }) => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices' && init?.method === 'POST') return res({ id: 21, hertzbeat: { synced: false, syncStatus: 'none', warning } }, true, 201);
      return res(url === '/api/network-devices' ? [] : {});
    });
    const el = await mountPage();
    el.openCreate();
    el.form = { ...el.form, name: 'sw-warn', host: '192.0.2.100', vendor, snmpVersion, ...extra };
    await el.saveDevice();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][1]).toBe('warning');
    expect(showToast.mock.calls[0][0]).toContain('连接信息已保存');
    expect(showToast.mock.calls[0][0]).toContain(expected);
  });

  it('shows warning/success toasts for HERTZBEAT_DISABLED, binding-key rotation, synced, and sync_failed', async () => {
    const bound: any = makeDevice({ id: 31, name: 'core-sw', host: '192.0.2.101', hertzbeat: makeHb() });
    let putHb: Record<string, unknown> = { ...bound.hertzbeat, synced: false, warning: 'HERTZBEAT_DISABLED' };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices' && init?.method === 'POST') return res({ ...bound, hertzbeat: makeHb({ monitorId: 401, synced: true }) }, true, 201);
      if (url === '/api/network-devices/31' && init?.method === 'PUT') return res({ ...bound, hertzbeat: putHb });
      return res(url === '/api/network-devices' ? [bound] : {});
    });
    const el = await mountPage();

    // HERTZBEAT_DISABLED
    el.openEdit(bound); el.monitorInterval = '120'; await el.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('HertzBeat 集成已禁用'), 'warning');

    // Binding-key rotation
    putHb = { ...bound.hertzbeat, monitorHost: '10.10.0.102', monitorPort: 1161, synced: true, bindingKeyRotated: true };
    el.openEdit(bound); el.monitorHost = '10.10.0.102'; el.monitorPort = '1161'; await el.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith(expect.stringMatching(/连接信息已保存.*已同步至 HertzBeat.*告警绑定键已旋转/), 'success');

    // Create synced
    el.openCreate();
    el.form = { ...el.form, name: 'dist-sw', host: '192.0.2.103', vendor: 'huawei', snmpVersion: 2, community: 'readonly' };
    await el.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith('连接信息已保存，已同步至 HertzBeat', 'success');

    // sync_failed with warning
    putHb = makeHb({ monitorId: 401, syncStatus: 'sync_failed', lastError: 'HERTZBEAT_UPSTREAM_UNAVAILABLE', synced: false, warning: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    el.openEdit(bound); await el.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith('连接信息已保存，但 无法连接 HertzBeat 服务或请求超时，请稍后重试。', 'warning');

    // sync_failed fallback to lastError
    putHb = makeHb({ monitorId: 401, syncStatus: 'sync_failed', lastError: 'HERTZBEAT_AUTH_FAILED', synced: false });
    el.openEdit(bound); await el.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith('连接信息已保存，但 HertzBeat 认证失败，请在系统设置中核对账号密码或 API Token。', 'warning');
  });

  it('renders list-row sync retry/check buttons, respects managedInventory & permissions, and shows 待补凭据 only when SNMP missing (#1267)', async () => {
    localStorage.setItem('permissions', JSON.stringify(['network_devices:view', 'network_devices:manage']));
    readCurrentPermissions.mockResolvedValue(['network_devices:view', 'network_devices:manage']);
    const mk = (id: number, name: string, syncStatus: 'none' | 'creating' | 'synced' | 'sync_failed', extra: Record<string, unknown> = {}) =>
      makeDevice({
        id, name, host: `192.0.2.${id}`, ...extra,
        hertzbeat: makeHb({
          monitorId: syncStatus === 'synced' ? 600 + id : null,
          app: syncStatus === 'none' ? null : 'huawei_switch',
          syncStatus, ownership: extra.ownership ?? (syncStatus === 'none' ? 'none' : 'managed'),
          lastError: syncStatus === 'sync_failed' ? 'HERTZBEAT_UPSTREAM_UNAVAILABLE' : null,
        }),
      });
    const devices = [
      mk(41, 'sw-failed', 'sync_failed'), mk(42, 'sw-creating', 'creating'),
      mk(43, 'sw-unbound', 'none'), mk(44, 'sw-synced', 'synced'),
    ];
    let managedInventory = true, listReads = 0, syncCalls = 0;
    let resolveSync!: (v: unknown) => void;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices') { listReads += 1; return res(devices); }
      if (url === '/api/monitoring/hertzbeat/capabilities') return res({ configured: managedInventory, managedInventory, uiOrigin: 'http://127.0.0.1:1157' });
      if (url.endsWith('/monitoring-summary')) return res({ items: [] });
      if (url === '/api/monitoring/hertzbeat/resources/network-device/41/sync' && init?.method === 'POST') { syncCalls += 1; return new Promise(r => { resolveSync = r; }); }
      if (url === '/api/monitoring/hertzbeat/resources/network-device/42/sync' && init?.method === 'POST') return res({ synced: false, syncStatus: 'none', warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' });
      return res({});
    });

    const el = await mountPage();
    const tableRoot = () => el.querySelector('resource-metrics-table').shadowRoot;
    const syncBtn = (id: number) => tableRoot().querySelector(`[data-resource-sync-id="${id}"]`) as HTMLButtonElement | null;
    await vi.waitFor(() => expect(syncBtn(41)).toBeTruthy());

    expect(syncBtn(41)!.textContent?.trim()).toBe('重试同步');
    expect(syncBtn(42)!.textContent?.trim()).toBe('核对监控');
    expect(syncBtn(43)).toBeNull();
    expect(syncBtn(44)).toBeNull();

    const readsBefore = listReads;
    syncBtn(41)!.click();
    await settle(el);
    await vi.waitFor(() => expect(syncBtn(41)!.textContent?.trim()).toBe('同步中…'));
    expect(syncBtn(41)!.disabled).toBe(true);
    expect(syncBtn(42)!.disabled).toBe(true);
    syncBtn(41)!.click();
    expect(syncCalls).toBe(1);

    resolveSync(res({ synced: true, syncStatus: 'synced', monitorId: 641 }));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('监控状态已核对，已同步至 HertzBeat', 'success'));
    expect(listReads).toBeGreaterThan(readsBefore);
    expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/network-device/41/sync', { method: 'POST' });

    await settle(el);
    syncBtn(42)!.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('snmp_if_mib 模板仅支持 SNMPv3 authPriv'), 'warning'));

    managedInventory = false;
    await el.loadDevices(); await settle(el);
    expect(syncBtn(41)).toBeNull();
    expect(syncBtn(42)).toBeNull();

    managedInventory = true;
    localStorage.setItem('permissions', JSON.stringify(['network_devices:view']));
    readCurrentPermissions.mockResolvedValue(['network_devices:view']);
    authFetch.mockClear();
    await el.loadDevices(); await settle(el);
    await vi.waitFor(() => expect(syncBtn(41)).toBeTruthy());
    expect(syncBtn(41)!.disabled).toBe(true);
    expect(syncBtn(41)!.title).toContain('网络设备管理权限');
    syncBtn(41)!.click(); await settle(el);
    expect(authFetch.mock.calls.some(([u]) => String(u).endsWith('/sync'))).toBe(false);

    // Inline 待补凭据 only when SNMP credential missing, never 已导入
    const adoptedDevices = [
      mk(51, 'sw-missing-snmp', 'synced', { hasSnmpCredential: false, ownership: 'adopted' }),
      mk(52, 'sw-snmp-only', 'synced', { hasSnmpCredential: true, ownership: 'adopted' }),
    ];
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/network-devices') return res(adoptedDevices);
      if (url === '/api/monitoring/hertzbeat/capabilities') return res({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      if (url.endsWith('/monitoring-summary')) return res({ items: [] });
      return res({});
    });
    const el2 = await mountPage();
    const tr2 = () => el2.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tr2().querySelectorAll('tbody tr').length).toBe(2));
    const rows = [...tr2().querySelectorAll('tbody tr')];
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).toContain('待补凭据');
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
    expect(rows[1].querySelector('.resource-name-cell')?.textContent).not.toContain('待补凭据');
    expect(rows[1].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
    readCurrentPermissions.mockResolvedValue([]);
    localStorage.clear();
  });

  it('does not attach sshTrust on metadata-only edit of null-trust key devices or non-key devices', async () => {
    localStorage.setItem('permissions', JSON.stringify(['network_devices:view', 'network_devices:manage']));
    readCurrentPermissions.mockResolvedValue(['network_devices:view', 'network_devices:manage']);
    const legacyKeyDevice = {
      id: 61, name: 'sw-key-null', label: 'Core-1', host: '10.0.0.61', site: 'dc1', vendor: 'huawei' as const,
      model: null, os_version: null, serial_number: null, snmp_port: 161, ssh_port: 22, status: 'online' as const,
      last_check_at: null, collection_enabled: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
      snmpVersion: 2 as const, hasSnmpCredential: true, hasSshCredential: true,
      sshCredentialType: 'key', sshTrustMode: null, hostKeyFingerprint: null,
    };
    const pwdDevice = { ...legacyKeyDevice, id: 62, name: 'sw-pwd', host: '10.0.0.62', sshCredentialType: 'password' };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices') return res([legacyKeyDevice, pwdDevice]);
      if (init?.method === 'PUT') return res({ id: 61 });
      if (url === '/api/monitoring/hertzbeat/capabilities') return res({ configured: false, managedInventory: false });
      return res({ items: [] });
    });
    const el = await mountPage() as any;

    el.openEdit(legacyKeyDevice);
    await settle(el);
    el.updateForm('label', 'Core-1-renamed');
    expect(el.requestPayload()).not.toHaveProperty('sshTrust');

    // Explicitly changing trust mode on a key device DOES include sshTrust
    el.updateForm('sshTrustMode', 'insecure');
    expect(el.requestPayload()).toMatchObject({ sshTrust: { mode: 'insecure' } });

    // Switching auth radio to key without providing SSH creds on a password device MUST NOT attach sshTrust
    el.openEdit(pwdDevice);
    await settle(el);
    el.updateForm('sshCredentialType', 'key');
    expect(el.requestPayload()).not.toHaveProperty('sshTrust');

    readCurrentPermissions.mockResolvedValue([]);
    localStorage.clear();
  });
});
