import { LitElement, html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { apiClient, authFetch, SESSION_EXPIRED_EVENT } from "../../../api/index.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.js";
import "./app-card.js";
import "./app-badge.js";
import "./app-empty-state.js";

interface NotificationDeliveryAttempt {
  attempt_number: number;
  status: string;
  error_code?: string | null;
  created_at?: string | null;
  finished_at?: string | null;
}

interface NotificationDeliveryItem {
  id: string;
  phase: "problem" | "recovery" | "escalation";
  job_state: string;
  alert_id: number | string | null;
  alert_title?: string | null;
  channel_id: number | string | null;
  channel_name?: string | null;
  error_code?: string | null;
  restricted?: boolean;
  restriction_reason?: string | null;
  delivery?: { business_key: string; state: string; error_code?: string | null; updated_at?: string | null } | null;
  attempts: NotificationDeliveryAttempt[];
}

type NotificationDeliveryList = NotificationDeliveryItem[];

type Receipt = NotificationDeliveryList[number];
type Attempt = Receipt["attempts"][number];
type ReceiptRow = Pick<Receipt, "id" | "phase" | "job_state"> & {
  alert_id: number | string | null;
  alert_title?: string | null;
  channel_id: number | string | null;
  channel_name?: string | null;
  error_code?: Receipt["error_code"];
  restricted?: boolean;
  restriction_reason?: string | null;
  delivery?: Pick<NonNullable<Receipt["delivery"]>, "business_key" | "state"> & { error_code?: Receipt["error_code"]; updated_at?: string | null } | null;
  attempts?: (Pick<Attempt, "attempt_number" | "status"> & { error_code?: Attempt["error_code"]; created_at?: string | null; finished_at?: string | null })[] | null;
};

function formatAttemptTime(value: string | null | undefined): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return new Date(ms).toLocaleString("zh-CN");
}

const invalidReceipt = "投递回执格式异常，请稍后重试。";
const expiredSession = "登录已失效（HTTP 401），请重新登录后重试。";
const changedSession = "登录状态已变化，请刷新投递回执。";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReceiptReference(value: unknown): value is number | string {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function isOptionalErrorCode(value: unknown): value is string | null | undefined {
  return value == null || typeof value === "string";
}

function isReceiptRow(row: unknown): row is ReceiptRow {
  if (!isRecord(row) || typeof row.id !== "string" || !row.id.trim()
    || (row.phase !== "problem" && row.phase !== "recovery" && row.phase !== "escalation")
    || typeof row.job_state !== "string" || !row.job_state.trim()
    || !isOptionalErrorCode(row.error_code)) return false;

  const isRestricted = row.restricted === true;
  if (row.restricted !== undefined && typeof row.restricted !== "boolean") return false;
  if (isRestricted) {
    if (typeof row.restriction_reason !== "string" || !row.restriction_reason.trim()) return false;
    if ((row.alert_id !== null && !isReceiptReference(row.alert_id))
      || (row.channel_id !== null && !isReceiptReference(row.channel_id))) return false;
  } else {
    if (!isReceiptReference(row.alert_id) || !isReceiptReference(row.channel_id)) return false;
  }

  // Historical receipts can omit delivery details or attempt history.
  if (row.delivery != null && (!isRecord(row.delivery) || typeof row.delivery.business_key !== "string"
    || typeof row.delivery.state !== "string" || !isOptionalErrorCode(row.delivery.error_code))) return false;

  return row.attempts == null || (Array.isArray(row.attempts) && row.attempts.every((attempt: unknown) =>
    isRecord(attempt) && Number.isSafeInteger(attempt.attempt_number) && typeof attempt.status === "string"
    && isOptionalErrorCode(attempt.error_code)));
}

@customElement("notification-deliveries")
export class NotificationDeliveries extends LitElement {
  @property({ attribute: false }) archived = false;
  static styles = [
    sharedBtnStyles,
    css`
      :host {
        display: block;
      }
      .header-title {
        display: inline-flex;
        align-items: center;
        gap: var(--space-sm);
      }
      .header-count {
        font-size: var(--text-xs);
        font-weight: 500;
        color: var(--muted);
      }
      .hint {
        margin: 0 0 var(--space-md);
        font-size: var(--text-sm);
        color: var(--muted);
      }
      .status-box {
        padding: var(--space-lg);
        text-align: center;
        color: var(--muted);
        font-size: var(--text-sm);
      }
      .error-box {
        padding: var(--space-md) var(--space-lg);
        margin-bottom: var(--space-md);
        border: 1px solid color-mix(in srgb, var(--danger) 25%, transparent);
        border-radius: var(--radius-md);
        background: var(--danger-subtle);
      }
      .error {
        margin: 0;
        color: var(--danger);
        font-size: var(--text-sm);
      }
      .scroll {
        overflow: auto;
        max-height: 420px;
        border: 1px solid var(--border);
        border-radius: var(--radius-lg);
      }
      table {
        width: 100%;
        table-layout: fixed;
        border-collapse: separate;
        border-spacing: 0;
        font-size: var(--text-base);
      }
      th {
        position: sticky;
        top: 0;
        z-index: 2;
        padding: var(--space-md);
        text-align: left;
        font-weight: 600;
        font-size: var(--text-xs);
        color: var(--muted);
        background: var(--bg-elevated);
        border-bottom: 2px solid var(--border);
        white-space: nowrap;
        letter-spacing: 0.04em;
      }
      td {
        padding: var(--space-md);
        text-align: left;
        border-bottom: 1px solid var(--border);
        color: var(--text);
        vertical-align: top;
        overflow-wrap: anywhere;
      }
      tbody tr {
        transition: background var(--duration-fast) ease;
      }
      tbody tr:hover {
        background: var(--bg-hover);
      }
      tbody tr:last-child td {
        border-bottom: none;
      }
      .col-ref { width: 16%; }
      .col-phase { width: 12%; }
      .col-result { width: 20%; }
      .col-detail { width: 52%; }
      .attempt-summary {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--space-xs);
        font-size: var(--text-sm);
        color: var(--text);
      }
      .attempt-code {
        font-family: var(--font-mono, monospace);
        font-size: var(--text-xs);
        color: var(--muted);
      }
      details.receipt-details {
        margin-top: var(--space-xs);
      }
      details.receipt-details summary {
        cursor: pointer;
        font-size: var(--text-xs);
        color: var(--accent-text);
        user-select: none;
        width: fit-content;
      }
      details.receipt-details summary:hover {
        text-decoration: underline;
      }
      .receipt-body {
        margin-top: var(--space-xs);
        padding: var(--space-sm) var(--space-md);
        background: var(--bg-elevated);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        font-size: var(--text-xs);
        color: var(--muted);
      }
      .receipt-body p {
        margin: 0;
        line-height: 1.6;
      }
      .receipt-body p + p {
        margin-top: 2px;
      }
      .receipt-key {
        font-family: var(--font-mono, monospace);
        color: var(--text);
      }
    `,
  ];
  @state() private rows: ReceiptRow[] = [];
  @state() private busy = true;
  @state() private error = "";
  private read?: { controller: AbortController; timeout: ReturnType<typeof setTimeout> };

  private readonly onStorage = (event: StorageEvent) => {
    if (event.key !== "token" && event.key !== null) return;
    if (apiClient.getToken()) void this.load();
    else this.onSessionExpired();
  };

  private readonly onSessionExpired = () => {
    this.cancelRead();
    this.rows = [];
    this.busy = false;
    this.error = expiredSession;
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("storage", this.onStorage);
    window.addEventListener(SESSION_EXPIRED_EVENT, this.onSessionExpired);
    void this.load();
  }

  override disconnectedCallback() {
    window.removeEventListener("storage", this.onStorage);
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.onSessionExpired);
    this.cancelRead();
    this.rows = [];
    super.disconnectedCallback();
  }

  private cancelRead(): void {
    const read = this.read;
    if (!read) return;
    this.read = undefined;
    clearTimeout(read.timeout);
    read.controller.abort();
  }

  private async load(): Promise<void> {
    this.cancelRead();
    const controller = new AbortController();
    const session = apiClient.getSessionContext();
    const isCurrent = () => this.read?.controller === controller && this.isConnected;
    const ownsSession = () => session === apiClient.getSessionContext();
    this.rows = [];
    this.busy = true;
    this.error = "";

    const timeout = setTimeout(() => {
      if (!isCurrent()) return;
      // A shared auth refresh may still be pending after aborting this read.
      this.cancelRead();
      this.busy = false;
      this.error = ownsSession() ? "加载投递回执超时，请重试。" : changedSession;
    }, 15_000);
    this.read = { controller, timeout };

    try {
      const response = await authFetch("/api/notification/deliveries", { cache: "no-store", signal: controller.signal });
      if (!isCurrent() || !ownsSession()) return;
      if (!response.ok) {
        if (response.status === 401) this.error = expiredSession;
        else if (response.status === 403) this.error = "无权查看投递回执（HTTP 403），请联系管理员确认权限后重试。";
        else this.error = `投递回执暂时无法查询（HTTP ${response.status}），请重试。`;
        return;
      }
      const body = await response.text();
      if (!isCurrent() || !ownsSession()) return;
      const rows: unknown = JSON.parse(body);
      if (!Array.isArray(rows) || !rows.every(isReceiptRow)) {
        this.error = invalidReceipt;
        return;
      }
      this.rows = rows;
    } catch (error) {
      if (isCurrent()) this.error = error instanceof SyntaxError ? invalidReceipt : "网络异常，无法加载投递回执，请检查连接后重试。";
    } finally {
      if (isCurrent()) {
        clearTimeout(timeout);
        this.read = undefined;
        this.busy = false;
        if (!ownsSession()) this.error = changedSession;
      }
    }
  }
  render() {
    const labels: Record<string, string> = {
      problem: "问题",
      recovery: "恢复",
      escalation: "升级",
      sent: "已确认发送",
      unknown: "结果未知，请核对",
      retryable: "可重试",
      sending: "发送中",
      skipped: "已抑制",
      failed: "已终止",
      ready: "等待发送",
      queued: "排队中",
      dead_letter: "重试已耗尽",
      completed: "处理完成",
      MAINTENANCE_SUPPRESSED: "维护期间抑制",
      ROLLOUT_ALERT_STALE: "配置版本已变化",
      DELIVERY_OUTCOME_UNCERTAIN: "投递结果未知",
      LEGACY_DELIVERY: "已有投递记录，未重复发送",
      DELIVERY_PAYLOAD_INVALID: "受限 · 投递负载无效",
      DELIVERY_SOURCE_MISSING: "受限 · 业务引用缺失",
    };
    const label = (code: string | null | undefined) => code == null ? "—" : Object.hasOwn(labels, code) ? labels[code] : code;
    const resultVariant = (code: string | null | undefined): "ok" | "warn" | "danger" | "info" | "muted" => {
      if (code === "sent" || code === "completed") return "ok";
      if (code === "failed" || code === "dead_letter") return "danger";
      if (code === "unknown" || code === "retryable") return "warn";
      if (code === "sending" || code === "ready" || code === "queued") return "info";
      return "muted";
    };
    return html`
      <app-card variant="default">
        <div slot="header" class="header-title">
          <span>${this.archived ? '历史告警投递回执' : '投递回执'}</span>
          ${!this.busy && !this.error && this.rows.length ? html`<span class="header-count">${this.rows.length} 条</span>` : nothing}
        </div>
        <button slot="header" class="btn btn-refresh" .disabled=${this.busy} @click=${this.load}>
          刷新投递回执
        </button>
        <p class="hint">${this.archived ? "保留切换前的回执和尝试记录。" : "未知结果需先核对原投递。重放沿用原投递身份，维护抑制的历史消息不补发。"}</p>
        ${this.busy ? html`<div class="status-box" role="status">加载投递回执…</div>`
        : this.error ? html`<div role="alert" class="error-box"><p class="error">${this.error}</p></div>`
        : !this.rows.length ? html`<app-empty-state title="暂无可查看的投递回执" .description=${this.archived ? "" : "通知触发并执行投递后，回执记录将显示在这里。"}></app-empty-state>`
        : html`
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th class="col-ref">告警 / 渠道</th>
                  <th class="col-phase">阶段</th>
                  <th class="col-result">结果</th>
                  <th class="col-time">最近尝试时间</th>
                  <th class="col-detail">尝试与原因</th>
                </tr>
              </thead>
              <tbody>
                ${this.rows.map((r) => {
                  const savedState = r.delivery?.state ?? r.job_state;
                  const stopped = this.archived && ['queued', 'ready', 'retry', 'retryable'].includes(savedState);
                  const stateCode = stopped ? '切换后已停止' : savedState;
                  const errCode = r.restriction_reason ?? r.delivery?.error_code ?? r.error_code;
                  const latestAttempt = r.attempts?.[0];
                  const latestAttemptTime = latestAttempt?.finished_at ?? latestAttempt?.created_at ?? r.delivery?.updated_at ?? null;
                  const alertLabel = r.alert_title
                    ? `${r.alert_title} (#${r.alert_id})`
                    : r.alert_id != null ? `告警 #${r.alert_id}` : "告警引用缺失";
                  const channelLabel = r.channel_name
                    ? `${r.channel_name} (#${r.channel_id})`
                    : r.channel_id != null ? `渠道 #${r.channel_id}` : "渠道引用缺失";
                  return html`<tr>
                    <td>
                      <div>${alertLabel}</div>
                      <div style="font-size:12px;color:var(--muted);">${channelLabel}</div>
                    </td>
                    <td><app-badge variant="muted">${label(r.phase)}</app-badge></td>
                    <td>
                      ${r.restricted
                        ? html`<app-badge variant="warn">受限记录</app-badge>`
                        : html`<app-badge variant=${resultVariant(stateCode)}>${label(stateCode)}</app-badge>`}
                    </td>
                    <td style="white-space:nowrap;font-size:12px;color:var(--muted);">${formatAttemptTime(latestAttemptTime)}</td>
                    <td>
                      <div class="attempt-summary">
                        <span>${r.attempts?.length ?? 0} 次</span>
                        <span>·</span>
                        <span class="attempt-code">${label(errCode)}</span>
                      </div>
                      <details class="receipt-details">
                        <summary>查看回执</summary>
                        <div class="receipt-body">
                          <p>投递身份：<span class="receipt-key">${r.delivery?.business_key ?? r.id}</span></p>
                          ${(r.attempts ?? []).map((a) => {
                            const attemptTime = a.finished_at ?? a.created_at;
                            return html`<p>${a.attempt_number} · ${label(a.status)} · ${label(a.error_code)}${attemptTime ? ` · ${formatAttemptTime(attemptTime)}` : ''}</p>`;
                          })}
                        </div>
                      </details>
                    </td>
                  </tr>`;
                })}
              </tbody>
            </table>
          </div>
        `}
      </app-card>`;
  }
}
