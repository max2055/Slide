import { LitElement, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { icons } from "../../../icons.ts";
import { isCronSessionKey, resolveSessionDisplayName } from "../session-presentation.ts";
import type { GatewaySessionRow, SessionsListResult } from "../types.ts";

const SLIDERS_ICON = html`<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="11" cy="18" r="2" fill="currentColor"/></svg>`;

function formatCompactSessionTime(updatedAt: number | null | undefined, now = Date.now()): string {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt <= 0) return "";
  const diffMs = Math.max(0, now - updatedAt);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 30) return `${days}d`;
  const d = new Date(updatedAt);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

@customElement("chat-session-sidebar")
export class ChatSessionSidebar extends LitElement {
  @property({ type: Boolean }) connected = false;
  @property({ type: String }) sessionKey = "";
  @property({ attribute: false }) sessionsResult: SessionsListResult | null = null;
  @property({ type: Boolean }) sessionsHideCron = true;
  @property({ type: Boolean }) showInvestigations = false;
  @property({ type: Boolean }) collapsed = false;
  @property({ attribute: false }) runningSessionKeys: ReadonlySet<string> = new Set();
  @property({ type: String }) activeSessionTitle: string | null = null;
  @property({ type: String }) activeLinkedInvestigationId: string | null = null;
  @property({ type: String }) activeLinkedInvestigationSource: "alert" | "manual" | null = null;
  @property({ attribute: false }) onSelectSession?: (key: string) => void;
  @property({ attribute: false }) onNewSession?: () => void;
  @property({ attribute: false }) onToggleCollapse?: () => void;
  @property({ attribute: false }) onToggleShowInvestigations?: (next: boolean) => void;
  @property({ attribute: false }) onOpenInvestigationsPage?: () => void;

  @state() private searchOpen = false;
  @state() private searchQuery = "";
  @state() private filterMenuOpen = false;
  private searchComposing = false;

  createRenderRoot() { return this; }

  private readonly handleDocumentClick = (e: MouseEvent) => {
    if (!this.filterMenuOpen) return;
    const target = e.target as Node | null;
    const popover = this.querySelector(".chat-session-filter-popover");
    const trigger = this.querySelector("[data-chat-session-filter-btn]");
    if (target && (popover?.contains(target) || trigger?.contains(target))) return;
    this.filterMenuOpen = false;
  };

  private readonly handleDocumentKeydown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && this.filterMenuOpen) this.filterMenuOpen = false;
  };

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener("click", this.handleDocumentClick);
    document.addEventListener("keydown", this.handleDocumentKeydown);
  }

  disconnectedCallback() {
    document.removeEventListener("click", this.handleDocumentClick);
    document.removeEventListener("keydown", this.handleDocumentKeydown);
    super.disconnectedCallback();
  }

  private openSearch() {
    this.searchOpen = true;
    this.filterMenuOpen = false;
    void this.updateComplete.then(() => {
      const input = this.querySelector<HTMLInputElement>("[data-chat-session-search-input]");
      input?.focus();
    });
  }

  private closeSearch() {
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchComposing = false;
  }

  private visibleRows(): {
    ordinary: GatewaySessionRow[];
    investigations: GatewaySessionRow[];
    directInvestigationRow: GatewaySessionRow | null;
  } {
    const rawRows = this.sessionsResult?.sessions ?? [];
    const activeKey = this.sessionKey.trim();
    const q = this.searchQuery.trim().toLowerCase();
    const ordinary: GatewaySessionRow[] = [];
    const investigations: GatewaySessionRow[] = [];
    const seen = new Set<string>();

    for (const row of rawRows) {
      if (!row?.key || seen.has(row.key)) continue;
      if (row.key !== activeKey && (row.kind === "global" || row.kind === "unknown")) continue;
      if (this.sessionsHideCron && row.key !== activeKey && isCronSessionKey(row.key)) continue;
      seen.add(row.key);
      const label = resolveSessionDisplayName(row.key, row);
      if (q && !label.toLowerCase().includes(q) && !row.key.toLowerCase().includes(q)) continue;
      if (row.linkedInvestigationId) investigations.push(row);
      else ordinary.push(row);
    }

    let directInvestigationRow: GatewaySessionRow | null = null;
    if (activeKey && this.activeLinkedInvestigationId && !this.showInvestigations) {
      const existing = investigations.find((r) => r.key === activeKey);
      directInvestigationRow = existing ?? {
        key: activeKey,
        kind: "direct",
        label: rawRows.find((r) => r.key === activeKey)?.label || this.activeSessionTitle || activeKey,
        updatedAt: rawRows.find((r) => r.key === activeKey)?.updatedAt ?? null,
        linkedInvestigationId: this.activeLinkedInvestigationId,
        linkedInvestigationSource: this.activeLinkedInvestigationSource,
      };
    }

    return { ordinary, investigations, directInvestigationRow };
  }

  private renderSessionRow(row: GatewaySessionRow) {
    const isActive = row.key === this.sessionKey;
    const isInvestigation = Boolean(row.linkedInvestigationId);
    const isRunning = !isInvestigation && (this.runningSessionKeys.has(row.key) || row.hasActiveRun === true);
    const label = resolveSessionDisplayName(row.key, row);
    const timeText = formatCompactSessionTime(row.updatedAt);
    const titleTooltip = isInvestigation ? `${label}（只读 · 调查会话）` : label;

    return html`
      <button
        type="button"
        class="chat-session-item ${isActive ? "is-active" : ""} ${isInvestigation ? "chat-session-item--investigation" : ""}"
        data-session-key=${row.key}
        ?disabled=${!this.connected}
        aria-current=${isActive ? "page" : nothing}
        title=${titleTooltip}
        @click=${() => {
          this.filterMenuOpen = false;
          if (this.sessionKey !== row.key) this.onSelectSession?.(row.key);
        }}
      >
        ${isInvestigation
          ? html`<span class="chat-session-item__icon" aria-hidden="true">${icons["lock"]}</span>`
          : isRunning
            ? html`<span class="chat-session-item__dot" title="正在执行" aria-label="正在执行"></span>`
            : nothing}
        <span class="chat-session-item__title">${label}</span>
        ${timeText ? html`<span class="chat-session-item__time">${timeText}</span>` : nothing}
      </button>
    `;
  }

  render() {
    const { ordinary, investigations, directInvestigationRow } = this.visibleRows();
    const visibleCount = ordinary.length + (this.showInvestigations ? investigations.length : 0);

    return html`
      <aside class="chat-session-pane ${this.collapsed ? "is-collapsed" : ""}" aria-label="对话会话列表">
        <div class="chat-session-pane__top">
          <button
            type="button"
            class="chat-session-new-btn"
            data-chat-new-session-btn
            ?disabled=${!this.connected}
            title="新建对话（当前任务继续运行）"
            aria-label="新建对话"
            @click=${() => {
              this.filterMenuOpen = false;
              this.onNewSession?.();
            }}
          >
            <span class="chat-session-new-btn__icon" aria-hidden="true">${icons["plus"]}</span>
            <span>新建对话</span>
          </button>
          <button
            type="button"
            class="chat-session-tool-btn"
            data-chat-session-collapse-btn
            title="收起会话列表"
            aria-label="收起会话列表"
            @click=${() => {
              this.filterMenuOpen = false;
              this.onToggleCollapse?.();
            }}
          >${icons["panel-left-close"]}</button>
        </div>

        <div class="chat-session-pane__head">
          ${this.searchOpen
            ? html`
                <div class="chat-session-search-inline">
                  <span class="chat-session-search-inline__icon" aria-hidden="true">${icons["search"]}</span>
                  <input
                    type="text"
                    class="chat-session-search-inline__input"
                    data-chat-session-search-input
                    placeholder="搜索会话…"
                    aria-label="按标题搜索会话"
                    @compositionstart=${() => { this.searchComposing = true; }}
                    @compositionend=${(e: CompositionEvent) => {
                      this.searchComposing = false;
                      this.searchQuery = (e.target as HTMLInputElement).value;
                    }}
                    @input=${(e: Event) => {
                      if (this.searchComposing || (e as InputEvent).isComposing) return;
                      this.searchQuery = (e.target as HTMLInputElement).value;
                    }}
                    @keydown=${(e: KeyboardEvent) => {
                      if (e.key === "Escape" && !this.searchComposing && !e.isComposing) {
                        e.stopPropagation();
                        this.closeSearch();
                      }
                    }}
                  />
                  <button
                    type="button"
                    class="chat-session-search-inline__clear"
                    data-chat-session-search-close
                    title="关闭搜索 (Esc)"
                    aria-label="关闭搜索"
                    @click=${() => this.closeSearch()}
                  >${icons["x"]}</button>
                </div>
              `
            : html`
                <span class="chat-session-pane__heading">
                  <span>会话列表</span>
                  <span class="chat-session-pane__count">${visibleCount}</span>
                </span>
              `}

          <div class="chat-session-pane__tools">
            ${!this.searchOpen
              ? html`
                  <button
                    type="button"
                    class="chat-session-tool-btn"
                    data-chat-session-search-toggle
                    title="搜索会话"
                    aria-label="搜索会话"
                    aria-pressed="false"
                    @click=${() => this.openSearch()}
                  >${icons["search"]}</button>
                `
              : nothing}
            <button
              type="button"
              class="chat-session-tool-btn ${this.filterMenuOpen || this.showInvestigations ? "is-active" : ""}"
              data-chat-session-filter-btn
              title="筛选会话（默认隐藏调查会话）"
              aria-label="筛选会话"
              aria-expanded=${String(this.filterMenuOpen)}
              @click=${(e: Event) => {
                e.stopPropagation();
                this.filterMenuOpen = !this.filterMenuOpen;
              }}
            >
              ${SLIDERS_ICON}
              ${this.showInvestigations ? html`<span class="chat-session-tool-btn__dot" aria-hidden="true"></span>` : nothing}
            </button>
          </div>

          ${this.filterMenuOpen
            ? html`
                <div class="chat-session-filter-popover" role="dialog" aria-label="会话筛选设置" @click=${(e: Event) => e.stopPropagation()}>
                  <div class="chat-session-filter-popover__title">会话显示筛选</div>
                  <div class="chat-session-filter-row">
                    <div class="chat-session-filter-row__text">
                      <span class="chat-session-filter-row__label">显示调查会话（只读）</span>
                      <span class="chat-session-filter-row__desc">默认隐藏，避免告警调查刷屏；开启后可原地查阅原始会话记录，不可在此继续发送。</span>
                    </div>
                    <button
                      type="button"
                      class="chat-session-switch"
                      role="switch"
                      data-chat-session-investigations-switch
                      aria-checked=${String(this.showInvestigations)}
                      aria-label="显示调查会话（只读）"
                      @click=${() => this.onToggleShowInvestigations?.(!this.showInvestigations)}
                    ></button>
                  </div>
                  <div class="chat-session-filter-popover__meta">
                    <span>${this.showInvestigations ? `已显示 ${investigations.length} 条调查会话` : "当前默认隐藏调查会话"}</span>
                  </div>
                </div>
              `
            : nothing}
        </div>

        <div class="chat-session-list" role="navigation" aria-label="历史会话">
          ${directInvestigationRow
            ? html`
                <div class="chat-session-group__label"><span>当前直达 · 调查只读</span></div>
                ${this.renderSessionRow(directInvestigationRow)}
                <div class="chat-session-group__divider"></div>
              `
            : nothing}

          ${this.showInvestigations
            ? html`<div class="chat-session-group__label"><span>普通对话</span><span>${ordinary.length}</span></div>`
            : nothing}

          ${ordinary.length
            ? repeat(ordinary, (row) => row.key, (row) => this.renderSessionRow(row))
            : html`<div class="chat-session-empty">${this.searchQuery.trim() ? "无匹配的普通对话" : "暂无历史对话"}</div>`}

          ${this.showInvestigations
            ? html`
                <div class="chat-session-group__label chat-session-group__divider">
                  <span>调查会话 · 只读</span>
                  <span>${investigations.length}</span>
                </div>
                ${investigations.length
                  ? repeat(investigations, (row) => row.key, (row) => this.renderSessionRow(row))
                  : html`<div class="chat-session-empty">${this.searchQuery.trim() ? "无匹配的调查会话" : "暂无调查会话"}</div>`}
              `
            : nothing}
        </div>

        <div class="chat-session-pane__footer">
          <span>${this.showInvestigations ? "调查会话仅可读" : "已默认隐藏调查会话"}</span>
          <button
            type="button"
            class="chat-session-pane__footer-link"
            data-chat-open-investigations-link
            @click=${() => this.onOpenInvestigationsPage?.()}
          >去调查页 &rsaquo;</button>
        </div>
      </aside>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "chat-session-sidebar": ChatSessionSidebar;
  }
}
