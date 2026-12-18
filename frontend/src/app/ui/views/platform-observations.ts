import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';
import { authFetch } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.js';
import '../components/app-card.js';
import '../components/app-badge.js';
import '../components/app-data-table.js';
import '../components/app-dialog.js';
import '../components/app-empty-state.js';

interface LogGroup {
  component: string;
  eventType: string;
  errorCode?: string;
  jobType?: string;
  count: number;
  failures: number;
  lastObservedAt: string;
  maxDurationMs?: number | null;
  correlationIds?: string[];
  traceIds?: string[];
}

interface RuntimeLogs {
  schemaVersion: number;
  releaseId?: string | null;
  commitSha?: string | null;
  logs?: {
    from?: string;
    to?: string;
    retentionSeconds?: number;
    persistence?: string;
    groups: LogGroup[];
    gaps?: string[];
  };
}

const components: Record<string, string> = {
  api: 'API 服务', agent: 'Agent 运行时', ws: 'WebSocket', queue: '任务队列',
  frontend: '前端运行时', collector: '采集器', metrics: '指标采集',
};
const logNames: Record<string, string> = {
  'request.completed': '请求完成', 'connection.opened': '建立连接', 'connection.closed': '连接关闭',
  'connection.error': '连接异常', 'server.error': '监听异常', 'boot.completed': '前端启动',
  'runtime.error': '运行时异常', 'runtime.rejection': '异步执行异常',
};
const gaps: Record<string, string> = {
  LOG_WINDOW_PRECEDES_PROCESS: '查询范围早于本进程启动，部分日志不可读。',
  LOG_BUFFER_TRUNCATED: '日志缓冲已覆盖部分记录。',
  LOG_GROUPS_TRUNCATED: '日志分类达到上限，列表仅显示部分结果。',
  LOG_STATUS_UNKNOWN: '部分记录的执行结果未知。',
  LOG_EVIDENCE_STALE: '此范围内的最新日志已超过 5 分钟。',
};
const scopeKeys = ['from', 'to', 'component'];
const scopeParams = () => new URLSearchParams([...new URLSearchParams(location.search)].filter(([key]) => scopeKeys.includes(key)));
const label = (names: Record<string, string>, value: string) => Object.hasOwn(names, value) ? names[value] : value;
const formatTime = (value?: string) => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
const count = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value : '—';

@customElement('platform-observations-page')
export class PlatformObservationsPage extends LitElement {
  @state() private loading = true;
  @state() private denied = false;
  @state() private error = '';
  @state() private data: RuntimeLogs | null = null;
  @state() private selected: LogGroup | null = null;
  @state() private failuresOnly = false;
  @state() private range = '5';
  @state() private component = '';
  private requestId = 0;
  private connectedPath = '';
  private observedScope = '';

  static styles = [sharedBtnStyles, sharedFieldStyles, css`
    :host { display: block; min-width: 0; max-width: 1200px; }
    header, .filters { display: flex; align-items: center; gap: var(--space-md); flex-wrap: wrap; }
    header { justify-content: space-between; margin-bottom: var(--space-lg); }
    h1 { font-size: var(--text-xl); margin: 0; }
    .filters { padding: var(--space-md) var(--space-lg); border-bottom: 1px solid var(--border); }
    .filters label { display: flex; gap: var(--space-sm); align-items: center; }
    select { min-height: 32px; max-width: 100%; font: inherit; color: var(--text);
      background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 0 var(--space-sm); }
    .caption { color: var(--muted); font-size: var(--text-sm); }
    .meta, .notice { padding: var(--space-md) var(--space-lg); margin: 0; }
    .notice { color: var(--warn); border-bottom: 1px solid var(--border); }
    .table-scroll { overflow-x: auto; }
    .log-card::part(body) { padding: 0; }
    .log-card::part(header), .log-card::part(footer) { display: none; }
    .entry { display: block; color: var(--text-strong); font-weight: 600; }
    .entry-meta { display: block; margin-top: var(--space-xs); }
    .nowrap { white-space: nowrap; }
    .version { margin: var(--space-md) 0; overflow-wrap: anywhere; }
    details summary { cursor: pointer; }
    .fields { display: grid; gap: var(--space-md); grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .fields dd { margin: var(--space-xs) 0 0; overflow-wrap: anywhere; }
    .fields dt { color: var(--muted); }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    code { overflow-wrap: anywhere; }
    .error { color: var(--danger); }
  `];

  private readonly expire = () => this.invalidate('会话已失效，日志已清理。');
  private readonly permissionsChanged = (event: Event) => {
    const values = (event as CustomEvent<{ permissions?: string[] }>).detail?.permissions;
    if (!Array.isArray(values) || !values.some(value => ['*', 'config:*', 'config:view'].includes(value))) {
      this.invalidate('无权读取运行日志，已清理当前结果。');
    } else if (this.denied) {
      this.denied = false;
      void this.load();
    }
  };

  private readonly syncLocation = () => {
    if (location.pathname !== this.connectedPath) return;
    const params = new URLSearchParams(location.search);
    const section = params.get('section');
    if (section !== 'evidence' && (section || params.get('view') !== 'observations')) return;
    if (scopeParams().toString() === this.observedScope) return;
    this.range = params.has('from') || params.has('to') ? 'custom' : '5';
    void this.load();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.addEventListener('slide-session-expired', this.expire);
    window.addEventListener('popstate', this.syncLocation);
    window.addEventListener('slide-url-sync', this.syncLocation);
    this.connectedPath = location.pathname;
    const scope = scopeParams();
    this.range = scope.has('from') || scope.has('to') ? 'custom' : '5';
    void this.load();
  }

  override disconnectedCallback() {
    this.requestId++;
    this.data = this.selected = null;
    window.removeEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.removeEventListener('slide-session-expired', this.expire);
    window.removeEventListener('popstate', this.syncLocation);
    window.removeEventListener('slide-url-sync', this.syncLocation);
    super.disconnectedCallback();
  }

  private invalidate(message: string) {
    this.requestId++;
    this.data = this.selected = null;
    this.loading = false;
    this.denied = true;
    this.error = message;
  }

  private setFilter(key: 'range' | 'component', value: string) {
    const url = new URL(location.href);
    if (key === 'range') {
      this.range = value;
      url.searchParams.delete('from');
      url.searchParams.delete('to');
    } else {
      url.searchParams.delete('component');
      if (value) url.searchParams.set('component', value);
    }
    history.replaceState(history.state, '', url);
    void this.load();
  }

  private async load() {
    if (this.denied) return;
    const id = ++this.requestId;
    this.loading = true;
    this.error = '';
    this.data = this.selected = null;
    try {
      const query = scopeParams();
      this.observedScope = query.toString();
      this.component = query.get('component') ?? '';
      if (scopeKeys.some(key => query.getAll(key).length > 1)) throw new Error('日志范围参数重复，请恢复默认范围。');
      if (this.range === '30') query.set('from', new Date(Date.now() - 30 * 60_000).toISOString());
      const response = await authFetch(`/api/platform/observations${query.size ? '?' + query : ''}`);
      if (id !== this.requestId) return;
      if (response.status === 401 || response.status === 403) return this.invalidate('无权读取运行日志，已清理当前结果。');
      if (response.status === 400) throw new Error('该日志范围已失效或格式有误，请恢复默认范围。');
      if (!response.ok) throw new Error(`运行日志读取失败（HTTP ${response.status}）。`);
      const data: RuntimeLogs = await response.json();
      if (data?.schemaVersion !== 1 || (data.logs && !Array.isArray(data.logs.groups)))
        throw new Error('日志响应不完整，请刷新重试。');
      if (id === this.requestId) this.data = data;
    } catch (error) {
      if (id === this.requestId) this.error =
        error instanceof Error && !(error instanceof SyntaxError || error instanceof TypeError)
          ? error.message : '运行日志暂不可读，请刷新重试。';
    } finally {
      if (id === this.requestId) this.loading = false;
    }
  }

  private resetScope() {
    const url = new URL(location.href);
    scopeKeys.forEach(key => url.searchParams.delete(key));
    history.replaceState(history.state, '', url);
    this.range = '5';
    this.failuresOnly = false;
    void this.load();
  }

  private renderGroup(group: LogGroup) {
    const component = label(components, group.component);
    const event = label(logNames, group.eventType);
    const detailsName = ['详情', component, event, group.errorCode, group.jobType].filter(Boolean).join(' · ');
    return {
      type: html`<span class="entry">${event}</span>
        ${group.errorCode || group.jobType ? html`<small class="caption entry-meta">${[group.errorCode, group.jobType].filter(Boolean).join(' · ')}</small>` : nothing}`,
      component,
      count: count(group.count),
      failures: group.failures > 0 ? html`<app-badge variant="danger">${count(group.failures)}</app-badge>` : count(group.failures),
      lastObservedAt: html`<span class="nowrap">${formatTime(group.lastObservedAt)}</span>`,
      action: html`<button type="button" class="btn btn-ghost" aria-label=${detailsName}
        @click=${() => { this.selected = group; }}>详情</button>`,
    };
  }

  private renderDialog() {
    const group = this.selected;
    if (!group) return nothing;
    return html`<app-dialog .open=${true} size="lg" title="日志详情" @app-dialog-close=${() => { this.selected = null; }}>
      <dl class="fields">
        <div><dt>组件</dt><dd>${label(components, group.component)}</dd></div>
        <div><dt>事件</dt><dd>${label(logNames, group.eventType)}</dd></div>
        <div><dt>最近记录</dt><dd>${formatTime(group.lastObservedAt)}</dd></div>
        <div><dt>记录 / 失败</dt><dd>${count(group.count)} / ${count(group.failures)}</dd></div>
        ${group.errorCode ? html`<div><dt>错误码</dt><dd><code>${group.errorCode}</code></dd></div>` : nothing}
        ${group.jobType ? html`<div><dt>任务类型</dt><dd>${group.jobType}</dd></div>` : nothing}
        ${Number.isFinite(group.maxDurationMs) ? html`<div><dt>最长耗时</dt><dd>${Math.round(group.maxDurationMs!)} ms</dd></div>` : nothing}
      </dl>
      <details>
        <summary>原始证据与关联标识</summary>
        <pre>${JSON.stringify(group, null, 2)}</pre>
      </details>
      <button slot="footer" type="button" class="btn" @click=${() => { this.selected = null; }}>关闭</button>
    </app-dialog>`;
  }

  override render() {
    const logs = this.data?.logs;
    const groups = logs?.groups ?? [];
    const componentsInWindow = [...new Set([...Object.keys(components), ...groups.map(group => group.component), this.component].filter(Boolean))];
    const rows = groups.filter(group => !this.failuresOnly || group.failures > 0)
      .sort((a, b) => Number(b.failures > 0) - Number(a.failures > 0) || Date.parse(b.lastObservedAt) - Date.parse(a.lastObservedAt))
      .map(group => this.renderGroup(group));
    const notices = (logs?.gaps ?? []).filter(code => code !== 'LOG_EVIDENCE_MISSING')
      .map(code => label(gaps, code));
    return html`
      <header>
        <h1>运行日志</h1>
        <button type="button" class="btn btn-refresh" ?disabled=${this.loading || this.denied} @click=${this.load}>刷新</button>
      </header>
      <app-card class="log-card">
        ${!this.denied ? html`<div class="filters">
          <label>时间范围 <select ?disabled=${this.loading}
            @change=${(event: Event) => this.setFilter('range', (event.target as HTMLSelectElement).value)}>
            <option value="5" .selected=${live(this.range === '5')}>最近 5 分钟</option><option value="30" .selected=${live(this.range === '30')}>最近 30 分钟</option>
            ${this.range === 'custom' ? html`<option value="custom" selected>指定时间</option>` : nothing}
          </select></label>
          <label>组件 <select ?disabled=${this.loading}
            @change=${(event: Event) => this.setFilter('component', (event.target as HTMLSelectElement).value)}>
            <option value="" .selected=${live(!this.component)}>全部组件</option>
            ${componentsInWindow.map(key => html`<option value=${key} .selected=${live(this.component === key)}>${label(components, key)}</option>`)}
          </select></label>
          <label><input type="checkbox" .checked=${this.failuresOnly} ?disabled=${this.loading}
            @change=${(event: Event) => { this.failuresOnly = (event.target as HTMLInputElement).checked; }}>仅显示失败</label>
        </div>` : nothing}
        ${this.loading ? html`<p class="meta caption" role="status">正在读取运行日志…</p>`
          : this.error ? html`<div class="meta error" role="alert">
              <p>${this.error}</p>
              ${!this.denied ? html`<button type="button" class="btn" @click=${this.resetScope}>恢复默认范围</button>` : nothing}
            </div>`
          : html`
            ${logs?.persistence === 'process-local' || (logs?.from && logs?.to) ? html`<p class="meta caption">
              ${logs?.from && logs?.to ? html`${formatTime(logs.from)} 至 ${formatTime(logs.to)}` : nothing}
              ${logs?.persistence === 'process-local' ? html`${logs.from && logs.to ? ' · ' : ''}日志保存在当前进程，重启后清空。` : nothing}
            </p>` : nothing}
            ${notices.length ? html`<p class="notice">${notices.join(' ')}</p>` : nothing}
            ${rows.length ? html`<div class="table-scroll" tabindex="0" role="region" aria-label="运行日志">
              <app-data-table .striped=${false}
                .columns=${[
                  { key: 'type', label: '事件' }, { key: 'component', label: '组件' },
                  { key: 'count', label: '记录数' }, { key: 'failures', label: '失败数' },
                  { key: 'lastObservedAt', label: '最近记录' }, { key: 'action', label: '操作' },
                ]} .rows=${rows}></app-data-table>
            </div>` : html`<app-empty-state title=${!logs ? '日志暂不可读' : this.failuresOnly ? '当前范围没有失败记录' : '当前范围没有日志记录'}></app-empty-state>`}
          `}
      </app-card>
      ${this.data?.releaseId || this.data?.commitSha ? html`<details class="caption version">
        <summary>版本信息</summary>
        ${this.data.releaseId ? html`<p>发布版本 <code>${this.data.releaseId}</code></p>` : nothing}
        ${this.data.commitSha ? html`<p>提交 <code>${this.data.commitSha}</code></p>` : nothing}
      </details>` : nothing}
      ${this.renderDialog()}
    `;
  }
}

if (!customElements.get('platform-observations'))
  customElements.define('platform-observations', class extends PlatformObservationsPage {});
