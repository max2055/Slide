import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import type { PlatformSelfCheck, PlatformStatus } from '../../../api/generated/public-api.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import '../components/app-badge.js';
import '../components/app-card.js';
import '../components/app-data-table.js';

const probeLabels = { up: ['正常', 'ok'], down: ['异常', 'danger'], paused: ['已暂停', 'muted'], stale: ['样本过期', 'warn'], unknown: ['待确认', 'muted'], unconfigured: ['未配置', 'muted'] } as const;
const queueLabels = { idle: ['无待执行', 'ok'], waiting: ['有待执行', 'info'], attention: ['待检查', 'warn'], unknown: ['待确认', 'muted'] } as const;
const syncLabels = { fresh: ['同步正常', 'ok'], stale: ['同步滞后', 'warn'], unavailable: ['同步异常', 'danger'], unknown: ['待确认', 'muted'], unconfigured: ['未配置', 'muted'] } as const;
const agentLabels = { running: ['运行中', 'ok'], standby: ['待命', 'muted'], unknown: ['待确认', 'muted'] } as const;
const websocketLabels = { listening: ['监听中', 'ok'], not_listening: ['未监听', 'warn'], unknown: ['待确认', 'muted'] } as const;
const checkLabels = { pass: ['通过', 'ok'], warn: ['警告', 'warn'], fail: ['失败', 'danger'], deferred: ['暂缓', 'muted'] } as const;
const categories: Record<string, string> = { platform: '平台', alert: '告警', rbac: '权限', cron: '定时任务', chat: '对话', approval: '审批', notification: '业务通知' };
const riskLabels = { info: '低', minor: '一般', major: '高', critical: '严重' };
type Check = PlatformSelfCheck['checks'][number];
type Badge = readonly [label: string, variant: string];

function renderTime(value?: number | string | null) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? html`<time datetime=${date.toISOString()}>${date.toLocaleString('zh-CN', { hour12: false })}</time>` : '—';
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds === 0 ? '不到 1 秒' : `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

@customElement('health-center-page')
export class HealthCenterPage extends LitElement {
  @property({ attribute: false }) evidenceHref = '';
  @state() private status: PlatformStatus | null = null;
  @state() private checking = false;
  @state() private loading = true;
  @state() private denied = false;
  @state() private statusError = '';
  @state() private checkError = '';
  @state() private selfCheck: PlatformSelfCheck | null = null;
  private authorityEpoch = 0;

  private readonly permissionsChanged = (event: Event) => {
    const perms = (event as CustomEvent<{ permissions?: string[] }>).detail?.permissions;
    if (!Array.isArray(perms) || !perms.some((p) => ['*', 'config:*', 'config:view'].includes(p))) this.clearEvidence('无权读取平台状态。');
    else if (this.denied) { this.denied = false; void this.loadStatus(); }
  };
  private readonly sessionExpired = () => this.clearEvidence('会话已失效，请重新登录。');

  static styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; max-width: 1200px; }
    .page-header, .section-header, .card-heading, .actions { display: flex; gap: var(--space-sm); align-items: center; flex-wrap: wrap; }
    .page-header, .section-header, .card-heading { justify-content: space-between; }
    h1, h2, p { margin: 0; }
    h1 { font-size: var(--font-size-xl, 24px); }
    h2 { font-size: var(--font-size-base, 16px); }
    .status-grid { display: grid; gap: var(--space-md); margin: var(--space-lg) 0; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .status-grid app-card::part(footer), .secondary app-card::part(footer) { display: none; }
    .card-heading, .section-header { width: 100%; }
    .card-heading h2 { min-width: max-content; }
    .status-details { color: var(--muted); font-size: var(--font-size-sm, 13px); display: grid; gap: var(--space-xs); }
    .secondary app-card::part(body) { padding: 0; }
    .check-summary { padding: var(--space-md) var(--space-lg); }
    .check-name { display: block; font-weight: 600; color: var(--text-strong); }
    .check-meta, .recommendation { display: block; margin-top: var(--space-xs); }
    .caption { color: var(--muted); font-size: var(--font-size-sm, 13px); }
    .error { color: var(--danger-text, #a4262c); margin: var(--space-md) 0; }
    .check-table { overflow-x: auto; }
    a.btn { text-decoration: none; }
    @media (max-width: 760px) { .status-grid { grid-template-columns: minmax(0, 1fr); } }
  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.addEventListener('slide-session-expired', this.sessionExpired);
    void this.loadStatus();
  }

  override disconnectedCallback() {
    window.removeEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.removeEventListener('slide-session-expired', this.sessionExpired);
    this.authorityEpoch++; this.status = this.selfCheck = null; this.checking = this.denied = false; this.checkError = this.statusError = '';
    super.disconnectedCallback();
  }

  private clearEvidence(reason: string) {
    this.authorityEpoch++; this.status = this.selfCheck = null; this.checking = this.loading = false;
    this.denied = true; this.statusError = reason; this.checkError = '';
  }

  private async loadStatus() {
    if (this.denied) return;
    const epoch = this.authorityEpoch;
    this.loading = true; this.status = null; this.statusError = '';
    try {
      const res = await authFetch('/api/platform/status');
      if (epoch !== this.authorityEpoch) return;
      if (res.status === 401 || res.status === 403) { this.clearEvidence('无权读取平台状态。'); return; }
      if (!res.ok) throw new Error('Platform status unavailable');
      const data: PlatformStatus = await res.json();
      if (!Object.hasOwn(probeLabels, data?.liveness?.state) || !Object.hasOwn(probeLabels, data?.readiness?.state)
        || !Object.hasOwn(queueLabels, data?.queue?.state) || !Object.hasOwn(syncLabels, data?.sync?.state)) throw new Error('Invalid platform status');
      if (epoch === this.authorityEpoch) this.status = data;
    } catch { if (epoch === this.authorityEpoch) this.statusError = '暂时无法读取平台状态，请刷新重试。'; }
    finally { if (epoch === this.authorityEpoch) this.loading = false; }
  }

  private async runSelfCheck() {
    if (this.denied || this.checking) return;
    const epoch = this.authorityEpoch;
    this.checking = true; this.selfCheck = null; this.checkError = '';
    try {
      const res = await authFetch('/api/platform/self-check');
      if (epoch !== this.authorityEpoch) return;
      if (res.status === 401 || res.status === 403) { this.clearEvidence('无权读取平台自检。'); return; }
      if (!res.ok) throw new Error('Platform self-check unavailable');
      const data: PlatformSelfCheck = await res.json();
      if (!Array.isArray(data?.checks) || !Number.isFinite(Date.parse(data.checkedAt)) || data.checks.some((c) => !Object.hasOwn(checkLabels, c?.status))) throw new Error('Invalid self-check');
      if (epoch === this.authorityEpoch) this.selfCheck = data;
    } catch { if (epoch === this.authorityEpoch) this.checkError = '自检暂时无法完成，请重试。'; }
    finally { if (epoch === this.authorityEpoch) this.checking = false; }
  }

  private renderCard(title: string, badge: Badge, checkedAt?: number | null, detail: unknown = nothing) {
    return html`<app-card>
      <div class="card-heading" slot="header"><h2>${title}</h2><app-badge variant=${this.loading ? 'muted' : badge[1]}>${this.loading ? '读取中' : badge[0]}</app-badge></div>
      <div class="status-details"><p>最近检查 ${renderTime(checkedAt)}</p>${detail}</div>
    </app-card>`;
  }

  private renderProbe(title: string, probe?: PlatformStatus['liveness']) {
    let badge: Badge = probeLabels[probe?.state ?? 'unknown'];
    if (title === '服务就绪' && (probe?.state === 'up' || probe?.state === 'down')) badge = probe.state === 'up' ? ['已就绪', 'ok'] : ['未就绪', 'danger'];
    return this.renderCard(title, badge, probe?.checkedAt, probe?.lastSuccessAt && probe.lastSuccessAt !== probe.checkedAt ? html`<p>最近成功 ${renderTime(probe.lastSuccessAt)}</p>` : nothing);
  }

  private renderCheckTable(checks: Check[]) {
    const rows = checks.map((c) => ({
      label: html`<span class="check-name">${c.label}</span><span class="caption check-meta">${categories[c.category] ?? c.category}</span>`,
      summary: html`${c.summary}${c.recommendation ? html`<span class="caption recommendation">${c.recommendation}</span>` : nothing}`,
      state: html`<app-badge variant=${checkLabels[c.status][1]}>${checkLabels[c.status][0]}</app-badge>${c.status !== 'pass' ? html`<span class="caption check-meta">风险 ${riskLabels[c.severity]}</span>` : nothing}`,
    }));
    return html`<div class="check-table" tabindex="0" role="region" aria-label="自检结果">
      <app-data-table .striped=${false} .columns=${[{ key: 'label', label: '检查项', width: '28%' }, { key: 'state', label: '状态', width: '96px' }, { key: 'summary', label: '结果与建议' }]} .rows=${rows}></app-data-table>
    </div>`;
  }

  override render() {
    const { agent, websocket, queue, sync } = this.status ?? {};
    const result = this.selfCheck;
    const issues = result?.checks.filter((c) => c.status === 'warn' || c.status === 'fail') ?? [];
    const passed = result?.checks.filter((c) => c.status === 'pass') ?? [];
    return html`
      <header class="page-header">
        <h1>平台状态</h1>
        ${this.denied ? nothing : html`<div class="actions">
          ${this.evidenceHref ? html`<a class="btn btn-ghost" href=${this.evidenceHref}>平台排障</a>` : nothing}
          <button type="button" class="btn btn-refresh" ?disabled=${this.loading} @click=${this.loadStatus}>${this.loading ? '读取中…' : '刷新状态'}</button>
        </div>`}
      </header>
      ${this.statusError ? html`<p class="error" role="alert">${this.statusError}</p>` : nothing}
      ${this.denied ? nothing : html`
        <section class="status-grid" aria-label="平台运行状态" aria-busy=${this.loading ? 'true' : 'false'}>
          ${this.renderProbe('API 存活', this.status?.liveness)}
          ${this.renderProbe('服务就绪', this.status?.readiness)}
          ${this.renderCard('Agent 运行时', agentLabels[agent?.state ?? 'unknown'] ?? agentLabels.unknown, agent?.checkedAt)}
          ${this.renderCard('WebSocket', websocketLabels[websocket?.state ?? 'unknown'] ?? websocketLabels.unknown, websocket?.checkedAt)}
          ${this.renderCard('任务队列', queueLabels[queue?.state ?? 'unknown'], queue?.checkedAt, queue && queue.ready !== null ? html`
            <p>待执行 ${queue.ready} · 失败待处理 ${queue.deadLetter} · 超时未释放 ${queue.expiredLeases}</p>
            ${queue.oldestReadyWaitMs !== null ? html`<p>最久等待 ${duration(queue.oldestReadyWaitMs)}</p>` : nothing}
          ` : nothing)}
          ${this.renderCard('告警同步', syncLabels[sync?.state ?? 'unknown'], sync?.checkedAt,
            sync?.lastSuccessAt && sync.state !== 'fresh' ? html`<p>最近成功 ${renderTime(sync.lastSuccessAt)}${sync.lagMs !== null ? html` · 已过去 ${duration(sync.lagMs)}` : nothing}</p>` : nothing)}
        </section>
        <section class="secondary" aria-labelledby="self-check-heading">
          <app-card>
            <div class="section-header" slot="header">
              <h2 id="self-check-heading">平台自检</h2>
              <button type="button" class="btn" ?disabled=${this.checking} @click=${this.runSelfCheck}>${this.checking ? '检查中…' : '运行自检'}</button>
            </div>
            ${this.checkError ? html`<p class="error check-summary" role="alert">${this.checkError}</p>` : nothing}
            ${result ? html`<p class="caption check-summary" role="status">完成于 ${renderTime(result.checkedAt)} · ${issues.length ? `${issues.length} 项待处理` : passed.length ? '已执行项无异常' : '暂无已执行项'}</p>
              ${issues.length || passed.length ? this.renderCheckTable([...issues, ...passed]) : nothing}` : nothing}
          </app-card>
        </section>
      `}
    `;
  }
}
