import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock("../../../api/index.js", () => ({ authFetch }));
vi.mock("../components/app-toast-container.js", () => ({ showToast }));

import "./servers-page.js";

function makeServer(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    host: "192.0.2.80",
    port: 22,
    label: "prod-app-01",
    os_type: "rhel",
    credential_type: "password" as "password" | "key",
    status: "online",
    last_check_at: null,
    collection_enabled: true,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    host_key_fingerprint: "",
    hasCredential: true,
    credentialUsable: true,
    ...overrides,
  };
}

function credentialControl(element: HTMLElement): HTMLInputElement | HTMLTextAreaElement {
  const control = element.shadowRoot!.querySelector<HTMLInputElement | HTMLTextAreaElement>('[name="credential_value"]');
  if (!control) throw new Error("SSH 凭据输入控件不存在");
  return control;
}

function credentialField(element: HTMLElement): HTMLElement & { label: string; hint: string; required: boolean } {
  const field = credentialControl(element).closest("app-form-field") as any;
  if (!field) throw new Error("SSH 凭据 app-form-field 不存在");
  return field;
}

function putBodies(): Array<Record<string, unknown>> {
  return authFetch.mock.calls
    .filter((call) => call[1]?.method === "PUT")
    .map((call) => JSON.parse(String(call[1].body)) as Record<string, unknown>);
}

async function mountPage(
  list: Array<ReturnType<typeof makeServer>>,
  detailById: Record<number, Record<string, unknown>> = {},
) {
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") return { ok: true, status: 200, json: async () => ({ message: "更新成功" }) };
    if (url === "/api/servers") return { ok: true, status: 200, json: async () => list };
    const match = /^\/api\/servers\/(\d+)$/.exec(String(url));
    if (match) {
      const id = Number(match[1]);
      return { ok: true, status: 200, json: async () => detailById[id] ?? { credential_username: "ops" } };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  const element = document.createElement("servers-page") as any;
  document.body.append(element);
  await element.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await element.updateComplete;
  return element;
}

describe("servers-page edit credential state (#1256)", () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
    localStorage.setItem("permissions", JSON.stringify(["servers:view", "servers:manage"]));
  });

  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it("shows saved password state, omits blank credential on save, and submits replacement password", async () => {
    const row = makeServer({ id: 101, credential_type: "password", hasCredential: true, credentialUsable: true });
    const element = await mountPage([row], {
      101: { ...row, credential_username: "ops", hasCredential: true, credentialUsable: true },
    });

    await element._openEditDialog(row);
    await element.updateComplete;

    const field = credentialField(element);
    const control = credentialControl(element);
    expect(control.tagName).toBe("INPUT");
    expect(control.value).toBe("");
    expect(field.label).toBe("SSH 密码（已保存，留空沿用）");
    expect(control.placeholder).toBe("已保存凭据，留空沿用");
    expect(field.hint).toContain("当前已保存SSH 密码，留空将沿用原凭据");
    expect(element.shadowRoot!.querySelector("[data-credential-state]")).toBeNull();

    // Blank submit preserves saved credential
    element._updateForm("label", "renamed-server");
    await element._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "renamed-server" });
    expect(putBodies()[0]).not.toHaveProperty("credential_value");
    expect(putBodies()[0]).not.toHaveProperty("credential_username");

    // Non-empty password overwrites saved credential
    const nextSecret = ["next", "ssh", "secret"].join("-");
    await element._openEditDialog(row);
    await element.updateComplete;
    element._updateForm("credential_value", nextSecret);
    await element._handleSubmit();
    expect(putBodies()[1]).toMatchObject({ credential_username: "ops", credential_value: nextSecret });
  });

  it("shows saved private key state and updates guidance cleanly when switching auth modes", async () => {
    const row = makeServer({
      id: 102,
      credential_type: "key",
      host_key_fingerprint: `SHA256:${"A".repeat(43)}`,
      ssh_trust_mode: "pinned",
      hasCredential: true,
      credentialUsable: true,
    });
    const element = await mountPage([row], {
      102: { ...row, credential_username: "deploy", hasCredential: true, credentialUsable: true },
    });

    await element._openEditDialog(row);
    await element.updateComplete;

    expect(credentialControl(element).tagName).toBe("TEXTAREA");
    expect(credentialField(element).label).toBe("SSH 私钥（已保存，留空沿用）");
    expect(credentialControl(element).placeholder).toBe("已保存私钥，留空沿用");
    expect(element.shadowRoot!.querySelector("[data-credential-state]")).toBeNull();

    // Switch key -> password during edit: must NOT mislead with "留空沿用"
    const selector = element.shadowRoot!.querySelector("app-ssh-auth-selector")!;
    selector.dispatchEvent(new CustomEvent("ssh-auth-change", { detail: { value: "password" } }));
    await element.updateComplete;

    expect(credentialControl(element).tagName).toBe("INPUT");
    expect(credentialField(element).label).toBe("SSH 密码（需重新录入）");
    expect(credentialControl(element).placeholder).toBe("已切换为密码认证，请输入新的 SSH 密码");
    expect(credentialField(element).required).toBe(true);
    const switchedNote = element.shadowRoot!.querySelector('[data-credential-state="switched"]');
    expect(switchedNote?.textContent).toContain("已切换 SSH 认证方式，不能沿用原凭据");

    // Switching back to key restores saved-key guidance
    selector.dispatchEvent(new CustomEvent("ssh-auth-change", { detail: { value: "key" } }));
    await element.updateComplete;
    expect(credentialField(element).label).toBe("SSH 私钥（已保存，留空沿用）");
    expect(credentialControl(element).placeholder).toBe("已保存私钥，留空沿用");
    expect(element.shadowRoot!.querySelector("[data-credential-state]")).toBeNull();

    // Blank submit keeps saved SSH key untouched
    element._updateForm("label", "key-server-metadata");
    await element._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "key-server-metadata" });
    expect(putBodies()[0]).not.toHaveProperty("credential_value");
  });

  it("shows unsaved credential warning for adopted server without credentials and preserves bound host/port omission", async () => {
    const adoptedRow = makeServer({
      id: 103,
      credential_type: "password",
      hasCredential: false,
      credentialUsable: false,
      hertzbeat: {
        monitorId: 501,
        app: "linux",
        syncStatus: "synced",
        ownership: "adopted",
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: null,
      },
    });
    const element = await mountPage([adoptedRow], {
      103: { ...adoptedRow, credential_username: "", hasCredential: false, credentialUsable: false },
    });

    await element._openEditDialog(adoptedRow);
    await element.updateComplete;

    expect(credentialField(element).label).toBe("SSH 密码（尚未保存）");
    expect(credentialControl(element).placeholder).toBe("尚未保存凭据，请补录");
    expect(credentialControl(element).value).toBe("");
    const unsavedNote = element.shadowRoot!.querySelector('[data-credential-state="unsaved"]');
    expect(unsavedNote?.textContent).toContain("尚未保存凭据，请补录");
    expect(unsavedNote?.textContent).toContain("留空将保持为空");

    // Blank metadata submit works for adopted server and omits locked host/port & blank credential
    element._updateForm("label", "adopted-linux-renamed");
    await element._handleSubmit();
    expect(putBodies()[0]).toMatchObject({ label: "adopted-linux-renamed" });
    expect(putBodies()[0]).not.toHaveProperty("host");
    expect(putBodies()[0]).not.toHaveProperty("port");
    expect(putBodies()[0]).not.toHaveProperty("credential_value");
    expect(putBodies()[0]).not.toHaveProperty("credential_username");
  });

  it("shows rotation-required warning when backend detail reports hasCredential=true and credentialUsable=false", async () => {
    const row = makeServer({ id: 104, credential_type: "password", hasCredential: true, credentialUsable: false });
    const element = await mountPage([row], {
      104: { ...row, credential_username: "", hasCredential: true, credentialUsable: false },
    });

    await element._openEditDialog(row);
    await element.updateComplete;

    expect(credentialField(element).label).toBe("SSH 密码（已存凭据不可用）");
    expect(credentialControl(element).placeholder).toBe("已存凭据不可解密/待轮换，请重新输入并保存");
    expect(credentialControl(element).value).toBe("");
    const unusableNote = element.shadowRoot!.querySelector('[data-credential-state="unusable"]');
    expect(unusableNote?.textContent).toContain("不可解密/待轮换");

    // Entering replacement username and password saves cleanly
    const replacementSecret = ["recovered", "ssh", "secret"].join("-");
    element._updateForm("credential_username", "ops");
    element._updateForm("credential_value", replacementSecret);
    await element._handleSubmit();
    expect(putBodies()[0]).toMatchObject({
      credential_username: "ops",
      credential_value: replacementSecret,
    });
  });
});
