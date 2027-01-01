import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./floating-agent-companion.ts";
import type { FloatingAgentCompanion } from "./floating-agent-companion.ts";
import { migrateMessageParts } from "../../../../../packages/agent-core/src/message-parts.ts";
import { syncUrlWithSessionKey } from "../app-settings.ts";
import type { AppViewState } from "../app-view-state.ts";
import { defaultFloatingPosition } from "../floating-assistant/layout.ts";
import { loadSettings } from "../storage.ts";

function createMockAppState(overrides: Partial<AppViewState> = {}): AppViewState {
  const settings = loadSettings();
  const base: Partial<AppViewState> = {
    settings,
    password: "",
    loginShowGatewayPassword: false,
    tab: "instance-detail",
    onboarding: false,
    basePath: "",
    connected: true,
    hello: null,
    slideVersion: null,
    lastError: null,
    lastErrorCode: null,
    eventLog: [],
    assistantName: "Slide",
    assistantAvatar: null,
    assistantAgentId: null,
    localMediaPreviewRoots: [],
    embedSandboxMode: "scripts",
    allowExternalEmbedUrls: false,
    sessionKey: "session-1",
    applySessionKey: "session-1",
    chatLoading: false,
    chatSending: false,
    chatMessage: "",
    chatAttachments: [],
    chatMessages: [{ role: "assistant", content: "已完成上一轮只读排查" }],
    chatStream: null,
    chatStreamStartedAt: null,
    chatRunId: null,
    chatRuntimePhase: null,
    chatCancelRequested: false,
    chatMessageProjection: null,
    chatSideResult: null,
    chatSideResultTerminalRuns: new Set(),
    chatAvatarUrl: null,
    chatThinkingLevel: null,
    chatLinkedInvestigationId: null,
    chatLinkedInvestigationSource: null,
    chatModelOverrides: {},
    chatModelsLoading: false,
    chatModelCatalog: [],
    chatQueue: [],
    chatManualRefreshInFlight: false,
    chatNewMessagesBelow: false,
    navDrawerOpen: false,
    sidebarOpen: false,
    sidebarContent: null,
    sidebarError: null,
    splitRatio: 0.6,
    scrollToBottom: vi.fn(),
    agentsLoading: false,
    agentsList: null,
    agentsError: null,
    agentsSelectedId: null,
    sessionsLoading: false,
    sessionsResult: {
      sessions: [{ key: "session-1", kind: "direct", label: "订单库慢查询", updatedAt: Date.now() }],
    } as AppViewState["sessionsResult"],
    sessionsError: null,
    sessionsFilterActive: "",
    sessionsFilterLimit: "120",
    sessionsIncludeGlobal: true,
    sessionsIncludeUnknown: false,
    sessionsHideCron: true,
    sessionsShowArchived: false,
    sessionsShowInvestigations: false,
    attentionItems: [],
    overviewLogLines: [],
    overviewLogCursor: 0,
    client: null,
    refreshSessionsAfterChat: new Set(),
    chatModelSwitchPromises: {},
    sessionSwitchFlashKey: null,
    sessionSwitchNotice: null,
    connect: vi.fn(),
    logout: vi.fn(),
    setTab: vi.fn(),
    setBorderRadius: vi.fn(),
    applySettings: vi.fn((next) => {
      state.settings = next;
    }),
    loadOverview: vi.fn(async () => {}),
    setPassword: vi.fn(),
    setChatMessage: vi.fn(),
    handleSendChat: vi.fn(async () => "sent" as const),
    handleAbortChat: vi.fn(async () => {}),
    removeQueuedMessage: vi.fn(),
    handleChatScroll: vi.fn(),
    resetChatProjection: vi.fn(),
    resetChatScroll: vi.fn(),
    handleOpenSidebar: vi.fn(),
    handleCloseSidebar: vi.fn(),
    handleSplitRatioChange: vi.fn(),
  };
  const state = { ...base, ...overrides } as AppViewState;
  return state;
}

describe("floating-agent-companion", () => {
  beforeEach(() => {
    localStorage.clear();
    history.replaceState({}, "", "/instance-detail?id=12");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })));
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hides itself without chat:view permission", async () => {
    const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
    el.appState = createMockAppState();
    el.permissions = new Set(["instance:view"]);
    document.body.append(el);
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector(".fa-trigger")).toBeNull();
  });

  it("renders a pure text-free 46x46 icon when collapsed and never moves on click", async () => {
    const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
    el.appState = createMockAppState({ tab: "instance-detail" });
    el.permissions = new Set(["chat:view"]);
    document.body.append(el);
    await el.updateComplete;

    const btn = el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!;
    expect(btn).not.toBeNull();
    expect(btn.dataset.skin).toBe("squircle5");
    expect(btn.dataset.state).toBe("focused");
    expect((btn.textContent ?? "").trim()).toBe("");
    expect(el.shadowRoot!.querySelector(".fa-popover")).toBeNull();

    const leftBefore = btn.style.left;
    const topBefore = btn.style.top;

    btn.click();
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector(".fa-popover")).not.toBeNull();
    expect(btn.style.left).toBe(leftBefore);
    expect(btn.style.top).toBe(topBefore);

    btn.click();
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector(".fa-popover")).toBeNull();
    expect(btn.style.left).toBe(leftBefore);
    expect(btn.style.top).toBe(topBefore);
  });

  it("auto-collapses when navigating from /chat to a resource detail page", async () => {
    history.replaceState({}, "", "/chat?session=session-1");
    const state = createMockAppState({ tab: "chat" });
    const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
    el.appState = state;
    el.permissions = new Set(["chat:view"]);
    document.body.append(el);
    await el.updateComplete;

    el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!.click();
    await el.updateComplete;
    // On /chat page, compact card is shown instead of duplicate transcript.
    expect(el.shadowRoot!.querySelector(".fa-popover--compact")).not.toBeNull();
    expect(el.shadowRoot!.querySelector(".fa-msg")).toBeNull();

    history.replaceState({}, "", "/instance-detail?id=12");
    state.tab = "instance-detail";
    el.appState = { ...state };
    await el.updateComplete;

    expect(el.shadowRoot!.querySelector(".fa-popover")).toBeNull();
    expect(el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!.dataset.state).toBe("focused");
  });

  it("sends quick prompt with page context on non-chat page without polluting URL with ?session=", async () => {
    history.replaceState({}, "", "/instance-detail?id=12");
    const handleSendChat = vi.fn<AppViewState["handleSendChat"]>(async () => "sent");
    const state = createMockAppState({
      tab: "instance-detail",
      chatMessages: [],
      handleSendChat,
    });
    const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
    el.appState = state;
    el.permissions = new Set(["chat:view"]);
    document.body.append(el);
    await el.updateComplete;

    el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!.click();
    await el.updateComplete;

    const quickBtn = el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-quick-btn")!;
    expect(quickBtn).not.toBeNull();
    quickBtn.click();
    await el.updateComplete;

    expect(handleSendChat).toHaveBeenCalledTimes(1);
    const sentPrompt = handleSendChat.mock.calls[0][0] as string;
    expect(sentPrompt).toContain("[当前页面上下文：数据库实例 #12]");

    syncUrlWithSessionKey(state as unknown as Parameters<typeof syncUrlWithSessionKey>[0], "session-new", true);
    expect(location.search).toBe("?id=12");
  });

  it("tracks window-level drag events, persists final coordinates, and avoids swallowing a later click", async () => {
    vi.useFakeTimers();
    try {
      const state = createMockAppState({ tab: "instance-detail" });
      const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
      el.appState = state;
      el.permissions = new Set(["chat:view"]);
      document.body.append(el);
      await el.updateComplete;

      const btn = el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!;
      const startPos = defaultFloatingPosition({ width: window.innerWidth || 1440, height: window.innerHeight || 900 });
      const targetDx = -220;
      const targetDy = -180;
      const PointerCtor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;

      btn.dispatchEvent(new PointerCtor("pointerdown", { bubbles: true, button: 0, clientX: startPos.x + 23, clientY: startPos.y + 23 }));
      window.dispatchEvent(new PointerCtor("pointermove", { clientX: startPos.x + 23 + targetDx, clientY: startPos.y + 23 + targetDy }));
      await el.updateComplete;
      window.dispatchEvent(new PointerCtor("pointerup", { clientX: startPos.x + 23 + targetDx, clientY: startPos.y + 23 + targetDy }));
      await el.updateComplete;

      expect(state.applySettings).toHaveBeenCalledTimes(1);
      const savedPos = state.settings.floatingAssistantPosition!;
      expect(savedPos).not.toBeNull();
      expect(savedPos.x).toBe(Math.round(startPos.x + targetDx));
      expect(savedPos.y).toBe(Math.round(startPos.y + targetDy));
      expect(btn.style.left).toBe(`${savedPos.x}px`);
      expect(btn.style.top).toBe(`${savedPos.y}px`);

      // Simulate later real click after drag ended outside the button without dispatching click.
      vi.advanceTimersByTime(150);
      btn.click();
      await el.updateComplete;
      expect(el.shadowRoot!.querySelector(".fa-popover")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("immediately snaps back to default bottom-right position when settings reset position to null", async () => {
    const state = createMockAppState({ tab: "instance-detail" });
    state.settings = { ...state.settings, floatingAssistantPosition: { x: 120, y: 140 } };
    const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
    el.appState = state;
    el.permissions = new Set(["chat:view"]);
    document.body.append(el);
    await el.updateComplete;

    const btn = el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!;
    expect(btn.style.left).toBe("120px");
    expect(btn.style.top).toBe("140px");

    state.settings = { ...state.settings, floatingAssistantPosition: null };
    window.dispatchEvent(new CustomEvent("slide-settings-applied"));
    await el.updateComplete;

    const def = defaultFloatingPosition({ width: window.innerWidth || 1440, height: window.innerHeight || 900 });
    expect(btn.style.left).toBe(`${def.x}px`);
    expect(btn.style.top).toBe(`${def.y}px`);
  });

  it("renders assistant replies containing tool calls from both messageParts and legacy mixed content", async () => {
    const partsMsg = migrateMessageParts({ id: "msg-parts-1", role: "assistant", runId: "run-1", content: "rollback" });
    partsMsg.messageParts.projectionMessageId = "proj-1";
    partsMsg.messageParts.parts = [
      {
        id: "msg-parts-1/part/0",
        source: "fact",
        type: "tool_call",
        status: "partial",
        call: { id: "call-1", type: "function", function: { name: "list_instances", arguments: "{}" } },
        tool: {
          toolCallId: "call-1",
          name: "list_instances",
          phase: "settled",
          outcome: "ok",
          occurredAt: 1,
          preview: { kind: "text", text: "e2e-orders-mysql", truncated: false },
        },
      },
      {
        id: "msg-parts-1/part/1",
        source: "fact",
        type: "text",
        status: "partial",
        text: "已查到实例 e2e-orders-mysql（MySQL）。",
      },
    ];
    const state = createMockAppState({
      tab: "instance-detail",
      chatMessages: [
        { role: "user", content: "列出实例" },
        partsMsg,
        {
          id: "msg-legacy-1",
          role: "assistant",
          content: [
            { type: "toolcall", id: "call-2", name: "list_instances", arguments: "{}" },
            { type: "text", text: "历史混合格式回复仍然可见。" },
          ],
        },
      ],
    });
    const el = document.createElement("floating-agent-companion") as FloatingAgentCompanion;
    el.appState = state;
    el.permissions = new Set(["chat:view"]);
    document.body.append(el);
    await el.updateComplete;

    el.shadowRoot!.querySelector<HTMLButtonElement>(".fa-trigger")!.click();
    await el.updateComplete;

    const assistantMsgs = [...el.shadowRoot!.querySelectorAll(".fa-msg--assistant")].map((n) => n.textContent ?? "");
    expect(assistantMsgs.length).toBe(2);
    expect(assistantMsgs[0]).toContain("已执行 1 项工具调用");
    expect(assistantMsgs[0]).toContain("已查到实例 e2e-orders-mysql");
    expect(assistantMsgs[1]).toContain("已执行 1 项工具调用");
    expect(assistantMsgs[1]).toContain("历史混合格式回复仍然可见");
  });
});
