import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authFetch, showToast, readCurrentPermissions } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  showToast: vi.fn(),
  readCurrentPermissions: vi.fn(async () => [] as string[]),
}));
vi.mock("../../../api/index.js", () => ({ authFetch }));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));
vi.mock("../permissions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../permissions.js")>();
  return { ...actual, readCurrentPermissions };
});

import "./network-devices-page.js";

const response = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => body });

async function settle(element: HTMLElement & { updateComplete: Promise<unknown> }) {
  await element.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await element.updateComplete;
}

describe("network-devices-page", () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => document.body.replaceChildren());

  it("renders a stable empty state after loading an empty inventory", async () => {
    authFetch.mockResolvedValue(response([]));
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    expect(element.textContent).toContain("暂无网络设备");
    expect(authFetch).toHaveBeenCalledWith("/api/network-devices");
  });

  it("renders API errors with retry instead of throwing", async () => {
    authFetch.mockResolvedValue(response({ error: "NETWORK_DEVICE_OPERATION_FAILED" }, false, 503));
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    expect(element.textContent).toContain("NETWORK_DEVICE_OPERATION_FAILED");
    expect(element.querySelector('[role="alert"]')).toBeTruthy();
  });

  it("uses the shared four-action order and filters by monitoring status", async () => {
    authFetch.mockResolvedValue(response([{
      id: 7,
      name: "switch-01",
      label: "核心交换机",
      host: "10.0.0.7",
      site: "机房",
      model: "S5735",
      status: "online",
      collection_enabled: true,
      last_check_at: null,
    }]));
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    expect([...element.querySelector("resource-metrics-table").shadowRoot.querySelectorAll("app-data-table .btn-sm")].map((button: HTMLButtonElement) => button.textContent?.trim())).toEqual(["详情", "编辑", "探测连接", "删除"]);
    expect(element.textContent).not.toContain("指标由后台按计划自动采集");
    expect(element.querySelector('select[aria-label="监控状态筛选"]')).not.toBeNull();
  });

  it("confirms and deletes a managed device through the existing API", async () => {
    const device = {
      id: 7, name: "switch-01", label: "核心交换机", host: "10.0.0.7", site: "机房",
      model: "S5735", status: "online", collection_enabled: true, last_check_at: null,
    };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices" && !init) return response([device]);
      if (url === "/api/network-devices/7" && init?.method === "DELETE") return response({ ok: true });
      if (url === "/api/network-devices" && init === undefined) return response([]);
      throw new Error(`unexpected request: ${url}`);
    });
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.confirmDelete(device);
    await element.updateComplete;
    expect(element.querySelector('app-dialog[title="确认删除网络设备"]')).toBeTruthy();
    await element.deleteDevice();
    expect(authFetch).toHaveBeenCalledWith("/api/network-devices/7", { method: "DELETE" });
    expect(showToast).toHaveBeenCalledWith("网络设备已删除", "success");
  });

  it("shows refresh guidance for an unknown deletion receipt and keeps a known conflict explicit", async () => {
    const device = { id: 7, name: "switch-01" };
    authFetch.mockResolvedValue(response([]));
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    const open = () => { element.confirmDelete(device); return element.updateComplete; };
    const notice = () => element.querySelector('app-dialog [role="alert"]')?.textContent;

    await open();
    authFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await element.deleteDevice(); await element.updateComplete;
    expect(notice()).toContain("删除结果尚未确认，请刷新列表核对后再重试");
    expect(authFetch.mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);

    element.closeDeleteDialog(); await open();
    expect(notice()).toBeUndefined();
    authFetch.mockResolvedValueOnce(response({ error: "NETWORK_DEVICE_HAS_RELATIONS" }, false, 409));
    await element.deleteDevice(); await element.updateComplete;
    expect(notice()).toContain("NETWORK_DEVICE_HAS_RELATIONS");
    expect(notice()).not.toContain("结果尚未确认");
  });

  it("uses POST for a read-only SNMPv3 probe and never exposes a write command", async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === "/api/network-devices") return response([]);
      if (url === "/api/network-devices/test-connection") return response({ success: true });
      throw new Error(`unexpected request: ${url}`);
    });
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    element.form = { ...element.form, host: "10.0.0.8", snmpVersion: 3, username: "readonly", authSecret: "secret123", privacySecret: "private123" };
    await element.testConnection();
    const call = authFetch.mock.calls.find(([url]) => url === "/api/network-devices/test-connection");
    expect(call?.[1]?.method).toBe("POST");
    expect(JSON.parse(call?.[1]?.body).version).toBe(3);
    expect(element.textContent).not.toMatch(/restore|config push|SNMP SET|任意命令/i);
  });

  it("tests SSH independently without requiring SNMP or a host-key fingerprint", async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === "/api/network-devices") return response([]);
      if (url === "/api/network-devices/test-connection") return response({ success: true });
      throw new Error(`unexpected request: ${url}`);
    });
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    element.form = {
      ...element.form,
      host: "10.0.0.8", sshUsername: "ops", sshCredentialValue: "secret",
    };

    await element.testSshConnection();

    const call = authFetch.mock.calls.find(([url]) => url === "/api/network-devices/test-connection");
    expect(JSON.parse(call?.[1]?.body)).toEqual({
      mode: "ssh",
      host: "10.0.0.8",
      sshPort: 22,
      ssh: { protocol: "ssh", credentialType: "password", username: "ops", credentialValue: "secret" },
    });
    expect(showToast).toHaveBeenCalledWith("SSH 连接成功", "success");
    expect(element.formError).toBeNull();
  });

  it("defaults new devices to SNMPv2c and omits nonessential and host-key fields", async () => {
    authFetch.mockResolvedValue(response([]));
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    await settle(element);
    expect(element.querySelector('app-form-field[label="SSH 用户名"]')).toBeTruthy();
    expect(element.querySelector('app-ssh-auth-selector')).toBeTruthy();
    expect(element.querySelector('app-form-field[label="Community"]')).toBeTruthy();
    const snmpVersion = element.querySelector('app-form-field[label="SNMP 版本"] select') as HTMLSelectElement | null;
    expect(snmpVersion?.value).toBe("2");
    expect(element.querySelector('app-form-field[label="标签"]')).toBeNull();
    expect(element.querySelector('app-form-field[label="站点"]')).toBeNull();
    expect(element.textContent).not.toContain("主机密钥指纹");
    expect(element.querySelector('app-form-field[label="型号（可选）"]')).toBeTruthy();
    expect(element.querySelector('app-form-field[label="OS 版本（可选）"]')).toBeTruthy();
    expect(element.querySelector('.credential-section')).toBeTruthy();
  });

  it("renders add-device fields as inline label-control rows", async () => {
    authFetch.mockResolvedValue(response([]));
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    await settle(element);
    const fields = [...element.querySelectorAll('resource-editor-shell app-form-field')] as any[];
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every((field) => field.inline)).toBe(true);
    expect(element.querySelectorAll(".device-form-section")).toHaveLength(3);
  });

  it("submits SSH credentials without requiring a host-key fingerprint", async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/network-devices" && init?.method === "POST") return response({ id: 7 }, true, 201);
      if (url === "/api/network-devices") return response([]);
      throw new Error(`unexpected request: ${url}`);
    });
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    element.form = {
      ...element.form,
      name: "edge-1", host: "10.0.0.8", snmpVersion: 3, username: "monitor",
      securityLevel: "noAuthNoPriv", sshUsername: "ops", sshCredentialValue: "secret",
    };

    await element.saveDevice();

    const call = authFetch.mock.calls.find(([url, init]) => url === "/api/network-devices" && init?.method === "POST");
    expect(call).toBeTruthy();
    expect(JSON.parse(call?.[1]?.body).ssh).toEqual({
      protocol: "ssh", credentialType: "password", username: "ops", credentialValue: "secret",
    });
  });

  it("submits Cisco SNMPv2c enrollment without v3 fields", async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === "/api/network-devices") return response([]);
      if (url === "/api/network-devices/test-connection") return response({ success: true });
      throw new Error(`unexpected request: ${url}`);
    });
    const element = document.createElement("network-devices-page") as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    element.form = { ...element.form, host: "10.0.0.9", vendor: "cisco", snmpVersion: 2, community: "readonly" };
    await element.testConnection();
    const call = authFetch.mock.calls.find(([url]) => url === "/api/network-devices/test-connection");
    const body = JSON.parse(call?.[1]?.body);
    expect(body).toMatchObject({ vendor: "cisco", version: 2, snmpv2c: { version: 2, community: "readonly" } });
    expect(body.snmpv3).toBeUndefined();
  });
});

// MAX-603 / #435: a visible credential edit must never become a successful no-op.
describe('SNMP editor credential intent', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); authFetch.mockResolvedValue(response([])); });
  afterEach(() => document.body.replaceChildren());
  const device = { id: 7, name: 'switch', host: '192.0.2.7', vendor: 'huawei', snmp_port: 161, ssh_port: 22,
    collection_enabled: true, hasSnmpCredential: true, snmpVersion: 3 };
  async function editor() {
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element); await settle(element); await element.openEdit(device); return element;
  }
  it('loads the saved protocol and leaves all credentials blank to retain them', async () => {
    const element = await editor();
    expect(element.form.snmpVersion).toBe(3);
    expect(element.requestPayload().snmpv3).toBeUndefined();
  });
  it.each([
    { snmpVersion: 3, authSecret: 'auth-secret' },
    { snmpVersion: 3, privacySecret: 'priv-secret' },
    { snmpVersion: 3, username: 'monitor' },
    { snmpVersion: 2 },
    { snmpVersion: 3, securityLevel: 'authNoPriv' },
    { snmpVersion: 3, authProtocol: 'MD5' },
  ])('blocks incomplete modification %j before PUT', async changes => {
    const element = await editor(); element.form = { ...element.form, ...changes };
    await element.saveDevice();
    expect(element.formError).toMatch(/SNMP/);
    expect(authFetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });
  it('retains credentials when saving nondefault security settings and subsequent metadata edits', async () => {
    const element = await editor();
    element.form = { ...element.form, username: 'monitor', securityLevel: 'noAuthNoPriv' };
    await element.saveDevice();
    await element.openEdit(device);
    element.form = { ...element.form, site: 'dc-b', username: '', authSecret: '', privacySecret: '' };
    await element.saveDevice();
    expect(element.formError).toBeNull();
    const writes = authFetch.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[1][1].body).snmpv3).toBeUndefined();
  });
  it('submits complete replacement credentials, preserving secret whitespace', async () => {
    const element = await editor();
    element.form = { ...element.form, username: 'monitor', authSecret: '  auth-secret  ', privacySecret: 'priv-secret' };
    const payload = element.requestPayload();
    expect(payload.snmpv3).toMatchObject({ username: 'monitor', authSecret: '  auth-secret  ', privacySecret: 'priv-secret' });
    expect(payload.snmpv2c).toBeUndefined();
  });
});

// MAX-613 / #720: test input events, not just hand-built request bodies.
describe('network device port editing', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => document.body.replaceChildren());
  async function editor(editing: boolean) {
    authFetch.mockImplementation(async (_url: string, init?: RequestInit) => response(init?.method === 'POST' ? { id: 7 } : []));
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element); await settle(element);
    if (editing) await element.openEdit({ id: 7, name: 'edge', host: '192.0.2.10', snmp_port: 1161, ssh_port: 2222, vendor: 'huawei', snmpVersion: 2 });
    else { element.openCreate(); element.form = { ...element.form, name: 'edge', host: '192.0.2.10', community: 'readonly' }; }
    await settle(element); return element;
  }
  async function fill(element: any, label: string, value: string) {
    const input = element.querySelector(`app-form-field[label="${label} 端口"] input`) as HTMLInputElement;
    input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(element); return input;
  }
  it.each([true, false])('preserves empty/zero/intermediate values and blocks invalid saves (editing=%s)', async editing => {
    const element = await editor(editing);
    for (const label of ['SNMP', 'SSH']) {
      for (const value of ['', '0', '70000', '-1', '1.5']) {
        const input = await fill(element, label, value);
        expect(input.value).toBe(value);
        await element.saveDevice();
        expect(element.formError).toContain(`${label} 端口`);
        expect(authFetch.mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method))).toHaveLength(0);
      }
      await fill(element, label, label === 'SNMP' ? '1161' : '2222');
    }
    await element.saveDevice();
    const writes = authFetch.mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method));
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0][1].body)).toMatchObject({ snmpPort: 1161, sshPort: 2222 });
  });
  it.each(['1', '65535'])('saves valid boundary port %s as a number', async value => {
    const element = await editor(true);
    await fill(element, 'SNMP', value); await fill(element, 'SSH', value);
    await element.saveDevice();
    const write = authFetch.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(write?.[1].body)).toMatchObject({ snmpPort: Number(value), sshPort: Number(value) });
  });

  it('omits locked host, vendor, snmpPort, and collection interval when editing a HertzBeat-bound network device (#1254, #1265)', async () => {
    authFetch.mockImplementation(async (_url: string, init?: RequestInit) => response(init?.method === 'PUT' ? { id: 9 } : []));
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);
    element.openEdit({
      id: 9,
      name: 'core-sw',
      host: '192.0.2.90',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 2,
      collection_enabled: true,
      hertzbeat: {
        monitorId: 305,
        app: 'huawei_switch',
        syncStatus: 'synced',
        ownership: 'managed',
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: null,
      },
    });
    await settle(element);
    expect(element.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    expect(element.querySelector('[data-schedule-ownership="hertzbeat"]')?.textContent).toContain('HertzBeat');
    element.updateForm('name', 'core-sw-renamed');
    element.monitorInterval = '120'; // defensive check: ignored on bound edit
    element.monitorHost = '10.0.0.90';
    await element.saveDevice();

    const write = authFetch.mock.calls.find(([url, init]) => url === '/api/network-devices/9' && init?.method === 'PUT');
    expect(write).toBeTruthy();
    const body = JSON.parse(write?.[1].body);
    expect(body).toMatchObject({ name: 'core-sw-renamed', sshPort: 22, hertzbeat_monitor_host: '10.0.0.90' });
    expect(body).not.toHaveProperty('hertzbeat_collection_interval');
    expect(body).not.toHaveProperty('host');
    expect(body).not.toHaveProperty('vendor');
    expect(body).not.toHaveProperty('snmpPort');
  });

  it('distinguishes saved vs unsaved SNMP and SSH credential placeholders in edit mode (#1256)', async () => {
    authFetch.mockResolvedValue(response([]));
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    // Unsaved SNMP + unsaved SSH (e.g. adopted network device)
    element.openEdit({
      id: 10,
      name: 'adopted-sw',
      host: '192.0.2.91',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 2,
      collection_enabled: true,
      hasSnmpCredential: false,
      hasSshCredential: false,
    });
    await settle(element);
    expect(element.textContent).toContain('尚未保存 SNMP 凭据，请补录');
    expect(element.textContent).toContain('尚未保存 SSH 凭据');
    const unsavedCommunity = element.querySelector('app-form-field[label="Community"] input') as HTMLInputElement;
    const unsavedSsh = element.querySelector('app-form-field[label="SSH 密码"] input') as HTMLInputElement;
    expect(unsavedCommunity.placeholder).toBe('尚未保存凭据，请补录');
    expect(unsavedSsh.placeholder).toBe('尚未保存凭据，如需配置备份请补录');

    // Saved SNMPv3 + saved SSH password (and switching SSH auth mode to key)
    element.openEdit({
      id: 11,
      name: 'managed-sw',
      host: '192.0.2.92',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 3,
      collection_enabled: true,
      hasSnmpCredential: true,
      hasSshCredential: true,
      sshCredentialType: 'password',
    });
    await settle(element);
    expect(element.textContent).toContain('已保存 SNMP 凭据，全部留空沿用');
    expect(element.textContent).toContain('已保存 SSH 凭据，全部留空沿用');
    const authSecret = element.querySelector('app-form-field[label="认证密钥"] input') as HTMLInputElement;
    const savedSsh = element.querySelector('app-form-field[label="SSH 密码"] input') as HTMLInputElement;
    expect(authSecret.placeholder).toBe('已保存凭据，留空沿用');
    expect(savedSsh.placeholder).toBe('已保存凭据，留空沿用');

    element.querySelector('app-ssh-auth-selector').dispatchEvent(new CustomEvent('ssh-auth-change', { detail: { value: 'key' } }));
    await settle(element);
    const switchedKey = element.querySelector('app-form-field[label="SSH 私钥"] textarea') as HTMLTextAreaElement;
    expect(switchedKey.placeholder).toBe('已切换认证方式，请输入新的 SSH 私钥');
  });

  it('updates SNMPv3 username placeholder when switching from saved SNMPv2c to SNMPv3 during edit', async () => {
    authFetch.mockResolvedValue(response([]));
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    element.openEdit({
      id: 12,
      name: 'v2-switch',
      host: '192.0.2.93',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 2,
      collection_enabled: true,
      hasSnmpCredential: true,
      hasSshCredential: false,
    });
    await settle(element);

    const versionSelect = element.querySelector('app-form-field[label="SNMP 版本"] select') as HTMLSelectElement;
    versionSelect.value = '3';
    versionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle(element);

    const usernameInput = element.querySelector('app-form-field[label="SNMPv3 用户名"] input') as HTMLInputElement;
    expect(usernameInput.placeholder).toBe('已切换 SNMP 版本，请输入用户名');
    expect(usernameInput.placeholder).not.toContain('留空沿用');

    await element.saveDevice();
    expect(element.formError).toMatch(/SNMP/);
  });
});

describe('HertzBeat save sync toasts (#1266)', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
  });
  afterEach(() => document.body.replaceChildren());

  it.each([
    {
      label: 'Cisco SNMPv2c template restriction',
      vendor: 'cisco' as const,
      snmpVersion: 2 as const,
      extraForm: { community: 'readonly' },
      hertzbeat: { synced: false, syncStatus: 'none', warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' },
      expectedText: 'snmp_if_mib',
    },
    {
      label: 'Huawei SNMPv3 non-authPriv restriction',
      vendor: 'huawei' as const,
      snmpVersion: 3 as const,
      extraForm: { username: 'monitor', securityLevel: 'authNoPriv' as const, authSecret: 'auth-secret-123' },
      hertzbeat: { synced: false, syncStatus: 'none', warning: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' },
      expectedText: 'huawei_switch',
    },
    {
      label: 'missing SNMP credential warning',
      vendor: 'huawei' as const,
      snmpVersion: 2 as const,
      extraForm: { community: 'readonly' },
      hertzbeat: { synced: false, syncStatus: 'none', warning: 'SNMP_CREDENTIAL_REQUIRED' },
      expectedText: '缺少有效的 SNMP 凭据',
    },
    {
      label: 'monitor host denied warning',
      vendor: 'huawei' as const,
      snmpVersion: 2 as const,
      extraForm: { community: 'readonly' },
      hertzbeat: { synced: false, syncStatus: 'none', warning: 'MONITOR_HOST_DENIED' },
      expectedText: '安全策略拒绝',
    },
  ])('shows a warning toast on create when API returns $label', async ({ vendor, snmpVersion, extraForm, hertzbeat, expectedText }) => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices' && init?.method === 'POST') {
        return response({ id: 21, hertzbeat }, true, 201);
      }
      if (url === '/api/network-devices') return response([]);
      return response({});
    });
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    element.openCreate();
    element.form = {
      ...element.form,
      name: 'sw-warn',
      host: '192.0.2.100',
      vendor,
      snmpVersion,
      ...extraForm,
    };
    await element.saveDevice();

    expect(showToast).toHaveBeenCalledTimes(1);
    const [message, type] = showToast.mock.calls[0];
    expect(type).toBe('warning');
    expect(message).toContain('连接信息已保存');
    expect(message).toContain(expectedText);
  });

  it('shows warning toast for HERTZBEAT_DISABLED on bound device update', async () => {
    const boundDevice = {
      id: 31,
      name: 'core-sw',
      host: '192.0.2.101',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 2,
      collection_enabled: true,
      hasSnmpCredential: true,
      hasSshCredential: false,
      hertzbeat: {
        monitorId: 305,
        app: 'huawei_switch',
        syncStatus: 'synced',
        ownership: 'managed',
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: null,
      },
    };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices/31' && init?.method === 'PUT') {
        return response({
          ...boundDevice,
          hertzbeat: { ...boundDevice.hertzbeat, synced: false, warning: 'HERTZBEAT_DISABLED' },
        });
      }
      if (url === '/api/network-devices') return response([boundDevice]);
      return response({});
    });
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    element.openEdit(boundDevice);
    element.monitorInterval = '120';
    await element.saveDevice();

    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('HertzBeat 集成已禁用'),
      'warning',
    );
  });

  it('shows sync and binding-key rotation feedback when updating monitor target overrides', async () => {
    const boundDevice = {
      id: 32,
      name: 'edge-sw',
      host: '192.0.2.102',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 2,
      collection_enabled: true,
      hasSnmpCredential: true,
      hasSshCredential: false,
      hertzbeat: {
        monitorId: 306,
        app: 'huawei_switch',
        syncStatus: 'synced',
        ownership: 'managed',
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: null,
      },
    };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices/32' && init?.method === 'PUT') {
        return response({
          ...boundDevice,
          hertzbeat: {
            ...boundDevice.hertzbeat,
            monitorHost: '10.10.0.102',
            monitorPort: 1161,
            synced: true,
            bindingKeyRotated: true,
          },
        });
      }
      if (url === '/api/network-devices') return response([boundDevice]);
      return response({});
    });
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    element.openEdit(boundDevice);
    element.monitorHost = '10.10.0.102';
    element.monitorPort = '1161';
    await element.saveDevice();

    expect(showToast).toHaveBeenCalledTimes(1);
    const [message, type] = showToast.mock.calls[0];
    expect(type).toBe('success');
    expect(message).toContain('连接信息已保存');
    expect(message).toContain('已同步至 HertzBeat');
    expect(message).toContain('告警绑定键已旋转');
  });

  it('shows synced success and sync_failed warning consistently with other resource pages', async () => {
    const baseDevice = {
      id: 33,
      name: 'dist-sw',
      host: '192.0.2.103',
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei',
      snmpVersion: 2,
      collection_enabled: true,
      hasSnmpCredential: true,
      hasSshCredential: false,
    };

    // Case 1: synced = true
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices' && init?.method === 'POST') {
        return response({
          ...baseDevice,
          hertzbeat: { monitorId: 401, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null, synced: true },
        }, true, 201);
      }
      if (url === '/api/network-devices') return response([baseDevice]);
      return response({});
    });
    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);
    element.openCreate();
    element.form = { ...element.form, name: 'dist-sw', host: '192.0.2.103', vendor: 'huawei', snmpVersion: 2, community: 'readonly' };
    await element.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith('连接信息已保存，已同步至 HertzBeat', 'success');

    // Case 2: sync_failed with warning
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices/33' && init?.method === 'PUT') {
        return response({
          ...baseDevice,
          hertzbeat: { monitorId: 401, app: 'huawei_switch', syncStatus: 'sync_failed', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: 'HERTZBEAT_UPSTREAM_UNAVAILABLE', synced: false, warning: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' },
        });
      }
      if (url === '/api/network-devices') return response([baseDevice]);
      return response({});
    });
    element.openEdit(baseDevice);
    await element.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith(
      '连接信息已保存，但 无法连接 HertzBeat 服务或请求超时，请稍后重试。',
      'warning',
    );

    // Case 3: sync_failed fallback to lastError when warning is omitted
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices/33' && init?.method === 'PUT') {
        return response({
          ...baseDevice,
          hertzbeat: { monitorId: 401, app: 'huawei_switch', syncStatus: 'sync_failed', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: 'HERTZBEAT_AUTH_FAILED', synced: false },
        });
      }
      if (url === '/api/network-devices') return response([baseDevice]);
      return response({});
    });
    element.openEdit(baseDevice);
    await element.saveDevice();
    expect(showToast).toHaveBeenLastCalledWith(
      '连接信息已保存，但 HertzBeat 认证失败，请在系统设置中核对账号密码或 API Token。',
      'warning',
    );
  });

  it('renders list-row sync retry/check buttons for sync_failed and creating devices, respects managedInventory and permissions, shows describeSyncToast feedback, and refreshes (#1267)', async () => {
    localStorage.setItem('permissions', JSON.stringify(['network_devices:view', 'network_devices:manage']));
    readCurrentPermissions.mockResolvedValue(['network_devices:view', 'network_devices:manage']);
    const makeDevice = (id: number, name: string, syncStatus: 'none' | 'creating' | 'synced' | 'sync_failed') => ({
      id,
      name,
      host: `192.0.2.${id}`,
      snmp_port: 161,
      ssh_port: 22,
      vendor: 'huawei' as const,
      snmpVersion: 2 as const,
      status: 'online' as const,
      collection_enabled: true,
      hasSnmpCredential: true,
      hasSshCredential: false,
      last_check_at: null,
      hertzbeat: {
        monitorId: syncStatus === 'synced' ? 600 + id : null,
        app: syncStatus === 'none' ? null : 'huawei_switch',
        syncStatus,
        ownership: syncStatus === 'none' ? 'none' : 'managed',
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: syncStatus === 'sync_failed' ? 'HERTZBEAT_UPSTREAM_UNAVAILABLE' : null,
      },
    });
    const devices = [
      makeDevice(41, 'sw-failed', 'sync_failed'),
      makeDevice(42, 'sw-creating', 'creating'),
      makeDevice(43, 'sw-unbound', 'none'),
      makeDevice(44, 'sw-synced', 'synced'),
    ];
    let managedInventory = true;
    let listReads = 0;
    let syncCalls = 0;
    let resolveSync!: (v: unknown) => void;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/network-devices') {
        listReads += 1;
        return response(devices);
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return response({ configured: managedInventory, managedInventory, uiOrigin: 'http://127.0.0.1:1157' });
      }
      if (url.endsWith('/monitoring-summary')) return response({ items: [] });
      if (url === '/api/monitoring/hertzbeat/resources/network-device/41/sync' && init?.method === 'POST') {
        syncCalls += 1;
        return new Promise((resolve) => { resolveSync = resolve; });
      }
      if (url === '/api/monitoring/hertzbeat/resources/network-device/42/sync' && init?.method === 'POST') {
        return response({ synced: false, syncStatus: 'none', warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' });
      }
      return response({});
    });

    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    const tableRoot = () => element.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot().querySelector('[data-resource-sync-id="41"]')).toBeTruthy());

    const retryBtn = tableRoot().querySelector('[data-resource-sync-id="41"]') as HTMLButtonElement;
    const checkBtn = tableRoot().querySelector('[data-resource-sync-id="42"]') as HTMLButtonElement;
    expect(retryBtn.textContent?.trim()).toBe('重试同步');
    expect(checkBtn.textContent?.trim()).toBe('核对监控');
    expect(tableRoot().querySelector('[data-resource-sync-id="43"]')).toBeNull();
    expect(tableRoot().querySelector('[data-resource-sync-id="44"]')).toBeNull();

    const readsBefore = listReads;
    retryBtn.click();
    await settle(element);
    await vi.waitFor(() => expect((tableRoot().querySelector('[data-resource-sync-id="41"]') as HTMLButtonElement).textContent?.trim()).toBe('同步中…'));
    expect((tableRoot().querySelector('[data-resource-sync-id="41"]') as HTMLButtonElement).disabled).toBe(true);
    expect((tableRoot().querySelector('[data-resource-sync-id="42"]') as HTMLButtonElement).disabled).toBe(true);
    (tableRoot().querySelector('[data-resource-sync-id="41"]') as HTMLButtonElement).click();
    expect(syncCalls).toBe(1);

    resolveSync(response({ synced: true, syncStatus: 'synced', monitorId: 641 }));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('监控状态已核对，已同步至 HertzBeat', 'success'));
    expect(listReads).toBeGreaterThan(readsBefore);
    expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/network-device/41/sync', { method: 'POST' });

    // Warning toast on precondition failure
    await settle(element);
    (tableRoot().querySelector('[data-resource-sync-id="42"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith(
      expect.stringContaining('snmp_if_mib 模板仅支持 SNMPv3 authPriv'),
      'warning',
    ));

    // managedInventory=false hides retry/check buttons
    managedInventory = false;
    await element.loadDevices();
    await settle(element);
    expect(tableRoot().querySelector('[data-resource-sync-id="41"]')).toBeNull();
    expect(tableRoot().querySelector('[data-resource-sync-id="42"]')).toBeNull();

    // managedInventory=true + read-only network_devices:view disables button and blocks POST
    managedInventory = true;
    localStorage.setItem('permissions', JSON.stringify(['network_devices:view']));
    readCurrentPermissions.mockResolvedValue(['network_devices:view']);
    authFetch.mockClear();
    await element.loadDevices();
    await settle(element);
    await vi.waitFor(() => expect(tableRoot().querySelector('[data-resource-sync-id="41"]')).toBeTruthy());
    const disabledBtn = tableRoot().querySelector('[data-resource-sync-id="41"]') as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(disabledBtn.title).toContain('网络设备管理权限');
    disabledBtn.click();
    await settle(element);
    expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/sync'))).toBe(false);
    readCurrentPermissions.mockResolvedValue([]);
    localStorage.clear();
  });

  it('shows inline 待补凭据 only when SNMP credential is missing and never renders 已导入', async () => {
    const devices = [
      {
        id: 51,
        name: 'sw-missing-snmp',
        host: '192.0.2.51',
        snmp_port: 161,
        ssh_port: 22,
        vendor: 'huawei',
        snmpVersion: 2,
        status: 'online',
        collection_enabled: true,
        hasSnmpCredential: false,
        hasSshCredential: false,
        last_check_at: null,
        hertzbeat: {
          monitorId: 701,
          app: 'huawei_switch',
          syncStatus: 'synced',
          ownership: 'adopted',
          collectionInterval: 60,
          monitorHost: null,
          monitorPort: null,
          lastError: null,
        },
      },
      {
        id: 52,
        name: 'sw-snmp-only',
        host: '192.0.2.52',
        snmp_port: 161,
        ssh_port: 22,
        vendor: 'huawei',
        snmpVersion: 2,
        status: 'online',
        collection_enabled: true,
        hasSnmpCredential: true,
        hasSshCredential: false,
        last_check_at: null,
        hertzbeat: {
          monitorId: 702,
          app: 'huawei_switch',
          syncStatus: 'synced',
          ownership: 'adopted',
          collectionInterval: 60,
          monitorHost: null,
          monitorPort: null,
          lastError: null,
        },
      },
    ];
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/network-devices') return response(devices);
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return response({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      }
      if (url.endsWith('/monitoring-summary')) return response({ items: [] });
      return response({});
    });

    const element = document.createElement('network-devices-page') as any;
    document.body.append(element);
    await settle(element);

    const tableRoot = () => element.querySelector('resource-metrics-table').shadowRoot;
    await vi.waitFor(() => expect(tableRoot().querySelectorAll('tbody tr').length).toBe(2));
    const rows = [...tableRoot().querySelectorAll('tbody tr')];
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).toContain('待补凭据');
    expect(rows[0].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
    expect(rows[1].querySelector('.resource-name-cell')?.textContent).not.toContain('待补凭据');
    expect(rows[1].querySelector('.resource-name-cell')?.textContent).not.toContain('已导入');
  });
});
