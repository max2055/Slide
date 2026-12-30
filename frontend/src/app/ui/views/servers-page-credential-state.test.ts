import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResponse } from "../../../testing/test-harness.ts";

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock("../../../api/index.js", () => ({ authFetch }));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));
import "./servers-page.js";

const makeServer = (overrides: Record<string, unknown> = {}) => ({
  id: 7, host: "192.0.2.80", port: 22, label: "prod-app-01", os_type: "rhel",
  credential_type: "password" as "password" | "key", status: "online", last_check_at: null,
  collection_enabled: true, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
  host_key_fingerprint: "", hasCredential: true, credentialUsable: true, ...overrides,
});
const credCtrl = (el: HTMLElement) => el.shadowRoot!.querySelector<HTMLInputElement | HTMLTextAreaElement>('[name="credential_value"]')!;
const credField = (el: HTMLElement) => credCtrl(el).closest("app-form-field") as HTMLElement & { label: string; hint: string; required: boolean };
const putBodies = () => authFetch.mock.calls.filter(c => c[1]?.method === "PUT").map(c => JSON.parse(String(c[1].body)) as Record<string, unknown>);

async function mountPage(
  list: Array<ReturnType<typeof makeServer>>,
  detailById: Record<number, Record<string, unknown>> = {},
  extraHandler?: (url: string, init?: RequestInit) => Response | undefined,
) {
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const custom = extraHandler?.(String(url), init);
    if (custom) return custom;
    if (init?.method === "PUT") return jsonResponse({ message: "更新成功" });
    if (url === "/api/servers") return jsonResponse(list);
    const m = /^\/api\/servers\/(\d+)$/.exec(String(url));
    return jsonResponse(m ? detailById[Number(m[1])] ?? { credential_username: "ops" } : {});
  });
  const el = document.createElement("servers-page") as any;
  document.body.append(el); await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete;
  return el;
}

describe("servers-page edit credential state (#1256)", () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); localStorage.setItem("permissions", JSON.stringify(["servers:view", "servers:manage"])); });
  afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

  it("handles saved password preserve/overwrite and key <-> password auth switching", async () => {
    const rPwd = makeServer({ id: 101 });
    const rKey = makeServer({ id: 102, credential_type: "key", host_key_fingerprint: `SHA256:${"A".repeat(43)}`, ssh_trust_mode: "pinned" });
    const el = await mountPage([rPwd, rKey], { 101: { ...rPwd, credential_username: "ops" }, 102: { ...rKey, credential_username: "deploy" } });

    await el._openEditDialog(rPwd); await el.updateComplete;
    expect([credCtrl(el).tagName, (credCtrl(el) as HTMLInputElement).type, credCtrl(el).value, credField(el).label, credCtrl(el).placeholder, el.shadowRoot!.querySelector("[data-credential-state]")])
      .toEqual(["INPUT", "password", "************", "SSH 密码（已保存，留空沿用）", "已保存凭据，留空沿用", null]);
    expect(credField(el).hint).toContain("当前已保存SSH 密码，留空将沿用原凭据");

    el._updateForm("label", "renamed-server"); await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "renamed-server" });
    expect(putBodies()[0]).not.toHaveProperty("credential_value");
    expect(putBodies()[0]).not.toHaveProperty("credential_username");

    const nextVal = ["next", "ssh", "val"].join("-");
    await el._openEditDialog(rPwd); await el.updateComplete;
    el._updateForm("credential_value", nextVal); await el._handleSubmit();
    expect(putBodies()[1]).toMatchObject({ credential_username: "ops", credential_value: nextVal });

    // Saved private key + switch key -> password -> key
    authFetch.mockClear();
    await el._openEditDialog(rKey); await el.updateComplete;
    expect([credCtrl(el).tagName, credField(el).label, credCtrl(el).placeholder, el.shadowRoot!.querySelector("[data-credential-state]")]).toEqual(["TEXTAREA", "SSH 私钥（已保存，留空沿用）", "已保存私钥，留空沿用", null]);
    const sel = el.shadowRoot!.querySelector("app-ssh-auth-selector")!;
    sel.dispatchEvent(new CustomEvent("ssh-auth-change", { detail: { value: "password" } })); await el.updateComplete;
    expect([credCtrl(el).tagName, credField(el).label, credCtrl(el).placeholder, credField(el).required]).toEqual(["INPUT", "SSH 密码（需重新录入）", "已切换为密码认证，请输入新的 SSH 密码", true]);
    expect(el.shadowRoot!.querySelector('[data-credential-state="switched"]')?.textContent).toContain("已切换 SSH 认证方式，不能沿用原凭据");
    sel.dispatchEvent(new CustomEvent("ssh-auth-change", { detail: { value: "key" } })); await el.updateComplete;
    expect([credField(el).label, credCtrl(el).placeholder, el.shadowRoot!.querySelector("[data-credential-state]")]).toEqual(["SSH 私钥（已保存，留空沿用）", "已保存私钥，留空沿用", null]);
    el._updateForm("label", "key-server-metadata"); await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "key-server-metadata" });
    expect(putBodies()[0]).not.toHaveProperty("credential_value");
  });

  it("shows unsaved warning for adopted servers (preserving locked host/port) and rotation warning for unusable credentials", async () => {
    const adopted = makeServer({ id: 103, hasCredential: false, credentialUsable: false, hertzbeat: { monitorId: 501, app: "linux", syncStatus: "synced", ownership: "adopted", collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null } });
    const unusable = makeServer({ id: 104, hasCredential: true, credentialUsable: false });
    const el = await mountPage([adopted, unusable], { 103: { ...adopted, credential_username: "" }, 104: { ...unusable, credential_username: "" } });

    await el._openEditDialog(adopted); await el.updateComplete;
    expect([credField(el).label, credCtrl(el).placeholder, credCtrl(el).value]).toEqual(["SSH 密码（尚未保存）", "尚未保存凭据，请补录", ""]);
    expect(el.shadowRoot!.querySelector('[data-credential-state="unsaved"]')?.textContent).toMatch(/尚未保存凭据，请补录.*留空将保持为空/s);
    el._updateForm("label", "adopted-linux-renamed"); await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "adopted-linux-renamed" });
    for (const k of ["host", "port", "credential_value", "credential_username"]) expect(putBodies()[0]).not.toHaveProperty(k);

    authFetch.mockClear();
    await el._openEditDialog(unusable); await el.updateComplete;
    expect([credField(el).label, credCtrl(el).placeholder, credCtrl(el).value]).toEqual(["SSH 密码（已存凭据不可用）", "已存凭据不可解密/待轮换，请重新输入并保存", ""]);
    expect(el.shadowRoot!.querySelector('[data-credential-state="unusable"]')?.textContent).toContain("不可解密/待轮换");
    const recoveredVal = ["recovered", "ssh", "val"].join("-");
    el._updateForm("credential_username", "ops"); el._updateForm("credential_value", recoveredVal);
    await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ credential_username: "ops", credential_value: recoveredVal });
  });

  it("reveals saved password on eye toggle without marking dirty, strips mask on typing, and tests saved vs edited credentials", async () => {
    const savedSecret = ["stored", "slide", "ro", "val"].join("-");
    const rPwd = makeServer({ id: 201, host: "10.17.104.64", port: 22 });
    const el = await mountPage([rPwd], { 201: { ...rPwd, credential_username: "slide_ro" } }, (url, init) => {
      if (url === "/api/servers/201/reveal-credential" && init?.method === "POST") {
        return jsonResponse({ credential_type: "password", credential_username: "slide_ro", credential_value: savedSecret });
      }
      if (url === "/api/servers/201/test-connection" && init?.method === "POST") {
        return jsonResponse({ success: true, message: "连接成功：10.17.104.64:22" });
      }
      return undefined;
    });

    await el._openEditDialog(rPwd); await el.updateComplete;
    const eyeBtn = () => el.shadowRoot!.querySelector('[data-action="toggle-credential-visibility"]') as HTMLButtonElement;

    // Test connection before touching password uses /api/servers/201/test-connection without credential_value
    await el._handleTestConnection(); await el.updateComplete;
    const testCalls = () => authFetch.mock.calls.filter(c => c[0] === "/api/servers/201/test-connection");
    expect(testCalls()).toHaveLength(1);
    expect(JSON.parse(String(testCalls()[0][1].body))).toEqual({
      host: "10.17.104.64", port: 22, credential_type: "password", credential_username: "slide_ro",
    });
    expect(el._testConnectionMessage).toBe("连接成功：10.17.104.64:22");

    // Eye button reveals saved password on demand without marking form dirty
    eyeBtn().click();
    await vi.waitFor(() => expect((credCtrl(el) as HTMLInputElement).type).toBe("text"));
    expect(credCtrl(el).value).toBe(savedSecret);
    expect(el._hasBasicFormChanges()).toBe(false);

    // Toggling eye off clears revealed plaintext from DOM and returns to masked placeholder
    eyeBtn().click(); await el.updateComplete;
    expect([(credCtrl(el) as HTMLInputElement).type, credCtrl(el).value]).toEqual(["password", "************"]);

    // Saving metadata after revealing does not overwrite credential_value
    el._updateForm("label", "after-reveal");
    await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "after-reveal" });
    expect(putBodies()[0]).not.toHaveProperty("credential_value");

    // Reopening clears cached revealed secret and returns to masked default
    await el._openEditDialog(rPwd); await el.updateComplete;
    expect([(credCtrl(el) as HTMLInputElement).type, credCtrl(el).value]).toEqual(["password", "************"]);

    // Typing over masked placeholder strips mask cleanly and sends new credential_value on test-connection
    const input = credCtrl(el) as HTMLInputElement;
    input.value = "************new-val";
    input.dispatchEvent(new Event("input"));
    await el.updateComplete;
    expect([input.value, el._form.credential_value]).toEqual(["new-val", "new-val"]);
    await el._handleTestConnection();
    expect(JSON.parse(String(testCalls()[1][1].body))).toMatchObject({ credential_value: "new-val" });

    // Add mode toggles eye locally without calling reveal API
    authFetch.mockClear();
    el._openAddDialog(); await el.updateComplete;
    expect([(credCtrl(el) as HTMLInputElement).type, credCtrl(el).value]).toEqual(["password", ""]);
    eyeBtn().click(); await el.updateComplete;
    expect((credCtrl(el) as HTMLInputElement).type).toBe("text");
    expect(authFetch).not.toHaveBeenCalled();
  });

  it("omits unchanged pending/null ssh_trust_mode on metadata edits and test-connection, and auto-promotes pending when pinning a fingerprint", async () => {
    const legacyPending = makeServer({ id: 301, credential_type: "key", host_key_fingerprint: "", ssh_trust_mode: "pending" });
    const legacyNull = makeServer({ id: 302, credential_type: "key", host_key_fingerprint: "", ssh_trust_mode: null });
    const el = await mountPage([legacyPending, legacyNull], {
      301: { ...legacyPending, credential_username: "ops" },
      302: { ...legacyNull, credential_username: "ops" },
    }, (url, init) => {
      if (url === "/api/servers/302/test-connection" && init?.method === "POST") {
        return jsonResponse({ success: true, message: "连接成功" });
      }
      return undefined;
    });

    // Metadata-only edit on legacy pending key server omits ssh_trust_mode & credential_type
    await el._openEditDialog(legacyPending); await el.updateComplete;
    el._updateForm("label", "pending-renamed");
    await el._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "pending-renamed" });
    expect(putBodies()[0]).not.toHaveProperty("ssh_trust_mode");
    expect(putBodies()[0]).not.toHaveProperty("credential_type");

    // Entering a fingerprint on a legacy pending key server auto-promotes ssh_trust_mode to pinned
    const fp = `SHA256:${"B".repeat(43)}`;
    await el._openEditDialog(legacyPending); await el.updateComplete;
    el._updateForm("host_key_fingerprint", fp);
    await el._handleSubmit();
    expect(putBodies()[1]).toMatchObject({ host_key_fingerprint: fp, ssh_trust_mode: "pinned" });

    // Testing connection on legacy null-mode key server omits ssh_trust_mode so saved-credential test does not trip downgrade check
    await el._openEditDialog(legacyNull); await el.updateComplete;
    await el._handleTestConnection();
    const testCall = authFetch.mock.calls.find(c => c[0] === "/api/servers/302/test-connection");
    expect(testCall).toBeDefined();
    expect(JSON.parse(String(testCall![1].body))).not.toHaveProperty("ssh_trust_mode");
  });
});
