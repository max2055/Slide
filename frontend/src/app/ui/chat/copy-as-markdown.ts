import { html, type TemplateResult } from "lit";
import { icons } from "../../../icons.js";

const COPIED_FOR_MS = 1500;
const ERROR_FOR_MS = 2000;
const COPY_LABEL = "复制";
const COPIED_LABEL = "已复制";
const ERROR_LABEL = "复制失败";

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fallback to execCommand for HTTP deployments */ }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    Object.assign(textarea.style, { position: "fixed", opacity: "0", pointerEvents: "none" });
    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    return copied;
  } catch { return false; }
}

function setButtonLabel(button: HTMLButtonElement, label: string) {
  button.title = label;
  button.setAttribute("aria-label", label);
}

export function renderCopyButton(text: string, label = COPY_LABEL): TemplateResult {
  return html`
    <button class="btn btn--xs chat-copy-btn" type="button" title=${label} aria-label=${label} @click=${async (e: Event) => {
      const btn = e.currentTarget as HTMLButtonElement | null;
      if (!btn || btn.dataset.copying === "1") return;
      btn.dataset.copying = "1";
      btn.setAttribute("aria-busy", "true");
      btn.disabled = true;
      const copied = await copyTextToClipboard(text);
      if (!btn.isConnected) return;
      delete btn.dataset.copying;
      btn.removeAttribute("aria-busy");
      btn.disabled = false;
      const flag = copied ? "copied" : "error";
      btn.dataset[flag] = "1";
      setButtonLabel(btn, copied ? COPIED_LABEL : ERROR_LABEL);
      window.setTimeout(() => {
        if (!btn.isConnected) return;
        delete btn.dataset[flag];
        setButtonLabel(btn, label);
      }, copied ? COPIED_FOR_MS : ERROR_FOR_MS);
    }}>
      <span class="chat-copy-btn__icon" aria-hidden="true">
        <span class="chat-copy-btn__icon-copy">${icons['dsh-copy']}</span>
        <span class="chat-copy-btn__icon-check">${icons['dsh-check']}</span>
      </span>
    </button>
  `;
}

export const renderCopyAsMarkdownButton = (markdown: string): TemplateResult => renderCopyButton(markdown, COPY_LABEL);
