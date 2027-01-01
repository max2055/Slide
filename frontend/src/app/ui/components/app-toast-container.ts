import { LitElement, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { isSessionExpiryInProgress } from "../../../api/index.js";

export type ToastType = "success" | "error" | "warning" | "info";
interface Toast { id: number; message: string; type: ToastType; exiting: boolean; }

const TOAST_DURATIONS: Record<ToastType, number> = { error: 6000, warning: 5000, success: 3000, info: 3000 };
function renderToastIcon(type: ToastType) {
  if (type === "success") return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.2 6.5 11.2 12.5 4.8"/></svg>`;
  if (type === "error") return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg>`;
  if (type === "warning") return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.4 14 13H2L8 2.4Z"/><path d="M8 6.4v3"/><circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none"/></svg>`;
  return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 7.2v3.6"/><circle cx="8" cy="5.1" r="0.7" fill="currentColor" stroke="none"/></svg>`;
}
let _nextId = 0;
const _containers = new Set<ToastContainer>();

@customElement("app-toast-container")
export class ToastContainer extends LitElement {
  @state() private _toasts: Toast[] = [];
  private _timers = new Map<number, ReturnType<typeof setTimeout>>();

  connectedCallback(): void { super.connectedCallback(); _containers.add(this); }
  disconnectedCallback(): void {
    _containers.delete(this);
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    this._toasts = [];
    super.disconnectedCallback();
  }

  addToast(message: string, type: ToastType = "info"): void {
    if (!this.isConnected) return;
    const id = _nextId++;
    for (const toast of this._toasts.slice(4)) { clearTimeout(this._timers.get(toast.id)); this._timers.delete(toast.id); }
    this._toasts = [{ id, message, type, exiting: false }, ...this._toasts].slice(0, 5);
    this._startTimer(id, TOAST_DURATIONS[type]);
  }

  private _startTimer(id: number, delay: number): void {
    clearTimeout(this._timers.get(id));
    this._timers.set(id, setTimeout(() => this._dismiss(id), delay));
  }
  private _pause(id: number): void {
    const toast = this._toasts.find((t) => t.id === id);
    if (!toast || toast.exiting) return;
    clearTimeout(this._timers.get(id));
    this._timers.delete(id);
  }
  private _resume(toast: Toast): void { if (!toast.exiting && this.isConnected) this._startTimer(toast.id, TOAST_DURATIONS[toast.type]); }

  private _dismiss(id: number): void {
    const toast = this._toasts.find((t) => t.id === id);
    if (!this.isConnected || !toast || toast.exiting) return;
    clearTimeout(this._timers.get(id));
    this._toasts = this._toasts.map((t) => (t.id === id ? { ...t, exiting: true } : t));
    this._timers.set(id, setTimeout(() => {
      this._timers.delete(id);
      this._toasts = this._toasts.filter((t) => t.id !== id);
    }, 200));
  }

  render() {
    return html`
      <style>
        .toast-container { position: fixed; bottom: 82px; right: 20px; z-index: var(--z-toast, 1100); display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
        .toast { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: var(--radius-md); background: var(--card); border: 1px solid var(--border); box-shadow: var(--shadow-lg); min-width: 280px; max-width: 420px; pointer-events: auto; animation: toast-enter var(--duration-normal, 180ms) var(--ease-out) both; }
        .toast--exit { pointer-events: none; animation: toast-exit var(--duration-normal, 180ms) var(--ease-out) both; }
        .toast--success { border-left: 3px solid var(--ok); }
        .toast--error { border-left: 3px solid var(--danger); }
        .toast--warning { border-left: 3px solid var(--warn); }
        .toast--info { border-left: 3px solid var(--info); }
        .toast__icon { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; flex-shrink: 0; }
        .toast__icon svg { width: 13px; height: 13px; display: block; }
        .toast--success .toast__icon { background: var(--ok-subtle); color: var(--ok); }
        .toast--error .toast__icon { background: var(--danger-subtle); color: var(--danger); }
        .toast--warning .toast__icon { background: var(--warn-subtle); color: var(--warn); }
        .toast--info .toast__icon { background: var(--accent-subtle); color: var(--accent-text); }
        .toast__msg { flex: 1; font-size: var(--text-sm); color: var(--text-strong); line-height: 1.4; }
        .toast__close { background: none; border: none; cursor: pointer; color: var(--muted); padding: 4px 6px; font-size: 16px; line-height: 1; border-radius: var(--radius-sm); transition: all var(--duration-fast, 100ms) var(--ease-out); }
        .toast__close::after { content: "×"; }
        .toast__close:hover { color: var(--text-strong); background: var(--bg-hover); }
        @keyframes toast-enter { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes toast-exit { from { opacity: 1; transform: translateX(0); } to { opacity: 0; transform: translateX(40px); } }
      </style>
      <div class="toast-container" role="status" aria-live="polite">
        ${this._toasts.map((t) => html`
          <div class="toast toast--${t.type}${t.exiting ? " toast--exit" : ""}"
            @mouseenter=${() => this._pause(t.id)} @mouseleave=${() => this._resume(t)}
            @focusin=${() => this._pause(t.id)} @focusout=${() => this._resume(t)}>
            <span class="toast__icon">${renderToastIcon(t.type)}</span>
            <span class="toast__msg">${t.message}</span>
            <button class="toast__close" @click=${() => this._dismiss(t.id)} aria-label="关闭提示"></button>
          </div>
        `)}
      </div>
    `;
  }
}

export function showToast(message: string, type: ToastType = "info"): void {
  if (type === "error" && isSessionExpiryInProgress()) return;
  const instance = [..._containers].at(-1);
  if (instance?.isConnected) instance.addToast(message, type);
  else console.warn("showToast: app-toast-container not yet mounted");
}
