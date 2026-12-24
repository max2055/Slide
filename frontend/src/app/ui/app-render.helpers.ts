import { clearChatRecoveryNotice } from "./chat/recovery-notice.ts";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { t } from "../i18n/index.ts";
import { refreshChat, refreshChatAvatar, flushChatQueueForEvent } from "./app-chat.ts";
import { activateChatSession, chatSessionHost } from "./chat-session-state.ts";
import { renderChatAgentSelect } from "./chat/session-controls.ts";
import { syncUrlWithSessionKey } from "./app-settings.ts";
import type { AppViewState } from "./app-view-state.ts";
import { createChatModelOverride } from "./chat-model-ref.ts";
import { resolveChatModelOverrideValue, resolveChatModelSelectState } from "./chat-model-select-state.ts";
import { refreshSlashCommands } from "./chat/slash-commands.ts";
import { ChatState, loadChatHistory } from "./controllers/chat.ts";
import { loadSessions } from "./controllers/sessions.ts";
import { icons } from "../../icons.js";
import { iconForTab, pathForTab, titleForTab, type Tab } from "./navigation.ts";
import { isLegacyMainSessionKey, parseAgentSessionKey } from "./session-key.ts";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalString } from "./string-coerce.ts";
import { listThinkingLevelLabels, normalizeThinkLevel, resolveThinkingDefaultForModel } from "./thinking.ts";
import { countHiddenCronSessions, resolveSessionOptionGroups } from "./session-presentation.ts";
export {
  parseSessionKey,
  resolveSessionDisplayName,
  isCronSessionKey,
  resolveSessionOptionGroups,
} from "./session-presentation.ts";
export type { SessionKeyInfo } from "./session-presentation.ts";

type SessionDefaultsSnapshot = { mainSessionKey?: string; mainKey?: string };
type SessionSwitchHost = AppViewState & {
  chatStreamStartedAt: number | null;
  chatSideResultTerminalRuns: Set<string>;
  resetToolStream(): void;
  resetChatScroll(): void;
};
type ChatRefreshHost = AppViewState & {
  chatManualRefreshInFlight: boolean;
  chatNewMessagesBelow: boolean;
  resetToolStream(): void;
  scrollToBottom(opts?: { smooth?: boolean }): void;
  updateComplete?: Promise<unknown>;
};

const REFRESH_ICON = html`
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"></path>
    <path d="M21 3v5h-5"></path>
  </svg>
`;
const FOCUS_ICON = html`
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M4 7V4h3"></path><path d="M20 7V4h-3"></path>
    <path d="M4 17v3h3"></path><path d="M20 17v3h-3"></path>
    <circle cx="12" cy="12" r="3"></circle>
  </svg>
`;
const GEAR_ICON = html`
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="3"></circle>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
  </svg>
`;

export function resolveAssistantAttachmentAuthToken(state: Pick<AppViewState, "settings" | "password">) {
  return normalizeOptionalString(state.settings.username) ?? normalizeOptionalString(state.password) ?? null;
}

export function resolveSidebarChatSessionKey(state: AppViewState): string {
  const defaults = (state.hello?.snapshot as { sessionDefaults?: SessionDefaultsSnapshot } | undefined)?.sessionDefaults;
  for (const candidate of [defaults?.mainSessionKey, defaults?.mainKey]) {
    const key = normalizeOptionalString(candidate);
    if (key && !isLegacyMainSessionKey(key)) return key;
  }
  return "";
}

function resetChatStateForSessionSwitch(state: AppViewState, sessionKey: string) {
  const host = state as unknown as SessionSwitchHost;
  clearChatRecoveryNotice(state);
  activateChatSession(state, sessionKey);
  clearChatRecoveryNotice(state);
  host.resetChatScroll();
  state.applySettings({ ...state.settings, sessionKey, lastActiveSessionKey: sessionKey });
}

export function renderTab(state: AppViewState, tab: Tab, opts?: { collapsed?: boolean }) {
  const isActive = state.tab === tab;
  const collapsed = opts?.collapsed ?? state.settings.navCollapsed;
  return html`
    <a
      href=${pathForTab(tab, state.basePath)}
      class="nav-item ${isActive ? "nav-item--active" : ""}"
      @click=${(event: MouseEvent) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (tab === "chat" && !state.sessionKey) {
          resetChatStateForSessionSwitch(state, resolveSidebarChatSessionKey(state));
        }
        state.setTab(tab);
      }}
      title=${titleForTab(tab)}
    >
      <span class="nav-item__icon" aria-hidden="true">${icons[iconForTab(tab)]}</span>
      ${!collapsed ? html`<span class="nav-item__text">${titleForTab(tab)}</span>` : nothing}
    </a>
  `;
}

function renderCronFilterIcon(hiddenCount: number) {
  return html`
    <span style="position: relative; display: inline-flex; align-items: center;">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>
      </svg>
      ${hiddenCount > 0
        ? html`<span style="position:absolute;top:-5px;right:-6px;background:var(--accent);color:#fff;border-radius:var(--radius-full);font-size:9px;line-height:1;padding:1px 3px;pointer-events:none;">${hiddenCount}</span>`
        : ""}
    </span>
  `;
}

function renderSessionOptgroups(
  sessionGroups: ReturnType<typeof resolveSessionOptionGroups>,
  activeKey: string,
) {
  return repeat(
    sessionGroups,
    (group) => group.id,
    (group) => html`
      <optgroup label=${group.label}>
        ${repeat(
          group.options,
          (entry) => entry.key,
          (entry) => html`<option value=${entry.key} title=${entry.title} ?selected=${entry.key === activeKey}>${entry.label}</option>`,
        )}
      </optgroup>
    `,
  );
}

export function renderChatSessionSelect(state: AppViewState) {
  const agentSelect = renderChatAgentSelect(state, (s, nextKey) => switchChatSession(s, nextKey));
  const sessionGroups = resolveSessionOptionGroups(state, state.sessionKey, state.sessionsResult);
  const selectedSessionLabel =
    sessionGroups.flatMap((group) => group.options).find((entry) => entry.key === state.sessionKey)?.label ?? state.sessionKey;
  return html`
    <div class="chat-controls__session-row">
      ${agentSelect}
      <label class="field chat-controls__session">
        <select
          .value=${state.sessionKey}
          title=${selectedSessionLabel}
          ?disabled=${!state.connected || sessionGroups.length === 0}
          @change=${(e: Event) => {
            const next = (e.target as HTMLSelectElement).value;
            if (state.sessionKey !== next) switchChatSession(state, next);
          }}
        >${renderSessionOptgroups(sessionGroups, state.sessionKey)}</select>
      </label>
    </div>
  `;
}

export function renderChatComposerSelectors(state: AppViewState) {
  return html`
    <div class="chat-composer-selectors">
      ${renderChatModelSelect(state)}
      ${renderChatThinkingSelect(state)}
    </div>
  `;
}

function renderNewChatButton(state: AppViewState) {
  return html`<button class="btn btn--sm btn--icon" type="button"
    @click=${() => state.handleSendChat("/new", { restoreDraft: true })}
    title="新建对话（当前任务继续运行）" aria-label="新建对话">${icons["plus"]}</button>`;
}

function renderChatSettingToggles(state: AppViewState, includeOnboardingTitles: boolean) {
  const disabled = state.onboarding;
  const items: Array<{
    key: "chatShowThinking" | "chatShowToolCalls" | "chatFocusMode";
    active: boolean;
    title: string;
    icon: TemplateResult;
  }> = [
    { key: "chatShowThinking", active: disabled ? false : state.settings.chatShowThinking, title: t("chat.thinkingToggle"), icon: icons["dsh-think"] },
    { key: "chatShowToolCalls", active: disabled ? true : state.settings.chatShowToolCalls, title: t("chat.toolCallsToggle"), icon: icons["dsh-command"] },
    { key: "chatFocusMode", active: disabled ? true : state.settings.chatFocusMode, title: t("chat.focusToggle"), icon: FOCUS_ICON },
  ];
  return items.map(
    (item) => html`
      <button
        class="btn btn--sm btn--icon ${item.active ? "active" : ""}"
        ?disabled=${disabled}
        @click=${() => {
          if (!disabled) state.applySettings({ ...state.settings, [item.key]: !state.settings[item.key] });
        }}
        aria-pressed=${item.active}
        title=${includeOnboardingTitles && disabled ? t("chat.onboardingDisabled") : item.title}
      >${item.icon}</button>
    `,
  );
}

export function renderChatControls(state: AppViewState) {
  const hideCron = state.sessionsHideCron ?? true;
  const hiddenCronCount = hideCron ? countHiddenCronSessions(state.sessionKey, state.sessionsResult) : 0;
  return html`
    <div class="chat-controls">
      ${renderNewChatButton(state)}
      <button
        class="btn btn--sm btn--icon"
        .disabled=${state.chatLoading || !state.connected}
        @click=${async () => {
          const app = state as unknown as ChatRefreshHost;
          app.chatManualRefreshInFlight = true;
          app.chatNewMessagesBelow = false;
          await app.updateComplete;
          app.resetToolStream();
          try {
            await refreshChat(state as unknown as Parameters<typeof refreshChat>[0], { scheduleScroll: false, clearNotices: true });
            app.scrollToBottom({ smooth: true });
          } finally {
            requestAnimationFrame(() => {
              app.chatManualRefreshInFlight = false;
              app.chatNewMessagesBelow = false;
            });
          }
        }}
        title=${t("chat.refreshTitle")}
      >${REFRESH_ICON}</button>
      <span class="chat-controls__separator">|</span>
      ${renderChatSettingToggles(state, true)}
      <button
        class="btn btn--sm btn--icon ${hideCron ? "active" : ""}"
        @click=${() => { state.sessionsHideCron = !hideCron; }}
        aria-pressed=${hideCron}
        title=${hideCron
          ? hiddenCronCount > 0
            ? t("chat.showCronSessionsHidden", { count: String(hiddenCronCount) })
            : t("chat.showCronSessions")
          : t("chat.hideCronSessions")}
      >${renderCronFilterIcon(hiddenCronCount)}</button>
    </div>
  `;
}

export function renderChatMobileToggle(state: AppViewState) {
  const sessionGroups = resolveSessionOptionGroups(state, state.sessionKey, state.sessionsResult);
  return html`
    <div class="chat-mobile-controls-wrapper">
      ${renderNewChatButton(state)}
      <button
        class="btn btn--sm btn--icon chat-controls-mobile-toggle"
        @click=${(e: Event) => {
          e.stopPropagation();
          const dropdown = (e.currentTarget as HTMLElement).nextElementSibling as HTMLElement | null;
          if (!dropdown || !dropdown.classList.toggle("open")) return;
          const close = () => { dropdown.classList.remove("open"); document.removeEventListener("click", close); };
          setTimeout(() => document.addEventListener("click", close, { once: true }), 0);
        }}
        title="Chat settings"
        aria-label="Chat settings"
      >${GEAR_ICON}</button>
      <div class="chat-controls-dropdown" @click=${(e: Event) => e.stopPropagation()}>
        <div class="chat-controls">
          <label class="field chat-controls__session">
            <select
              .value=${state.sessionKey}
              @change=${(e: Event) => switchChatSession(state, (e.target as HTMLSelectElement).value)}
            >${renderSessionOptgroups(sessionGroups, state.sessionKey)}</select>
          </label>
          <div class="chat-controls__thinking">${renderChatSettingToggles(state, false)}</div>
        </div>
      </div>
    </div>
  `;
}

export function switchChatSession(state: AppViewState, nextSessionKey: string) {
  resetChatStateForSessionSwitch(state, nextSessionKey);
  syncUrlWithSessionKey(state as unknown as Parameters<typeof syncUrlWithSessionKey>[0], nextSessionKey, true);
  if (!nextSessionKey) return;
  void refreshChatAvatar(state);
  void refreshSlashCommands({ client: state.client, agentId: parseAgentSessionKey(nextSessionKey)?.agentId });
  const session = chatSessionHost(state);
  void loadChatHistory(session as unknown as ChatState).then(() => {
    void flushChatQueueForEvent(session as unknown as Parameters<typeof flushChatQueueForEvent>[0]);
  });
  try { (state.client as any)?.watchSession?.(nextSessionKey); } catch { /* best-effort */ }
  void refreshSessionOptions(state);
}

async function refreshSessionOptions(state: AppViewState) {
  await loadSessions(state as unknown as Parameters<typeof loadSessions>[0], {
    activeMinutes: 0,
    limit: 0,
    includeGlobal: true,
    includeUnknown: true,
  });
}

function renderComposerSelect(params: {
  modifier: "model" | "thinking";
  dataAttr: "data-chat-model-select" | "data-chat-thinking-select";
  ariaLabel: string;
  disabled: boolean;
  currentOverride: string;
  defaultLabel: string;
  options: Array<{ value: string; label: string }>;
  onChange: (next: string) => Promise<void>;
}) {
  const selectedLabel =
    params.currentOverride === ""
      ? params.defaultLabel
      : (params.options.find((entry) => entry.value === params.currentOverride)?.label ?? params.currentOverride);
  return html`
    <label class="chat-composer-select chat-composer-select--${params.modifier}">
      <span class="chat-composer-select__value" aria-hidden="true">${selectedLabel}</span>
      <span class="chat-composer-select__chevron" aria-hidden="true">${icons["dsh-chevron"]}</span>
      <select
        data-chat-model-select=${params.dataAttr === "data-chat-model-select" ? "true" : nothing}
        data-chat-thinking-select=${params.dataAttr === "data-chat-thinking-select" ? "true" : nothing}
        aria-label=${params.ariaLabel}
        title=${selectedLabel}
        ?disabled=${params.disabled}
        @change=${async (e: Event) => { await params.onChange((e.target as HTMLSelectElement).value.trim()); }}
      >
        <option value="" ?selected=${params.currentOverride === ""}>${params.defaultLabel}</option>
        ${repeat(
          params.options,
          (entry) => entry.value,
          (entry) => html`<option value=${entry.value} ?selected=${entry.value === params.currentOverride}>${entry.label}</option>`,
        )}
      </select>
    </label>
  `;
}

function isChatBusy(state: AppViewState): boolean {
  return state.chatLoading || state.chatSending || Boolean(state.chatRunId) || state.chatStream !== null;
}

function renderChatModelSelect(state: AppViewState) {
  const { currentOverride, defaultLabel, options } = resolveChatModelSelectState(state);
  return renderComposerSelect({
    modifier: "model",
    dataAttr: "data-chat-model-select",
    ariaLabel: t("chat.selectors.model"),
    disabled: !state.connected || isChatBusy(state) || (state.chatModelsLoading && options.length === 0) || !state.client,
    currentOverride,
    defaultLabel,
    options,
    onChange: (next) => switchChatModel(state, next),
  });
}

function resolveChatThinkingSelectState(state: AppViewState) {
  const activeRow = state.sessionsResult?.sessions?.find((row) => row.key === state.sessionKey);
  const persisted = activeRow?.thinkingLevel;
  const currentOverride =
    typeof persisted === "string" && persisted.trim()
      ? (normalizeThinkLevel(persisted) ?? persisted.trim())
      : "";
  const provider = activeRow?.modelProvider ?? state.sessionsResult?.defaults?.modelProvider ?? null;
  const model = activeRow?.model ?? state.sessionsResult?.defaults?.model ?? null;
  const defaultLevel =
    provider && model
      ? resolveThinkingDefaultForModel({ provider, model, catalog: state.chatModelCatalog ?? [] })
      : "off";
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  const addOption = (value: string) => {
    const trimmed = value.trim();
    const key = normalizeLowercaseStringOrEmpty(trimmed);
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    options.push({
      value: trimmed,
      label: trimmed.split(/[-_]/g).map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part)).join(" "),
    });
  };
  for (const label of listThinkingLevelLabels(provider)) {
    addOption(normalizeThinkLevel(label) ?? normalizeLowercaseStringOrEmpty(label));
  }
  if (currentOverride) addOption(currentOverride);
  return { currentOverride, defaultLabel: `默认（${defaultLevel}）`, options };
}

function renderChatThinkingSelect(state: AppViewState) {
  const { currentOverride, defaultLabel, options } = resolveChatThinkingSelectState(state);
  return renderComposerSelect({
    modifier: "thinking",
    dataAttr: "data-chat-thinking-select",
    ariaLabel: t("chat.selectors.thinkingLevel"),
    disabled: !state.connected || isChatBusy(state) || !state.client,
    currentOverride,
    defaultLabel,
    options,
    onChange: (next) => switchChatThinkingLevel(state, next),
  });
}

// Per-host, per-session ownership also distinguishes returning to the same value (ABA).
const modelSwitchRequests = new WeakMap<AppViewState, Map<string, symbol>>();
const thinkingSwitchRequests = new WeakMap<AppViewState, Map<string, symbol>>();

async function runSessionPatchRequest(
  state: AppViewState,
  registry: WeakMap<AppViewState, Map<string, symbol>>,
  sessionKey: string,
  payload: Record<string, unknown>,
  errorPrefix: string,
  onOptimistic: () => void,
  onRollback: () => void,
) {
  const requests = registry.get(state) ?? new Map<string, symbol>();
  registry.set(state, requests);
  const request = Symbol();
  requests.set(sessionKey, request);
  state.lastError = null;
  onOptimistic();
  try {
    await state.client!.request("sessions.patch", { key: sessionKey, ...payload });
    await refreshSessionOptions(state);
  } catch (err) {
    if (requests.get(sessionKey) === request) onRollback();
    state.lastError = `${errorPrefix}: ${String(err)}`;
  } finally {
    if (requests.get(sessionKey) === request) requests.delete(sessionKey);
  }
}

async function switchChatModel(state: AppViewState, nextModel: string) {
  if (!state.client || !state.connected || resolveChatModelOverrideValue(state) === nextModel) return;
  const targetSessionKey = state.sessionKey;
  const prevOverride = state.chatModelOverrides[targetSessionKey];
  const nextOverride = createChatModelOverride(nextModel);
  await runSessionPatchRequest(
    state,
    modelSwitchRequests,
    targetSessionKey,
    { model: nextModel || null },
    "Failed to set model",
    () => { state.chatModelOverrides = { ...state.chatModelOverrides, [targetSessionKey]: nextOverride }; },
    () => {
      if (state.chatModelOverrides[targetSessionKey] === nextOverride) {
        state.chatModelOverrides = { ...state.chatModelOverrides, [targetSessionKey]: prevOverride };
      }
    },
  );
}

function patchSessionThinkingLevel(state: AppViewState, sessionKey: string, thinkingLevel: string | undefined) {
  const current = state.sessionsResult;
  if (!current) return;
  state.sessionsResult = {
    ...current,
    sessions: current.sessions.map((row) => (row.key === sessionKey ? { ...row, thinkingLevel } : row)),
  };
}

async function switchChatThinkingLevel(state: AppViewState, nextThinkingLevel: string) {
  if (!state.client || !state.connected) return;
  const targetSessionKey = state.sessionKey;
  const previousThinkingLevel = state.sessionsResult?.sessions?.find((row) => row.key === targetSessionKey)?.thinkingLevel;
  const normalizedNext = (normalizeThinkLevel(nextThinkingLevel) ?? nextThinkingLevel.trim()) || undefined;
  const normalizedPrev =
    typeof previousThinkingLevel === "string" && previousThinkingLevel.trim()
      ? (normalizeThinkLevel(previousThinkingLevel) ?? previousThinkingLevel.trim())
      : undefined;
  if ((normalizedPrev ?? "") === (normalizedNext ?? "")) return;
  await runSessionPatchRequest(
    state,
    thinkingSwitchRequests,
    targetSessionKey,
    { thinkingLevel: normalizedNext ?? null },
    "Failed to set thinking level",
    () => {
      patchSessionThinkingLevel(state, targetSessionKey, normalizedNext);
      state.chatThinkingLevel = normalizedNext ?? null;
    },
    () => {
      const currentRow = state.sessionsResult?.sessions?.find((row) => row.key === targetSessionKey);
      if (currentRow?.thinkingLevel !== normalizedNext) return;
      patchSessionThinkingLevel(state, targetSessionKey, previousThinkingLevel);
      if (state.sessionKey === targetSessionKey && state.chatThinkingLevel === (normalizedNext ?? null)) {
        state.chatThinkingLevel = normalizedPrev ?? null;
      }
    },
  );
}

export function renderSidebarConnectionStatus(state: AppViewState) {
  const label = state.connected ? t("common.online") : t("common.offline");
  return html`
    <span
      class="sidebar-version__status ${state.connected ? "sidebar-connection-status--online" : "sidebar-connection-status--offline"}"
      role="img"
      aria-live="polite"
      aria-label="Gateway status: ${label}"
      title="Gateway status: ${label}"
    ></span>
  `;
}
