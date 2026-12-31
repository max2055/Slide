import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTpl, cleanupMounted } from "../../../testing/test-harness.ts";
import { ChatSessionSidebar } from "./session-sidebar.ts";
import { renderChat } from "../views/chat.ts";
import { DirectGatewayClient, handleDirectAdapterEvent } from "../direct-gateway.ts";
import { loadChatHistory, sendChatMessage, type ChatState } from "../controllers/chat.ts";
import { apiClient } from "../../../api/index.ts";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
});

const flush = async (el: { updateComplete: Promise<unknown> }) => {
  await el.updateComplete;
  await new Promise((r) => setTimeout(r, 0));
  await el.updateComplete;
};

afterEach(() => {
  cleanupMounted();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("chat-session-sidebar, locked investigation composer, and queue formatting", () => {
  it("hides investigation sessions by default, omits generic chat icons, toggles filter popover, and guards Chinese IME search", async () => {
    const el = new ChatSessionSidebar();
    const onSelectSession = vi.fn();
    const onToggleShowInvestigations = vi.fn((next: boolean) => { el.showInvestigations = next; });
    const now = Date.now();
    el.connected = true;
    el.sessionKey = "chat-1";
    el.runningSessionKeys = new Set(["chat-2"]);
    el.sessionsResult = {
      ts: now,
      path: "/api/sessions",
      count: 3,
      sessions: [
        { key: "chat-1", kind: "direct", label: "prod-mysql-01 慢查询优化", updatedAt: now - 12 * 60_000 },
        { key: "chat-2", kind: "direct", label: "排查订单库连接数突增", updatedAt: now - 48 * 60_000 },
        { key: "inv-849", kind: "direct", label: "HertzBeat 告警调查 #849", updatedAt: now - 24 * 60_000, linkedInvestigationId: "inv-uuid-849", linkedInvestigationSource: "alert" },
      ],
      defaults: {} as any,
    };
    el.onSelectSession = onSelectSession;
    el.onToggleShowInvestigations = onToggleShowInvestigations;
    document.body.append(el);
    await flush(el);

    // Default: investigation hidden, ordinary rows have no generic chat icon, running row has status dot
    expect(el.querySelector('[data-session-key="inv-849"]')).toBeNull();
    const chat1Row = el.querySelector<HTMLButtonElement>('[data-session-key="chat-1"]')!;
    const chat2Row = el.querySelector<HTMLButtonElement>('[data-session-key="chat-2"]')!;
    expect(chat1Row.querySelector(".chat-session-item__icon")).toBeNull();
    expect(chat2Row.querySelector(".chat-session-item__dot")).not.toBeNull();

    // Zero-shift in-place search + Chinese IME composition guard
    el.querySelector<HTMLButtonElement>("[data-chat-session-search-toggle]")!.click();
    await flush(el);
    const searchInput = el.querySelector<HTMLInputElement>("[data-chat-session-search-input]")!;
    expect(searchInput).toBeTruthy();

    // While IME composing, raw pinyin must NOT prematurely filter or destroy input node
    searchInput.dispatchEvent(new CompositionEvent("compositionstart"));
    searchInput.value = "dingdan";
    searchInput.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    await flush(el);
    expect(el.querySelector('[data-session-key="chat-1"]')).not.toBeNull();
    expect(el.querySelector("[data-chat-session-search-input]")).toBe(searchInput);

    // On compositionend, committed Chinese text filters the list cleanly without recreating input
    searchInput.value = "订单库";
    searchInput.dispatchEvent(new CompositionEvent("compositionend", { data: "订单库" }));
    await flush(el);
    expect(el.querySelector('[data-session-key="chat-1"]')).toBeNull();
    expect(el.querySelector('[data-session-key="chat-2"]')).not.toBeNull();
    expect(el.querySelector("[data-chat-session-search-input]")).toBe(searchInput);

    // Escape closes search cleanly
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush(el);
    expect(el.querySelector("[data-chat-session-search-input]")).toBeNull();
    expect(el.querySelector('[data-session-key="chat-1"]')).not.toBeNull();

    // Filter popover toggles investigation visibility and shows lock icon on investigation row
    el.querySelector<HTMLButtonElement>("[data-chat-session-filter-btn]")!.click();
    await flush(el);
    const sw = el.querySelector<HTMLButtonElement>("[data-chat-session-investigations-switch]")!;
    expect(sw.getAttribute("aria-checked")).toBe("false");
    sw.click();
    await flush(el);
    expect(onToggleShowInvestigations).toHaveBeenCalledWith(true);
    expect(el.querySelector(".chat-session-filter-chip")).toBeNull();
    const invRow = el.querySelector<HTMLButtonElement>('[data-session-key="inv-849"]')!;
    expect(invRow).not.toBeNull();
    expect(invRow.querySelector(".chat-session-item__icon")).not.toBeNull();
    invRow.click();
    expect(onSelectSession).toHaveBeenCalledWith("inv-849");
  });

  it("renders locked read-only composer without textarea for investigation sessions and formats queue text without leading whitespace", () => {
    const onOpenInvestigation = vi.fn();
    const baseProps = {
      connected: true, loading: false, sending: false, canAbort: false, draft: "", attachments: [],
      messages: [{ role: "user", content: "原始问题", timestamp: Date.now() }],
      stream: null, streamStartedAt: null, runId: null, assistantName: "Slide", assistantAvatar: null,
      disabledReason: null, showThinking: false, showToolCalls: false, sessionKey: "inv-849", canSend: true,
      thinkingLevel: null,
      error: null, lastError: null, sessions: null, focusMode: false, queue: [],
      onRefresh: vi.fn(), onToggleFocusMode: vi.fn(), onQueueRemove: vi.fn(), onNewSession: vi.fn(),
      onSessionKeyChange: vi.fn(), onDraftChange: vi.fn(), onSend: vi.fn(),
    };

    const lockedHost = renderTpl(renderChat({
      ...baseProps,
      linkedInvestigationId: "inv-uuid-849",
      linkedInvestigationSource: "alert",
      onOpenInvestigation,
    }));
    expect(lockedHost.querySelector("textarea")).toBeNull();
    const lockedBox = lockedHost.querySelector("[data-chat-composer-locked]")!;
    expect(lockedBox).not.toBeNull();
    expect(lockedBox.hasAttribute("aria-disabled")).toBe(false);
    expect(lockedBox.textContent).toContain("会话已锁定（只读）· 告警触发调查");
    lockedHost.querySelector<HTMLButtonElement>("[data-chat-goto-investigation]")!.click();
    expect(onOpenInvestigation).toHaveBeenCalledWith("inv-uuid-849");

    const queuedHost = renderTpl(renderChat({
      ...baseProps,
      sessionKey: "plain-1",
      linkedInvestigationId: null,
      queue: [{ id: "q1", text: "排队中的追问内容", createdAt: Date.now() }],
    }));
    expect(queuedHost.querySelector("textarea")).not.toBeNull();
    expect(queuedHost.querySelector(".chat-queue__text")?.textContent).toBe("排队中的追问内容");
  });

  it("handles CHAT_SESSION_INVESTIGATION_READONLY without clearing existing chatMessages", async () => {
    const existing = [{ role: "user", content: "保留的调查历史", timestamp: Date.now() }];
    const state = {
      client: {
        request: vi.fn().mockRejectedValue(Object.assign(new Error("readonly"), { code: "CHAT_SESSION_INVESTIGATION_READONLY", investigationId: "inv-849" })),
      },
      connected: true, sessionKey: "inv-sess", chatLoading: false, chatMessages: existing,
      chatThinkingLevel: null, chatSending: false, chatMessage: "", chatAttachments: [],
      chatRunId: null, chatStream: null, chatStreamStartedAt: null, lastError: null,
      chatLinkedInvestigationId: null, chatLinkedInvestigationSource: null, chatAccessDenied: false,
    } as unknown as ChatState;

    await sendChatMessage(state, "进度如何");
    expect(state.chatMessages).toEqual(existing);
    expect(state.chatAccessDenied).toBe(false);
    expect(state.chatLinkedInvestigationId).toBe("inv-849");
    expect(state.lastError).toBeNull();

    // Direct WS event path also locks without wiping history
    const wsState: any = {
      sessionKey: "inv-sess", chatMessages: existing, chatSending: true, chatRunId: "r1",
      chatStream: "", chatStreamStartedAt: 1, chatAccessDenied: false, lastError: null,
      chatLinkedInvestigationId: null,
    };
    handleDirectAdapterEvent(wsState, {
      type: "error", code: "CHAT_SESSION_INVESTIGATION_READONLY",
      investigationId: "inv-849", error: "readonly", sessionKey: "inv-sess",
    });
    expect(wsState.chatMessages).toEqual(existing);
    expect(wsState.chatAccessDenied).toBe(false);
    expect(wsState.chatLinkedInvestigationId).toBe("inv-849");
    expect(wsState.chatSending).toBe(false);
  });

  it("preserves linkedInvestigationId, linkedInvestigationSource, and sessionTitle on cold deep-link chat.history", async () => {
    const fetchSpy = vi.spyOn(apiClient, "fetchResponseWithAuth").mockResolvedValue(new Response(JSON.stringify({
      messages: [{ role: "user", content: "排查巡检", timestamp: Date.now() }],
      nextBefore: null,
      thinkingLevel: null,
      sessionTitle: "mysql3306 实时巡检与异常排查验证",
      linkedInvestigationId: "inv-6cdedc91",
      linkedInvestigationSource: "alert",
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const client = new DirectGatewayClient({ url: "ws://127.0.0.1:28888/ws", onEvent: vi.fn(), onStateChange: vi.fn() });
    const state = {
      client,
      connected: true,
      sessionKey: "3d4c9bf4-0846-4add-aa93-6949ad068168",
      chatLoading: false,
      chatMessages: [],
      chatThinkingLevel: null,
      chatSending: false,
      chatMessage: "",
      chatAttachments: [],
      chatRunId: null,
      chatStream: null,
      chatStreamStartedAt: null,
      lastError: null,
      chatSessionTitle: null,
      chatLinkedInvestigationId: null,
      chatLinkedInvestigationSource: null,
      chatAccessDenied: false,
    } as unknown as ChatState;

    await loadChatHistory(state);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(state.chatSessionTitle).toBe("mysql3306 实时巡检与异常排查验证");
    expect(state.chatLinkedInvestigationId).toBe("inv-6cdedc91");
    expect(state.chatLinkedInvestigationSource).toBe("alert");
  });
});
