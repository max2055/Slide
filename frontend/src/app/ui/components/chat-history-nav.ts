import { html, LitElement, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { styleMap } from "lit/directives/style-map.js";
import { icons } from "../../../icons.ts";
import { copyTextToClipboard } from "../chat/copy-as-markdown.ts";
import type { HistoryTurn } from "../chat/history-navigation.ts";
import "./app-card.ts";

@customElement("chat-history-nav")
export class ChatHistoryNav extends LitElement {
  @property({ attribute: false }) turns: HistoryTurn[] = [];
  @property() sessionKey = "";
  @property() stream = "";
  @property({ attribute: false }) onNavigate?: (turn: HistoryTurn) => void;
  @state() private hovered = -1;
  @state() private activeKey = "";
  @state() private previewTop = 0;
  @state() private copied = false;
  private thread: HTMLElement | null = null;
  private anchors: HTMLElement[] = [];
  private mutationObserver?: MutationObserver;
  private resizeObserver?: ResizeObserver;
  private frame = 0;
  private highlightTimer?: ReturnType<typeof setTimeout>;
  private copiedTimer?: ReturnType<typeof setTimeout>;
  private highlighted?: HTMLElement;
  private jumpVersion = 0;
  private historyJumpInProgress = false;
  private pointerY: number | null = null;
  private lastPointerX: number | null = null;

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.detach();
  }

  private detach() {
    this.stopOutsidePointerWatch();
    if (this.thread) {
      delete this.thread.dataset.historyJumping;
      delete this.thread.dataset.historyJumpTop;
    }
    this.thread?.removeEventListener("scroll", this.schedulePosition);
    this.thread = null;
    this.mutationObserver?.disconnect();
    this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.frame);
    clearTimeout(this.highlightTimer);
    clearTimeout(this.copiedTimer);
    this.copiedTimer = undefined;
    this.copied = false;
    this.highlighted?.classList.remove("chat-history-highlight");
    this.jumpVersion++;
    this.historyJumpInProgress = false;
  }

  protected override updated(changed: PropertyValues) {
    if (changed.has("sessionKey")) {
      if (this.thread) delete this.thread.dataset.historyReading;
      this.detach();
      this.hovered = -1;
      this.activeKey = "";
    }
    const thread = this.parentElement?.querySelector<HTMLElement>(".chat-thread") ?? null;
    if (thread !== this.thread) {
      this.detach();
      this.thread = thread;
      this.thread?.addEventListener("scroll", this.schedulePosition, { passive: true });
      this.mutationObserver = new MutationObserver(this.refreshAnchors);
      if (thread) this.mutationObserver.observe(thread, { childList: true, subtree: true });
      this.resizeObserver = new ResizeObserver(this.schedulePosition);
      if (thread) {
        this.resizeObserver.observe(thread);
        const inner = thread.querySelector(".chat-thread-inner");
        if (inner) this.resizeObserver.observe(inner);
      }
      this.resizeObserver.observe(this);
      this.refreshAnchors();
    }
    if (changed.has("turns")) this.refreshAnchors();
    if (this.hovered >= 0) {
      const card = this.renderRoot.querySelector<HTMLElement>("app-card");
      const button = this.renderRoot.querySelectorAll(".tick")[this.hovered];
      if (card && button) {
        const bounds = this.getBoundingClientRect();
        const btnRect = button.getBoundingClientRect();
        const tickCenter = btnRect.top + btnRect.height / 2 - bounds.top;
        const cardHeight = card.offsetHeight;
        const top = Math.max(0, Math.min(tickCenter - cardHeight / 2, bounds.height - cardHeight));
        if (Math.abs(this.previewTop - top) > 1) this.previewTop = top;
      }
    }
  }

  private refreshAnchors = () => {
    this.anchors = Array.from(this.thread?.querySelectorAll<HTMLElement>("[data-chat-turn]") ?? []);
    this.schedulePosition();
  };

  private schedulePosition = () => {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      if (!this.thread || !this.anchors.length) return;
      const top = this.thread.getBoundingClientRect().top + 32;
      let active = this.anchors[0];
      for (const anchor of this.anchors) {
        if (anchor.getBoundingClientRect().top > top) break;
        active = anchor;
      }
      if (this.thread.scrollHeight - this.thread.scrollTop - this.thread.clientHeight <= 4) active = this.anchors[this.anchors.length - 1];
      const key = active.dataset.chatTurn ?? "";
      if (key !== this.activeKey) {
        this.activeKey = key;
        // Follow transcript scrolling only while the user is not browsing the ruler.
        if (this.hovered < 0 && !this.historyJumpInProgress) {
          const index = this.turns.findIndex((turn) => turn.key === key);
          const button = this.renderRoot.querySelectorAll<HTMLElement>(".tick")[index];
          const ruler = this.renderRoot.querySelector<HTMLElement>("nav");
          if (button && ruler) {
            if (button.offsetTop < ruler.scrollTop) ruler.scrollTop = button.offsetTop;
            else if (button.offsetTop + button.offsetHeight > ruler.scrollTop + ruler.clientHeight) ruler.scrollTop = button.offsetTop + button.offsetHeight - ruler.clientHeight;
          }
        }
      }
    });
  };

  private watchingOutsidePointer = false;

  private startOutsidePointerWatch() {
    if (this.watchingOutsidePointer || typeof document === "undefined") return;
    this.watchingOutsidePointer = true;
    document.addEventListener("pointermove", this.handleDocumentPointerMove, { passive: true });
  }

  private stopOutsidePointerWatch() {
    if (!this.watchingOutsidePointer || typeof document === "undefined") return;
    this.watchingOutsidePointer = false;
    document.removeEventListener("pointermove", this.handleDocumentPointerMove);
  }

  private handleDocumentPointerMove = (event: PointerEvent) => {
    if (this.hovered < 0) {
      this.stopOutsidePointerWatch();
      return;
    }
    // Never dismiss while user is dragging to select text inside the preview card.
    if (event.buttons !== 0) {
      this.lastPointerX = event.clientX;
      return;
    }
    const nav = this.renderRoot.querySelector<HTMLElement>("nav");
    const card = this.renderRoot.querySelector<HTMLElement>("#history-preview");
    const x = event.clientX;
    const y = event.clientY;
    const prevX = this.lastPointerX;
    this.lastPointerX = x;
    const movingRight = prevX !== null && x > prevX + 1;
    const inRect = (rect: DOMRect | undefined, padX = 0, padY = 0) =>
      Boolean(rect && x >= rect.left - padX && x <= rect.right + padX && y >= rect.top - padY && y <= rect.bottom + padY);
    const navRect = nav?.getBoundingClientRect();
    const cardRect = card?.getBoundingClientRect();
    if (inRect(navRect) || inRect(cardRect)) {
      return;
    }
    // Keep open across the entire corridor from the active tick right half to the card's
    // right edge whenever within the card's vertical span (jitter-proof diagonal travel).
    const inCardVerticalBand = Boolean(cardRect && y >= cardRect.top && y <= cardRect.bottom);
    const inCorridor = Boolean(
      navRect &&
      cardRect &&
      inCardVerticalBand &&
      x >= navRect.left &&
      x <= cardRect.right &&
      (x >= navRect.left + 26 || movingRight),
    );
    if (inCorridor) {
      return;
    }
    this.close();
  };

  private preview(index: number) {
    if (this.hovered !== index) {
      this.copied = false;
      clearTimeout(this.copiedTimer);
      this.copiedTimer = undefined;
    }
    this.hovered = index;
    this.startOutsidePointerWatch();
    const button = this.renderRoot.querySelectorAll(".tick")[index];
    if (button) {
      const bounds = this.getBoundingClientRect();
      const btnRect = button.getBoundingClientRect();
      const card = this.renderRoot.querySelector<HTMLElement>("app-card");
      const cardHeight = card?.offsetHeight || 88;
      const tickCenter = btnRect.top + btnRect.height / 2 - bounds.top;
      this.previewTop = Math.max(0, Math.min(tickCenter - cardHeight / 2, bounds.height - cardHeight));
    }
  }

  private close = () => {
    this.stopOutsidePointerWatch();
    this.hovered = -1;
    this.pointerY = null;
    this.lastPointerX = null;
    this.copied = false;
    clearTimeout(this.copiedTimer);
    this.copiedTimer = undefined;
  };

  private handleNavLeave = (event: PointerEvent) => {
    const card = this.renderRoot.querySelector<HTMLElement>("#history-preview");
    const related = event.relatedTarget as Node | null;
    if (card && related && card.contains(related)) {
      return;
    }
    const nav = event.currentTarget as HTMLElement | null;
    const navRect = nav?.getBoundingClientRect();
    const cardRect = card?.getBoundingClientRect();
    const movingRight = this.lastPointerX !== null && event.clientX > this.lastPointerX + 1;
    // Pointer leaving the ruler while heading into or inside the card's corridor: keep open.
    if (
      navRect &&
      cardRect &&
      event.clientX >= navRect.left &&
      event.clientX <= cardRect.right &&
      event.clientY >= cardRect.top &&
      event.clientY <= cardRect.bottom &&
      (event.clientX >= navRect.left + 26 || movingRight)
    ) {
      return;
    }
    // Leaving vertically into blank ruler space or left out of the ruler closes immediately.
    this.close();
  };

  private handleCardLeave = (event: PointerEvent) => {
    if (event.buttons !== 0) return;
    const nav = this.renderRoot.querySelector<HTMLElement>("nav");
    const related = event.relatedTarget as Node | null;
    if (nav && related && nav.contains(related)) {
      return;
    }
    const navRect = nav?.getBoundingClientRect();
    const cardRect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect();
    // Moving back left from the card toward the tick bar within the card's vertical band stays open.
    if (
      navRect &&
      cardRect &&
      event.clientX >= navRect.left &&
      event.clientX <= cardRect.left &&
      event.clientY >= cardRect.top &&
      event.clientY <= cardRect.bottom
    ) {
      return;
    }
    this.close();
  };

  private handleTickEnter(event: PointerEvent, index: number) {
    const nav = this.renderRoot.querySelector<HTMLElement>("nav");
    const navRect = nav?.getBoundingClientRect();
    // When moving rightward through the right-edge buffer toward an open preview card,
    // keep the current turn locked so diagonal hand drift does not switch cards mid-transit.
    if (this.hovered >= 0 && navRect && event.clientX >= navRect.right - 10) {
      return;
    }
    this.preview(index);
  }

  private handleTickClick(event: MouseEvent, entry: HistoryTurn) {
    // Release pointer-triggered focus so subsequent modifier keys (e.g. Shift) never show a focus ring on the tick.
    if (event.detail > 0) {
      (event.currentTarget as HTMLElement | null)?.blur();
    }
    void this.navigate(entry);
  }

  private async copyPreview(event: Event, turn: HistoryTurn, answer: string | undefined) {
    event.stopPropagation();
    const text = answer ? `${turn.question}\n\n${answer}` : turn.question;
    const ok = await copyTextToClipboard(text);
    if (!ok || !this.isConnected) return;
    this.copied = true;
    clearTimeout(this.copiedTimer);
    this.copiedTimer = setTimeout(() => {
      this.copied = false;
      this.copiedTimer = undefined;
    }, 1500);
  }

  private rulerScrolled = () => {
    if (this.pointerY === null) { this.requestUpdate(); return; }
    const ruler = this.renderRoot.querySelector<HTMLElement>("nav");
    const first = this.renderRoot.querySelector<HTMLElement>(".tick");
    if (!ruler || !first) return;
    const index = Math.floor((this.pointerY - ruler.getBoundingClientRect().top + ruler.scrollTop) / first.offsetHeight);
    if (index >= 0 && index < this.turns.length) this.preview(index);
    else this.close();
  };

  async navigate(turn: HistoryTurn) {
    const version = ++this.jumpVersion;
    this.historyJumpInProgress = true;
    this.close();
    try {
      if (this.thread) {
        this.thread.dataset.historyReading = "true";
        this.thread.dataset.historyJumping = "true";
      }
      this.onNavigate?.(turn);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (version !== this.jumpVersion || !this.isConnected || !this.thread) return;
      this.refreshAnchors();
      const target = this.anchors.find((anchor) => anchor.dataset.chatTurn === turn.key);
      if (!target) return;
      // Set position immediately so scheduled streaming scrolls cannot win the race.
      this.thread.scrollTop += target.getBoundingClientRect().top - this.thread.getBoundingClientRect().top - 8;
      this.thread.dataset.historyJumpTop = String(Math.round(this.thread.scrollTop));
      this.activeKey = turn.key;
      this.highlighted?.classList.remove("chat-history-highlight");
      clearTimeout(this.highlightTimer);
      this.highlighted = target;
      target.classList.add("chat-history-highlight");
      this.highlightTimer = setTimeout(() => target.classList.remove("chat-history-highlight"), 1600);
      // Let the scroll event and the resulting position/layout callbacks finish before following again.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    } finally {
      if (version === this.jumpVersion) {
        this.historyJumpInProgress = false;
        if (this.thread) {
          delete this.thread.dataset.historyJumping;
          delete this.thread.dataset.historyJumpTop;
        }
      }
    }
  }

  private keydown(event: KeyboardEvent, index: number) {
    if (event.key === "Escape") { this.close(); return; }
    let next = index;
    if (event.key === "ArrowDown") next++;
    else if (event.key === "ArrowUp") next--;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = this.turns.length - 1;
    else return;
    event.preventDefault();
    this.renderRoot.querySelectorAll<HTMLButtonElement>(".tick")[Math.max(0, Math.min(next, this.turns.length - 1))]?.focus();
  }

  override render() {
    const turn = this.turns[this.hovered];
    const answer = turn === this.turns[this.turns.length - 1] && this.stream.trim() ? this.stream.slice(0, 400) : turn?.answer;
    return html`
      <style>
        :host { display: block; position: absolute; inset: var(--space-sm) auto var(--space-sm) 0; width: 4rem; z-index: 5; }
        :host([hidden]) { display: none; }
        :host > div { height: 100%; display: flex; flex-direction: column; justify-content: center; }
        nav { position: relative; width: 2.75rem; flex: 0 1 auto; min-height: 0; max-height: 100%; overflow: auto; scrollbar-width: none; overscroll-behavior: contain; }
        nav::-webkit-scrollbar { display: none; }
        .tick { display: flex; align-items: center; width: 100%; height: .625rem; padding: 0 var(--space-sm); border: 0; background: transparent; cursor: pointer; }
        .tick::before { content: ""; display: block; width: var(--tick-width, .375rem); height: .125rem; flex-shrink: 0; background: var(--border-strong, var(--border)); transition: width 120ms ease-out, background 120ms ease-out; }
        .tick[aria-current="true"]::before { background: var(--muted); }
        .tick[data-hovered]::before { background: var(--text-strong); }
        .tick:focus,
        .tick:focus-visible { outline: none; box-shadow: none; }
        .tick:focus-visible::before { background: var(--accent); width: 1.625rem; }
        app-card { position: absolute; left: 2.75rem; width: min(22rem, calc(var(--history-panel-width, 100vw) - 3.75rem)); max-height: 100%; overflow: auto; overscroll-behavior: contain; border-radius: var(--radius-lg); }
        app-card::part(root) { border-radius: var(--radius-lg); }
        app-card::part(header), app-card::part(footer) { display: none; }
        app-card::part(body) { padding: 11px 13px; user-select: text; }
        .preview-head { display: flex; align-items: flex-start; gap: 8px; }
        .question { flex: 1 1 auto; min-width: 0; color: var(--text-strong); font-size: 12.5px; font-weight: 500; -webkit-line-clamp: 3; cursor: text; user-select: text; }
        .answer { color: var(--muted); font-size: 12px; margin-top: 6px; -webkit-line-clamp: 4; cursor: text; user-select: text; }
        .question, .answer { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; line-height: 1.5; }
        .preview-copy { position: relative; flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; margin: -2px -4px 0 0; padding: 0; border: none; border-radius: var(--radius-sm); background: transparent; color: var(--muted); cursor: pointer; transition: color 100ms ease, background 100ms ease; }
        .preview-copy:hover, .preview-copy:focus-visible { color: var(--text-strong); background: var(--bg-hover); outline: none; }
        .preview-copy[data-copied] { color: var(--ok); }
        .preview-copy__icon { position: relative; display: inline-flex; width: 14px; height: 14px; pointer-events: none; }
        .preview-copy__copy, .preview-copy__check { position: absolute; inset: 0; display: inline-flex; align-items: center; justify-content: center; transition: opacity 120ms ease; }
        .preview-copy__check { opacity: 0; }
        .preview-copy[data-copied] .preview-copy__copy { opacity: 0; }
        .preview-copy[data-copied] .preview-copy__check { opacity: 1; }
        .preview-copy svg { width: 14px; height: 14px; display: block; fill: none; stroke: none; stroke-width: 1.2; pointer-events: none; }
        @media (prefers-reduced-motion: reduce) { .tick::before, .preview-copy { transition: none; } }
      </style>
      <div @focusout=${(event: FocusEvent) => { if (!this.renderRoot.contains(event.relatedTarget as Node)) this.close(); }}>
        <nav aria-label="历史对话导航" @pointerleave=${this.handleNavLeave} @scroll=${this.rulerScrolled} @pointermove=${(event: PointerEvent) => { this.pointerY = event.clientY; this.lastPointerX = event.clientX; const navRect = (event.currentTarget as HTMLElement).getBoundingClientRect(); if (this.hovered < 0 || event.clientX < navRect.right - 10) this.rulerScrolled(); }}>
          ${repeat(this.turns, (entry) => entry.key, (entry, index) => {
            const distance = this.hovered < 0 ? 99 : Math.abs(index - this.hovered);
            const width = [1.625, 1.25, .875, .625][distance] ?? .375;
            return html`<button type="button" class="tick" style=${styleMap({ "--tick-width": `${width}rem` })}
              aria-label=${`第 ${index + 1} 轮：${entry.question}`} aria-current=${String(entry.key === this.activeKey)}
              aria-describedby=${index === this.hovered ? "history-preview" : nothing}
              tabindex=${entry.key === this.activeKey || (!this.activeKey && index === 0) ? 0 : -1}
              ?data-hovered=${index === this.hovered}
              @pointerenter=${(event: PointerEvent) => this.handleTickEnter(event, index)} @focus=${() => this.preview(index)}
              @keydown=${(event: KeyboardEvent) => this.keydown(event, index)} @click=${(event: MouseEvent) => this.handleTickClick(event, entry)}></button>`;
          })}
        </nav>
        ${turn ? html`<app-card id="history-preview" role="tooltip" variant="elevated" style=${styleMap({ top: `${this.previewTop}px` })}
          @pointerleave=${this.handleCardLeave}>
          <div class="preview-head">
            <div class="question">${turn.question}</div>
            <button type="button" class="preview-copy" ?data-copied=${this.copied}
              title=${this.copied ? "已复制" : "复制内容"} aria-label=${this.copied ? "已复制" : "复制内容"}
              @click=${(event: Event) => void this.copyPreview(event, turn, answer)}>
              <span class="preview-copy__icon" aria-hidden="true">
                <span class="preview-copy__copy">${icons["dsh-copy"]}</span>
                <span class="preview-copy__check">${icons["dsh-check"]}</span>
              </span>
            </button>
          </div>
          <div class="answer">${answer || "暂无回复"}</div>
        </app-card>` : nothing}
      </div>`;
  }
}
