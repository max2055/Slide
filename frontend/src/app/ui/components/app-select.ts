import { LitElement, html, css, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";

export type AppSelectVariant = "default" | "ghost" | "compact";
export type AppSelectPlacement = "auto" | "top" | "bottom";

export interface AppSelectOption {
  value: string | number;
  label: string;
  text?: string;
  description?: string;
  badge?: string;
  disabled?: boolean;
  group?: string;
}

export interface NormalizedAppSelectOption extends AppSelectOption {
  text: string;
}

let selectIdCounter = 0;

@customElement("app-select")
export class AppSelect extends LitElement {
  static override shadowRootOptions = { ...LitElement.shadowRootOptions, delegatesFocus: true };

  @property() label = "";
  @property() desc = "";
  @property({ attribute: "aria-label" }) accessibleLabel = "";
  @property() placeholder = "请选择";
  @property() value: string | number = "";
  @property({ reflect: true }) variant: AppSelectVariant = "default";
  @property() placement: AppSelectPlacement = "auto";
  @property({ type: Boolean, reflect: true }) disabled = false;
  @property({ type: Boolean }) searchable = false;
  @property() searchPlaceholder = "搜索选项…";
  @property() emptyText = "无匹配选项";

  private _options: NormalizedAppSelectOption[] = [];
  @property({ type: Array })
  get options(): readonly NormalizedAppSelectOption[] { return this._options; }
  set options(items: readonly AppSelectOption[]) {
    const previous = this._options;
    this._options = Array.isArray(items)
      ? items.map((item) => ({ ...item, text: item.text ?? item.label }))
      : [];
    this.requestUpdate("options", previous);
  }

  @state() private open = false;
  @state() private activeIndex = -1;
  @state() private query = "";

  private readonly uid = `app-select-${++selectIdCounter}`;
  private typeaheadBuffer = "";
  private typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

  static styles = css`
    :host {
      display: inline-block;
      position: relative;
      min-width: 0;
      max-width: 100%;
      font-family: var(--font-body, inherit);
    }
    :host([variant="default"]) { display: block; }
    .field-label {
      display: block;
      margin-bottom: var(--space-xs, 4px);
      font-size: var(--text-sm, 12px);
      font-weight: 500;
      color: var(--text-strong, #0f172a);
      line-height: 1.4;
    }
    .field-desc {
      margin-bottom: 6px;
      font-size: var(--text-xs, 11px);
      color: var(--muted, #566478);
      line-height: 1.4;
    }
    .trigger {
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
      min-width: 0;
      max-width: 100%;
      min-height: var(--control-height, 40px);
      padding: var(--space-sm, 8px) 10px var(--space-sm, 8px) var(--space-md, 12px);
      border: 1px solid var(--input, var(--border, #cbd5e1));
      border-radius: var(--radius-sm, 6px);
      background: var(--input-bg, var(--card, #ffffff));
      color: var(--text-strong, var(--text, #0f172a));
      font: inherit;
      font-size: var(--text-base, 13px);
      line-height: 1.4;
      text-align: left;
      cursor: pointer;
      box-shadow: var(--shadow-sm, none);
      transition: border-color var(--duration-fast, 100ms) ease, background-color var(--duration-fast, 100ms) ease, box-shadow var(--duration-fast, 100ms) ease, color var(--duration-fast, 100ms) ease;
    }
    .trigger:hover:not(:disabled) { border-color: var(--border-hover, var(--border-strong, #94a3b8)); }
    .trigger:focus-visible,
    .trigger[aria-expanded="true"] {
      outline: none;
      border-color: var(--ring, var(--accent, #265f99));
      box-shadow: var(--focus-ring, 0 0 0 3px var(--accent-subtle, rgba(38, 95, 153, 0.14)));
    }
    .trigger:disabled {
      opacity: var(--disabled-opacity, 0.45);
      cursor: not-allowed;
      background: var(--bg-muted, var(--secondary, #f1f5f9));
      box-shadow: none;
    }
    :host([variant="compact"]) .trigger {
      min-height: 32px;
      padding: 5px 8px 5px 10px;
      font-size: var(--text-sm, 12px);
    }
    :host([variant="ghost"]) .trigger {
      width: auto;
      min-height: 28px;
      height: 28px;
      padding: 0 7px 0 8px;
      border-color: transparent;
      border-radius: var(--radius-md, 8px);
      background: transparent;
      color: inherit;
      box-shadow: none;
      gap: 4px;
    }
    :host([variant="ghost"]) .trigger:hover:not(:disabled),
    :host([variant="ghost"]) .trigger[aria-expanded="true"] {
      border-color: transparent;
      background: color-mix(in srgb, var(--bg-hover, #e8eef5) 75%, transparent);
      color: var(--text-strong, #0f172a);
      box-shadow: none;
    }
    :host([variant="ghost"]) .trigger:focus-visible {
      border-color: transparent;
      background: color-mix(in srgb, var(--bg-hover, #e8eef5) 75%, transparent);
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #265f99) 24%, transparent);
    }
    :host([variant="ghost"]) .trigger:disabled { background: transparent; }

    .trigger-text {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .trigger-text.is-placeholder { color: var(--muted, #566478); }
    .trigger-chevron {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--muted, #566478);
      transition: transform 150ms var(--ease-out, ease-out), color var(--duration-fast, 100ms) ease;
    }
    :host([variant="ghost"]) .trigger-chevron { width: 12px; height: 12px; }
    .trigger[aria-expanded="true"] .trigger-chevron {
      transform: rotate(180deg);
      color: var(--accent-text, var(--accent, #265f99));
    }
    .trigger-chevron svg { width: 100%; height: 100%; display: block; }

    .panel {
      position: fixed;
      inset: auto;
      margin: 0;
      padding: 4px;
      border: 1px solid var(--border, #e2e8f0);
      border-radius: var(--radius-md, 10px);
      background: var(--popover, var(--card, #ffffff));
      color: var(--popover-foreground, var(--text, #334155));
      box-shadow: var(--shadow-lg, 0 12px 28px rgba(15, 23, 42, 0.12), 0 2px 6px rgba(15, 23, 42, 0.06));
      z-index: var(--z-dropdown, 1000);
      box-sizing: border-box;
      display: none;
      flex-direction: column;
      gap: 2px;
      overflow: hidden;
      animation: panel-in 120ms var(--ease-out, ease-out) both;
    }
    .panel.is-open { display: flex; }
    .panel:popover-open { display: flex; }
    @keyframes panel-in {
      from { opacity: 0; transform: translateY(-3px) scale(0.99); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    .search-wrap {
      padding: 4px 4px 6px;
      border-bottom: 1px solid var(--border, #e2e8f0);
      margin-bottom: 2px;
    }
    .search-input {
      box-sizing: border-box;
      width: 100%;
      height: 30px;
      padding: 4px 10px;
      border: 1px solid var(--border, #e2e8f0);
      border-radius: var(--radius-sm, 6px);
      background: var(--panel-strong, #f8fafc);
      color: var(--text-strong, #0f172a);
      font: inherit;
      font-size: var(--text-sm, 12px);
    }
    .search-input:focus {
      outline: none;
      border-color: var(--ring, var(--accent, #265f99));
      background: var(--card, #ffffff);
      box-shadow: 0 0 0 2px var(--accent-subtle, rgba(38, 95, 153, 0.12));
    }

    .list {
      overflow-y: auto;
      max-height: min(300px, 46vh);
      display: flex;
      flex-direction: column;
      gap: 1px;
      scrollbar-width: thin;
    }
    .group-label {
      padding: 6px 10px 3px;
      font-size: var(--text-xs, 11px);
      font-weight: 600;
      color: var(--muted, #566478);
      letter-spacing: 0.02em;
      user-select: none;
    }
    .group-label:not(:first-child) {
      margin-top: 4px;
      padding-top: 8px;
      border-top: 1px solid var(--border, #e2e8f0);
    }

    .option {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 10px;
      border: 0;
      border-radius: var(--radius-sm, 6px);
      background: transparent;
      color: var(--text, #334155);
      font: inherit;
      font-size: var(--text-base, 13px);
      line-height: 1.4;
      text-align: left;
      cursor: pointer;
      width: 100%;
      box-sizing: border-box;
      transition: background-color var(--duration-fast, 100ms) ease, color var(--duration-fast, 100ms) ease;
    }
    .option.is-active:not([aria-disabled="true"]),
    .option:hover:not([aria-disabled="true"]) {
      background: var(--bg-hover, #e8eef5);
      color: var(--text-strong, #0f172a);
    }
    .option.is-selected {
      background: var(--accent-subtle, rgba(38, 95, 153, 0.1));
      color: var(--accent-text, #265f99);
      font-weight: 600;
    }
    .option.is-selected.is-active:not([aria-disabled="true"]),
    .option.is-selected:hover:not([aria-disabled="true"]) {
      background: color-mix(in srgb, var(--accent, #265f99) 14%, transparent);
      color: var(--accent-text, #265f99);
    }
    .option[aria-disabled="true"] {
      opacity: var(--disabled-opacity, 0.45);
      cursor: not-allowed;
    }
    .option-main {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .option-title-row {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .option-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .option-desc {
      font-size: var(--text-xs, 11px);
      font-weight: 400;
      color: var(--muted, #566478);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .option-badge {
      flex-shrink: 0;
      padding: 1px 6px;
      border-radius: var(--radius-full, 9999px);
      background: var(--bg-muted, #f1f5f9);
      color: var(--muted-strong, #475569);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.4;
    }
    .option-check {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--accent-text, var(--accent, #265f99));
    }
    .option-check svg { width: 100%; height: 100%; display: block; }
    .empty {
      padding: 14px 10px;
      text-align: center;
      font-size: var(--text-sm, 12px);
      color: var(--muted, #566478);
    }

    @media (prefers-reduced-motion: reduce) {
      .panel, .trigger-chevron { animation: none; transition: none; }
    }
  `;

  private readonly onDocumentPointerDown = (event: PointerEvent) => {
    if (!this.open) return;
    if (!event.composedPath().includes(this)) this.close(false);
  };

  private readonly onViewportChange = (event: Event) => {
    if (!this.open) return;
    const target = event.target as Node | null;
    if (event.type === "scroll" && target && this.renderRoot.contains(target)) return;
    this.positionPanel();
  };

  override disconnectedCallback(): void {
    this.detachGlobalListeners();
    if (this.typeaheadTimer) clearTimeout(this.typeaheadTimer);
    super.disconnectedCallback();
  }

  override focus(options?: FocusOptions): void {
    const trigger = this.triggerEl;
    if (trigger && typeof trigger.focus === "function") {
      trigger.focus(options);
      if (document.activeElement === this) return;
    }
    if (!this.hasAttribute("tabindex")) this.setAttribute("tabindex", "-1");
    super.focus(options);
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has("disabled") && this.disabled && this.open) this.close(false);
    if (changed.has("open")) {
      const panel = this.panelEl;
      if (this.open) {
        this.attachGlobalListeners();
        if (panel && typeof panel.showPopover === "function") {
          try { if (!panel.matches(":popover-open")) panel.showPopover(); } catch { /* fallback to CSS .is-open */ }
        }
        this.positionPanel();
        if (this.searchable) {
          requestAnimationFrame(() => this.renderRoot.querySelector<HTMLInputElement>(".search-input")?.focus());
        } else {
          this.scrollActiveIntoView();
        }
      } else {
        this.detachGlobalListeners();
        if (panel && typeof panel.hidePopover === "function") {
          try { if (panel.matches(":popover-open")) panel.hidePopover(); } catch { /* ignore */ }
        }
      }
    }
  }

  private get panelEl(): HTMLElement | null {
    return this.renderRoot.querySelector<HTMLElement>(".panel");
  }

  private get triggerEl(): HTMLButtonElement | null {
    return this.renderRoot.querySelector<HTMLButtonElement>(".trigger");
  }

  private attachGlobalListeners(): void {
    document.addEventListener("pointerdown", this.onDocumentPointerDown, true);
    window.addEventListener("resize", this.onViewportChange, { passive: true });
    window.addEventListener("scroll", this.onViewportChange, true);
  }

  private detachGlobalListeners(): void {
    document.removeEventListener("pointerdown", this.onDocumentPointerDown, true);
    window.removeEventListener("resize", this.onViewportChange);
    window.removeEventListener("scroll", this.onViewportChange, true);
  }

  private get filteredOptions(): readonly NormalizedAppSelectOption[] {
    const q = this.query.trim().toLowerCase();
    if (!q) return this._options;
    return this._options.filter((opt) =>
      opt.label.toLowerCase().includes(q)
      || String(opt.value).toLowerCase().includes(q)
      || (opt.description?.toLowerCase().includes(q) ?? false)
      || (opt.group?.toLowerCase().includes(q) ?? false),
    );
  }

  private get selectedOption(): NormalizedAppSelectOption | undefined {
    const current = String(this.value ?? "");
    return this._options.find((opt) => String(opt.value) === current);
  }

  private positionPanel(): void {
    const trigger = this.triggerEl;
    const panel = this.panelEl;
    if (!trigger || !panel || typeof trigger.getBoundingClientRect !== "function") return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1440;
    const vh = window.innerHeight || 900;
    const gap = 4;
    const minWidth = Math.max(Math.round(rect.width), this.variant === "ghost" ? 220 : 180);
    const maxWidth = Math.min(380, vw - 16);
    const width = Math.min(minWidth, maxWidth);
    const estimatedHeight = Math.min(panel.scrollHeight || 260, Math.min(340, vh * 0.5));
    const spaceBelow = vh - rect.bottom - gap - 8;
    const spaceAbove = rect.top - gap - 8;
    const openAbove = this.placement === "top"
      ? spaceAbove >= Math.min(estimatedHeight, 120) || spaceAbove > spaceBelow
      : this.placement === "bottom"
        ? false
        : spaceBelow < estimatedHeight && spaceAbove > spaceBelow;

    let left = rect.left;
    if (left + width > vw - 8) left = Math.max(8, rect.right - width);
    if (left < 8) left = 8;

    const coords = openAbove
      ? `left:${Math.round(left)}px;bottom:${Math.round(vh - rect.top + gap)}px;top:auto;`
      : `left:${Math.round(left)}px;top:${Math.round(rect.bottom + gap)}px;bottom:auto;`;
    panel.style.cssText = `${coords}min-width:${width}px;max-width:${maxWidth}px;`;
  }

  private toggleOpen(): void {
    if (this.disabled) return;
    if (this.open) this.close(true);
    else this.openMenu();
  }

  private openMenu(focusEdge?: "first" | "last"): void {
    if (this.disabled) return;
    this.query = "";
    const opts = this._options;
    if (focusEdge === "first") this.activeIndex = this.findNextEnabledIndex(-1, 1, opts);
    else if (focusEdge === "last") this.activeIndex = this.findNextEnabledIndex(opts.length, -1, opts);
    else {
      const selectedIdx = opts.findIndex((o) => String(o.value) === String(this.value ?? "") && !o.disabled);
      this.activeIndex = selectedIdx >= 0 ? selectedIdx : this.findNextEnabledIndex(-1, 1, opts);
    }
    this.open = true;
  }

  private close(restoreFocus: boolean): void {
    if (!this.open) return;
    this.open = false;
    this.query = "";
    if (restoreFocus) this.triggerEl?.focus();
  }

  private findNextEnabledIndex(start: number, step: 1 | -1, opts: readonly NormalizedAppSelectOption[]): number {
    if (!opts.length) return -1;
    let i = start + step;
    while (i >= 0 && i < opts.length) {
      if (!opts[i].disabled) return i;
      i += step;
    }
    return -1;
  }

  private scrollActiveIntoView(): void {
    requestAnimationFrame(() => {
      const el = this.renderRoot.querySelector<HTMLElement>(".option.is-active");
      el?.scrollIntoView({ block: "nearest" });
    });
  }

  private selectOption(option: NormalizedAppSelectOption): void {
    if (option.disabled) return;
    const prev = String(this.value ?? "");
    const nextRaw = option.value;
    const nextStr = String(nextRaw);
    const resolved = typeof this.value === "number" && nextStr !== "" && !Number.isNaN(Number(nextStr))
      ? Number(nextStr)
      : nextRaw;
    this.close(true);
    if (prev !== nextStr) {
      this.value = resolved;
      this.dispatchEvent(new CustomEvent("change", { detail: resolved, bubbles: true, composed: true }));
    }
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.disabled) return;
    const opts = this.filteredOptions;
    const key = event.key;
    if (!this.open) {
      if (key === "ArrowDown" || key === "Enter" || key === " ") {
        event.preventDefault();
        this.openMenu();
      } else if (key === "ArrowUp") {
        event.preventDefault();
        this.openMenu("last");
      } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        this.handleTypeahead(key, opts, true);
      }
      return;
    }

    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
    } else if (key === "Tab") {
      this.close(false);
    } else if (key === "ArrowDown") {
      event.preventDefault();
      const next = this.findNextEnabledIndex(this.activeIndex, 1, opts);
      if (next >= 0) { this.activeIndex = next; this.scrollActiveIntoView(); }
    } else if (key === "ArrowUp") {
      event.preventDefault();
      const prev = this.findNextEnabledIndex(this.activeIndex < 0 ? opts.length : this.activeIndex, -1, opts);
      if (prev >= 0) { this.activeIndex = prev; this.scrollActiveIntoView(); }
    } else if (key === "Home") {
      event.preventDefault();
      const first = this.findNextEnabledIndex(-1, 1, opts);
      if (first >= 0) { this.activeIndex = first; this.scrollActiveIntoView(); }
    } else if (key === "End") {
      event.preventDefault();
      const last = this.findNextEnabledIndex(opts.length, -1, opts);
      if (last >= 0) { this.activeIndex = last; this.scrollActiveIntoView(); }
    } else if (key === "Enter" || (key === " " && !this.searchable)) {
      event.preventDefault();
      const chosen = opts[this.activeIndex];
      if (chosen && !chosen.disabled) this.selectOption(chosen);
    } else if (!this.searchable && key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      this.handleTypeahead(key, opts, false);
    }
  }

  private handleTypeahead(char: string, opts: readonly NormalizedAppSelectOption[], commitOnClosed: boolean): void {
    this.typeaheadBuffer += char.toLowerCase();
    if (this.typeaheadTimer) clearTimeout(this.typeaheadTimer);
    this.typeaheadTimer = setTimeout(() => { this.typeaheadBuffer = ""; }, 500);
    const idx = opts.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(this.typeaheadBuffer));
    if (idx < 0) return;
    if (commitOnClosed) this.selectOption(opts[idx]);
    else { this.activeIndex = idx; this.scrollActiveIntoView(); }
  }

  private renderOptionItems() {
    const opts = this.filteredOptions;
    if (!opts.length) return html`<div class="empty">${this.emptyText}</div>`;
    const current = String(this.value ?? "");
    let lastGroup: string | undefined;
    return opts.map((opt, index) => {
      const showGroup = Boolean(opt.group) && opt.group !== lastGroup;
      if (opt.group) lastGroup = opt.group;
      const selected = String(opt.value) === current;
      const active = index === this.activeIndex;
      return html`
        ${showGroup ? html`<div class="group-label" role="presentation">${opt.group}</div>` : nothing}
        <button
          type="button"
          role="option"
          id=${`${this.uid}-opt-${index}`}
          class="option ${selected ? "is-selected" : ""} ${active ? "is-active" : ""}"
          aria-selected=${String(selected)}
          aria-disabled=${opt.disabled ? "true" : nothing}
          ?disabled=${Boolean(opt.disabled)}
          tabindex="-1"
          @mouseenter=${() => { if (!opt.disabled) this.activeIndex = index; }}
          @click=${() => this.selectOption(opt)}
        >
          <span class="option-main">
            <span class="option-title-row">
              <span class="option-label">${opt.label}</span>
              ${opt.badge ? html`<span class="option-badge">${opt.badge}</span>` : nothing}
            </span>
            ${opt.description ? html`<span class="option-desc">${opt.description}</span>` : nothing}
          </span>
          ${selected ? html`<span class="option-check" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.2 6.5 11.2 12.5 4.8"/></svg></span>` : nothing}
        </button>
      `;
    });
  }

  override render() {
    const selected = this.selectedOption;
    const displayText = selected?.label ?? (String(this.value ?? "") || this.placeholder);
    const isPlaceholder = !selected && !String(this.value ?? "");
    const activeDescendant = this.open && this.activeIndex >= 0 ? `${this.uid}-opt-${this.activeIndex}` : undefined;
    return html`
      ${this.label ? html`<label class="field-label" id=${`${this.uid}-label`} @click=${() => this.triggerEl?.focus()}>${this.label}</label>` : nothing}
      ${this.desc ? html`<div class="field-desc">${this.desc}</div>` : nothing}
      <button
        type="button"
        class="trigger"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded=${String(this.open)}
        aria-controls=${`${this.uid}-listbox`}
        aria-activedescendant=${activeDescendant ?? nothing}
        aria-label=${this.accessibleLabel || nothing}
        aria-labelledby=${!this.accessibleLabel && this.label ? `${this.uid}-label` : nothing}
        title=${displayText}
        ?disabled=${this.disabled}
        @click=${this.toggleOpen}
        @keydown=${this.handleKeyDown}
      >
        <span class="trigger-text ${isPlaceholder ? "is-placeholder" : ""}">${displayText}</span>
        <span class="trigger-chevron" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span>
      </button>
      <div
        class="panel ${this.open ? "is-open" : ""}"
        popover="manual"
        @keydown=${this.handleKeyDown}
      >
        ${this.searchable ? html`<div class="search-wrap"><input class="search-input" type="search" aria-label=${this.searchPlaceholder} placeholder=${this.searchPlaceholder} .value=${this.query} @input=${(e: Event) => {
          this.query = (e.target as HTMLInputElement).value;
          this.activeIndex = this.findNextEnabledIndex(-1, 1, this.filteredOptions);
        }} /></div>` : nothing}
        <div class="list" id=${`${this.uid}-listbox`} role="listbox" aria-label=${this.accessibleLabel || this.label || "选项列表"}>
          ${this.renderOptionItems()}
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "app-select": AppSelect;
  }
}
