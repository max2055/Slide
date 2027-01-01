import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import {
  settingsControlStyles,
  settingsFormPageStyles,
  sharedSettingsPageStyles,
} from "../../styles/shared-settings-page-styles.ts";
import "../components/app-card.ts";
import { showToast } from "../components/app-toast-container.ts";
import {
  DEFAULT_FLOATING_ASSISTANT_SKIN,
  FLOATING_VISUAL_STATE_META,
  floatingAssistantSkinStyles,
  listFloatingAssistantSkins,
  resolveFloatingAssistantSkin,
  type FloatingAssistantVisualState,
} from "../floating-assistant/skins.ts";
import { loadSettings, type UiSettings } from "../storage.ts";

const PREVIEW_STATES: readonly FloatingAssistantVisualState[] = [
  "standby",
  "focused",
  "running",
  "attention",
];

@customElement("floating-assistant-settings")
export class FloatingAssistantSettings extends LitElement {
  @state() private settings: UiSettings = loadSettings();

  static styles = [
    sharedBtnStyles,
    sharedSettingsPageStyles,
    settingsFormPageStyles,
    settingsControlStyles,
    floatingAssistantSkinStyles,
    css`
      .stack {
        display: grid;
        gap: var(--space-lg);
      }
      .skin-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
        gap: var(--space-md);
      }
      .skin-card {
        display: grid;
        gap: var(--space-sm);
        padding: var(--space-md);
        border: 1.5px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--panel-strong);
        text-align: left;
        cursor: pointer;
        transition: border-color var(--duration-fast) ease, background var(--duration-fast) ease, box-shadow var(--duration-fast) ease;
      }
      .skin-card:hover {
        border-color: var(--border-hover);
        background: var(--card);
      }
      .skin-card:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      .skin-card[aria-checked="true"] {
        border-color: var(--accent);
        background: var(--info-subtle);
        box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 25%, transparent);
      }
      .skin-card__head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-sm);
      }
      .skin-card__name {
        font-size: var(--text-md);
        font-weight: 700;
        color: var(--text-strong);
      }
      .skin-card__badge {
        font-size: var(--text-xs);
        font-weight: 600;
        color: var(--accent-text);
        padding: 1px 7px;
        border-radius: var(--radius-full);
        background: var(--accent-subtle);
        white-space: nowrap;
      }
      .skin-card__desc {
        margin: 0;
        font-size: var(--text-sm);
        line-height: 1.5;
        color: var(--muted);
      }
      .skin-card__previews {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding-top: var(--space-xs);
      }
      .skin-card__previews svg {
        display: block;
        filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.14));
      }

      .position-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--space-md);
      }
      .position-meta {
        display: grid;
        gap: 2px;
      }
      .position-meta strong {
        font-size: var(--text-base);
        color: var(--text-strong);
      }
      .position-meta span {
        font-family: var(--mono);
        font-size: var(--text-sm);
        color: var(--muted);
      }

      .legend-grid {
        display: grid;
        gap: var(--space-sm);
      }
      .legend-row {
        display: grid;
        grid-template-columns: 38px minmax(0, 1fr);
        align-items: center;
        gap: var(--space-md);
        padding: var(--space-sm) var(--space-md);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--panel-strong);
      }
      .legend-row svg {
        display: block;
      }
      .legend-copy {
        display: grid;
        gap: 2px;
        min-width: 0;
      }
      .legend-copy strong {
        font-size: var(--text-base);
        color: var(--text-strong);
      }
      .legend-copy span {
        font-size: var(--text-sm);
        color: var(--muted);
        line-height: 1.45;
      }
    `,
  ];

  private readonly _syncSettings = () => {
    this.settings = loadSettings();
  };

  override connectedCallback() {
    super.connectedCallback();
    this._syncSettings();
    window.addEventListener("slide-settings-applied", this._syncSettings);
  }

  override disconnectedCallback() {
    window.removeEventListener("slide-settings-applied", this._syncSettings);
    super.disconnectedCallback();
  }

  private _selectSkin(skinId: string) {
    if (this.settings.floatingAssistantSkin === skinId) return;
    this.settings = { ...this.settings, floatingAssistantSkin: skinId };
    window.dispatchEvent(
      new CustomEvent("slide-settings-change", {
        detail: { floatingAssistantSkin: skinId },
      }),
    );
    const chosen = resolveFloatingAssistantSkin(skinId);
    showToast(`已切换悬浮助手样式为「${chosen.name}」`, "success");
  }

  private _onSkinKeyDown(e: KeyboardEvent, index: number) {
    const skins = listFloatingAssistantSkins();
    if (!skins.length) return;
    let nextIndex = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % skins.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + skins.length) % skins.length;
    }
    if (nextIndex >= 0) {
      e.preventDefault();
      const targetSkin = skins[nextIndex];
      this._selectSkin(targetSkin.id);
      void this.updateComplete.then(() => {
        this.renderRoot.querySelector<HTMLButtonElement>(`[data-skin-id="${targetSkin.id}"]`)?.focus();
      });
    }
  }

  private _resetPosition() {
    this.settings = { ...this.settings, floatingAssistantPosition: null };
    window.dispatchEvent(
      new CustomEvent("slide-settings-change", {
        detail: { floatingAssistantPosition: null },
      }),
    );
    showToast("已重置悬浮助手为默认右下角位置", "success");
  }

  override render() {
    const skins = listFloatingAssistantSkins();
    const activeSkin = resolveFloatingAssistantSkin(
      this.settings.floatingAssistantSkin ?? DEFAULT_FLOATING_ASSISTANT_SKIN,
    );
    const pos = this.settings.floatingAssistantPosition;
    const isCustomPosition = Boolean(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y));

    if (this.settings.reduceAnimations) {
      this.setAttribute("data-reduce-animations", "true");
    } else {
      this.removeAttribute("data-reduce-animations");
    }

    return html`
      <div class="page-header">
        <div class="page-header__copy">
          <h1>悬浮助手</h1>
          <p>选择全站悬浮智能助手的图标样式，并管理悬浮坐标与无字状态图例。</p>
        </div>
      </div>

      <div class="stack">
        <app-card>
          <span slot="header">图标样式</span>
          <div class="skin-grid" role="radiogroup" aria-label="悬浮助手图标样式">
            ${skins.map((skin, idx) => {
              const selected = skin.id === activeSkin.id;
              return html`
                <button
                  type="button"
                  role="radio"
                  class="skin-card"
                  data-skin-id=${skin.id}
                  aria-checked=${String(selected)}
                  tabindex=${selected ? "0" : "-1"}
                  @click=${() => this._selectSkin(skin.id)}
                  @keydown=${(e: KeyboardEvent) => this._onSkinKeyDown(e, idx)}
                >
                  <div class="skin-card__head">
                    <span class="skin-card__name">${skin.name}</span>
                    ${selected ? html`<span class="skin-card__badge">当前使用</span>` : ""}
                  </div>
                  <p class="skin-card__desc">${skin.description}</p>
                  <div class="skin-card__previews" aria-hidden="true">
                    ${PREVIEW_STATES.map((st) => skin.render(st, 30))}
                  </div>
                </button>
              `;
            })}
          </div>
        </app-card>

        <app-card>
          <span slot="header">悬浮位置</span>
          <div class="position-row">
            <div class="position-meta">
              <strong>${isCustomPosition ? "已自定义停靠位置" : "默认位置（右下角安全区）"}</strong>
              <span>${isCustomPosition ? `x: ${Math.round(pos!.x)}px, y: ${Math.round(pos!.y)}px` : "拖动图标可任意调整；窗口缩放时自动保持在可视区域内。"}</span>
            </div>
            <button
              type="button"
              class="btn"
              ?disabled=${!isCustomPosition}
              @click=${this._resetPosition}
            >重置为默认位置</button>
          </div>
        </app-card>

        <app-card>
          <span slot="header">状态图例（${activeSkin.name}）</span>
          <div class="legend-grid">
            ${FLOATING_VISUAL_STATE_META.map(
              (meta) => html`
                <div class="legend-row">
                  ${activeSkin.render(meta.state, 34)}
                  <div class="legend-copy">
                    <strong>${meta.label}</strong>
                    <span>${meta.description}</span>
                  </div>
                </div>
              `,
            )}
          </div>
        </app-card>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "floating-assistant-settings": FloatingAssistantSettings;
  }
}
