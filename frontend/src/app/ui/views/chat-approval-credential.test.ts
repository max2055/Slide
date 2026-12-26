import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "lit";
import * as apiModule from "../../../api/index.js";
import * as toast from "../components/app-toast-container.ts";
import { handleSendChat, type ChatHost } from "../app-chat.ts";
import { buildToolCardSidebarContent, extractToolCards } from "../chat/tool-cards.ts";
import { clearChatViewCaches, renderChat, type ChatProps } from "./chat.ts";
import type { ChatCredentialDialog } from "../components/chat-credential-dialog.ts";
import { jsonResponse, stubBrowserApis } from "../../../testing/test-harness.ts";

stubBrowserApis();

const noop = () => {};
const SECRET_FIELD_KEY = ["db", "Password"].join("");
const SECRET_FIXTURE = ["synthetic", "never", "render"].join("-");

function createApprovalToolMessage(overrides?: {
  approvalId?: string; toolName?: string; args?: Record<string, unknown>; expiresAt?: string;
  riskLevel?: "low" | "medium" | "high"; approvalScope?: "once" | "window" | "session";
  errorCode?: "APPROVAL_REQUIRED" | "APPROVAL_PENDING";
}) {
  const approvalId = overrides?.approvalId ?? "401";
  const toolName = overrides?.toolName ?? "slide_delete_database";
  const args: Record<string, unknown> = overrides?.args ?? { instance_id: 18, name: "prod-mysql-01", [SECRET_FIELD_KEY]: SECRET_FIXTURE };
  return {
    id: `msg-${approvalId}`, role: "tool", toolCallId: `call-${approvalId}`, toolName, timestamp: Date.now(),
    content: [
      { type: "tool_call", id: `call-${approvalId}`, name: toolName, args },
      {
        type: "tool_result", toolCallId: `call-${approvalId}`, name: toolName,
        text: JSON.stringify({
          success: false, errorCode: overrides?.errorCode ?? "APPROVAL_REQUIRED", error: "Tool access requires approval",
          data: { approvalId, expiresAt: overrides?.expiresAt ?? "2099-01-01T12:00:00.000Z", riskLevel: overrides?.riskLevel ?? "high", approvalScope: overrides?.approvalScope ?? "once" },
        }),
      },
    ],
  };
}

function mountChat(overrides: Partial<ChatProps> = {}) {
  const root = document.body.appendChild(document.createElement("div"));
  let props: ChatProps = {
    sessionKey: "session-alpha", onSessionKeyChange: noop, thinkingLevel: null, showThinking: false,
    showToolCalls: true, loading: false, sending: false, messages: [], toolMessages: [], streamSegments: [],
    stream: null, streamStartedAt: null, draft: "", queue: [], connected: true, canSend: true,
    disabledReason: null, error: null, lastError: null, sessions: null, focusMode: false,
    assistantName: "Slide", assistantAvatar: null, onRefresh: noop, onToggleFocusMode: noop,
    onDraftChange: noop, onSend: noop, onQueueRemove: noop, onNewSession: noop,
    agentsList: null, currentAgentId: "main", onAgentChange: noop,
    ...overrides,
    onRequestUpdate: () => rerender(),
  };
  const rerender = () => render(renderChat(props), root);
  rerender();
  return { root, update: (next: Partial<ChatProps>) => { props = { ...props, ...next }; rerender(); } };
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); clearChatViewCaches(); });
afterEach(() => { clearChatViewCaches(); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("Chat inline tool approval card (#1186 PR 5)", () => {
  it("renders redacted summary, keeps expanded card and sidebar redacted, and blocks actions without approval:approve", () => {
    const msg = createApprovalToolMessage();
    const { root } = mountChat({ permissions: new Set(["chat:view", "approval:view"]), autoExpandToolCalls: true, messages: [msg] });
    const panel = root.querySelector<HTMLElement>(".chat-tool-approval")!;
    expect(panel).toBeTruthy();
    for (const s of ["slide_delete_database", "#401", "prod-mysql-01", "[已脱敏]", "approval:approve"]) expect(panel.textContent).toContain(s);
    expect(panel.querySelector("[data-approval-action='approve-continue']")).toBeNull();
    expect(root.textContent).not.toContain(SECRET_FIXTURE);
    const cards = extractToolCards(msg);
    expect(cards).toHaveLength(1);
    const sidebarMarkdown = buildToolCardSidebarContent(cards[0]);
    expect(sidebarMarkdown).toContain("[已脱敏]");
    expect(sidebarMarkdown).not.toContain(SECRET_FIXTURE);
  });

  it("approves inline and automatically triggers continuation with approvalId while preserving draft", async () => {
    const onSendMessage = vi.fn().mockResolvedValue("sent");
    const notify = vi.spyOn(toast, "showToast").mockImplementation(noop);
    const fetchSpy = vi.spyOn(apiModule, "authFetch").mockResolvedValueOnce(jsonResponse({ success: true, approvalId: "401", status: "approved" }));
    const { root } = mountChat({ permissions: new Set(["chat:view", "approval:approve"]), messages: [createApprovalToolMessage()], onSendMessage });

    const noteInput = root.querySelector<HTMLInputElement>(".chat-tool-approval__note")!;
    noteInput.value = "确认删除测试库"; noteInput.dispatchEvent(new Event("input"));
    root.querySelector<HTMLButtonElement>("[data-approval-action='approve-continue']")!.click();
    await vi.waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

    expect(fetchSpy).toHaveBeenCalledWith("/api/agent/approvals/401/review", expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "approve", note: "确认删除测试库" }) }));
    expect(onSendMessage).toHaveBeenCalledWith(expect.stringContaining('approvalId="401"'), { restoreDraft: true });
    expect(root.querySelector(".chat-tool-approval")?.getAttribute("data-approval-status")).toBe("approved");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("已批准"), "success");
  });

  it("handles failed and unconfirmed continuation sends accurately (including real handleSendChat offline return)", async () => {
    const offlineHost = {
      client: null, chatMessages: [], chatStream: null, connected: false, chatMessage: "", chatAttachments: [],
      chatQueue: [], chatRunId: null, chatSending: false, sessionKey: "s-offline", basePath: "", hello: null,
      chatAvatarUrl: null, chatModelOverrides: {}, chatModelsLoading: false, chatModelCatalog: [], refreshSessionsAfterChat: new Set<string>(),
    } as unknown as ChatHost;
    expect(await handleSendChat(offlineHost, "continue")).toBe("failed");

    const notify = vi.spyOn(toast, "showToast").mockImplementation(noop);
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    const sendFailed = vi.fn().mockResolvedValue("failed");
    const { root, update } = mountChat({ permissions: new Set(["chat:view", "approval:approve"]), messages: [createApprovalToolMessage({ approvalId: "411" })], onSendMessage: sendFailed });

    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, approvalId: "411", status: "approved" }));
    root.querySelector<HTMLButtonElement>('[data-approval-id="411"] [data-approval-action="approve-continue"]')!.click();
    await vi.waitFor(() => expect(sendFailed).toHaveBeenCalledTimes(1));
    expect(root.querySelector('[data-approval-id="411"] [data-approval-action="continue"]')).toBeTruthy();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("未发送成功"), "warning");

    const sendUnconfirmed = vi.fn().mockResolvedValue("unconfirmed");
    update({ messages: [createApprovalToolMessage({ approvalId: "412" })], onSendMessage: sendUnconfirmed });
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, approvalId: "412", status: "approved" }));
    root.querySelector<HTMLButtonElement>('[data-approval-id="412"] [data-approval-action="approve-continue"]')!.click();
    await vi.waitFor(() => expect(sendUnconfirmed).toHaveBeenCalledTimes(1));
    expect(root.querySelector('[data-approval-id="412"] [data-approval-action="continue"]')).toBeNull();
    expect(root.querySelector('[data-approval-id="412"]')?.textContent).toContain("回执未知");
  });

  it("supports approve-only and reject flows without triggering continuation", async () => {
    const onSendMessage = vi.fn().mockResolvedValue("sent");
    vi.spyOn(toast, "showToast").mockImplementation(noop);
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    const { root } = mountChat({
      permissions: new Set(["chat:view", "approval:approve"]),
      messages: [createApprovalToolMessage({ approvalId: "501", toolName: "slide_update_db_config" }), createApprovalToolMessage({ approvalId: "502", toolName: "slide_delete_server" })],
      onSendMessage,
    });

    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, approvalId: "501", status: "approved" }));
    root.querySelector<HTMLButtonElement>('[data-approval-id="501"] [data-approval-action="approve-only"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-approval-id="501"]')?.getAttribute("data-approval-status")).toBe("approved"));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(root.querySelector('[data-approval-id="501"] [data-approval-action="continue"]')).toBeTruthy();

    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, approvalId: "502", status: "rejected" }));
    root.querySelector<HTMLButtonElement>('[data-approval-id="502"] [data-approval-action="reject"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-approval-id="502"]')?.getAttribute("data-approval-status")).toBe("rejected"));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(root.querySelector('[data-approval-id="502"] [data-approval-action="approve-continue"]')).toBeNull();
  });

  it("blocks automatic replay on 503 unknown receipt, reconciles via pending read, and guards cross-session in-flight reviews", async () => {
    const onSendMessage = vi.fn().mockResolvedValue("sent");
    vi.spyOn(toast, "showToast").mockImplementation(noop);
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    const { root } = mountChat({ permissions: new Set(["chat:view", "approval:approve", "approval:view"]), messages: [createApprovalToolMessage({ approvalId: "601" })], onSendMessage });

    fetchSpy.mockResolvedValueOnce(jsonResponse({ reasonCode: "AGENT_APPROVAL_REVIEW_FAILED" }, 503));
    root.querySelector<HTMLButtonElement>("[data-approval-action='approve-continue']")!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-approval-id="601"]')?.getAttribute("data-approval-status")).toBe("unknown"));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockResolvedValueOnce(jsonResponse({ approvals: [{ id: "601", status: "pending" }] }));
    root.querySelector<HTMLButtonElement>("[data-approval-action='reconcile']")!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-approval-id="601"]')?.getAttribute("data-approval-status")).toBe("idle"));
    expect(onSendMessage).not.toHaveBeenCalled();

    // Session switch mid-flight must not send continuation to the new session
    let resolveReview!: (res: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(r => { resolveReview = r; }));
    const m2 = mountChat({ sessionKey: "session-one", permissions: new Set(["chat:view", "approval:approve"]), messages: [createApprovalToolMessage({ approvalId: "701" })], onSendMessage });
    m2.root.querySelector<HTMLButtonElement>("[data-approval-action='approve-continue']")!.click();
    await Promise.resolve();
    m2.update({ sessionKey: "session-two", messages: [] });
    resolveReview(jsonResponse({ success: true, approvalId: "701", status: "approved" }));
    await new Promise(r => setTimeout(r, 20));
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("marks expired, split-message consumed, and execution-unknown approvals accurately without misleading actions", () => {
    const now = Date.now();
    const { root } = mountChat({
      permissions: new Set(["chat:view", "approval:approve"]),
      messages: [
        createApprovalToolMessage({ approvalId: "801", expiresAt: "2020-01-01T00:00:00.000Z" }),
        createApprovalToolMessage({ approvalId: "802" }),
        { id: "msg-call-802", role: "assistant", timestamp: now + 500, content: [{ type: "tool_call", id: "call-802-exec", name: "slide_delete_database", args: { instance_id: 18, approvalId: "802" } }] },
        { id: "msg-res-802", role: "tool", toolCallId: "call-802-exec", toolName: "slide_delete_database", timestamp: now + 600, content: JSON.stringify({ success: true }) },
        createApprovalToolMessage({ approvalId: "803" }),
        { id: "msg-call-803", role: "assistant", timestamp: now + 700, content: [{ type: "tool_call", id: "call-803-exec", name: "slide_delete_database", args: { instance_id: 19, approvalId: "803" } }] },
        { id: "msg-res-803", role: "tool", toolCallId: "call-803-exec", toolName: "slide_delete_database", toolOutcome: "unknown", timestamp: now + 800, content: "interrupted" },
      ],
    });

    expect(root.querySelector('[data-approval-id="801"]')?.getAttribute("data-approval-status")).toBe("expired");
    expect(root.querySelector('[data-approval-id="801"] [data-approval-action="approve-continue"]')).toBeNull();
    expect(root.querySelector('[data-approval-id="802"]')?.getAttribute("data-approval-status")).toBe("approved");
    expect(root.querySelector('[data-approval-id="802"] [data-approval-action="continue"]')).toBeNull();
    const card803 = root.querySelector('[data-approval-id="803"]');
    expect(card803?.getAttribute("data-approval-status")).toBe("unknown");
    expect(card803?.textContent).toContain("后续执行结果未知");
    expect(card803?.querySelector('[data-approval-action="reconcile"]')).toBeNull();
  });
});

describe("Chat secure credential_ref dialog (#1186 PR 5)", () => {
  it("hides credential toolbar trigger without permissions and scopes shortcuts per tool", () => {
    const { root, update } = mountChat({ permissions: new Set(["chat:view"]) });
    expect(root.querySelector("[data-chat-credential-trigger]")).toBeNull();

    update({
      permissions: new Set(["chat:view", "instance:create"]),
      messages: [{ id: "msg-srv-denied", role: "tool", toolCallId: "call-srv-1", toolName: "slide_update_server", timestamp: Date.now(), content: JSON.stringify({ success: false, errorCode: "PLAINTEXT_CREDENTIAL_DENIED" }) }],
    });
    expect(root.querySelector("[data-chat-credential-trigger]")).toBeTruthy();
    expect(root.querySelector("[data-credential-shortcut='slide_update_server']")).toBeNull();
  });

  it("opens from shortcut, issues credential_ref, scrubs secret immediately, and falls back to draft when direct send fails", async () => {
    let currentDraft = "请帮我更新服务器凭据";
    const onSendMessage = vi.fn().mockResolvedValue("failed");
    vi.spyOn(toast, "showToast").mockImplementation(noop);
    const syntheticSecret = ["synthetic", "ssh", "val", "999"].join("-");
    const fetchSpy = vi.spyOn(apiModule, "authFetch").mockResolvedValueOnce(jsonResponse({
      credentialRef: "ref-srv-778899", toolName: "slide_update_server", expiresAt: "2099-05-01T08:30:00.000Z",
    }, 201));

    let updateFn!: (next: Partial<ChatProps>) => void;
    const onDraftChange = vi.fn((next: string) => { currentDraft = next; updateFn({ draft: next }); });
    const { root, update } = mountChat({
      draft: currentDraft, permissions: new Set(["chat:view", "servers:manage"]),
      messages: [{
        id: "msg-cred-denied", role: "tool", toolCallId: "call-cred-1", toolName: "slide_update_server", timestamp: Date.now(),
        content: [
          { type: "tool_call", id: "call-cred-1", name: "slide_update_server", args: { server_id: 9 } },
          { type: "tool_result", toolCallId: "call-cred-1", name: "slide_update_server", text: JSON.stringify({ success: false, errorCode: "INVALID_CREDENTIAL_REF", error: "credential_ref 无效或已过期" }) },
        ],
      }],
      onDraftChange, onSendMessage, getDraft: () => currentDraft,
    });
    updateFn = update;

    expect(root.textContent).toContain("一次性凭据引用无效、已消费或已过期");
    root.querySelector<HTMLButtonElement>("[data-credential-shortcut='slide_update_server']")!.click();
    const dialog = root.querySelector<ChatCredentialDialog>("chat-credential-dialog")!;
    await dialog.updateComplete;
    expect(dialog.open).toBe(true);

    const input = dialog.shadowRoot!.querySelector<HTMLInputElement>("[data-cred-secret-input]")!;
    expect(input.type).toBe("password");
    input.value = syntheticSecret; input.dispatchEvent(new Event("input"));
    dialog.shadowRoot!.querySelector<HTMLButtonElement>("button.btn-primary")!.click();

    await vi.waitFor(async () => {
      await dialog.updateComplete;
      expect(dialog.shadowRoot!.querySelector("[data-issued-credential-ref]")?.textContent?.trim()).toBe("ref-srv-778899");
    });

    expect(fetchSpy).toHaveBeenCalledWith("/api/agent/credentials", expect.objectContaining({
      method: "POST", body: JSON.stringify({ toolName: "slide_update_server", secret: syntheticSecret, expiresInMs: 30 * 60_000 }),
    }));
    expect(dialog.shadowRoot!.textContent).not.toContain(syntheticSecret);
    expect(JSON.stringify(localStorage)).not.toContain(syntheticSecret);
    expect(JSON.stringify(sessionStorage)).not.toContain(syntheticSecret);

    Array.from(dialog.shadowRoot!.querySelectorAll<HTMLButtonElement>("button")).find(b => b.textContent?.includes("直接发送给助手"))!.click();
    await vi.waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1));
    expect(currentDraft).toContain("请帮我更新服务器凭据");
    expect(currentDraft).toContain('credential_ref="ref-srv-778899"');
    expect(currentDraft).not.toContain(syntheticSecret);
  });

  it("scrubs secret buffer on partial permission revocation and mid-flight unmount", async () => {
    const { root, update } = mountChat({ permissions: new Set(["chat:view", "servers:manage", "instance:create"]) });
    root.querySelector<HTMLButtonElement>("[data-chat-credential-trigger]")!.click();
    const dialog = root.querySelector<ChatCredentialDialog>("chat-credential-dialog")!;
    await dialog.updateComplete;
    const appDialog = dialog.shadowRoot!.querySelector("app-dialog[data-chat-credential-dialog]") as (HTMLElement & { updateComplete: Promise<boolean> }) | null;
    expect(appDialog).toBeTruthy();
    await appDialog!.updateComplete;
    const nativeDialog = appDialog!.shadowRoot!.querySelector<HTMLDialogElement>("dialog[role='dialog']");
    expect(nativeDialog?.getAttribute("aria-modal")).toBe("true");
    expect(nativeDialog?.getAttribute("aria-labelledby")).toBe("app-dialog-title");
    expect(appDialog!.shadowRoot!.querySelector("#app-dialog-title")?.textContent?.trim()).toBe("安全签发一次性凭据引用");

    const select = dialog.shadowRoot!.querySelector<HTMLSelectElement>("select.cred-form-select")!;
    select.value = "slide_add_server"; select.dispatchEvent(new Event("change"));
    await dialog.updateComplete;
    Array.from(dialog.shadowRoot!.querySelectorAll<HTMLButtonElement>(".cred-mode-btn")).find(b => b.textContent?.includes("私钥"))!.click();
    await dialog.updateComplete;

    const textarea = dialog.shadowRoot!.querySelector<HTMLTextAreaElement>("[data-cred-secret-textarea]")!;
    textarea.value = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----\nfake-pem"].join(" ");
    textarea.dispatchEvent(new Event("input"));

    update({ permissions: new Set(["chat:view", "instance:create"]) });
    await dialog.updateComplete;

    const input = dialog.shadowRoot!.querySelector<HTMLInputElement>("[data-cred-secret-input]")!;
    expect(input.value).toBe("");
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    dialog.shadowRoot!.querySelector<HTMLButtonElement>("button.btn-primary")!.click();
    await dialog.updateComplete;
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dialog.shadowRoot!.textContent).toContain("请输入凭据内容");

    let resolveCred!: (res: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(r => { resolveCred = r; }));
    input.value = "temp-midflight-val"; input.dispatchEvent(new Event("input"));
    dialog.shadowRoot!.querySelector<HTMLButtonElement>("button.btn-primary")!.click();
    await dialog.updateComplete;

    root.replaceChildren();
    resolveCred(jsonResponse({ credentialRef: "ref-stale", toolName: "slide_add_database", expiresAt: "2099-01-01T00:00:00.000Z" }, 201));
    await new Promise(r => setTimeout(r, 20));
    expect(dialog.shadowRoot!.querySelector("[data-issued-credential-ref]")).toBeNull();
  });

  it("supports one-click issue-and-send from the credential dialog while scrubbing plaintext immediately", async () => {
    const onSendMessage = vi.fn().mockResolvedValue("sent");
    vi.spyOn(toast, "showToast").mockImplementation(noop);
    const { root } = mountChat({
      permissions: new Set(["chat:view", "servers:manage"]),
      onSendMessage,
    });

    root.querySelector<HTMLButtonElement>("[data-chat-credential-trigger]")!.click();
    const dialog = root.querySelector<ChatCredentialDialog>("chat-credential-dialog")!;
    await dialog.updateComplete;
    const appDialog = dialog.shadowRoot!.querySelector("app-dialog[data-chat-credential-dialog]") as (HTMLElement & { updateComplete: Promise<boolean> }) | null;
    expect(appDialog).toBeTruthy();
    await appDialog!.updateComplete;
    const nativeDialog = appDialog!.shadowRoot!.querySelector<HTMLDialogElement>("dialog[role='dialog']");
    expect(nativeDialog?.getAttribute("aria-modal")).toBe("true");
    expect(nativeDialog?.getAttribute("aria-labelledby")).toBe("app-dialog-title");
    expect(appDialog!.shadowRoot!.querySelector("#app-dialog-title")?.textContent?.trim()).toBe("安全签发一次性凭据引用");

    const fetchSpy = vi.spyOn(apiModule, "authFetch").mockImplementation(async (url) => {
      if (url === "/api/agent/credentials") {
        return new Response(
          JSON.stringify({ credentialRef: "ref-quick-123", toolName: "slide_add_server", expiresAt: "2099-01-01T12:00:00.000Z" }),
          { status: 201 },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const input = dialog.shadowRoot!.querySelector<HTMLInputElement>("[data-cred-secret-input]")!;
    input.value = "quick-secret-pass";
    input.dispatchEvent(new Event("input"));

    dialog.shadowRoot!.querySelector<HTMLButtonElement>("[data-cred-issue-send]")!.click();
    await vi.waitFor(() => {
      expect(onSendMessage).toHaveBeenCalledTimes(1);
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/agent/credentials",
      expect.objectContaining({ method: "POST" }),
    );
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.stringContaining('credential_ref="ref-quick-123"'),
      { restoreDraft: true },
    );
    expect(onSendMessage.mock.calls[0][0]).not.toContain("quick-secret-pass");
  });
});
