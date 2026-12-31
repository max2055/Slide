import { clearChatRecoveryNotice } from "./chat/recovery-notice.ts";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { t } from "../i18n/index.ts";
import { refreshChat, refreshChatAvatar, flushChatQueueForEvent } from "./app-chat.ts";
import { activateChatSession, chatSessionHost, isCurrentChatSession } from "./chat-session-state.ts";
import { renderChatAgentSelect } from "./chat/session-controls.ts";
import { syncUrlWithSessionKey } from "./app-settings.ts";
import type { AppViewState } from "./app-view-state.ts";
import { buildQualifiedChatModelValue, createChatModelOverride } from "./chat-model-ref.ts";
import { resolveChatModelOverrideValue, resolveChatModelSelectState } from "./chat-model-select-state.ts";
import { restoreChatQueue } from "./chat/queue-storage.ts";
import { ChatState, loadChatHistory } from "./controllers/chat.ts";
import { loadSessions } from "./controllers/sessions.ts";
import { icons } from "../../icons.js";
import { iconForTab, pathForTab, titleForTab, type Tab } from "./navigation.ts";
import { isLegacyMainSessionKey } from "./session-key.ts";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalString } from "./string-coerce.ts";
import {
  formatThinkingDefaultLabel,
  formatThinkingOptionLabel,
  listThinkingLevelLabels,
  normalizeThinkLevel,
  resolveThinkingDefaultForModel,
} from "./thinking.ts";
import { resolveSessionDisplayName, resolveSessionOptionGroups } from "./session-presentation.ts";
export { parseSessionKey, resolveSessionDisplayName, isCronSessionKey, resolveSessionOptionGroups } from "./session-presentation.ts";
export type { SessionKeyInfo } from "./session-presentation.ts";

type SessionDefaultsSnapshot = { mainSessionKey?: string; mainKey?: string };
type SessionSwitchHost = AppViewState & { chatStreamStartedAt: number | null; chatSideResultTerminalRuns: Set<string>; resetChatScroll(): void; };
type ChatRefreshHost = AppViewState & { chatManualRefreshInFlight: boolean; chatNewMessagesBelow: boolean; resetChatProjection(): void; scrollToBottom(opts?: { smooth?: boolean }): void; updateComplete?: Promise<unknown>; };

const REFRESH_ICON = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"></path><path d="M21 3v5h-5"></path></svg>`;
const FOCUS_ICON = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V4h3"></path><path d="M20 7V4h-3"></path><path d="M4 17v3h3"></path><path d="M20 17v3h-3"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
const GEAR_ICON = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`;

export function resolveSidebarChatSessionKey(state: AppViewState): string {
  const defaults = (state.hello?.snapshot as { sessionDefaults?: SessionDefaultsSnapshot } | undefined)?.sessionDefaults;
  for (const candidate of [defaults?.mainSessionKey, defaults?.mainKey]) {
    const key = normalizeOptionalString(candidate);
    if (key && !isLegacyMainSessionKey(key)) return key;
  }
  return "";
}

function resetChatStateForSessionSwitch(state: AppViewState, sessionKey: string) {
  clearChatRecoveryNotice(state);
  activateChatSession(state, sessionKey);
  clearChatRecoveryNotice(state);
  (state as unknown as SessionSwitchHost).resetChatScroll();
  state.applySettings({ ...state.settings, sessionKey, lastActiveSessionKey: sessionKey });
}

export function renderTab(state: AppViewState, tab: Tab, opts?: { collapsed?: boolean }) {
  const collapsed = opts?.collapsed ?? state.settings.navCollapsed;
  return html`<a href=${pathForTab(tab, state.basePath)} class="nav-item ${state.tab === tab ? "nav-item--active" : ""}"
    @click=${(event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (tab === "chat" && !state.sessionKey) resetChatStateForSessionSwitch(state, resolveSidebarChatSessionKey(state));
      state.setTab(tab);
    }} title=${titleForTab(tab)}>
    <span class="nav-item__icon" aria-hidden="true">${icons[iconForTab(tab)]}</span>
    ${!collapsed ? html`<span class="nav-item__text">${titleForTab(tab)}</span>` : nothing}
  </a>`;
}

function renderSessionOptgroups(sessionGroups: ReturnType<typeof resolveSessionOptionGroups>, activeKey: string) {
  return repeat(sessionGroups, g => g.id, g => html`<optgroup label=${g.label}>
    ${repeat(g.options, e => e.key, e => html`<option value=${e.key} title=${e.title} ?selected=${e.key === activeKey}>${e.label}</option>`)}
  </optgroup>`);
}

export function renderChatSessionSelect(state: AppViewState) {
  const sessionGroups = resolveSessionOptionGroups(state, state.sessionKey, state.sessionsResult);
  const selectedLabel = sessionGroups.flatMap(g => g.options).find(e => e.key === state.sessionKey)?.label ?? state.sessionKey;
  return html`<div class="chat-controls__session-row">
    ${renderChatAgentSelect(state, (s, nextKey) => switchChatSession(s, nextKey))}
    <label class="field chat-controls__session">
      <select .value=${state.sessionKey} title=${selectedLabel} ?disabled=${!state.connected || !sessionGroups.length}
        @change=${(e: Event) => { const next = (e.target as HTMLSelectElement).value; if (state.sessionKey !== next) switchChatSession(state, next); }}>
        ${renderSessionOptgroups(sessionGroups, state.sessionKey)}
      </select>
    </label>
  </div>`;
}

export function renderChatComposerSelectors(state: AppViewState) {
  return html`<div class="chat-composer-selectors">${renderChatModelSelect(state)}${renderChatThinkingSelect(state)}</div>`;
}

const renderNewChatButton = (state: AppViewState) => html`<button class="btn btn--sm btn--icon" type="button"
  @click=${() => state.handleSendChat("/new", { restoreDraft: true })} title="新建对话（当前任务继续运行）" aria-label="新建对话">${icons["plus"]}</button>`;

function renderChatSettingToggles(state: AppViewState, includeOnboardingTitles: boolean) {
  const disabled = state.onboarding;
  const items: Array<{ key: "chatShowThinking" | "chatShowToolCalls" | "chatFocusMode"; active: boolean; title: string; icon: TemplateResult }> = [
    { key: "chatShowThinking", active: disabled ? false : state.settings.chatShowThinking, title: t("chat.thinkingToggle"), icon: icons["dsh-think"] },
    { key: "chatShowToolCalls", active: disabled ? true : state.settings.chatShowToolCalls, title: t("chat.toolCallsToggle"), icon: icons["dsh-command"] },
    { key: "chatFocusMode", active: disabled ? true : state.settings.chatFocusMode, title: t("chat.focusToggle"), icon: FOCUS_ICON },
  ];
  return items.map(item => html`<button class="btn btn--sm btn--icon ${item.active ? "active" : ""}" ?disabled=${disabled}
    @click=${() => { if (!disabled) state.applySettings({ ...state.settings, [item.key]: !state.settings[item.key] }); }}
    aria-pressed=${item.active} title=${includeOnboardingTitles && disabled ? t("chat.onboardingDisabled") : item.title}>${item.icon}</button>`);
}

export function renderChatHeaderTitle(
  state: AppViewState,
  linkedInvestigationId?: string | null,
  linkedInvestigationSource?: "alert" | "manual" | null,
  sessionTitleFallback?: string | null,
) {
  const activeKey = state.sessionKey.trim();
  const activeRow = activeKey ? state.sessionsResult?.sessions?.find((row) => row.key === activeKey) : undefined;
  const fallbackRow = !activeRow && sessionTitleFallback ? { key: activeKey, kind: "direct" as const, label: sessionTitleFallback, updatedAt: null } : activeRow;
  const title = activeKey ? resolveSessionDisplayName(activeKey, fallbackRow) : "新对话";
  const readonlyLabel = linkedInvestigationSource === "alert" ? "只读 · 告警触发" : "只读 · 调查会话";
  return html`<div class="chat-stage-header-title">
    ${state.chatSessionPaneCollapsed
      ? html`<button
          type="button"
          class="btn btn--sm btn--icon"
          data-chat-session-expand-btn
          title="展开会话列表"
          aria-label="展开会话列表"
          @click=${() => { state.chatSessionPaneCollapsed = false; }}
        >${icons["panel-left-open"]}</button>`
      : nothing}
    <span class="chat-stage-header-title__text" title=${title}>${title}</span>
    ${linkedInvestigationId
      ? html`<span class="chat-readonly-badge" data-chat-readonly-badge>${icons["lock"]}<span>${readonlyLabel}</span></span>`
      : nothing}
    ${renderChatAgentSelect(state, (s, nextKey) => switchChatSession(s, nextKey))}
  </div>`;
}

export function renderChatControls(state: AppViewState, opts?: { showNewButton?: boolean }) {
  return html`<div class="chat-controls">
    ${opts?.showNewButton !== false ? renderNewChatButton(state) : nothing}
    <button class="btn btn--sm btn--icon" .disabled=${state.chatLoading || !state.connected} @click=${async () => {
      const app = state as unknown as ChatRefreshHost;
      app.chatManualRefreshInFlight = true; app.chatNewMessagesBelow = false;
      await app.updateComplete; app.resetChatProjection();
      try {
        await refreshChat(state as unknown as Parameters<typeof refreshChat>[0], { scheduleScroll: false, clearNotices: true });
        app.scrollToBottom({ smooth: true });
      } finally { requestAnimationFrame(() => { app.chatManualRefreshInFlight = false; app.chatNewMessagesBelow = false; }); }
    }} title=${t("chat.refreshTitle")}>${REFRESH_ICON}</button>
    <span class="chat-controls__separator">|</span>
    ${renderChatSettingToggles(state, true)}
  </div>`;
}

export function renderChatMobileToggle(state: AppViewState) {
  const sessionGroups = resolveSessionOptionGroups(state, state.sessionKey, state.sessionsResult);
  return html`<div class="chat-mobile-controls-wrapper">
    ${renderNewChatButton(state)}
    <button class="btn btn--sm btn--icon chat-controls-mobile-toggle" @click=${(e: Event) => {
      e.stopPropagation();
      const dropdown = (e.currentTarget as HTMLElement).nextElementSibling as HTMLElement | null;
      if (!dropdown || !dropdown.classList.toggle("open")) return;
      const close = () => { dropdown.classList.remove("open"); document.removeEventListener("click", close); };
      setTimeout(() => document.addEventListener("click", close, { once: true }), 0);
    }} title="Chat settings" aria-label="Chat settings">${GEAR_ICON}</button>
    <div class="chat-controls-dropdown" @click=${(e: Event) => e.stopPropagation()}><div class="chat-controls">
      <label class="field chat-controls__session"><select .value=${state.sessionKey} @change=${(e: Event) => switchChatSession(state, (e.target as HTMLSelectElement).value)}>${renderSessionOptgroups(sessionGroups, state.sessionKey)}</select></label>
      <div class="chat-controls__thinking">${renderChatSettingToggles(state, false)}</div>
    </div></div>
  </div>`;
}

export function switchChatSession(state: AppViewState, nextSessionKey: string) {
  resetChatStateForSessionSwitch(state, nextSessionKey);
  syncUrlWithSessionKey(state as unknown as Parameters<typeof syncUrlWithSessionKey>[0], nextSessionKey, true);
  if (!nextSessionKey) return;
  void refreshChatAvatar(state);
  const session = chatSessionHost(state);
  void loadChatHistory(session as unknown as ChatState).then(() => {
    if (!isCurrentChatSession(session) || session.sessionKey.trim() !== nextSessionKey.trim() || (session as Record<string, unknown>).chatAccessDenied) {
      return;
    }
    if (!session.chatQueue.length) {
      const restored = restoreChatQueue(nextSessionKey);
      if (restored.length) session.chatQueue = restored;
    }
    if (!session.chatRunId && !session.chatSending) {
      void flushChatQueueForEvent(session as unknown as Parameters<typeof flushChatQueueForEvent>[0]);
    }
  });
  try { (state.client as any)?.watchSession?.(nextSessionKey); } catch { /* best-effort */ }
  void refreshSessionOptions(state);
}

const refreshSessionOptions = (state: AppViewState) =>
  loadSessions(state as unknown as Parameters<typeof loadSessions>[0], { activeMinutes: 0, limit: 0, includeGlobal: true, includeUnknown: true });

function renderComposerSelect(params: {
  modifier: "model" | "thinking"; dataAttr: "data-chat-model-select" | "data-chat-thinking-select";
  ariaLabel: string; disabled: boolean; currentOverride: string; defaultLabel: string;
  options: Array<{ value: string; label: string }>; onChange: (next: string) => Promise<void>;
}) {
  const selectedLabel = !params.currentOverride ? params.defaultLabel : (params.options.find(e => e.value === params.currentOverride)?.label ?? params.currentOverride);
  return html`<label class="chat-composer-select chat-composer-select--${params.modifier}">
    <span class="chat-composer-select__value" aria-hidden="true">${selectedLabel}</span>
    <span class="chat-composer-select__chevron" aria-hidden="true">${icons["dsh-chevron"]}</span>
    <select data-chat-model-select=${params.dataAttr === "data-chat-model-select" ? "true" : nothing}
      data-chat-thinking-select=${params.dataAttr === "data-chat-thinking-select" ? "true" : nothing}
      aria-label=${params.ariaLabel} title=${selectedLabel} ?disabled=${params.disabled}
      @change=${async (e: Event) => { await params.onChange((e.target as HTMLSelectElement).value.trim()); }}>
      <option value="" ?selected=${!params.currentOverride}>${params.defaultLabel}</option>
      ${repeat(params.options, e => e.value, e => html`<option value=${e.value} ?selected=${e.value === params.currentOverride}>${e.label}</option>`)}
    </select>
  </label>`;
}

export function resolveActiveChatModelSupportsVision(state: AppViewState): boolean | undefined {
  const sessionKey = state.sessionKey.trim();
  const activeRow = sessionKey ? state.sessionsResult?.sessions?.find(row => row.key === sessionKey) : undefined;
  const provider = activeRow?.modelProvider ?? state.sessionsResult?.defaults?.modelProvider ?? null;
  const model = activeRow?.model ?? state.sessionsResult?.defaults?.model ?? null;
  const catalog = state.chatModelCatalog ?? [];
  const modelSelect = resolveChatModelSelectState(state);
  const effectiveModelRef = modelSelect.currentOverride || modelSelect.defaultModel;
  const matchedEntry = (effectiveModelRef
    ? catalog.find(entry => buildQualifiedChatModelValue(entry.id, entry.provider) === effectiveModelRef || entry.id === effectiveModelRef)
    : undefined)
    ?? (provider && model ? catalog.find(entry => entry.provider === provider && entry.id === model) : undefined)
    ?? (model ? catalog.find(entry => entry.id === model) : undefined);
  if (matchedEntry) {
    if (typeof matchedEntry.supportsVision === "boolean") return matchedEntry.supportsVision;
    if (Array.isArray(matchedEntry.input)) return matchedEntry.input.includes("image");
  }
  const isDefaultModel = !modelSelect.currentOverride || modelSelect.currentOverride === modelSelect.defaultModel;
  if (isDefaultModel && typeof state.sessionsResult?.defaults?.supportsVision === "boolean") {
    return state.sessionsResult.defaults.supportsVision;
  }
  return undefined;
}

const isChatBusy = (state: AppViewState) => state.chatLoading || state.chatSending || Boolean(state.chatRunId) || state.chatStream !== null;

function renderChatModelSelect(state: AppViewState) {
  const { currentOverride, defaultLabel, options } = resolveChatModelSelectState(state);
  return renderComposerSelect({
    modifier: "model", dataAttr: "data-chat-model-select", ariaLabel: t("chat.selectors.model"),
    disabled: !state.connected || isChatBusy(state) || (state.chatModelsLoading && !options.length) || !state.client,
    currentOverride, defaultLabel, options, onChange: next => switchChatModel(state, next),
  });
}

function renderChatThinkingSelect(state: AppViewState) {
  const sessionKey = state.sessionKey.trim();
  const activeRow = sessionKey ? state.sessionsResult?.sessions?.find(row => row.key === sessionKey) : undefined;
  const persisted = sessionKey ? (activeRow ? activeRow.thinkingLevel : state.chatThinkingLevel) : state.chatThinkingLevel;
  const currentOverride = typeof persisted === "string" && persisted.trim() ? (normalizeThinkLevel(persisted) ?? persisted.trim()) : "";
  const provider = activeRow?.modelProvider ?? state.sessionsResult?.defaults?.modelProvider ?? null;
  const model = activeRow?.model ?? state.sessionsResult?.defaults?.model ?? null;
  const catalog = state.chatModelCatalog ?? [];
  const modelSelect = resolveChatModelSelectState(state);
  const effectiveModelRef = modelSelect.currentOverride || modelSelect.defaultModel;
  const matchedEntry = (effectiveModelRef
    ? catalog.find(entry => buildQualifiedChatModelValue(entry.id, entry.provider) === effectiveModelRef || entry.id === effectiveModelRef)
    : undefined)
    ?? (provider && model ? catalog.find(entry => entry.provider === provider && entry.id === model) : undefined)
    ?? (model ? catalog.find(entry => entry.id === model) : undefined);
  const isDefaultModel = !modelSelect.currentOverride || modelSelect.currentOverride === modelSelect.defaultModel;
  const defaults = state.sessionsResult?.defaults;

  let rawLevels: readonly string[];
  let defaultLevel: string | undefined;
  let hideWhenEmpty = false;
  if (matchedEntry?.reasoningConfig) {
    if (matchedEntry.reasoningConfig.protocol === "none") {
      hideWhenEmpty = true;
      rawLevels = [];
    } else {
      rawLevels = matchedEntry.reasoningConfig.levels ?? [];
      defaultLevel = matchedEntry.reasoningConfig.defaultLevel;
    }
  } else if (matchedEntry && matchedEntry.reasoning === false) {
    hideWhenEmpty = true;
    rawLevels = [];
  } else if (isDefaultModel && defaults?.reasoningProtocol === "none") {
    hideWhenEmpty = true;
    rawLevels = [];
  } else if (isDefaultModel && defaults?.thinkingLevels?.length) {
    rawLevels = defaults.thinkingLevels;
    defaultLevel = defaults.thinkingDefault;
  } else if (activeRow?.thinkingLevels?.length) {
    rawLevels = activeRow.thinkingLevels;
    defaultLevel = activeRow.thinkingDefault;
  } else {
    rawLevels = listThinkingLevelLabels(provider);
    defaultLevel = provider && model ? resolveThinkingDefaultForModel({ provider, model, catalog }) : undefined;
  }

  if (hideWhenEmpty && !currentOverride) return nothing;
  const seen = new Set<string>(), options: Array<{ value: string; label: string }> = [];
  const addOption = (value: string) => {
    const trimmed = value.trim(), key = normalizeLowercaseStringOrEmpty(trimmed);
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    options.push({ value: trimmed, label: formatThinkingOptionLabel(trimmed) });
  };
  for (const label of rawLevels) addOption(normalizeThinkLevel(label) ?? normalizeLowercaseStringOrEmpty(label));
  if (currentOverride) addOption(currentOverride);
  if (!options.length && !currentOverride) return nothing;
  return renderComposerSelect({
    modifier: "thinking", dataAttr: "data-chat-thinking-select", ariaLabel: t("chat.selectors.thinkingLevel"),
    disabled: !state.connected || isChatBusy(state) || !state.client,
    currentOverride, defaultLabel: formatThinkingDefaultLabel(defaultLevel), options, onChange: next => switchChatThinkingLevel(state, next),
  });
}

const modelSwitchRequests = new WeakMap<AppViewState, Map<string, symbol>>();
const thinkingSwitchRequests = new WeakMap<AppViewState, Map<string, symbol>>();

async function runSessionPatchRequest(
  state: AppViewState, registry: WeakMap<AppViewState, Map<string, symbol>>, sessionKey: string,
  payload: Record<string, unknown>, errorPrefix: string, onOptimistic: () => void, onRollback: () => void,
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
  } finally { if (requests.get(sessionKey) === request) requests.delete(sessionKey); }
}

async function switchChatModel(state: AppViewState, nextModel: string) {
  if (!state.client || !state.connected || resolveChatModelOverrideValue(state) === nextModel) return;
  const key = state.sessionKey, prev = state.chatModelOverrides[key], next = createChatModelOverride(nextModel);
  if (!key.trim()) {
    state.lastError = null;
    state.chatModelOverrides = { ...state.chatModelOverrides, [key]: next };
    return;
  }
  await runSessionPatchRequest(state, modelSwitchRequests, key, { model: nextModel || null }, "Failed to set model",
    () => { state.chatModelOverrides = { ...state.chatModelOverrides, [key]: next }; },
    () => { if (state.chatModelOverrides[key] === next) state.chatModelOverrides = { ...state.chatModelOverrides, [key]: prev }; });
}

function patchSessionThinkingLevel(state: AppViewState, sessionKey: string, thinkingLevel: string | undefined) {
  if (!state.sessionsResult) return;
  state.sessionsResult = { ...state.sessionsResult, sessions: state.sessionsResult.sessions.map(r => (r.key === sessionKey ? { ...r, thinkingLevel } : r)) };
}

async function switchChatThinkingLevel(state: AppViewState, nextThinkingLevel: string) {
  if (!state.client || !state.connected) return;
  const key = state.sessionKey;
  const next = (normalizeThinkLevel(nextThinkingLevel) ?? nextThinkingLevel.trim()) || undefined;
  if (!key.trim()) {
    const prevDraft = typeof state.chatThinkingLevel === "string" && state.chatThinkingLevel.trim()
      ? (normalizeThinkLevel(state.chatThinkingLevel) ?? state.chatThinkingLevel.trim())
      : undefined;
    if ((prevDraft ?? "") === (next ?? "")) return;
    state.lastError = null;
    state.chatThinkingLevel = next ?? null;
    return;
  }
  const prevRaw = state.sessionsResult?.sessions?.find(r => r.key === key)?.thinkingLevel;
  const prev = typeof prevRaw === "string" && prevRaw.trim() ? (normalizeThinkLevel(prevRaw) ?? prevRaw.trim()) : undefined;
  if ((prev ?? "") === (next ?? "")) return;
  await runSessionPatchRequest(state, thinkingSwitchRequests, key, { thinkingLevel: next ?? null }, "Failed to set thinking level",
    () => { patchSessionThinkingLevel(state, key, next); state.chatThinkingLevel = next ?? null; },
    () => {
      if (state.sessionsResult?.sessions?.find(r => r.key === key)?.thinkingLevel !== next) return;
      patchSessionThinkingLevel(state, key, prevRaw);
      if (state.sessionKey === key && state.chatThinkingLevel === (next ?? null)) state.chatThinkingLevel = prev ?? null;
    });
}
