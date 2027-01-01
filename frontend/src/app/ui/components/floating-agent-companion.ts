import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { icons } from "../../../icons.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { switchChatSession } from "../app-render.helpers.ts";
import { hasSlidePermission } from "../app-settings.ts";
import type { AppViewState } from "../app-view-state.ts";
import { chatSessionHost, chatSessionHosts } from "../chat-session-state.ts";
import { isToolResultMessage, joinMessageText, messagePartsRenderRows, messagePartsToolOutputs, normalizeMessage } from "../chat/message-normalizer.ts";
import { collectVerifiedResources, matchReferencedResources, renderResourceLinks } from "../chat/resource-links.ts";
import {
  buildApprovalContinuePrompt,
  canApproveAgentTools,
  reconcileUnknownApproval,
  redactToolApprovalArgs,
  reviewInlineToolApproval,
  type InlineApprovalRecord,
} from "../chat/tool-approval.ts";
import { extractToolCards } from "../chat/tool-cards.ts";
import {
  dismissUnconfirmedChat,
  loadChatHistory,
  retryUnconfirmedChat,
  type ChatState,
} from "../controllers/chat.ts";
import { authorizedJson } from "../controllers/operations-api.ts";
import {
  composeContextualMessage,
  findPendingInlineApproval,
  resolveFloatingVisualState,
  resolvePageContext,
  type FloatingPageContext,
  type PendingInlineApprovalInfo,
} from "../floating-assistant/context-and-state.ts";
import {
  FLOATING_ICON_SIZE,
  POPOVER_DEFAULT_MAX_HEIGHT,
  POPOVER_DEFAULT_WIDTH,
  clampFloatingPosition,
  computeNonOccludingPopoverRect,
  defaultFloatingPosition,
  type FloatingPosition,
  type PopoverRect,
  type ViewportSize,
} from "../floating-assistant/layout.ts";
import {
  DEFAULT_FLOATING_ASSISTANT_SKIN,
  floatingAssistantSkinStyles,
  resolveFloatingAssistantSkin,
  type FloatingAssistantVisualState,
} from "../floating-assistant/skins.ts";
import { toSanitizedMarkdownHtml } from "../markdown.ts";
import { resolveSessionOptionGroups } from "../session-presentation.ts";
import { resolveToolDisplay } from "../tool-display.ts";
import { workspaceReturnTo } from "../workbench-routing.ts";
import "./app-badge.ts";
import "./app-notice.ts";
import { showToast } from "./app-toast-container.ts";
import "./chat-investigation-convert.ts";
import "./chat-running-status.ts";
import { attentionUrl, type WorkspaceAttentionItem } from "./investigation-attention.ts";

interface AttentionPageResponse {
  items?: WorkspaceAttentionItem[];
  unavailable?: boolean;
}

type TranscriptEntry = {
  key: string;
  role: "user" | "assistant";
  text: string;
  toolCount: number;
  links: ReturnType<typeof matchReferencedResources>;
};

const ATTENTION_POLL_INTERVAL_MS = 60_000;
const ATTENTION_MIN_REFRESH_GAP_MS = 10_000;
const MAX_COMPACT_MESSAGES = 10;
const ACTIONABLE_ATTENTION_KINDS = new Set<WorkspaceAttentionItem["kind"]>([
  "approve",
  "reconcile",
  "verify",
]);
const ATTENTION_KIND_LABELS: Record<WorkspaceAttentionItem["kind"], string> = {
  approve: "待审批",
  reconcile: "待核实",
  verify: "待验证",
  execute: "待执行",
  continue: "待补充",
};

const STATE_ARIA_LABELS: Record<FloatingAssistantVisualState, string> = {
  standby: "悬浮智能助手（空白待命）",
  focused: "悬浮智能助手（已对焦当前页上下文）",
  running: "悬浮智能助手（后台取证中）",
  attention: "悬浮智能助手（有待人工介入事项）",
  unknown: "悬浮智能助手（连接中断或回执待核实）",
};

function stripSessionParam(search: string): string {
  if (!search) return "";
  try {
    const params = new URLSearchParams(search);
    params.delete("session");
    const next = params.toString();
    return next ? `?${next}` : "";
  } catch {
    return search;
  }
}

function getViewportSize(): ViewportSize {
  if (typeof window === "undefined") return { width: 1440, height: 900 };
  return {
    width: window.innerWidth || document.documentElement?.clientWidth || 1440,
    height: window.innerHeight || document.documentElement?.clientHeight || 900,
  };
}

function extractLiveProjectionText(state: AppViewState | null): string {
  if (!state) return "";
  if (typeof state.chatStream === "string" && state.chatStream.trim()) return state.chatStream;
  const proj = state.chatMessageProjection;
  if (!proj || proj.terminal || !Array.isArray(proj.parts)) return "";
  if (state.chatRunId && proj.runId && proj.runId !== state.chatRunId) return "";
  const chunks: string[] = [];
  for (const entry of proj.parts) {
    const part = entry?.part;
    if (!part || part.type !== "text" || part.status === "discarded") continue;
    if (typeof part.text === "string") chunks.push(part.text);
  }
  return chunks.join("");
}

function normalizeSendOutcome(result: unknown): "sent" | "queued" | "unconfirmed" | "failed" {
  if (result === "sent" || result === "queued" || result === "unconfirmed" || result === "failed") return result;
  return result ? "sent" : "failed";
}

function sanitizeAttentionHref(item: WorkspaceAttentionItem): string {
  const base = attentionUrl(item);
  try {
    const url = new URL(base, location.origin);
    const currentReturn = workspaceReturnTo(`${location.pathname}${location.search}`);
    if (currentReturn && currentReturn !== "/workbench") {
      url.searchParams.set("returnTo", currentReturn);
    }
    return `${url.pathname}${url.search}`;
  } catch {
    return base;
  }
}

@customElement("floating-agent-companion")
export class FloatingAgentCompanion extends LitElement {
  @property({ attribute: false, hasChanged: () => true }) appState: AppViewState | null = null;
  @property({ attribute: false }) permissions: Set<string> | null = null;

  @state() private open = false;
  @state() private draft = "";
  @state() private attachPageContext = true;
  @state() private includeSelection = false;
  @state() private selectionSnapshot = "";
  @state() private dragPos: FloatingPosition | null = null;
  @state() private popoverRect: PopoverRect | null = null;
  @state() private attentionItems: WorkspaceAttentionItem[] = [];
  @state() private approvalRecords = new Map<string, InlineApprovalRecord>();
  @state() private sendingQuickPrompt = false;

  private _dragging = false;
  private _dragMoved = false;
  private _dragPointerId: number | null = null;
  private _lastDragEndedAt = 0;
  private _dragStartX = 0;
  private _dragStartY = 0;
  private _dragOriginX = 0;
  private _dragOriginY = 0;
  private _lastRouteKey = "";
  private _lastSessionKey = "";
  private _historyFetchSessionKey = "";
  private _attentionEpoch = 0;
  private _lastAttentionFetchAt = 0;
  private _attentionTimer: number | null = null;
  private _approvalGeneration = 0;
  private _popoverObserver: ResizeObserver | null = null;
  private _rafId: number | null = null;

  static styles = [
    sharedFieldStyles,
    sharedBtnStyles,
    floatingAssistantSkinStyles,
    css`
      :host {
        display: contents;
      }

      .fa-trigger {
        position: fixed;
        z-index: 950;
        width: 46px;
        height: 46px;
        padding: 0;
        margin: 0;
        border: 0;
        border-radius: 12px;
        background: transparent;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: grab;
        user-select: none;
        touch-action: none;
        filter: drop-shadow(0 6px 14px rgba(15, 23, 42, 0.18));
        transition: filter var(--duration-fast, 100ms) ease;
      }
      .fa-trigger:hover {
        filter: drop-shadow(0 8px 18px rgba(15, 23, 42, 0.24));
      }
      .fa-trigger:active {
        cursor: grabbing;
      }
      .fa-trigger:focus-visible {
        outline: 2px solid var(--accent, #265f99);
        outline-offset: 3px;
      }
      .fa-trigger svg {
        display: block;
        pointer-events: none;
      }

      .fa-popover {
        position: fixed;
        z-index: 950;
        width: 360px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        background: var(--card, #ffffff);
        color: var(--text, #334155);
        border: 1px solid var(--border-strong, #cbd5e1);
        border-radius: var(--radius-lg, 14px);
        box-shadow: var(--shadow-xl, 0 22px 48px rgba(15, 23, 42, 0.16));
        overflow: hidden;
      }
      .fa-popover--compact {
        width: 308px;
      }

      .fa-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-xs, 4px);
        padding: 8px 10px;
        background: var(--panel-strong, #f8fafc);
        border-bottom: 1px solid var(--border, #e2e8f0);
        flex-shrink: 0;
        min-width: 0;
      }
      .fa-header__title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex: 1;
        font-size: var(--text-sm, 12px);
        font-weight: 700;
        color: var(--text-strong, #0f172a);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .fa-session-select {
        min-width: 0;
        max-width: 160px;
        height: 26px;
        padding: 0 26px 0 8px;
        background-position: right 6px center;
        background-size: 13px 13px;
        font-size: var(--text-sm, 12px);
        font-weight: 500;
      }
      .fa-header__actions {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .fa-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 26px;
        height: 26px;
        padding: 0;
        border: 1px solid transparent;
        border-radius: var(--radius-sm, 6px);
        background: transparent;
        color: var(--muted-strong, #475569);
        cursor: pointer;
      }
      .fa-icon-btn:hover:not(:disabled) {
        background: var(--bg-hover, #e8eef5);
        color: var(--text-strong, #0f172a);
      }
      .fa-icon-btn:disabled {
        opacity: var(--disabled-opacity, 0.45);
        cursor: not-allowed;
      }
      .fa-icon-btn svg {
        width: 14px;
        height: 14px;
      }
      .fa-header chat-investigation-convert .btn {
        height: 26px;
        padding: 0 8px;
        font-size: var(--text-xs, 11px);
      }

      .fa-banners {
        display: grid;
        gap: 6px;
        padding: 8px 10px 0;
        flex-shrink: 0;
      }
      .fa-banner {
        border-radius: var(--radius-sm, 6px);
        padding: 8px 10px;
        font-size: var(--text-sm, 12px);
        line-height: 1.45;
        display: grid;
        gap: 6px;
        min-width: 0;
      }
      .fa-banner--warn {
        background: var(--warn-subtle, #fffbeb);
        border: 1px solid color-mix(in srgb, var(--warn, #b45309) 35%, transparent);
        color: var(--text-strong, #0f172a);
      }
      .fa-banner--danger {
        background: var(--danger-subtle, #fef2f2);
        border: 1px solid color-mix(in srgb, var(--danger, #b91c1c) 30%, transparent);
        color: var(--text-strong, #0f172a);
      }
      .fa-banner--neutral {
        background: var(--bg-muted, #f1f5f9);
        border: 1px solid var(--border-strong, #cbd5e1);
        color: var(--text, #334155);
      }
      .fa-banner__head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        min-width: 0;
      }
      .fa-banner__label {
        font-weight: 600;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .fa-banner__meta {
        font-family: var(--mono);
        font-size: var(--text-xs, 11px);
        color: var(--muted-strong, #475569);
        overflow-wrap: anywhere;
      }
      .fa-banner__args {
        margin: 0;
        padding: 4px 6px;
        background: rgba(255, 255, 255, 0.72);
        border: 1px solid var(--border, #e2e8f0);
        border-radius: 4px;
        font-family: var(--mono);
        font-size: var(--text-xs, 11px);
        color: var(--text, #334155);
        max-height: 72px;
        overflow-y: auto;
        overflow-wrap: anywhere;
      }
      .fa-banner__actions {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .fa-attention-link {
        color: var(--accent-text, #265f99);
        font-size: var(--text-xs, 11px);
        font-weight: 600;
        text-decoration: none;
        white-space: nowrap;
        flex-shrink: 0;
        cursor: pointer;
        border: 0;
        background: transparent;
        padding: 0;
      }
      .fa-attention-link:hover {
        text-decoration: underline;
      }

      .fa-body {
        flex: 1;
        min-height: 84px;
        overflow-y: auto;
        padding: 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .fa-history-hint {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: var(--text-xs, 11px);
        color: var(--muted, #566478);
        padding-bottom: 4px;
        border-bottom: 1px dashed var(--border, #e2e8f0);
      }
      .fa-msg {
        max-width: 92%;
        border-radius: var(--radius-md, 10px);
        padding: 7px 10px;
        font-size: var(--text-base, 13px);
        line-height: 1.5;
        overflow-wrap: anywhere;
        min-width: 0;
      }
      .fa-msg--user {
        align-self: flex-end;
        background: var(--accent, #265f99);
        color: var(--accent-foreground, #ffffff);
        white-space: pre-wrap;
      }
      .fa-msg--assistant {
        align-self: flex-start;
        background: var(--panel-strong, #f8fafc);
        border: 1px solid var(--border, #e2e8f0);
        color: var(--text-strong, #0f172a);
      }
      .fa-msg-md :first-child { margin-top: 0; }
      .fa-msg-md :last-child { margin-bottom: 0; }
      .fa-msg-md p { margin: 0 0 6px; }
      .fa-msg-md pre {
        margin: 6px 0;
        padding: 6px 8px;
        border-radius: var(--radius-sm, 6px);
        background: var(--bg-muted, #f1f5f9);
        border: 1px solid var(--border, #e2e8f0);
        overflow-x: auto;
        font-family: var(--mono);
        font-size: var(--text-xs, 11px);
      }
      .fa-msg-md code {
        font-family: var(--mono);
        font-size: 0.92em;
        background: var(--bg-muted, #f1f5f9);
        padding: 1px 4px;
        border-radius: 3px;
      }
      .fa-msg-md pre code {
        background: transparent;
        padding: 0;
      }
      .fa-msg-md table {
        display: block;
        overflow-x: auto;
        border-collapse: collapse;
        margin: 6px 0;
        font-size: var(--text-xs, 11px);
      }
      .fa-msg-md th, .fa-msg-md td {
        border: 1px solid var(--border, #e2e8f0);
        padding: 3px 6px;
      }
      .fa-tool-summary {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        margin-bottom: 4px;
        padding: 1px 6px;
        border-radius: var(--radius-full, 9999px);
        background: var(--bg-muted, #f1f5f9);
        color: var(--muted-strong, #475569);
        font-family: var(--mono);
        font-size: var(--text-xs, 11px);
      }
      .fa-msg .chat-link-row {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px solid var(--border, #e2e8f0);
      }
      .fa-msg .chat-link-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 7px;
        border-radius: var(--radius-sm, 6px);
        border: 1px solid color-mix(in srgb, var(--accent, #265f99) 25%, var(--border, #e2e8f0));
        background: var(--info-subtle, #eff6ff);
        color: var(--accent-text, #265f99);
        font-size: var(--text-xs, 11px);
        cursor: pointer;
      }
      .fa-msg .chat-link-btn svg {
        width: 11px;
        height: 11px;
      }
      .fa-msg .chat-link-btn__id {
        font-family: var(--mono);
        opacity: 0.8;
      }

      .fa-empty {
        display: grid;
        gap: 8px;
        font-size: var(--text-sm, 12px);
        color: var(--muted, #566478);
      }
      .fa-quick-list {
        display: grid;
        gap: 6px;
      }
      .fa-quick-btn {
        width: 100%;
        text-align: left;
        padding: 7px 10px;
        border-radius: var(--radius-sm, 6px);
        border: 1px solid var(--border, #e2e8f0);
        background: var(--panel-strong, #f8fafc);
        color: var(--text-strong, #0f172a);
        font-size: var(--text-sm, 12px);
        line-height: 1.4;
        cursor: pointer;
        transition: background var(--duration-fast, 100ms) ease, border-color var(--duration-fast, 100ms) ease;
      }
      .fa-quick-btn:hover:not(:disabled) {
        background: var(--info-subtle, #eff6ff);
        border-color: color-mix(in srgb, var(--accent, #265f99) 35%, var(--border, #e2e8f0));
      }
      .fa-quick-btn:disabled {
        opacity: var(--disabled-opacity, 0.45);
        cursor: not-allowed;
      }

      .fa-status-line {
        font-size: var(--text-xs, 11px);
        color: var(--muted-strong, #475569);
      }
      .fa-status-line .dsh-running {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 4px 8px;
        border-radius: var(--radius-sm, 6px);
        background: var(--bg-muted, #f1f5f9);
      }
      .fa-status-line .dsh-running__content {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .fa-status-line .dsh-running__indicator {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--accent-2, #0d9488);
        flex-shrink: 0;
      }
      .fa-status-line .dsh-running__indicator.is-warn {
        background: var(--warn, #b45309);
      }
      .fa-status-line .dsh-running__indicator.is-paused {
        background: var(--muted, #566478);
      }

      .fa-footer {
        flex-shrink: 0;
        border-top: 1px solid var(--border, #e2e8f0);
        background: var(--panel-strong, #f8fafc);
        padding: 8px 10px;
        display: grid;
        gap: 6px;
      }
      .fa-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .fa-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        max-width: 100%;
        padding: 2px 8px;
        border-radius: var(--radius-full, 9999px);
        border: 1px solid var(--border-strong, #cbd5e1);
        background: var(--card, #ffffff);
        color: var(--muted-strong, #475569);
        font-size: var(--text-xs, 11px);
        cursor: pointer;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .fa-chip--active {
        background: var(--info-subtle, #eff6ff);
        border-color: color-mix(in srgb, var(--accent, #265f99) 40%, var(--border, #e2e8f0));
        color: var(--accent-text, #265f99);
        font-weight: 600;
      }
      .fa-composer {
        display: flex;
        align-items: flex-end;
        gap: 6px;
      }
      .fa-textarea {
        flex: 1;
        min-width: 0;
        min-height: 36px;
        max-height: 88px;
        resize: none;
        padding: 7px 9px;
        border: 1px solid var(--input, #cbd5e1);
        border-radius: var(--radius-sm, 6px);
        background: var(--input-bg, #ffffff);
        color: var(--text-strong, #0f172a);
        font-family: var(--font-body);
        font-size: var(--text-base, 13px);
        line-height: 1.4;
      }
      .fa-textarea:focus {
        outline: none;
        border-color: var(--accent, #265f99);
        box-shadow: var(--focus-ring);
      }
      .fa-composer .btn, .fa-composer .btn-primary {
        height: 36px;
        padding: 0 12px;
        flex-shrink: 0;
      }

      .fa-compact-body {
        padding: 10px;
        display: grid;
        gap: 8px;
        font-size: var(--text-sm, 12px);
      }
      .fa-compact-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .fa-readonly-note {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: var(--text-xs, 11px);
        color: var(--muted-strong, #475569);
        padding: 4px 0;
      }
    `,
  ];

  private readonly _onResize = () => {
    this.requestUpdate();
    if (this.open) this._schedulePopoverMeasure();
  };

  private readonly _onKeyDown = (e: KeyboardEvent) => {
    if (!this.open || e.key !== "Escape") return;
    if (e.defaultPrevented) return;
    if (e.composedPath().some((node) => node instanceof HTMLDialogElement)) return;
    if (this.renderRoot.querySelector("app-dialog[open]")) return;
    e.preventDefault();
    this.open = false;
    this.selectionSnapshot = "";
    this.updateComplete.then(() => {
      this.renderRoot.querySelector<HTMLButtonElement>(".fa-trigger")?.focus();
    });
  };

  private readonly _onAuthorityChanged = () => {
    this._attentionEpoch += 1;
    this._approvalGeneration += 1;
    this.attentionItems = [];
    this.approvalRecords = new Map();
    this._lastAttentionFetchAt = 0;
    if (this.isConnected && hasSlidePermission(this.permissions, "chat:view")) {
      void this._refreshAttention(true);
    }
  };

  private readonly _onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      void this._refreshAttention(false);
    }
  };

  private readonly _onSettingsApplied = () => {
    if (!this._dragging) this.dragPos = null;
    this.requestUpdate();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("resize", this._onResize);
    window.addEventListener("keydown", this._onKeyDown);
    window.addEventListener("slide-permissions-loaded", this._onAuthorityChanged);
    window.addEventListener("slide-session-expired", this._onAuthorityChanged);
    window.addEventListener("slide-settings-applied", this._onSettingsApplied);
    document.addEventListener("visibilitychange", this._onVisibilityChange);
    this._attentionTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void this._refreshAttention(false);
    }, ATTENTION_POLL_INTERVAL_MS);
    void this._refreshAttention(true);
  }

  override disconnectedCallback() {
    window.removeEventListener("resize", this._onResize);
    window.removeEventListener("keydown", this._onKeyDown);
    window.removeEventListener("slide-permissions-loaded", this._onAuthorityChanged);
    window.removeEventListener("slide-session-expired", this._onAuthorityChanged);
    window.removeEventListener("slide-settings-applied", this._onSettingsApplied);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
    this._detachWindowDragListeners();
    this._dragging = false;
    this._dragMoved = false;
    this._dragPointerId = null;
    this.dragPos = null;
    if (this._attentionTimer !== null) {
      window.clearInterval(this._attentionTimer);
      this._attentionTimer = null;
    }
    this._popoverObserver?.disconnect();
    this._popoverObserver = null;
    if (this._rafId !== null) {
      window.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    super.disconnectedCallback();
  }

  override willUpdate() {
    const state = this.appState;
    if (!state) return;

    const currentRouteKey = `${state.tab}|${typeof location !== "undefined" ? `${location.pathname}|${stripSessionParam(location.search)}` : ""}`;
    if (this._lastRouteKey && this._lastRouteKey !== currentRouteKey) {
      // Cross-page navigation (e.g. clicking a resource pill in /chat) keeps the popover collapsed by default.
      this.open = false;
      this.selectionSnapshot = "";
      this.includeSelection = false;
    }
    this._lastRouteKey = currentRouteKey;

    const nextSessionKey = state.sessionKey ?? "";
    if (this._lastSessionKey !== nextSessionKey) {
      this._lastSessionKey = nextSessionKey;
      this._approvalGeneration += 1;
      this.approvalRecords = new Map();
    }

    if (state.settings?.reduceAnimations) {
      this.setAttribute("data-reduce-animations", "true");
    } else {
      this.removeAttribute("data-reduce-animations");
    }
  }

  override updated() {
    this._observePopover();
    if (this.open) {
      this._schedulePopoverMeasure();
    }
  }

  private _observePopover() {
    const popEl = this.renderRoot.querySelector<HTMLElement>(".fa-popover");
    if (!popEl) {
      this._popoverObserver?.disconnect();
      this._popoverObserver = null;
      return;
    }
    if (!this._popoverObserver && typeof ResizeObserver !== "undefined") {
      this._popoverObserver = new ResizeObserver(() => {
        if (this.open) this._measureAndPositionPopover();
      });
    }
    this._popoverObserver?.disconnect();
    this._popoverObserver?.observe(popEl);
  }

  private _schedulePopoverMeasure() {
    if (this._rafId !== null) window.cancelAnimationFrame(this._rafId);
    this._rafId = window.requestAnimationFrame(() => {
      this._rafId = null;
      this._measureAndPositionPopover();
    });
  }

  private _measureAndPositionPopover() {
    const popEl = this.renderRoot.querySelector<HTMLElement>(".fa-popover");
    if (!popEl || !this.open) return;
    const vp = getViewportSize();
    const iconPos = this._effectivePosition(vp);
    const isChatPage = this.appState?.tab === "chat";
    const desiredWidth = isChatPage ? 308 : POPOVER_DEFAULT_WIDTH;
    const measuredHeight = popEl.offsetHeight || (isChatPage ? 196 : 360);
    const rect = computeNonOccludingPopoverRect(
      iconPos,
      { width: desiredWidth, height: Math.min(measuredHeight, POPOVER_DEFAULT_MAX_HEIGHT) },
      vp,
    );
    const changed =
      !this.popoverRect ||
      this.popoverRect.left !== rect.left ||
      this.popoverRect.top !== rect.top ||
      this.popoverRect.maxWidth !== rect.maxWidth ||
      this.popoverRect.maxHeight !== rect.maxHeight ||
      this.popoverRect.placement !== rect.placement;
    if (changed) {
      this.popoverRect = rect;
    }
  }

  private _effectivePosition(vp = getViewportSize()): FloatingPosition {
    if (this.dragPos) return clampFloatingPosition(this.dragPos, vp);
    const persisted = this.appState?.settings?.floatingAssistantPosition;
    if (persisted && Number.isFinite(persisted.x) && Number.isFinite(persisted.y)) {
      return clampFloatingPosition(persisted, vp);
    }
    return defaultFloatingPosition(vp);
  }

  private _pageContext(): FloatingPageContext {
    const state = this.appState;
    if (!state) {
      return { tab: "dashboard", focusable: false, label: "", summary: "", quickPrompts: [] };
    }
    return resolvePageContext({
      tab: state.tab,
      pathname: typeof location !== "undefined" ? location.pathname : "",
      search: typeof location !== "undefined" ? location.search : "",
      serverId: state.serverId,
      networkDeviceId: state.networkDeviceId,
      selectionText: this.selectionSnapshot,
    });
  }

  private _activeChatState(): AppViewState | null {
    return this.appState;
  }

  private _isAnySessionRunning(): boolean {
    const state = this.appState;
    if (!state) return false;
    if (state.chatSending || Boolean(state.chatRunId)) return true;
    try {
      return chatSessionHosts(state).some(
        (scope) => Boolean(scope.chatRunId) || Boolean(scope.chatSending),
      );
    } catch {
      return false;
    }
  }

  private _actionableAttentionItems(): WorkspaceAttentionItem[] {
    return this.attentionItems.filter((item) => ACTIONABLE_ATTENTION_KINDS.has(item.kind));
  }

  private _visualState(
    pageContext: FloatingPageContext,
    pendingApproval: PendingInlineApprovalInfo | null,
  ): FloatingAssistantVisualState {
    const state = this.appState;
    if (!state) return "standby";
    return resolveFloatingVisualState({
      connected: Boolean(state.connected),
      hasUnknownChatReceipt: Boolean(state.chatReceiptNotice),
      hasPendingInlineApproval: Boolean(pendingApproval),
      chatRuntimePhase: state.chatRuntimePhase,
      hasActionableWorkbenchAttention: this._actionableAttentionItems().length > 0,
      isAnySessionRunning: this._isAnySessionRunning(),
      pageContextFocusable: pageContext.focusable,
    });
  }

  private async _refreshAttention(force: boolean): Promise<void> {
    if (!hasSlidePermission(this.permissions, "chat:view")) {
      this.attentionItems = [];
      return;
    }
    const now = Date.now();
    if (!force && now - this._lastAttentionFetchAt < ATTENTION_MIN_REFRESH_GAP_MS) return;
    this._lastAttentionFetchAt = now;
    const epoch = ++this._attentionEpoch;
    try {
      const page = await authorizedJson<AttentionPageResponse>("/api/operations/workspace-attention?limit=5");
      if (epoch !== this._attentionEpoch || !this.isConnected) return;
      this.attentionItems = Array.isArray(page?.items) ? page.items : [];
    } catch {
      if (epoch !== this._attentionEpoch || !this.isConnected) return;
      // Fail closed silently on 401/403/network errors; never emit noisy background toasts.
      this.attentionItems = [];
    }
  }

  private _maybeLazyLoadHistory() {
    const state = this.appState;
    if (!state || !state.connected || !state.sessionKey) return;
    if (state.chatMessages.length > 0 || state.chatLoading) return;
    if (this._historyFetchSessionKey === state.sessionKey) return;
    this._historyFetchSessionKey = state.sessionKey;
    const host = chatSessionHost(state);
    void loadChatHistory(host as unknown as ChatState);
  }

  private _toggleOpen() {
    const nextOpen = !this.open;
    if (nextOpen) {
      const sel = typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "";
      this.selectionSnapshot = sel.trim();
      this.includeSelection = false;
      this._maybeLazyLoadHistory();
      void this._refreshAttention(false);
    } else {
      this.selectionSnapshot = "";
      this.includeSelection = false;
    }
    this.open = nextOpen;
    if (nextOpen) {
      const vp = getViewportSize();
      const iconPos = this._effectivePosition(vp);
      const isChatPage = this.appState?.tab === "chat";
      this.popoverRect = computeNonOccludingPopoverRect(
        iconPos,
        { width: isChatPage ? 308 : POPOVER_DEFAULT_WIDTH, height: isChatPage ? 200 : 340 },
        vp,
      );
      this._schedulePopoverMeasure();
    }
  }

  private _attachWindowDragListeners() {
    window.addEventListener("pointermove", this._onWindowPointerMove);
    window.addEventListener("pointerup", this._onWindowPointerUp);
    window.addEventListener("pointercancel", this._onWindowPointerCancel);
  }

  private _detachWindowDragListeners() {
    window.removeEventListener("pointermove", this._onWindowPointerMove);
    window.removeEventListener("pointerup", this._onWindowPointerUp);
    window.removeEventListener("pointercancel", this._onWindowPointerCancel);
  }

  private _onTriggerPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    // Capture page text selection before anything changes, then prevent native drag/selection
    // so Chromium never aborts a fast pointer drag with `pointercancel`.
    const sel = typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "";
    if (!this.open && sel.trim()) {
      this.selectionSnapshot = sel.trim();
    }
    e.preventDefault();
    const vp = getViewportSize();
    const pos = this._effectivePosition(vp);
    this._dragging = true;
    this._dragMoved = false;
    this._dragPointerId = e.pointerId;
    this._dragStartX = e.clientX;
    this._dragStartY = e.clientY;
    this._dragOriginX = pos.x;
    this._dragOriginY = pos.y;
    this._attachWindowDragListeners();
  };

  private readonly _onWindowPointerMove = (e: PointerEvent) => {
    if (!this._dragging) return;
    if (this._dragPointerId !== null && e.pointerId !== this._dragPointerId) return;
    const dx = e.clientX - this._dragStartX;
    const dy = e.clientY - this._dragStartY;
    if (!this._dragMoved && Math.hypot(dx, dy) > 4) {
      this._dragMoved = true;
    }
    if (!this._dragMoved) return;
    const vp = getViewportSize();
    this.dragPos = clampFloatingPosition(
      { x: this._dragOriginX + dx, y: this._dragOriginY + dy },
      vp,
    );
    if (this.open) this._measureAndPositionPopover();
  };

  private readonly _onWindowPointerUp = (e: PointerEvent) => {
    if (!this._dragging) return;
    if (this._dragPointerId !== null && e.pointerId !== this._dragPointerId) return;
    this._detachWindowDragListeners();
    const moved = this._dragMoved;
    const finalPos = this.dragPos;
    this._dragging = false;
    this._dragMoved = false;
    this._dragPointerId = null;
    this.dragPos = null;
    if (moved && finalPos) {
      this._lastDragEndedAt = Date.now();
      if (this.appState) {
        this.appState.applySettings({
          ...this.appState.settings,
          floatingAssistantPosition: finalPos,
        });
      }
      this.requestUpdate();
    }
  };

  private readonly _onWindowPointerCancel = (e: PointerEvent) => {
    if (!this._dragging) return;
    if (this._dragPointerId !== null && e.pointerId !== this._dragPointerId) return;
    this._detachWindowDragListeners();
    this._dragging = false;
    this._dragMoved = false;
    this._dragPointerId = null;
    this.dragPos = null;
  };

  private _onTriggerClick = () => {
    if (Date.now() - this._lastDragEndedAt < 120) return;
    this._toggleOpen();
  };

  private async _sendText(rawText: string, pageContext: FloatingPageContext, clearDraft: boolean) {
    const state = this.appState;
    if (!state || !state.connected || this.sendingQuickPrompt) return;
    if (state.chatLinkedInvestigationId) return;
    const composed = composeContextualMessage(
      rawText,
      pageContext,
      this.attachPageContext,
      this.includeSelection,
    );
    if (!composed) return;
    if (clearDraft) this.draft = "";
    this.sendingQuickPrompt = true;
    try {
      await state.handleSendChat(composed, { restoreDraft: true });
      this.selectionSnapshot = "";
      this.includeSelection = false;
    } finally {
      this.sendingQuickPrompt = false;
    }
  }

  private _setApprovalRecord(approvalId: string, record: InlineApprovalRecord) {
    const next = new Map(this.approvalRecords);
    next.set(approvalId, record);
    this.approvalRecords = next;
  }

  private async _reviewApproval(info: PendingInlineApprovalInfo, action: "approve" | "reject") {
    const state = this.appState;
    if (!state || !canApproveAgentTools(this.permissions)) return;
    const current = this.approvalRecords.get(info.approvalId);
    if (current && ["submitting", "approved", "rejected", "stale"].includes(current.status)) return;
    const generation = this._approvalGeneration;
    this._setApprovalRecord(info.approvalId, {
      status: "submitting",
      submittingAction: action,
      message: action === "approve" ? "正在提交批准请求…" : "正在提交驳回请求…",
    });

    const outcome = await reviewInlineToolApproval(info.approvalId, action);
    if (generation !== this._approvalGeneration) return;

    if (outcome.status === "approved") {
      const baseRecord: InlineApprovalRecord = {
        status: "approved",
        message: outcome.message,
        continued: false,
        continuing: true,
        continueUnknown: false,
        continueError: null,
      };
      this._setApprovalRecord(info.approvalId, baseRecord);
      if (!state.connected) {
        this._setApprovalRecord(info.approvalId, {
          ...baseRecord,
          continuing: false,
          continueError: "审批已批准，当前对话未连接，请恢复后继续。",
        });
        showToast("审批已批准，当前对话未连接，请恢复后继续", "warning");
        return;
      }
      try {
        const prompt = buildApprovalContinuePrompt(info.toolName, info.approvalId);
        const sendOutcome = normalizeSendOutcome(await state.handleSendChat(prompt, { restoreDraft: true }));
        if (generation !== this._approvalGeneration) return;
        if (sendOutcome === "sent" || sendOutcome === "queued") {
          this._setApprovalRecord(info.approvalId, { ...baseRecord, continued: true, continuing: false });
          showToast(
            sendOutcome === "queued"
              ? `审批 #${info.approvalId} 已批准，续跑已加入队列`
              : `审批 #${info.approvalId} 已批准，已自动继续执行`,
            "success",
          );
        } else if (sendOutcome === "unconfirmed") {
          this._setApprovalRecord(info.approvalId, {
            ...baseRecord,
            continuing: false,
            continueUnknown: true,
            continueError: "审批已批准，但自动续跑回执未知，已禁止自动重放；请先核对会话状态。",
          });
          showToast("审批已批准，但续跑回执未知，请先核对会话状态", "warning");
        } else {
          this._setApprovalRecord(info.approvalId, {
            ...baseRecord,
            continuing: false,
            continueError: "审批已批准，但自动续跑未发送成功。",
          });
          showToast("审批已批准，但自动续跑未发送成功", "warning");
        }
      } catch {
        if (generation !== this._approvalGeneration) return;
        this._setApprovalRecord(info.approvalId, {
          ...baseRecord,
          continuing: false,
          continueError: "审批已批准，但自动续跑发送失败。",
        });
      }
      return;
    }

    this._setApprovalRecord(info.approvalId, { status: outcome.status, message: outcome.message });
    if (outcome.status === "rejected") showToast(`审批 #${info.approvalId} 已驳回`, "info");
    else if (outcome.status === "unknown") showToast("审批回执未知，已禁止自动重放，请先核对状态", "warning");
    else if (outcome.status === "stale") showToast("该审批已处理、过期或已消费", "warning");
    else showToast(outcome.message, "error");
  }

  private async _reconcileApproval(approvalId: string) {
    const existing = this.approvalRecords.get(approvalId);
    if (existing?.checking) return;
    const generation = this._approvalGeneration;
    this._setApprovalRecord(approvalId, {
      ...(existing ?? { status: "unknown" as const }),
      status: "unknown",
      checking: true,
    });
    const outcome = await reconcileUnknownApproval(approvalId);
    if (generation !== this._approvalGeneration) return;
    this._setApprovalRecord(approvalId, {
      status: outcome.status,
      message: outcome.message,
      checking: false,
    });
    showToast(outcome.message, outcome.status === "idle" ? "info" : "warning");
  }

  private _openAttentionItem(item: WorkspaceAttentionItem) {
    const href = sanitizeAttentionHref(item);
    this.open = false;
    history.pushState({ workbenchOrigin: `${location.pathname}${location.search}` }, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  private _openSettings() {
    this.open = false;
    const url = new URL("/settings/ai/floating-assistant", location.origin);
    history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  private _openLinkedInvestigation(id: string) {
    this.open = false;
    const returnTo = workspaceReturnTo(`${location.pathname}${location.search}`) ?? "/workbench";
    window.dispatchEvent(
      new CustomEvent("slide-navigate", {
        detail: { tab: "investigations", investigationId: id, returnTo },
      }),
    );
  }

  private _buildTranscriptEntries(state: AppViewState): { entries: TranscriptEntry[]; totalCount: number } {
    const raw = Array.isArray(state.chatMessages) ? state.chatMessages : [];
    const catalog = collectVerifiedResources([], raw);
    const toolOutputs = messagePartsToolOutputs(raw);
    const entries: TranscriptEntry[] = [];
    let pendingTools = 0;

    for (let i = 0; i < raw.length; i++) {
      const msg = raw[i];
      if (!msg || typeof msg !== "object") continue;
      if (isToolResultMessage(msg)) {
        pendingTools += Math.max(1, extractToolCards(msg).length);
        continue;
      }
      const rows = messagePartsRenderRows(msg, toolOutputs) ?? [{ partId: null, message: msg as Record<string, unknown> }];
      for (const row of rows) {
        const rowMsg = row.message;
        const rawRole = typeof rowMsg.role === "string" ? rowMsg.role.toLowerCase() : "";
        const normalized = normalizeMessage(rowMsg);
        const role = normalized.role.toLowerCase();
        const entryKey = row.partId ? `a:${row.partId}` : `a:${normalized.id ?? i}`;

        if (role === "user") {
          const text = joinMessageText(normalized.content).trim();
          if (!text) continue;
          pendingTools = 0;
          entries.push({ key: row.partId ? `u:${row.partId}` : `u:${normalized.id ?? i}`, role: "user", text, toolCount: 0, links: [] });
        } else if (role === "toolresult" && rawRole === "assistant") {
          const cardCount = extractToolCards(rowMsg).length;
          pendingTools += cardCount;
          const text = joinMessageText(normalized.content).trim();
          if (!text) continue;
          const totalTools = pendingTools;
          pendingTools = 0;
          const links = matchReferencedResources(
            { kind: "group", key: `g:${row.partId ?? i}`, role: "assistant", messages: [{ message: rowMsg, key: `m:${row.partId ?? i}` }], timestamp: normalized.timestamp, isStreaming: false },
            catalog,
          );
          entries.push({ key: entryKey, role: "assistant", text, toolCount: totalTools, links });
        } else if (role === "assistant") {
          const text = joinMessageText(normalized.content).trim();
          const cardCount = extractToolCards(rowMsg).length;
          if (!text) {
            pendingTools += cardCount;
            continue;
          }
          const totalTools = pendingTools + cardCount;
          pendingTools = 0;
          const links = matchReferencedResources(
            { kind: "group", key: `g:${row.partId ?? i}`, role: "assistant", messages: [{ message: rowMsg, key: `m:${row.partId ?? i}` }], timestamp: normalized.timestamp, isStreaming: false },
            catalog,
          );
          entries.push({ key: entryKey, role: "assistant", text, toolCount: totalTools, links });
        }
      }
    }

    const totalCount = entries.length;
    return {
      entries: totalCount > MAX_COMPACT_MESSAGES ? entries.slice(-MAX_COMPACT_MESSAGES) : entries,
      totalCount,
    };
  }

  private _renderApprovalBanner(pendingApproval: PendingInlineApprovalInfo) {
    const record = this.approvalRecords.get(pendingApproval.approvalId);
    const canApprove = canApproveAgentTools(this.permissions);
    const display = resolveToolDisplay({ name: pendingApproval.toolName, args: pendingApproval.args });
    const summary = redactToolApprovalArgs(pendingApproval.args, 6);
    const isUnknown = record?.status === "unknown" || Boolean(record?.continueUnknown);
    const isSubmitting = record?.status === "submitting";
    const isDone = record?.status === "approved" || record?.status === "rejected" || record?.status === "stale";

    return html`<div class="fa-banner fa-banner--warn" role="region" aria-label="待审批工具操作">
      <div class="fa-banner__head">
        <span class="fa-banner__label">待审批：${display.label}</span>
        <app-badge variant="warn" size="sm" no-dot>#${pendingApproval.approvalId}</app-badge>
      </div>
      <div class="fa-banner__meta">工具：${pendingApproval.toolName}${pendingApproval.parsed.riskLevel ? ` · 风险 ${pendingApproval.parsed.riskLevel}` : ""} · 尚未执行</div>
      ${summary.entries.length
        ? html`<pre class="fa-banner__args">${summary.entries.map((e) => `${e.key}: ${e.value}`).join("\n")}${summary.truncatedCount > 0 ? `\n…另有 ${summary.truncatedCount} 项参数` : ""}</pre>`
        : nothing}
      ${record?.message ? html`<div class="fa-banner__meta">${record.message}</div>` : nothing}
      ${record?.continueError ? html`<div class="fa-banner__meta">${record.continueError}</div>` : nothing}
      <div class="fa-banner__actions">
        ${isUnknown
          ? html`<button type="button" class="btn btn-sm" ?disabled=${Boolean(record?.checking)} @click=${() => void this._reconcileApproval(pendingApproval.approvalId)}>
              ${record?.checking ? "核对中…" : "核对状态"}
            </button>`
          : !canApprove
            ? html`<span class="fa-banner__meta">当前账号无 approval:approve 权限，仅可只读查看。</span>`
            : isDone
              ? nothing
              : html`
                  <button type="button" class="btn-primary btn-sm" ?disabled=${isSubmitting} @click=${() => void this._reviewApproval(pendingApproval, "approve")}>
                    ${isSubmitting && record?.submittingAction === "approve" ? "批准中…" : "批准并继续"}
                  </button>
                  <button type="button" class="btn btn-sm danger" ?disabled=${isSubmitting} @click=${() => void this._reviewApproval(pendingApproval, "reject")}>
                    ${isSubmitting && record?.submittingAction === "reject" ? "驳回中…" : "驳回"}
                  </button>
                `}
      </div>
    </div>`;
  }

  private _renderAttentionBanner(items: WorkspaceAttentionItem[]) {
    if (!items.length) return nothing;
    const top = items[0];
    return html`<div class="fa-banner fa-banner--warn" role="region" aria-label="工作台待处理事项">
      <div class="fa-banner__head">
        <span class="fa-banner__label">${ATTENTION_KIND_LABELS[top.kind]}：${top.title}</span>
        <button type="button" class="fa-attention-link" @click=${() => this._openAttentionItem(top)}>前往处理 →</button>
      </div>
      ${items.length > 1
        ? html`<div class="fa-banner__meta">工作台另有 ${items.length - 1} 项待拍板事项</div>`
        : nothing}
    </div>`;
  }

  private _renderConnectionOrReceiptBanner(state: AppViewState) {
    if (!state.connected) {
      return html`<div class="fa-banner fa-banner--neutral" role="status">
        <div class="fa-banner__head">
          <span class="fa-banner__label">实时连接已中断</span>
          <button type="button" class="fa-attention-link" @click=${() => state.client?.reconnect()}>立即重连</button>
        </div>
        <div class="fa-banner__meta">${state.connectionError || "当前状态未知，恢复后可继续对话或核对在途任务。"}</div>
      </div>`;
    }
    if (state.chatReceiptNotice) {
      return html`<div class="fa-banner fa-banner--danger" role="alert">
        <div class="fa-banner__head">
          <span class="fa-banner__label">上次发送回执未确认</span>
        </div>
        <div class="fa-banner__meta">${state.chatReceiptNotice}</div>
        <div class="fa-banner__actions">
          <button type="button" class="btn btn-sm" @click=${() => void retryUnconfirmedChat(state as unknown as ChatState)}>重试原消息</button>
          <button type="button" class="btn-ghost btn-sm" @click=${() => dismissUnconfirmedChat(state as unknown as ChatState)}>忽略提示</button>
        </div>
      </div>`;
    }
    return nothing;
  }

  private _renderPopoverStyle(): string {
    const r = this.popoverRect;
    if (!r) return "";
    return `left:${r.left}px;top:${r.top}px;max-width:${r.maxWidth}px;max-height:${r.maxHeight}px;`;
  }

  private _renderCompactChatPageCard(
    state: AppViewState,
    actionableAttention: WorkspaceAttentionItem[],
    pendingApproval: PendingInlineApprovalInfo | null,
  ) {
    const isRunning = Boolean(state.chatRunId) || state.chatSending;
    const linkedId = state.chatLinkedInvestigationId;
    return html`<section class="fa-popover fa-popover--compact" role="dialog" aria-label="全局助手状态" style=${this._renderPopoverStyle()}>
      <div class="fa-header">
        <span class="fa-header__title">全局助手状态</span>
        <div class="fa-header__actions">
          <button type="button" class="fa-icon-btn" title="外观与位置设置" aria-label="外观与位置设置" @click=${this._openSettings}>${icons["settings"]}</button>
          <button type="button" class="fa-icon-btn" title="收起" aria-label="收起" @click=${() => { this.open = false; }}>${icons["x"]}</button>
        </div>
      </div>
      <div class="fa-compact-body">
        ${this._renderConnectionOrReceiptBanner(state)}
        ${pendingApproval ? this._renderApprovalBanner(pendingApproval) : nothing}
        ${this._renderAttentionBanner(actionableAttention)}
        <div class="fa-status-line">
          ${isRunning
            ? html`<chat-running-status
                .active=${true}
                .startedAt=${state.chatStreamStartedAt}
                .phase=${state.chatRuntimePhase ?? "preparing"}
                .connected=${state.connected}
                .cancelRequested=${Boolean(state.chatCancelRequested)}
              ></chat-running-status>`
            : html`<span>当前位于完整对话视图。切到资源、告警或 SQL 页面时，点击此图标可原地续聊不断流。</span>`}
        </div>
        <div class="fa-compact-actions">
          ${linkedId
            ? html`<button type="button" class="btn btn-sm" @click=${() => this._openLinkedInvestigation(linkedId)}>前往关联调查</button>`
            : html`<chat-investigation-convert .client=${state.client} .sessionId=${state.sessionKey} .active=${isRunning} .permissions=${this.permissions}></chat-investigation-convert>`}
          ${isRunning && state.chatRunId
            ? html`<button type="button" class="btn btn-sm danger" @click=${() => void state.handleAbortChat()}>中止本轮</button>`
            : nothing}
          <button type="button" class="btn-ghost btn-sm" @click=${this._openSettings}>外观与位置</button>
        </div>
      </div>
    </section>`;
  }

  private _renderCompanionPopover(
    state: AppViewState,
    pageContext: FloatingPageContext,
    actionableAttention: WorkspaceAttentionItem[],
    pendingApproval: PendingInlineApprovalInfo | null,
  ) {
    const isRunning = Boolean(state.chatRunId) || state.chatSending;
    const linkedId = state.chatLinkedInvestigationId;
    const sessionGroups = resolveSessionOptionGroups(state, state.sessionKey, state.sessionsResult);
    const { entries, totalCount } = this._buildTranscriptEntries(state);
    const liveStream = extractLiveProjectionText(state);

    return html`<section class="fa-popover" role="dialog" aria-label="悬浮智能助手" style=${this._renderPopoverStyle()}>
      <div class="fa-header">
        <div class="fa-header__title">
          <select
            class="fa-session-select"
            aria-label="切换会话"
            .value=${state.sessionKey}
            ?disabled=${!state.connected || !sessionGroups.length}
            @change=${(e: Event) => {
              const next = (e.currentTarget as HTMLSelectElement).value;
              if (next && next !== state.sessionKey) switchChatSession(state, next);
            }}
          >
            ${!state.sessionKey ? html`<option value="">新对话</option>` : nothing}
            ${sessionGroups.map((g) => html`<optgroup label=${g.label}>
              ${g.options.map((opt) => html`<option value=${opt.key} ?selected=${opt.key === state.sessionKey}>${opt.label}</option>`)}
            </optgroup>`)}
          </select>
        </div>
        <div class="fa-header__actions">
          <button type="button" class="fa-icon-btn" title="新对话" aria-label="新对话" ?disabled=${!state.connected} @click=${() => void state.handleSendChat("/new", { restoreDraft: true })}>${icons["plus"]}</button>
          ${linkedId
            ? html`<button type="button" class="btn btn-sm" @click=${() => this._openLinkedInvestigation(linkedId)}>查看调查</button>`
            : html`<chat-investigation-convert .client=${state.client} .sessionId=${state.sessionKey} .active=${isRunning} .permissions=${this.permissions}></chat-investigation-convert>`}
          <button type="button" class="fa-icon-btn" title="全屏打开对话" aria-label="全屏打开对话" @click=${() => {
            this.open = false;
            window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "chat", ...(state.sessionKey ? { session: state.sessionKey } : {}) } }));
          }}>${icons["external-link"]}</button>
          <button type="button" class="fa-icon-btn" title="外观与位置设置" aria-label="外观与位置设置" @click=${this._openSettings}>${icons["settings"]}</button>
          <button type="button" class="fa-icon-btn" title="收起" aria-label="收起" @click=${() => { this.open = false; }}>${icons["x"]}</button>
        </div>
      </div>

      ${!state.connected || state.chatReceiptNotice || pendingApproval || actionableAttention.length
        ? html`<div class="fa-banners">
            ${this._renderConnectionOrReceiptBanner(state)}
            ${pendingApproval ? this._renderApprovalBanner(pendingApproval) : nothing}
            ${this._renderAttentionBanner(actionableAttention)}
          </div>`
        : nothing}

      <div class="fa-body">
        ${totalCount > MAX_COMPACT_MESSAGES
          ? html`<div class="fa-history-hint">
              <span>仅显示最近 ${MAX_COMPACT_MESSAGES} 条</span>
              <button type="button" class="fa-attention-link" @click=${() => {
                this.open = false;
                window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "chat", ...(state.sessionKey ? { session: state.sessionKey } : {}) } }));
              }}>完整记录 ↗</button>
            </div>`
          : nothing}

        ${entries.length || liveStream || isRunning
          ? html`
              ${entries.map((entry) => entry.role === "user"
                ? html`<div class="fa-msg fa-msg--user">${entry.text}</div>`
                : html`<div class="fa-msg fa-msg--assistant">
                    ${entry.toolCount > 0 ? html`<div class="fa-tool-summary">已执行 ${entry.toolCount} 项工具调用</div>` : nothing}
                    <div class="fa-msg-md">${unsafeHTML(toSanitizedMarkdownHtml(entry.text))}</div>
                    ${renderResourceLinks(entry.links)}
                  </div>`)}
              ${liveStream ? html`<div class="fa-msg fa-msg--assistant"><div class="fa-msg-md">${unsafeHTML(toSanitizedMarkdownHtml(liveStream))}</div></div>` : nothing}
              ${isRunning
                ? html`<div class="fa-status-line">
                    <chat-running-status
                      .active=${true}
                      .startedAt=${state.chatStreamStartedAt}
                      .phase=${state.chatRuntimePhase ?? "preparing"}
                      .connected=${state.connected}
                      .cancelRequested=${Boolean(state.chatCancelRequested)}
                      .hasOutputAbove=${Boolean(entries.length || liveStream)}
                    ></chat-running-status>
                  </div>`
                : nothing}
            `
          : state.chatLoading
            ? html`<div class="fa-empty" role="status">正在加载会话记录…</div>`
            : html`<div class="fa-empty">
                <div>${pageContext.focusable ? `已识别当前上下文：${pageContext.summary}` : "当前无活跃对话，可随时发起咨询或排查。"}</div>
                ${pageContext.quickPrompts.length
                  ? html`<div class="fa-quick-list">
                      ${pageContext.quickPrompts.map((prompt) => html`<button
                        type="button"
                        class="fa-quick-btn"
                        ?disabled=${!state.connected || this.sendingQuickPrompt || Boolean(linkedId)}
                        @click=${() => void this._sendText(prompt, pageContext, false)}
                      >${prompt}</button>`)}
                    </div>`
                  : nothing}
              </div>`}
      </div>

      <div class="fa-footer">
        ${linkedId
          ? html`<div class="fa-readonly-note">
              <span>当前会话已关联正式调查（只读）</span>
              <button type="button" class="fa-attention-link" @click=${() => this._openLinkedInvestigation(linkedId)}>前往工作台 ↗</button>
            </div>`
          : html`
              ${pageContext.focusable || pageContext.selectionText
                ? html`<div class="fa-chips">
                    ${pageContext.focusable
                      ? html`<button
                          type="button"
                          class="fa-chip ${this.attachPageContext ? "fa-chip--active" : ""}"
                          aria-pressed=${String(this.attachPageContext)}
                          title="切换是否将当前页面对象作为上下文附带发送"
                          @click=${() => { this.attachPageContext = !this.attachPageContext; }}
                        >${this.attachPageContext ? "✓" : "+"} 本页：${pageContext.label}</button>`
                      : nothing}
                    ${pageContext.selectionText
                      ? html`<button
                          type="button"
                          class="fa-chip ${this.includeSelection && !pageContext.selectionRedacted ? "fa-chip--active" : ""}"
                          ?disabled=${Boolean(pageContext.selectionRedacted)}
                          aria-pressed=${String(this.includeSelection && !pageContext.selectionRedacted)}
                          title=${pageContext.selectionRedacted ? "检测到敏感凭据特征，已自动脱敏禁用附带" : "切换是否附带页面选中文本"}
                          @click=${() => { if (!pageContext.selectionRedacted) this.includeSelection = !this.includeSelection; }}
                        >${pageContext.selectionRedacted ? "选中文本已脱敏" : `${this.includeSelection ? "✓" : "+"} 选中片段`}</button>`
                      : nothing}
                  </div>`
                : nothing}
              <div class="fa-composer">
                <textarea
                  class="fa-textarea"
                  rows="1"
                  aria-label="向助手提问"
                  placeholder=${state.connected ? "输入问题（Enter 发送，Shift+Enter 换行）" : "等待实时连接恢复…"}
                  .value=${this.draft}
                  ?disabled=${!state.connected}
                  @input=${(e: Event) => { this.draft = (e.currentTarget as HTMLTextAreaElement).value; }}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                      e.preventDefault();
                      if (this.draft.trim()) void this._sendText(this.draft, pageContext, true);
                    }
                  }}
                ></textarea>
                ${isRunning && state.chatRunId && !this.draft.trim()
                  ? html`<button type="button" class="btn danger" @click=${() => void state.handleAbortChat()}>中止</button>`
                  : html`<button type="button" class="btn-primary" ?disabled=${!state.connected || !this.draft.trim() || this.sendingQuickPrompt} @click=${() => void this._sendText(this.draft, pageContext, true)}>发送</button>`}
              </div>
            `}
      </div>
    </section>`;
  }

  override render() {
    const state = this._activeChatState();
    if (!state || state.onboarding || !hasSlidePermission(this.permissions, "chat:view")) {
      return nothing;
    }

    const pageContext = this._pageContext();
    const pendingApproval = findPendingInlineApproval(state.chatMessages);
    const actionableAttention = this._actionableAttentionItems();
    const visualState = this._visualState(pageContext, pendingApproval);
    const skin = resolveFloatingAssistantSkin(
      state.settings?.floatingAssistantSkin ?? DEFAULT_FLOATING_ASSISTANT_SKIN,
    );
    const pos = this._effectivePosition();

    return html`
      ${this.open
        ? state.tab === "chat"
          ? this._renderCompactChatPageCard(state, actionableAttention, pendingApproval)
          : this._renderCompanionPopover(state, pageContext, actionableAttention, pendingApproval)
        : nothing}
      <button
        type="button"
        class="fa-trigger"
        draggable="false"
        data-skin=${skin.id}
        data-state=${visualState}
        style=${`left:${pos.x}px;top:${pos.y}px;width:${FLOATING_ICON_SIZE}px;height:${FLOATING_ICON_SIZE}px;`}
        aria-label=${STATE_ARIA_LABELS[visualState]}
        aria-expanded=${String(this.open)}
        title="拖动调整位置，点击展开或收起助手"
        @pointerdown=${this._onTriggerPointerDown}
        @dragstart=${(e: DragEvent) => e.preventDefault()}
        @click=${this._onTriggerClick}
      >${skin.render(visualState, FLOATING_ICON_SIZE)}</button>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "floating-agent-companion": FloatingAgentCompanion;
  }
}
