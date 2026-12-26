import { html } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { t } from "../../i18n/index.ts";
import type { AppViewState } from "../app-view-state.ts";
import { resolveSessionOptionGroups } from "../session-presentation.ts";
import { buildAgentMainSessionKey, normalizeAgentId, parseAgentSessionKey } from "../session-key.ts";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalString } from "../string-coerce.ts";
import type { SessionsListResult } from "../types.ts";

type ChatSessionSwitchHandler = (state: AppViewState, nextSessionKey: string) => void;
type ChatAgentFilterOption = { id: string; label: string };

const resolveChatAgentFilterId = (state: AppViewState, sessionKey: string): string =>
  normalizeAgentId(parseAgentSessionKey(sessionKey)?.agentId ?? state.agentsList?.defaultId ?? "main");

function isSessionKeyTiedToAgent(key: string, agentId: string, defaultAgentId: string): boolean {
  const parsed = parseAgentSessionKey(key);
  return parsed ? normalizeAgentId(parsed.agentId) === agentId : agentId === defaultAgentId;
}

function resolveAgentGroupLabel(state: AppViewState, agentIdRaw: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(agentIdRaw);
  const agent = (state.agentsList?.agents ?? []).find((e) => normalizeLowercaseStringOrEmpty(e.id) === normalized);
  const name = normalizeOptionalString(agent?.identity?.name) ?? normalizeOptionalString(agent?.name) ?? "";
  return name && name !== agentIdRaw ? `${name} (${agentIdRaw})` : agentIdRaw;
}

function resolvePreferredSessionForAgent(state: AppViewState, agentId: string): string {
  const normalizedAgentId = normalizeAgentId(agentId);
  const defaultAgentId = normalizeAgentId(state.agentsList?.defaultId ?? "main");
  if (normalizeAgentId(parseAgentSessionKey(state.sessionKey)?.agentId ?? defaultAgentId) === normalizedAgentId) {
    return state.sessionKey;
  }
  const rows = state.sessionsResult?.sessions ?? [];
  let row: (typeof rows)[number] | undefined;
  for (const entry of rows) {
    if (isSessionKeyTiedToAgent(entry.key, normalizedAgentId, defaultAgentId) && (!row || (entry.updatedAt ?? 0) > (row.updatedAt ?? 0))) {
      row = entry;
    }
  }
  return row?.key ?? buildAgentMainSessionKey({ agentId: normalizedAgentId });
}

function resolveChatAgentFilterOptions(state: AppViewState): ChatAgentFilterOption[] {
  const seen = new Set<string>();
  const options: ChatAgentFilterOption[] = [];
  const add = (agentId: string) => {
    const normalized = normalizeAgentId(agentId);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    options.push({ id: normalized, label: resolveAgentGroupLabel(state, normalized) });
  };
  add(resolveChatAgentFilterId(state, state.sessionKey));
  add(state.agentsList?.defaultId ?? "main");
  for (const agent of state.agentsList?.agents ?? []) add(agent.id);
  for (const row of state.sessionsResult?.sessions ?? []) {
    const parsed = parseAgentSessionKey(row.key);
    if (parsed) add(parsed.agentId);
  }
  return options;
}

export function renderChatAgentSelect(
  state: AppViewState,
  onSwitchSession: ChatSessionSwitchHandler,
  options = resolveChatAgentFilterOptions(state),
) {
  if (options.length <= 1) return "";
  const activeAgentId = resolveChatAgentFilterId(state, state.sessionKey);
  const selectedLabel = options.find((e) => e.id === activeAgentId)?.label ?? activeAgentId;
  return html`<label class="field chat-controls__session chat-controls__agent">
    <select data-chat-agent-filter="true" aria-label=${t("chat.selectors.agentFilter")} title=${selectedLabel} .value=${activeAgentId} ?disabled=${!state.connected}
      @change=${(e: Event) => {
        const nextAgentId = normalizeAgentId((e.target as HTMLSelectElement).value);
        if (nextAgentId !== activeAgentId) onSwitchSession(state, resolvePreferredSessionForAgent(state, nextAgentId));
      }}>
      ${repeat(options, (e) => e.id, (e) => html`<option value=${e.id} ?selected=${e.id === activeAgentId}>${e.label}</option>`)}
    </select>
  </label>`;
}

export function renderChatSessionSelect(state: AppViewState, onSwitchSession: ChatSessionSwitchHandler = () => undefined) {
  const activeAgentId = resolveChatAgentFilterId(state, state.sessionKey);
  const defaultAgentId = normalizeAgentId(state.agentsList?.defaultId ?? "main");
  const filteredSessions: SessionsListResult | null = state.sessionsResult
    ? { ...state.sessionsResult, sessions: state.sessionsResult.sessions.filter((r) => isSessionKeyTiedToAgent(r.key, activeAgentId, defaultAgentId) || r.key === state.sessionKey) }
    : null;
  const sessionGroups = resolveSessionOptionGroups(state, state.sessionKey, filteredSessions);
  const agentOptions = resolveChatAgentFilterOptions(state);
  const agentSelect = renderChatAgentSelect(state, onSwitchSession, agentOptions);
  const selectedSessionLabel = sessionGroups.flatMap((g) => g.options).find((e) => e.key === state.sessionKey)?.label ?? state.sessionKey;
  const rowClass = [
    "chat-controls__session-row",
    agentOptions.length > 1 ? "" : "chat-controls__session-row--single-agent",
    state.sessionSwitchFlashKey === state.sessionKey ? "chat-controls__session-row--flash" : "",
  ].filter(Boolean).join(" ");
  return html`
    <div class=${rowClass}>
      ${agentSelect}
      <label class="field chat-controls__session chat-controls__session-picker">
        <select data-chat-session-select="true" aria-label=${t("chat.selectors.session")} .value=${state.sessionKey} title=${selectedSessionLabel}
          ?disabled=${!state.connected || sessionGroups.length === 0}
          @change=${(e: Event) => {
            const next = (e.target as HTMLSelectElement).value;
            if (state.sessionKey !== next) onSwitchSession(state, next);
          }}>
          ${repeat(sessionGroups, (g) => g.id, (g) => html`<optgroup label=${g.label}>
            ${repeat(g.options, (e) => e.key, (e) => html`<option value=${e.key} title=${e.title} ?selected=${e.key === state.sessionKey}>${e.label}</option>`)}
          </optgroup>`)}
        </select>
      </label>
    </div>
    <div class="chat-controls__session-notice" role="status" aria-live="polite">
      ${(state.sessionSwitchNotice as any)?.text ?? state.sessionSwitchNotice ?? ""}
    </div>
  `;
}
