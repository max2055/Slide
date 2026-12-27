import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settle } from "../../../testing/test-harness.ts";

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock("../../../api/index.js", () => ({ authFetch }));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));

import "./servers-page.js";

const okRes = (body: unknown, ok = true, status = ok ? 200 : 503) => ({ ok, status, json: async () => body });
const server = (osType: string | null, overrides: Record<string, unknown> = {}) => ({
  id: 7, host: "192.0.2.80", port: 22, label: "原标签", os_type: osType,
  credential_type: "password", status: "offline", last_check_at: null,
  collection_enabled: false, created_at: "2026-11-10T00:00:00Z", updated_at: "2026-11-10T00:00:00Z",
  host_key_fingerprint: "", ...overrides,
});

const osSelect = (el: HTMLElement) => {
  const sel = [...el.shadowRoot!.querySelectorAll("app-form-field")].find(c => (c as any).label === "操作系统")?.querySelector("select");
  if (!sel) throw new Error("操作系统下拉框不存在");
  return sel;
};
const putBodies = () => authFetch.mock.calls.filter(c => c[1]?.method === "PUT").map(c => JSON.parse(c[1].body) as Record<string, unknown>);

async function mount(list: ReturnType<typeof server>[] = []) {
  authFetch.mockImplementation(async (url: string) => {
    if (url === "/api/servers") return okRes(list);
    if (String(url).startsWith("/api/servers/")) return okRes({ credential_username: "ops" });
    return okRes({});
  });
  const el = document.createElement("servers-page") as any;
  document.body.append(el);
  await new Promise(r => setTimeout(r, 0));
  await settle(el);
  return el;
}

const openEdit = async (el: any, row: ReturnType<typeof server>) => { await el._openEditDialog(row); await el.updateComplete; };
const setInput = async (el: HTMLElement, placeholder: string, value: string) => {
  const input = [...el.shadowRoot!.querySelectorAll("input")].find(c => c.getAttribute("placeholder") === placeholder) as HTMLInputElement;
  input.value = value; input.dispatchEvent(new Event("input")); await (el as any).updateComplete;
};
const chooseOs = async (el: HTMLElement, value: string) => {
  const sel = osSelect(el);
  if (![...sel.options].some(o => o.value === value)) throw new Error(`missing option ${value}`);
  sel.value = value; sel.dispatchEvent(new Event("change")); await (el as any).updateComplete;
};

describe("servers-page preserves an unchanged operating system", () => {
  beforeEach(() => {
    authFetch.mockReset(); showToast.mockReset();
    localStorage.setItem("permissions", JSON.stringify(["servers:view", "servers:manage"]));
  });
  afterEach(() => { document.body.replaceChildren(); localStorage.removeItem("permissions"); });

  it("displays unknown, empty, canonical, and non-canonical OS options accurately without staging centos", async () => {
    const el = await mount();
    const canonical = ["kylin", "rhel", "centos", "ubuntu", "debian", "rocky", "almalinux", "openeuler", "anolis"];

    await openEdit(el, server("FreeBSD 14"));
    const s1 = osSelect(el);
    expect([s1.value, s1.selectedOptions[0]?.textContent, s1.labels?.[0]?.textContent]).toEqual(["FreeBSD 14", "FreeBSD 14", "操作系统"]);
    expect([...s1.options].map(o => o.value)).toEqual(["FreeBSD 14", ...canonical]);

    el._showDialog = false; await el.updateComplete;
    await openEdit(el, server(""));
    expect([osSelect(el).value, osSelect(el).selectedOptions[0]?.textContent]).toEqual(["", "未知"]);

    for (const osType of ["kylin", "rhel", "centos", "ubuntu", "debian"] as const) {
      await openEdit(el, server(osType, { id: osType.length }));
      expect(osSelect(el).value).toBe(osType);
      expect([...osSelect(el).options].map(o => o.value)).toEqual(canonical);
    }

    await openEdit(el, server("Ubuntu 22.04"));
    expect([osSelect(el).value, el._osTouched]).toEqual(["ubuntu", false]);

    await openEdit(el, server("CentOS Linux 7"));
    expect([osSelect(el).value, el._osTouched]).toEqual(["centos", false]);
  });

  it("omits unchanged os_type on edits (including touched-and-returned), sends explicit changes, and defaults new servers to centos", async () => {
    const el = await mount();
    const canonical = ["kylin", "rhel", "centos", "ubuntu", "debian", "rocky", "almalinux", "openeuler", "anolis"];

    // Label & host edits omit os_type
    await openEdit(el, server("freebsd"));
    await setInput(el, "例如：生产环境主服务器", "只改标签");
    await el._handleSubmit();
    await openEdit(el, server("freebsd"));
    await setInput(el, "192.168.1.100", "192.0.2.81");
    await el._handleSubmit();
    const bodies = putBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ label: "只改标签", host: "192.0.2.80" });
    expect(bodies[1]).toMatchObject({ host: "192.0.2.81", label: "原标签" });
    expect(bodies.every(b => !("os_type" in b))).toBe(true);
    expect(JSON.stringify(bodies)).not.toContain("centos");

    for (const osType of ["kylin", "rhel", "centos", "ubuntu", "RHEL 8", ""]) {
      authFetch.mockClear();
      await openEdit(el, server(osType));
      await setInput(el, "例如：生产环境主服务器", `标签-${osType || "empty"}`);
      await el._handleSubmit();
      expect(putBodies()[0]).not.toHaveProperty("os_type");
    }

    // Touch and return for unsupported ("freebsd") and empty ("")
    for (const orig of ["freebsd", ""]) {
      authFetch.mockClear();
      await openEdit(el, server(orig));
      await chooseOs(el, "rhel");
      expect([...osSelect(el).options].map(o => o.value)).toEqual([orig, ...canonical]);
      if (orig === "") expect(osSelect(el).selectedOptions[0]?.textContent).toBe("Red Hat Enterprise Linux");
      await chooseOs(el, orig);
      expect(osSelect(el).value).toBe(orig);
      await setInput(el, "例如：生产环境主服务器", "回到原系统");
      await el._handleSubmit();
      expect(putBodies()[0]).not.toHaveProperty("os_type");
      expect(putBodies()[0]).toMatchObject({ label: "回到原系统" });
    }

    // Explicit supported change + create default centos
    for (const [from, to] of [["freebsd", "kylin"], ["rhel", "centos"], ["centos", "ubuntu"]] as const) {
      authFetch.mockClear();
      await openEdit(el, server(from)); await chooseOs(el, to); await el._handleSubmit();
      expect(putBodies()[0]).toMatchObject({ os_type: to });
    }
    authFetch.mockClear();
    el._openAddDialog(); await el.updateComplete;
    expect(osSelect(el).value).toBe("centos");
    el._form = { ...el._form, host: "192.0.2.90", credential_username: "ops", credential_value: "secret" };
    await el._handleSubmit();
    expect(JSON.parse(authFetch.mock.calls.find(c => c[1]?.method === "POST")![1].body)).toMatchObject({ os_type: "centos", host: "192.0.2.90" });
  });

  it("preserves original OS option and request shape across failed saves, cancels cleanly, gates permissions, and locks HertzBeat-bound fields (#1254, #1265)", async () => {
    let puts = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return ++puts % 2 === 1 ? okRes({ error: "暂时失败" }, false, 503) : okRes({ message: "更新成功" });
      if (String(url).startsWith("/api/servers/")) return okRes({ credential_username: "ops" });
      return okRes([]);
    });
    const el = document.createElement("servers-page") as any;
    document.body.append(el); await el.updateComplete;

    // Retry unchanged OS after 503
    await openEdit(el, server("alpine"));
    await setInput(el, "例如：生产环境主服务器", "失败后重试");
    await el._handleSubmit();
    expect(showToast).toHaveBeenCalledWith("保存失败: 暂时失败", "error");
    expect([el._showDialog, osSelect(el).value]).toEqual([true, "alpine"]);
    await el._handleSubmit();
    expect(putBodies()).toHaveLength(2);
    expect(putBodies().every(b => !("os_type" in b))).toBe(true);

    // Return to original OS after failed change
    authFetch.mockClear();
    await openEdit(el, server("freebsd"));
    await chooseOs(el, "centos"); await setInput(el, "例如：生产环境主服务器", "失败后改回");
    await el._handleSubmit();
    expect([...osSelect(el).options].map(o => o.value)).toContain("freebsd");
    await chooseOs(el, "freebsd"); await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ os_type: "centos", label: "失败后改回" });
    expect(putBodies()[1]).not.toHaveProperty("os_type");

    // Cancel sends no PUT
    authFetch.mockClear();
    await openEdit(el, server("freebsd")); await chooseOs(el, "rhel");
    [...el.shadowRoot.querySelectorAll("button")].find((b: Element) => b.textContent?.trim() === "取消")!.click();
    await el.updateComplete;
    expect([putBodies(), el._showDialog]).toEqual([[], false]);
    el.remove();

    // Bound vs unbound server fields (#1254, #1265)
    const el2 = await mount();
    await openEdit(el2, server("rhel", { id: 17, hertzbeat: { monitorId: 91, app: "linux", syncStatus: "synced", ownership: "managed", collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null } }));
    expect(el2.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]')).toBeNull();
    expect(el2.shadowRoot.querySelector('[data-schedule-ownership="hertzbeat"]')?.textContent).toContain("HertzBeat");
    el2.monitorInterval = "180";
    await setInput(el2, "例如：生产环境主服务器", "已绑定仅改标签");
    await el2._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "已绑定仅改标签" });
    for (const k of ["host", "port", "hertzbeat_collection_interval"]) expect(putBodies()[0]).not.toHaveProperty(k);

    authFetch.mockClear();
    await openEdit(el2, server("rhel", { id: 18 }));
    const intIn = el2.shadowRoot.querySelector('input[aria-label="采集周期（秒）"]') as HTMLInputElement;
    intIn.value = "120"; intIn.dispatchEvent(new Event("input"));
    await setInput(el2, "192.168.1.100", "192.0.2.88");
    await el2._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ host: "192.0.2.88", port: 22, hertzbeat_collection_interval: 120 });
    el2.remove();

    // Without manage permission edit button disabled
    localStorage.setItem("permissions", JSON.stringify(["servers:view"]));
    const el3 = await mount([server("debian")]);
    el3._servers = [server("debian")]; el3._loading = false;
    await el3.requestUpdate(); await el3.updateComplete;
    const tbl = el3.shadowRoot.querySelector("resource-metrics-table"); await tbl.updateComplete;
    const editBtn = tbl.shadowRoot.querySelector("[data-resource-edit-id]") as HTMLButtonElement;
    expect([editBtn.disabled, editBtn.title]).toEqual([true, "需要服务器管理权限"]);
  });
});
