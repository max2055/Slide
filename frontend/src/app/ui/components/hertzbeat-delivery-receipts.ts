import { LitElement, css, html } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { authFetch, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import './app-card.js';
import './app-data-table.js';
import './app-empty-state.js';
import './app-badge.js';

const labels = { accepted: '接收成功', failed: '请求失败', unknown: '结果未知' } as const;
const variants = { accepted: 'ok', failed: 'danger', unknown: 'warn' } as const;
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
type Receipt = {
  alertId: number;
  alertTitle: string;
  startedAt: number;
  attemptId: string;
  channel: string;
  channelLabel?: string;
  observedAt: number;
  outcome: keyof typeof labels;
  httpStatus: number | null;
  providerCode?: number;
};
const columns = [
  { key: 'alert', label: '告警及发生时间' }, { key: 'channel', label: '通知渠道' },
  { key: 'outcome', label: '接收端结果' }, { key: 'time', label: '记录时间' },
  { key: 'attempt', label: '投递编号' },
];

function validReceipt(row: unknown): row is Receipt {
  if (!row || typeof row !== 'object') return false;
  const item = row as Receipt;
  return positive(item.alertId) && positive(item.startedAt) && positive(item.observedAt)
    && typeof item.alertTitle === 'string' && typeof item.channel === 'string'
    && (item.channelLabel === undefined || typeof item.channelLabel === 'string')
    && typeof item.attemptId === 'string' && Object.hasOwn(labels, item.outcome)
    && (item.httpStatus === null || positive(item.httpStatus))
    && (item.providerCode === undefined || item.providerCode === 0 || positive(item.providerCode));
}

const displayTime = (ms: number) => new Date(ms).toLocaleString();
function alertHref(id: number) {
  const query = new URLSearchParams({ view: 'active', hertzbeat: `alert:${id}`, returnTo: '/events?view=notifications' });
  return '/events?' + query;
}

@customElement('hertzbeat-delivery-receipts')
export class HertzBeatDeliveryReceipts extends LitElement {
  @state() private items: Receipt[] = [];
  @state() private enabled?: boolean;
  @state() private busy = false;
  @state() private error = '';
  @state() private offset = 0;
  @state() private nextOffset: number | null = null;
  private pending?: AbortController;

  static override styles = [sharedBtnStyles, css`
    :host { display: block; }
    .table { overflow-x: auto; }
    .alert { display: grid; gap: var(--space-xs); min-width: 11rem; }
    .alert a { color: var(--accent-text); }
    .time, .signal { white-space: nowrap; color: var(--muted); }
    .signal { margin-inline-start: var(--space-xs); }
    code { overflow-wrap: anywhere; font-size: var(--text-sm); }
    .pagination { display: flex; gap: var(--space-sm); margin-block-start: var(--space-md); }
  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    void this.load(0);
  }

  override disconnectedCallback() {
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    this.invalidate();
    super.disconnectedCallback();
  }

  private invalidate = () => {
    this.pending?.abort();
    this.pending = undefined;
    this.items = [];
    this.nextOffset = null;
    this.enabled = undefined;
    this.busy = false;
  };

  async refreshReadData(): Promise<void> {
    await this.load(this.offset);
  }

  private async load(offset: number) {
    this.pending?.abort();
    const read = new AbortController();
    this.pending = read;
    const signal = AbortSignal.any([read.signal, AbortSignal.timeout(12_000)]);
    this.items = [];
    this.nextOffset = null;
    this.busy = true;
    this.error = '';
    try {
      const response = await authFetch('/api/monitoring/hertzbeat/delivery-receipts?' + new URLSearchParams({ offset: String(offset) }), {
        cache: 'no-store', signal,
      });
      if (!response.ok) throw new Error('监控投递回执暂不可用。');
      const result = await response.json();
      if (typeof result?.enabled !== 'boolean' || !Array.isArray(result.items) || result.items.length > 25
        || !result.items.every(validReceipt) || (result.nextOffset !== null && result.nextOffset !== offset + 25)) {
        throw new Error('监控投递回执格式异常。');
      }
      if (this.pending !== read) return;
      this.enabled = result.enabled;
      this.items = result.items;
      this.offset = offset;
      this.nextOffset = result.nextOffset;
    } catch {
      if (this.pending === read) this.error = '暂时无法读取监控投递回执。';
    } finally {
      if (this.pending === read) { this.pending = undefined; this.busy = false; }
    }
  }

  override render() {
    const rows = this.items.map(item => ({
      alert: html`<span class="alert"><a href=${alertHref(item.alertId)}>${item.alertTitle}</a>
        <span class="time">${displayTime(item.startedAt)}</span></span>`,
      channel: item.channelLabel ?? item.channel,
      outcome: html`<app-badge variant=${variants[item.outcome]}>${labels[item.outcome]}</app-badge>
        ${item.httpStatus !== null ? html`<span class="signal">HTTP ${item.httpStatus}${item.providerCode ? ` · 渠道错误 ${item.providerCode}` : ''}</span>` : ''}`,
      time: html`<span class="time">${displayTime(item.observedAt)}</span>`,
      attempt: html`<code>${item.attemptId}</code>`,
    }));
    return html`<app-card>
      <div slot="header">监控投递回执</div>
      <button slot="header" class="btn btn-refresh" type="button" ?disabled=${this.busy} @click=${() => void this.load(0)}>刷新监控回执</button>
      ${this.busy ? html`<p role="status">正在读取监控投递回执…</p>`
        : this.error ? html`<p role="alert">${this.error}</p>`
        : this.enabled === false ? html`<app-empty-state title="投递结果不可读" description="当前部署未接入渠道回执。"></app-empty-state>`
        : !rows.length ? html`<app-empty-state title="暂无可核对的监控投递回执"></app-empty-state>`
        : html`<div class="table" role="region" aria-label="监控投递回执" tabindex="0">
          <app-data-table .columns=${columns} .rows=${rows}></app-data-table>
        </div>`}
      ${!this.busy && (this.offset > 0 || this.nextOffset !== null) ? html`<nav class="pagination" aria-label="监控回执分页">
        <button type="button" class="btn" ?disabled=${this.offset === 0} @click=${() => void this.load(this.offset - 25)}>上一页</button>
        <button type="button" class="btn" ?disabled=${this.nextOffset === null} @click=${() => void this.load(this.nextOffset!)}>下一页</button>
      </nav>` : ''}
    </app-card>`;
  }
}
