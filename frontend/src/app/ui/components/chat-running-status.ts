import { LitElement, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { formatTurnDuration } from "../chat/turn-process.ts";

const PHASE_LABELS: Record<string, string> = {
  preparing: "准备诊断上下文",
  waiting_model: "等待模型响应",
  generating: "模型正在生成",
  tools: "正在处理工具调用",
  approval: "等待审批，操作尚未执行",
  retrying: "正在重试，已撤回无效输出",
  saving: "保存诊断结果",
};

/**
 * Isolated live running status row (dsh RunningStatus pattern).
 * Owns its own 1s elapsed clock so timer ticks never re-render the parent
 * <slide-app> transcript tree. Uses Light DOM to consume shared chat tokens.
 */
@customElement("chat-running-status")
export class ChatRunningStatus extends LitElement {
  @property({ type: Boolean }) active = false;
  @property({ type: Boolean }) holding = false;
  @property({ type: Number }) startedAt: number | null = null;
  @property({ type: String }) phase: string | null = null;
  @property({ type: Boolean }) connected = true;
  @property({ type: Boolean }) cancelRequested = false;
  @property({ type: Boolean }) hasOutputAbove = false;

  @state() private now = Date.now();
  private timer: number | null = null;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.syncTimer();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopTimer();
  }

  override updated() {
    this.syncTimer();
  }

  private syncTimer() {
    const shouldTick =
      this.active &&
      !this.holding &&
      this.connected &&
      !this.cancelRequested &&
      typeof this.startedAt === "number" &&
      this.startedAt > 0;
    if (!shouldTick) {
      this.stopTimer();
      return;
    }
    if (this.timer === null) {
      this.now = Date.now();
      this.timer = window.setInterval(() => {
        this.now = Date.now();
      }, 1000);
    }
  }

  private stopTimer() {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  override render() {
    if (!this.active && !this.holding) {
      return nothing;
    }
    const label = this.cancelRequested
      ? "取消请求已发送，等待服务端确认"
      : !this.connected
        ? "连接恢复中，服务端任务可能仍在运行"
        : (PHASE_LABELS[this.phase ?? "preparing"] ?? "准备诊断上下文");

    const elapsedMs =
      typeof this.startedAt === "number" && this.startedAt > 0 && this.connected && !this.cancelRequested
        ? Math.max(0, this.now - this.startedAt)
        : 0;
    const durationText = elapsedMs >= 1000 ? formatTurnDuration(elapsedMs) : "";
    const shimmerActive = this.active && !this.holding && this.connected && this.phase !== "approval";

    return html`
      <div
        class="chat-runtime-status dsh-running"
        role="status"
        aria-live="polite"
        ?data-holding=${this.holding}
        ?data-has-output=${this.hasOutputAbove}
        aria-hidden=${this.holding ? "true" : nothing}
      >
        <span class="dsh-running__divider" aria-hidden="true"></span>
        <span class="dsh-running__content">
          <span
            class="dsh-running__indicator ${this.phase === "approval" ? "is-warn" : ""} ${!this.connected ? "is-paused" : ""}"
            aria-hidden="true"
          ></span>
          <span class="dsh-shimmer ${shimmerActive ? "is-active" : ""}" data-text=${label}>
            <span class="dsh-shimmer__base">${label}</span>
          </span>
          ${durationText
            ? html`<span class="dsh-running__sep" aria-hidden="true">·</span>
                <span class="dsh-running__duration">${durationText}</span>`
            : nothing}
        </span>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "chat-running-status": ChatRunningStatus;
  }
}
