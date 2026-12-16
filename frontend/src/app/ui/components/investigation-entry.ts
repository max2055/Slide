import { LitElement, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { investigationApi, investigationErrorText, InvestigationApiError } from '../controllers/investigation-api.ts';
import { readInvestigationEntry, type InvestigationEntryContext } from '../controllers/investigation-entry.ts';
import { friendlyResourceName } from '../controllers/investigations.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import { generateUUID } from '../uuid.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import './app-card.ts';
import './app-empty-state.ts';

const MAX_INVESTIGATION_WINDOW_MS = 31 * 86400000;
const COVERAGE_STATE_LABELS: Record<string, string> = {
  available: '当前已覆盖', covered: '当前已覆盖', unsupported: '当前不支持', disabled: '已停用',
  not_covered: '未覆盖', unknown: '覆盖状态未知', pending: '待就绪', missing: '未配置',
};
const QUALITY_STATUS_LABELS: Record<string, string> = {
  good: '良好', degraded: '降级', invalid: '无效', unknown: '未知', partial: '部分有效',
  missing_input: '窗口内缺少输入样本', missing_observation: '缺少观测样本', stale_observation: '样本已过期',
  none: '正常',
};
function safeEntryReturnTo(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const u = new URL(raw, location.origin);
    if (u.origin === location.origin && /^\/(?:instance-detail|server-detail|network-device-detail|resource-diagnosis|dashboard|events|workbench)(?:\/|$)/.test(u.pathname)) {
      return u.pathname + u.search;
    }
  } catch { /* ignore */ }
  return '';
}
function formatQualityText(raw: unknown): string {
  if (typeof raw === 'string') return QUALITY_STATUS_LABELS[raw] ?? raw;
  if (raw && typeof raw === 'object') {
    const obj = raw as { status?: string; reason?: string };
    const statusText = obj.status ? (QUALITY_STATUS_LABELS[obj.status] ?? obj.status) : '未知';
    const reasonText = obj.reason && obj.reason !== 'none' ? (QUALITY_STATUS_LABELS[obj.reason] ?? obj.reason) : '';
    return reasonText ? `${statusText}（${reasonText}）` : statusText;
  }
  return '未知';
}

interface EntryFacts { context: InvestigationEntryContext; facts: any[]; modelInvoked: false; }
/** No create-on-mount. Every read is authorized by the server; stale responses are discarded. */
@customElement('investigation-entry')
export class InvestigationEntry extends LitElement {
  @property() investigationId = '';
  @property({ attribute: false }) context: InvestigationEntryContext | null = null;
  @property({ attribute: false }) resourceNames: Record<string, string> = {};
  @state() private value: EntryFacts | null = null;
  @state() private error = '';
  @state() private loading = false;
  @state() private saving = false;
  @state() private savingStartAnalysis = false;
  @state() private unknown = false;
  @state() private denied = false;
  @state() private fallbackReturnTo = '';
  @state() private oversizedContext: InvestigationEntryContext | null = null;
  private epoch = 0;
  private readOrdinal = 0;
  private scopeSignature = '';
  private pendingKey = '';
  private pendingContext: InvestigationEntryContext | null = null;
  private pendingStartAnalysis = false;
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-session-expired', this.erase);
    window.addEventListener('slide-permissions-loaded', this.erase);
    window.addEventListener('focus', this.focusRead);
    document.addEventListener('visibilitychange', this.visibilityRead);
  }
  disconnectedCallback() {
    this.erase(); window.removeEventListener('slide-session-expired', this.erase);
    window.removeEventListener('slide-permissions-loaded', this.erase);
    window.removeEventListener('focus', this.focusRead);
    document.removeEventListener('visibilitychange', this.visibilityRead); super.disconnectedCallback();
  }
  private focusRead = () => { if (!this.denied && !this.saving) void this.load(); };
  private visibilityRead = () => { if (document.visibilityState === 'visible') this.focusRead(); };
  private erase = () => { this.epoch++; this.readOrdinal++; this.value = null; this.context = null; this.pendingContext = null; this.pendingKey = ''; this.pendingStartAnalysis = false; this.fallbackReturnTo = ''; this.oversizedContext = null; this.unknown = false; this.loading = false; this.saving = false; this.savingStartAnalysis = false; this.denied = true; this.error = '权限已变化，请返回来源重新确认。'; };
  protected updated(changed: Map<string, unknown>) {
    if (!changed.has('context') && !changed.has('investigationId') || this.denied) return;
    const signature = JSON.stringify([this.investigationId, this.context]);
    // Lit parents may reparse the same URL on every list update. Only a real
    // scope change invalidates a save; reads have their own response ordering.
    if (signature === this.scopeSignature) return;
    this.scopeSignature = signature;
    this.epoch++; this.readOrdinal++;
    this.pendingKey = ''; this.pendingContext = null; this.pendingStartAnalysis = false; this.unknown = false;
    this.saving = false; this.savingStartAnalysis = false; this.loading = false; this.value = null;
    void this.load();
  }
  private fail(e: unknown) {
    this.value = null; this.error = investigationErrorText(e);
    if (e instanceof InvestigationApiError && [401, 403, 404].includes(e.status)) {
      this.epoch++; this.readOrdinal++; this.saving = false; this.savingStartAnalysis = false; this.loading = false;
      this.denied = true; this.context = null; this.pendingContext = null; this.pendingKey = ''; this.pendingStartAnalysis = false; this.fallbackReturnTo = ''; this.oversizedContext = null; this.unknown = false;
      this.dispatchEvent(new CustomEvent('investigation-entry-denied', { bubbles: true, composed: true }));
    }
  }
  private shrinkOversizedWindow() {
    if (!this.oversizedContext) return;
    const toMs = Date.parse(this.oversizedContext.to);
    if (!Number.isFinite(toMs)) return;
    const nextContext: InvestigationEntryContext = {
      ...this.oversizedContext,
      from: new Date(toMs - MAX_INVESTIGATION_WINDOW_MS).toISOString(),
      to: new Date(toMs).toISOString(),
    };
    this.oversizedContext = null;
    try {
      const url = new URL(location.href);
      if (url.searchParams.has('entry')) {
        url.searchParams.set('entry', JSON.stringify(nextContext));
        history.replaceState({}, '', url);
      }
    } catch { /* ignore non-writable history */ }
    this.context = nextContext;
  }
  private async load() {
    if (this.denied) return;
    const epoch = this.epoch, ordinal = ++this.readOrdinal; this.value = null; this.loading = true; this.error = ''; this.oversizedContext = null;
    try {
      const requested = this.investigationId ? null : (this.context ?? readInvestigationEntry(location.search));
      this.fallbackReturnTo = safeEntryReturnTo(requested?.returnTo);
      if (requested && Number.isFinite(Date.parse(requested.from)) && Number.isFinite(Date.parse(requested.to))
        && Date.parse(requested.to) - Date.parse(requested.from) > MAX_INVESTIGATION_WINDOW_MS) {
        this.oversizedContext = requested;
        this.error = 'AI 事实调查观察窗口上限为 31 天，当前观察窗口已超出限制。';
        return;
      }
      const value = this.investigationId
        ? await investigationApi<EntryFacts>(`/${encodeURIComponent(this.investigationId)}/context-facts`)
        : await investigationApi<EntryFacts>('/entry-facts', { method: 'POST', body: JSON.stringify(requested) });
      if (epoch === this.epoch && ordinal === this.readOrdinal) this.value = value;
    } catch (e) { if (epoch === this.epoch && ordinal === this.readOrdinal) this.fail(e); }
    finally { if (epoch === this.epoch && ordinal === this.readOrdinal) this.loading = false; }
  }
  private async storageKey(context: InvestigationEntryContext) {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    const serialized = JSON.stringify([user.id ?? null, context]);
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const bytes = new TextEncoder().encode(serialized);
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      return `slide-investigation-entry:${[...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('')}`;
    }
    // Deterministic non-secure intranet HTTP fallback (two independent 32-bit FNV-1a lanes).
    let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
    for (let i = 0; i < serialized.length; i++) {
      const ch = serialized.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
    }
    return `slide-investigation-entry:fnv-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}-${serialized.length}`;
  }
  private async save(startAnalysis = false) {
    if (this.saving || this.denied || !this.value && !this.unknown) return;
    const context = this.pendingContext ?? this.value!.context;
    const shouldStart = this.unknown ? this.pendingStartAnalysis : startAnalysis;
    const epoch = this.epoch; this.saving = true; this.savingStartAnalysis = shouldStart; this.error = '';
    if (!this.pendingKey) {
      this.pendingContext = structuredClone(context);
      this.pendingStartAnalysis = shouldStart;
      try {
        const storageKey = await this.storageKey(context);
        if (epoch !== this.epoch) return;
        this.pendingKey = sessionStorage.getItem(storageKey) || generateUUID();
        // Write before send; storage failure must never allow an unrecoverable submission.
        sessionStorage.setItem(storageKey, this.pendingKey);
      } catch { this.error = '无法保存重试标识，请允许会话存储后重试。'; this.pendingKey = ''; this.saving = false; this.savingStartAnalysis = false; return; }
    }
    try {
      const result = await investigationApi<{ id: string }>('/drafts', { method: 'POST',
        headers: { 'Idempotency-Key': this.pendingKey }, body: JSON.stringify(context) });
      if (epoch !== this.epoch) return;
      this.unknown = false;
      // Keep key for refresh/back/retry of this exact context, even if URL update fails.
      const url = new URL(location.href); url.searchParams.delete('entry'); url.searchParams.set('investigation', result.id);
      history.replaceState({}, '', url);
      this.investigationId = result.id;
      this.dispatchEvent(new CustomEvent('investigation-draft-created', {
        bubbles: true,
        composed: true,
        detail: { ...result, context: structuredClone(context), startAnalysis: shouldStart },
      }));
    } catch (e) {
      if (epoch === this.epoch) {
        this.unknown = !(e instanceof InvestigationApiError) || e.status >= 500;
        this.fail(e);
        if (this.unknown && !this.denied) this.error = '保存结果未知。请核对原请求；保留原范围与重试标识。';
      }
    } finally { if (epoch === this.epoch) { this.saving = false; this.savingStartAnalysis = false; } }
  }
  render() {
    const c = this.value?.context;
    const returnTo = c?.returnTo || this.fallbackReturnTo;
    // Server-validated destinations only. Unvalidated link input is never rendered as href.
    return html`<style>${sharedBtnStyles.cssText}
      investigation-entry { display:block; min-width:0; margin-bottom:var(--space-lg); }
      investigation-entry .entry-actions { display:flex; flex-wrap:wrap; gap:var(--space-sm); margin:var(--space-md) 0; }
      investigation-entry p { overflow-wrap:anywhere; line-height:1.6; }
      investigation-entry table { width:100%; border-collapse:collapse; font-size:var(--text-sm); }
      investigation-entry td, investigation-entry th { text-align:left; padding:var(--space-sm); border-bottom:1px solid var(--border); overflow-wrap:anywhere; }
      investigation-entry .entry-table { overflow:auto; max-height:360px; }
      investigation-entry .coverage-note { color:var(--muted); font-size:var(--text-sm); }
      investigation-entry details { margin-top:var(--space-xs); }
      investigation-entry pre { white-space:pre-wrap; overflow-wrap:anywhere; font-size:var(--text-xs); }
    </style><app-card><span slot="header">${this.investigationId ? '调查来源与授权事实' : '只读调查草案'}</span>
      ${!this.investigationId ? html`<p>本页仅核对授权事实，尚未进行模型分析。缺少模型不影响查看；审批、执行与恢复验证尚未开始。</p>` : nothing}
      ${this.loading ? html`<p role="status">正在读取原窗口内的事实…</p>` : nothing}
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
      ${c ? html`<dl><dt>资源范围</dt><dd>${c.resourceRefs.map(r => html`<span title=${`${r.type}:${r.id}`}>${friendlyResourceName(r, this.resourceNames)}（${r.role === 'primary' ? '主资源' : '关联资源'}）</span>`).reduce((acc: unknown[], item, idx) => idx ? [...acc, '、', item] : [item], [])}</dd>
        <dt>观察窗口（本地时间）</dt><dd><time datetime=${c.from}>${displayTime(c.from)}</time> → <time datetime=${c.to}>${displayTime(c.to)}</time></dd>
        <dt>来源事件</dt><dd>${c.sourceEventIds.length ? c.sourceEventIds.map(id => `#${id}`).join('、') : '资源 / 指标历史入口'}</dd>
        ${c.metric ? html`<dt>指标身份</dt><dd>${c.metric.id} · ${c.metric.semantic_version}${Object.keys(c.dimensions ?? {}).length ? ` · ${JSON.stringify(c.dimensions)}` : ''}</dd>` : nothing}</dl>
        <details class="coverage-note"><summary>查看原始时间与资源标识（技术详情）</summary><pre>${JSON.stringify({ resourceRefs: c.resourceRefs, from: c.from, to: c.to, sourceEventIds: c.sourceEventIds }, null, 2)}</pre></details>
        ${this.value!.facts.map(f => html`<section aria-label="授权事实"><h3 title=${`${f.resource.type}:${f.resource.id}`}>${friendlyResourceName(f.resource, this.resourceNames)}</h3>
          ${f.source === 'hertzbeat' ? html`${f.metrics.map((metric: any) => {
            const count = (metric.series ?? []).reduce((total: number, series: any) =>
              total + series.points.filter((point: any) => point.value !== null).length, 0);
            return html`<h4>${metric.label ?? metric.id}</h4>
              <p>窗口内有效样本 ${count} 条${metric.status === 'partial' ? '，采样覆盖有限' : ''}。</p>`;
          })}
          ${!f.metrics.some((metric: any) => metric.series?.some((series: any) =>
            series.points.some((point: any) => point.value !== null))) ? html`
            <app-empty-state title="所选窗口暂无可用监控样本"></app-empty-state>` : nothing}`
            : f.observations ? html`<p>窗口内正式观测共 ${f.total} 条，本页 ${f.observations.length} 条${f.has_more ? '，其余未展示（未扩大查询范围）' : ''}。</p>
            ${this.rows(f.observations)}` : html`${f.metrics.map((m: any) => {
              const allBuckets = (m.series ?? []).flatMap((s: any) => s.buckets ?? []);
              const validCount = allBuckets.filter((b: any) => b.value && 'value' in b.value).length;
              const missingCount = Math.max(0, allBuckets.length - validCount);
              const coverageText = COVERAGE_STATE_LABELS[String(m.state ?? '')] ?? String(m.state ?? '未知');
              return html`<h4>${m.definition.id} · ${m.definition.semantic_version}</h4>
                <p><strong>窗口内历史观测：</strong>有效 ${validCount} 条，缺失 ${missingCount} 个时间桶（观察窗口 ${displayTime(c.from)} → ${displayTime(c.to)}）。</p>
                <p class="coverage-note">当前模板配置覆盖：${coverageText}（仅表示当前配置具备采集能力，不代表历史窗口已有观测）。</p>
                ${m.series.map((s: any) => html`<p class="coverage-note">维度：${Object.keys(s.dimensions ?? {}).length ? Object.entries(s.dimensions).map(([k, v]) => `${k}=${v}`).join('，') : '整体'}</p>${this.rows(s.buckets)}`)}`;
            })}
            ${!f.metrics.some((m: any) => m.series.some((s: any) => s.buckets.some((b: any) => b.sources?.length))) ? html`<app-empty-state title="窗口内暂无正式观测" description="保留原范围；可返回来源补采集，不推断资源健康或恢复。"></app-empty-state>` : nothing}`}
        </section>`)}
      ` : nothing}
      <div class="entry-actions">
        ${this.oversizedContext ? html`<button class="btn-primary" type="button" @click=${() => this.shrinkOversizedWindow()}>缩短为窗口末尾 31 天继续</button>` : nothing}
        ${!this.denied && !this.oversizedContext ? html`<button class="btn btn-refresh" ?disabled=${this.loading || this.saving} @click=${this.load}>重试读取</button>` : nothing}
        ${!this.investigationId && !this.denied && !this.oversizedContext ? (this.unknown
          ? html`<button class="btn-primary" ?disabled=${this.saving} @click=${() => void this.save(this.pendingStartAnalysis)}>${this.saving ? '正在核对…' : '核对原保存请求'}</button>`
          : html`
            <button class="btn-primary" ?disabled=${this.saving || !this.value} @click=${() => void this.save(true)}>${this.saving && this.savingStartAnalysis ? '正在保存并启动…' : '保存并开始分析'}</button>
            <button class="btn" ?disabled=${this.saving || !this.value} @click=${() => void this.save(false)}>${this.saving && !this.savingStartAnalysis ? '正在保存…' : '仅保存草案（不调模型）'}</button>
          `) : nothing}
        ${returnTo ? html`<a class="btn-ghost" href=${returnTo}>返回来源</a>` : nothing}
      </div>
    </app-card>`;
  }
  private rows(rows: any[]) {
    if (!rows.length) return html`<app-empty-state title="窗口内暂无正式观测" description="保留查询范围与证据缺口。"></app-empty-state>`;
    return html`<div class="entry-table" tabindex="0" aria-label="观测表，可滚动"><table><thead><tr><th>时间</th><th>值</th><th>单位</th><th>质量与来源</th></tr></thead><tbody>${rows.map(r => {
      const sourceText = (r.sources ?? []).map((s: any) => s.id).join('、');
      return html`<tr><td>${r.observed_at ?? r.window?.from ?? r.from ?? r.start}</td><td>${r.value && 'value' in r.value ? r.value.value : '缺失'}</td><td>${r.unit ?? ''}</td><td>${formatQualityText(r.quality ?? r.status)} · ${sourceText || '窗口内无正式样本'}<details><summary>技术详情</summary><pre>${JSON.stringify({ quality: r.quality ?? r.status ?? 'unknown', sources: r.sources ?? [] }, null, 2)}</pre></details></td></tr>`;
    })}</tbody></table></div>`;
  }
}
