import { html, LitElement, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { styleMap } from "lit/directives/style-map.js";
import { icons } from "../../../icons.ts";
import { copyTextToClipboard } from "../chat/copy-as-markdown.ts";
import type { HistoryTurn } from "../chat/history-navigation.ts";
import "./app-card.ts";

const NAV_STYLE = `
  :host { display: block; position: absolute; inset: var(--space-sm) auto var(--space-sm) 0; width: 4rem; z-index: 5; }
  :host([hidden]) { display: none; }
  :host > div { height: 100%; display: flex; flex-direction: column; justify-content: center; }
  nav { position: relative; width: 2.75rem; flex: 0 1 auto; min-height: 0; max-height: 100%; overflow: auto; scrollbar-width: none; overscroll-behavior: contain; }
  nav::-webkit-scrollbar { display: none; }
  .tick { display: flex; align-items: center; width: 100%; height: .625rem; padding: 0 var(--space-sm); border: 0; background: transparent; cursor: pointer; }
  .tick::before { content: ""; display: block; width: var(--tick-width, .375rem); height: .125rem; flex-shrink: 0; background: var(--border-strong, var(--border)); transition: width 120ms ease-out, background 120ms ease-out; }
  .tick[aria-current="true"]::before { background: var(--muted); }
  .tick[data-hovered]::before { background: var(--text-strong); }
  .tick:focus, .tick:focus-visible { outline: none; box-shadow: none; }
  .tick:focus-visible::before { background: var(--accent); width: 1.625rem; }
  app-card { position: absolute; left: 2.75rem; width: min(22rem, calc(var(--history-panel-width, 100vw) - 3.75rem)); max-height: 100%; overflow: auto; overscroll-behavior: contain; border-radius: var(--radius-lg); }
  app-card::part(root) { border-radius: var(--radius-lg); }
  app-card::part(header), app-card::part(footer) { display: none; }
  app-card::part(body) { padding: 11px 13px; user-select: text; }
  .preview-head { display: flex; align-items: flex-start; gap: 8px; }
  .question, .answer { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; line-height: 1.5; cursor: text; user-select: text; }
  .question { flex: 1 1 auto; min-width: 0; color: var(--text-strong); font-size: 12.5px; font-weight: 500; -webkit-line-clamp: 3; }
  .answer { color: var(--muted); font-size: 12px; margin-top: 6px; -webkit-line-clamp: 4; }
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
`;

const inRect = (x: number, y: number, rect?: DOMRect) => Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
const inCorridor = (x: number, y: number, navRect: DOMRect | undefined, cardRect: DOMRect | undefined, movingRight: boolean) =>
  Boolean(navRect && cardRect && y >= cardRect.top && y <= cardRect.bottom && x >= navRect.left && x <= cardRect.right && (x >= navRect.left + 26 || movingRight));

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
  private watchingOutsidePointer = false;

  override disconnectedCallback() { super.disconnectedCallback(); this.detach(); }

  private resetCopied() {
    clearTimeout(this.copiedTimer); this.copiedTimer = undefined; this.copied = false;
  }

  private detach() {
    this.stopOutsidePointerWatch();
    if (this.thread) { delete this.thread.dataset.historyJumping; delete this.thread.dataset.historyJumpTop; }
    this.thread?.removeEventListener("scroll", this.schedulePosition);
    this.thread = null;
    this.mutationObserver?.disconnect(); this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.frame); clearTimeout(this.highlightTimer); this.resetCopied();
    this.highlighted?.classList.remove("chat-history-highlight");
    this.jumpVersion++; this.historyJumpInProgress = false;
  }

  private computePreviewTop(index: number, fallbackHeight = 0) {
    const button = this.renderRoot.querySelectorAll(".tick")[index];
    const card = this.renderRoot.querySelector<HTMLElement>("app-card");
    if (!button || (!card && !fallbackHeight)) return null;
    const bounds = this.getBoundingClientRect(), btnRect = button.getBoundingClientRect();
    const cardHeight = card?.offsetHeight || fallbackHeight;
    return Math.max(0, Math.min(btnRect.top + btnRect.height / 2 - bounds.top - cardHeight / 2, bounds.height - cardHeight));
  }

  protected override updated(changed: PropertyValues) {
    if (changed.has("sessionKey")) {
      if (this.thread) delete this.thread.dataset.historyReading;
      this.detach(); this.hovered = -1; this.activeKey = "";
    }
    const thread = this.parentElement?.querySelector<HTMLElement>(".chat-thread") ?? null;
    if (thread !== this.thread) {
      this.detach(); this.thread = thread;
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
      const top = this.computePreviewTop(this.hovered);
      if (top !== null && Math.abs(this.previewTop - top) > 1) this.previewTop = top;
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
      for (const anchor of this.anchors) { if (anchor.getBoundingClientRect().top > top) break; active = anchor; }
      if (this.thread.scrollHeight - this.thread.scrollTop - this.thread.clientHeight <= 4) active = this.anchors.at(-1)!;
      const key = active.dataset.chatTurn ?? "";
      if (key !== this.activeKey) {
        this.activeKey = key;
        if (this.hovered < 0 && !this.historyJumpInProgress) {
          const button = this.renderRoot.querySelectorAll<HTMLElement>(".tick")[this.turns.findIndex(t => t.key === key)];
          const ruler = this.renderRoot.querySelector<HTMLElement>("nav");
          if (button && ruler) {
            if (button.offsetTop < ruler.scrollTop) ruler.scrollTop = button.offsetTop;
            else if (button.offsetTop + button.offsetHeight > ruler.scrollTop + ruler.clientHeight) ruler.scrollTop = button.offsetTop + button.offsetHeight - ruler.clientHeight;
          }
        }
      }
    });
  };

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
    if (this.hovered < 0) { this.stopOutsidePointerWatch(); return; }
    if (event.buttons !== 0) { this.lastPointerX = event.clientX; return; }
    const x = event.clientX, y = event.clientY, prevX = this.lastPointerX;
    this.lastPointerX = x;
    const navRect = this.renderRoot.querySelector<HTMLElement>("nav")?.getBoundingClientRect();
    const cardRect = this.renderRoot.querySelector<HTMLElement>("#history-preview")?.getBoundingClientRect();
    if (inRect(x, y, navRect) || inRect(x, y, cardRect) || inCorridor(x, y, navRect, cardRect, prevX !== null && x > prevX + 1)) return;
    this.close();
  };

  private preview(index: number) {
    if (this.hovered !== index) this.resetCopied();
    this.hovered = index;
    this.startOutsidePointerWatch();
    const top = this.computePreviewTop(index, 88);
    if (top !== null) this.previewTop = top;
  }

  private close = () => {
    this.stopOutsidePointerWatch();
    this.hovered = -1; this.pointerY = null; this.lastPointerX = null; this.resetCopied();
  };

  private handleNavLeave = (event: PointerEvent) => {
    const card = this.renderRoot.querySelector<HTMLElement>("#history-preview");
    if (card && event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return;
    const navRect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect();
    const movingRight = this.lastPointerX !== null && event.clientX > this.lastPointerX + 1;
    if (inCorridor(event.clientX, event.clientY, navRect, card?.getBoundingClientRect(), movingRight)) return;
    this.close();
  };

  private handleCardLeave = (event: PointerEvent) => {
    if (event.buttons !== 0) return;
    const nav = this.renderRoot.querySelector<HTMLElement>("nav");
    if (nav && event.relatedTarget instanceof Node && nav.contains(event.relatedTarget)) return;
    const navRect = nav?.getBoundingClientRect(), cardRect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect();
    if (navRect && cardRect && event.clientX >= navRect.left && event.clientX <= cardRect.left && event.clientY >= cardRect.top && event.clientY <= cardRect.bottom) return;
    this.close();
  };

  private handleTickEnter(event: PointerEvent, index: number) {
    const navRect = this.renderRoot.querySelector<HTMLElement>("nav")?.getBoundingClientRect();
    if (this.hovered >= 0 && navRect && event.clientX >= navRect.right - 10) return;
    this.preview(index);
  }

  private handleTickClick(event: MouseEvent, entry: HistoryTurn) {
    if (event.detail > 0) (event.currentTarget as HTMLElement | null)?.blur();
    void this.navigate(entry);
  }

  private async copyPreview(event: Event, turn: HistoryTurn, answer: string | undefined) {
    event.stopPropagation();
    if (!(await copyTextToClipboard(answer ? `${turn.question}\n\n${answer}` : turn.question)) || !this.isConnected) return;
    this.copied = true; clearTimeout(this.copiedTimer);
    this.copiedTimer = setTimeout(() => { this.copied = false; this.copiedTimer = undefined; }, 1500);
  }

  private rulerScrolled = () => {
    if (this.pointerY === null) { this.requestUpdate(); return; }
    const ruler = this.renderRoot.querySelector<HTMLElement>("nav"), first = this.renderRoot.querySelector<HTMLElement>(".tick");
    if (!ruler || !first) return;
    const index = Math.floor((this.pointerY - ruler.getBoundingClientRect().top + ruler.scrollTop) / first.offsetHeight);
    if (index >= 0 && index < this.turns.length) this.preview(index); else this.close();
  };

  async navigate(turn: HistoryTurn) {
    const version = ++this.jumpVersion;
    this.historyJumpInProgress = true; this.close();
    try {
      if (this.thread) { this.thread.dataset.historyReading = "true"; this.thread.dataset.historyJumping = "true"; }
      this.onNavigate?.(turn);
      await new Promise<void>(r => requestAnimationFrame(() => r()));
      if (version !== this.jumpVersion || !this.isConnected || !this.thread) return;
      this.refreshAnchors();
      const target = this.anchors.find(a => a.dataset.chatTurn === turn.key);
      if (!target) return;
      this.thread.scrollTop += target.getBoundingClientRect().top - this.thread.getBoundingClientRect().top - 8;
      this.thread.dataset.historyJumpTop = String(Math.round(this.thread.scrollTop));
      this.activeKey = turn.key;
      this.highlighted?.classList.remove("chat-history-highlight");
      clearTimeout(this.highlightTimer);
      this.highlighted = target; target.classList.add("chat-history-highlight");
      this.highlightTimer = setTimeout(() => target.classList.remove("chat-history-highlight"), 1600);
      await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    } finally {
      if (version === this.jumpVersion) {
        this.historyJumpInProgress = false;
        if (this.thread) { delete this.thread.dataset.historyJumping; delete this.thread.dataset.historyJumpTop; }
      }
    }
  }

  private keydown(event: KeyboardEvent, index: number) {
    if (event.key === "Escape") { this.close(); return; }
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? this.turns.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    this.renderRoot.querySelectorAll<HTMLButtonElement>(".tick")[Math.max(0, Math.min(next, this.turns.length - 1))]?.focus();
  }

  override render() {
    const turn = this.turns[this.hovered];
    const answer = turn === this.turns.at(-1) && this.stream.trim() ? this.stream.slice(0, 400) : turn?.answer;
    return html`<style>${NAV_STYLE}</style>
      <div @focusout=${(e: FocusEvent) => { if (!this.renderRoot.contains(e.relatedTarget as Node)) this.close(); }}>
        <nav aria-label="历史对话导航" @pointerleave=${this.handleNavLeave} @scroll=${this.rulerScrolled} @pointermove=${(e: PointerEvent) => {
          this.pointerY = e.clientY; this.lastPointerX = e.clientX;
          const navRect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          if (this.hovered < 0 || e.clientX < navRect.right - 10) this.rulerScrolled();
        }}>
          ${repeat(this.turns, e => e.key, (entry, index) => {
            const width = [1.625, 1.25, .875, .625][this.hovered < 0 ? 99 : Math.abs(index - this.hovered)] ?? .375;
            return html`<button type="button" class="tick" style=${styleMap({ "--tick-width": `${width}rem` })}
              aria-label=${`第 ${index + 1} 轮：${entry.question}`} aria-current=${String(entry.key === this.activeKey)}
              aria-describedby=${index === this.hovered ? "history-preview" : nothing}
              tabindex=${entry.key === this.activeKey || (!this.activeKey && index === 0) ? 0 : -1}
              ?data-hovered=${index === this.hovered}
              @pointerenter=${(e: PointerEvent) => this.handleTickEnter(e, index)} @focus=${() => this.preview(index)}
              @keydown=${(e: KeyboardEvent) => this.keydown(e, index)} @click=${(e: MouseEvent) => this.handleTickClick(e, entry)}></button>`;
          })}
        </nav>
        ${turn ? html`<app-card id="history-preview" role="tooltip" variant="elevated" style=${styleMap({ top: `${this.previewTop}px` })} @pointerleave=${this.handleCardLeave}>
          <div class="preview-head">
            <div class="question">${turn.question}</div>
            <button type="button" class="preview-copy" ?data-copied=${this.copied} title=${this.copied ? "已复制" : "复制内容"} aria-label=${this.copied ? "已复制" : "复制内容"} @click=${(e: Event) => void this.copyPreview(e, turn, answer)}>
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
