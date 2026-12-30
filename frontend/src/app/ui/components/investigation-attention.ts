import { LitElement, html, nothing, css } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { OperationsApiError, OperationsResource, authorizedJson, operationsErrorText } from '../controllers/operations-api.ts';
import { operationsStyles } from '../views/operations-styles.ts';
import './app-card.ts';
import './app-badge.ts';
import { navigateWorkbenchLink, openWorkbenchRecord, restoreWorkbenchPosition } from '../workbench-position.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import { investigationSubject, recordExcerpt } from '../views/record-summary.ts';
import { cleanListSummary, deriveClosureStage, formatRelativeTime } from '../views/workbench-telemetry.ts';

export interface WorkspaceDecisionSummary {
  conclusion: string | null; recommendation: string | null; asOf: string | null;
  sourceRef: { type: 'investigation_result'; id: string; version: number } | null;
  targetRef: { type: 'server'; id: number } | null; displayName: string | null; impact: string | null; stage: string | null;
}
export interface WorkspaceAttentionResource {
  type: 'instance' | 'server' | 'network_device';
  id: number;
  name: string | null;
  kindLabel: string;
}
export interface WorkspaceAttentionItem {
  decisionSummary?: WorkspaceDecisionSummary | null;
  planUpdatedAt?: string | null; expiresAt?: string | null;
  investigationId: string; investigationVersion: number; scopeVersion: string; resultId: string | null; resultVersion: number | null;
  context?: { from?: string; to?: string; entry?: { sourceEventIds?: number[]; metric?: { id: string } } } | null;
  reportId?: string | null; reportVersion?: string | null;
  title: string; updatedAt: string; kind: 'continue' | 'approve' | 'execute' | 'verify' | 'reconcile';
  lifecycle?: 'open' | 'waiting' | 'closed' | 'archived';
  problemStatus?: 'unconfirmed' | 'in_progress' | 'resolved' | 'not_applicable';
  derivedRunState?: string | null;
  evidenceCount?: number;
  gapCount?: number;
  primaryResource?: WorkspaceAttentionResource | null;
  planId: string | null; planVersion: number | null; planHash: string | null; approvalId: string | null; executionId: string | null;
}
export interface AttentionSummaryEventDetail {
  loaded: boolean;
  loading: boolean;
  unavailable: boolean;
  total: number;
  verifyCount: number;
  partialCount: number;
  hasMore: boolean;
}
interface Page { items: WorkspaceAttentionItem[]; nextCursor: string | null; unavailable: boolean }
export type AttentionStatusFilter = 'all' | 'verify' | 'partial';

export function attentionUrl(item: WorkspaceAttentionItem) {
  const source = new URL(location.href);
  const returnTo = source.pathname === '/workbench' && source.searchParams.get('workspaceTab') === 'home' ? source.pathname + source.search : '/workbench';
  const q = new URLSearchParams({ investigation: item.investigationId, attentionVersion: String(item.investigationVersion), returnTo });
  if (item.resultId) q.set('attentionResult', item.resultId);
  if (item.resultVersion !== null) q.set('attentionResultVersion', String(item.resultVersion));
  if (item.reportId) { q.set('attentionReport', item.reportId); q.set('attentionReportVersion', String(item.reportVersion)); }
  if (item.executionId) q.set('attentionExecution', item.executionId);
  return `/workbench?${q}`;
}

/** A read projection, with its own server page. No client-wide list scan or task state. */
@customElement('investigation-attention')
export class InvestigationAttention extends LitElement {
  @property({ type: String }) statusFilter: AttentionStatusFilter = 'all';

  static styles = [operationsStyles, css`
    :host { display: block; min-width: 0; }
    .attention-card::part(footer) { display: none; }
    .attention-card::part(body) { padding: 0; }
    .attention-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); width: 100%; flex-wrap: wrap; min-height: 32px; }
    .attention-title { display: inline-flex; align-items: center; gap: var(--space-sm); font-size: var(--text-md); font-weight: 700; color: var(--text-strong); min-width: 0; flex-wrap: wrap; }
    .attention-title-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex-shrink: 0; }
    .attention-header-actions { display: inline-flex; align-items: center; gap: var(--space-xs); flex-wrap: wrap; }
    .filter-clear-chip {
      display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px;
      border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--border));
      background: var(--info-subtle); color: var(--accent-text); font-size: 11.5px; font-weight: 600; cursor: pointer;
    }
    .filter-clear-chip:hover { background: color-mix(in srgb, var(--accent) 14%, transparent); }
    .attention-notices { padding: var(--space-sm) var(--space-lg) 0; display: grid; gap: var(--space-xs); }
    .attention-list { display: grid; gap: 0; }
    .queue-row {
      position: relative; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-md);
      align-items: center; padding: 14px var(--space-lg) 14px 18px; border-bottom: 1px solid var(--border);
      transition: background-color 140ms ease;
    }
    .queue-row:hover { background: var(--panel-strong); }
    .queue-row:last-child { border-bottom: 0; }
    .queue-row-edge {
      position: absolute; left: 0; top: 14px; bottom: 14px; width: 2px; border-radius: 0 2px 2px 0;
      opacity: 0.34; transition: opacity 140ms ease;
    }
    .queue-row:hover .queue-row-edge { opacity: 0.75; }
    .queue-row-edge--ok { background: var(--accent); }
    .queue-row-edge--teal { background: var(--accent-2); }
    .queue-row-edge--warn { background: var(--warn); }
    .queue-row-edge--danger { background: var(--danger); }
    .queue-row-edge--muted { background: var(--border-strong); }
    .queue-main { min-width: 0; display: grid; gap: 6px; }
    .queue-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
    .queue-head h3 { margin: 0; font-size: 14px; font-weight: 700; color: var(--text-strong); line-height: 1.4; min-width: 0; }
    .queue-title-link { color: inherit; text-decoration: none; overflow-wrap: anywhere; }
    .queue-title-link:hover { color: var(--accent-text); text-decoration: underline; }
    .queue-kind-chip {
      font-family: var(--mono); font-size: 11px; font-weight: 500; padding: 1px 6px; border-radius: 4px;
      background: var(--bg-muted); color: var(--muted-strong); border: 1px solid var(--border);
    }
    .queue-summary {
      margin: 0; font-size: 13px; line-height: 1.55; color: var(--text); overflow-wrap: anywhere;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .queue-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .queue-meta-mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
    .queue-meta-sep { color: var(--border-strong); }
    .queue-meta-gap { font-family: var(--mono); font-variant-numeric: tabular-nums; color: var(--warn); font-weight: 500; }
    .mini-steps { display: inline-flex; align-items: center; gap: 3px; vertical-align: middle; }
    .mini-step-bar { width: 12px; height: 5px; border-radius: 999px; background: var(--border); }
    .mini-step-bar.done { background: var(--accent-2); }
    .mini-step-bar.current { background: var(--accent); }
    .mini-step-bar.warn { background: var(--warn); }
    .mini-step-bar.danger { background: var(--danger); }
    .queue-stage { display: inline-flex; align-items: center; gap: 6px; color: var(--text); font-weight: 500; }
    .queue-cta {
      white-space: nowrap; text-decoration: none;
    }
    .queue-cta--tech {
      background: color-mix(in srgb, var(--accent) 5%, transparent); color: var(--accent-text);
      border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
    }
    .queue-cta--tech:hover { background: var(--accent); color: #fff; border-color: var(--accent); }
    .attention-empty { padding: 28px var(--space-lg); text-align: center; color: var(--muted); font-size: var(--text-sm); margin: 0; }
    .attention-footer {
      display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); flex-wrap: wrap;
      padding: 10px var(--space-lg); border-top: 1px solid var(--border); background: var(--panel-strong);
      font-size: 12px; color: var(--muted);
    }
    .attention-footer a { color: var(--accent-text); text-decoration: none; font-weight: 600; }
    .attention-footer a:hover { text-decoration: underline; }
    .attention-load-more { padding: 10px var(--space-lg); border-top: 1px solid var(--border); display: flex; align-items: center; gap: var(--space-sm); }
    @media(max-width:720px) { .queue-row { grid-template-columns: minmax(0, 1fr); } }
  `];

  private page = new OperationsResource<Page>(this, undefined, authorizedJson);
  @state() private accumulatedItems: WorkspaceAttentionItem[] = [];
  @state() private nextCursor: string | null = null;
  @state() private hasLoadedMore = false;
  @state() private partialUnavailable = false;
  @state() private loadingMore = false;
  @state() private loadMoreError = '';
  @state() private startedFromCursor = false;
  private loadGeneration = 0;

  protected firstUpdated() {
    const initialCursor = new URL(location.href).searchParams.get('attentionCursor') ?? undefined;
    void this.load(initialCursor, false);
  }

  private classifyItem(item: WorkspaceAttentionItem) {
    return deriveClosureStage({
      lifecycle: item.lifecycle ?? 'waiting',
      derivedRunState: item.derivedRunState,
      problemStatus: item.problemStatus,
      hasResult: Boolean(item.resultId || item.decisionSummary?.conclusion),
      kind: item.kind,
    });
  }

  private emitSummary() {
    const p = this.page;
    const hasLoaded = Boolean(p.data) && !p.loading && !p.error && !p.accessInvalidated;
    const items = hasLoaded ? (this.accumulatedItems.length ? this.accumulatedItems : (p.data?.items ?? [])) : [];
    const unavailable = hasLoaded && (this.partialUnavailable || Boolean(p.data?.unavailable));
    const nextCursor = hasLoaded ? (this.hasLoadedMore ? this.nextCursor : (this.nextCursor ?? p.data?.nextCursor ?? null)) : null;
    let verifyCount = 0, partialCount = 0;
    for (const item of items) {
      const stage = this.classifyItem(item);
      if (stage.bucket === 'partial') partialCount++;
      else verifyCount++;
    }
    const detail: AttentionSummaryEventDetail = {
      loaded: hasLoaded, loading: p.loading, unavailable,
      total: items.length, verifyCount, partialCount, hasMore: Boolean(nextCursor),
    };
    this.dispatchEvent(new CustomEvent<AttentionSummaryEventDetail>('attention-summary', { bubbles: true, composed: true, detail }));
  }

  private async load(cursor?: string, updateUrl = true) {
    const generation = ++this.loadGeneration;
    this.loadingMore = false;
    this.loadMoreError = '';
    this.startedFromCursor = Boolean(cursor);
    if (updateUrl && location.pathname === '/workbench') {
      const url = new URL(location.href);
      if (cursor) { url.searchParams.set('workspaceTab', 'home'); url.searchParams.set('attentionCursor', cursor); }
      else url.searchParams.delete('attentionCursor');
      history.replaceState(history.state, '', url);
    }
    this.accumulatedItems = [];
    this.nextCursor = null;
    this.hasLoadedMore = false;
    this.partialUnavailable = false;
    this.emitSummary();
    await this.page.load(`/api/operations/workspace-attention?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (generation !== this.loadGeneration) return;
    if (this.page.data && !this.page.error && !this.page.accessInvalidated) {
      this.accumulatedItems = Array.isArray(this.page.data.items) ? [...this.page.data.items] : [];
      this.nextCursor = this.page.data.nextCursor ?? null;
      this.partialUnavailable = Boolean(this.page.data.unavailable);
    }
    this.emitSummary();
  }

  private async loadMore() {
    const cursor = this.nextCursor;
    if (!cursor || this.loadingMore || this.page.loading || this.page.accessInvalidated) return;
    const generation = this.loadGeneration;
    this.loadingMore = true;
    this.loadMoreError = '';
    try {
      const nextPage = await authorizedJson<Page>(`/api/operations/workspace-attention?limit=20&cursor=${encodeURIComponent(cursor)}`);
      if (generation !== this.loadGeneration || this.page.accessInvalidated) return;
      const seen = new Set(this.accumulatedItems.map(item => item.investigationId));
      const appended = nextPage.items.filter(item => !seen.has(item.investigationId));
      this.accumulatedItems = [...this.accumulatedItems, ...appended];
      this.nextCursor = nextPage.nextCursor ?? null;
      this.hasLoadedMore = true;
      this.partialUnavailable = this.partialUnavailable || Boolean(nextPage.unavailable);
      this.emitSummary();
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      if (error instanceof OperationsApiError && (error.status === 401 || error.status === 403)) {
        this.accumulatedItems = [];
        this.nextCursor = null;
        this.hasLoadedMore = false;
        this.partialUnavailable = false;
        this.loadMoreError = '';
        this.page.invalidate(operationsErrorText(error));
        this.emitSummary();
        return;
      }
      this.loadMoreError = error instanceof Error && error.message ? error.message : '加载更多待处理事项失败，请重试';
    } finally {
      if (generation === this.loadGeneration) this.loadingMore = false;
    }
  }

  protected updated() {
    if (this.page.data && !this.page.loading) restoreWorkbenchPosition(this.shadowRoot!);
  }

  private renderMiniSteps(step: 1 | 2 | 3 | 4, tone: string) {
    return html`<span class="mini-steps" aria-hidden="true">${([1, 2, 3, 4] as const).map(idx => {
      const cls = idx < step ? 'done' : idx === step ? (tone === 'warn' ? 'warn' : tone === 'danger' ? 'danger' : 'current') : '';
      return html`<span class="mini-step-bar ${cls}"></span>`;
    })}</span>`;
  }

  render() {
    const p = this.page;
    const hasLoaded = Boolean(p.data) && !p.loading && !p.error && !p.accessInvalidated;
    const items = hasLoaded ? (this.accumulatedItems.length ? this.accumulatedItems : (p.data?.items ?? [])) : [];
    const unavailable = hasLoaded && (this.partialUnavailable || Boolean(p.data?.unavailable));
    const nextCursor = hasLoaded ? (this.hasLoadedMore ? this.nextCursor : (this.nextCursor ?? p.data?.nextCursor ?? null)) : null;

    const filtered = this.statusFilter === 'all'
      ? items
      : items.filter(item => {
          const st = this.classifyItem(item);
          return this.statusFilter === 'partial' ? st.bucket === 'partial' : st.bucket !== 'partial';
        });

    const countBadge = !hasLoaded ? nothing
      : unavailable && items.length === 0 ? html`<app-badge variant="warn">待核验</app-badge>`
      : this.statusFilter !== 'all' ? html`<app-badge variant="info">${filtered.length}/${items.length}${nextCursor ? '+' : ''}</app-badge>`
      : html`<app-badge variant=${items.length > 0 ? 'info' : 'muted'}>${items.length}${nextCursor ? '+' : ''}</app-badge>`;

    return html`<app-card class="attention-card">
      <div slot="header" class="attention-header">
        <div class="attention-title">
          <span class="attention-title-dot" aria-hidden="true"></span>
          <span>待跟进调查</span>
          ${countBadge}
          ${this.statusFilter !== 'all' ? html`<button type="button" class="filter-clear-chip"
            @click=${() => this.dispatchEvent(new CustomEvent('attention-clear-filter', { bubbles: true, composed: true }))}>
            ${this.statusFilter === 'partial' ? '仅看部分完成 ×' : '仅看待核实 ×'}
          </button>` : nothing}
        </div>
        <div class="attention-header-actions">
          <button type="button" class="btn btn-refresh" ?disabled=${p.loading || this.loadingMore || p.accessInvalidated} @click=${() => void this.load()}>刷新</button>
        </div>
      </div>

      ${(p.loading || p.error || unavailable) ? html`<div class="attention-notices">
        ${p.loading ? html`<p role="status" class="muted" style="margin:0;">正在加载待跟进调查…</p>` : nothing}
        ${p.error ? html`<p role="alert" style="margin:0;color:var(--danger);">待跟进调查读取失败：${p.error}</p>` : nothing}
        ${unavailable ? html`<p class="notice warn" role="status" style="margin:0;">部分行动状态暂不可核验，请进入对应调查查看。</p>` : nothing}
      </div>` : nothing}

      ${hasLoaded ? (filtered.length ? html`
        <div class="attention-list">
          ${filtered.map(item => {
            const stage = this.classifyItem(item);
            const href = attentionUrl(item);
            const subject = recordExcerpt(investigationSubject(item.title, item.context?.entry), 80);
            const summaryText = cleanListSummary(item.decisionSummary?.conclusion || item.decisionSummary?.recommendation || '', 120) || '请打开记录查看详情与下一步操作。';
            const badgeVariant = stage.tone === 'danger' ? 'danger' : stage.tone === 'warn' ? 'warn' : stage.tone === 'ok' ? 'info' : 'muted';
            const resourceName = item.primaryResource?.name || item.decisionSummary?.displayName || '';
            const kindLabel = item.primaryResource?.kindLabel || '';
            const isTechCta = stage.bucket === 'partial' || item.kind === 'approve';
            return html`<article class="queue-row">
              <span class="queue-row-edge queue-row-edge--${stage.tone}" aria-hidden="true"></span>
              <div class="queue-main">
                <div class="queue-head">
                  <app-badge variant=${badgeVariant}>${stage.statusLabel}</app-badge>
                  <h3><a class="queue-title-link" href=${href} @click=${(e: MouseEvent) => openWorkbenchRecord(e, href, item.investigationId)}>${subject}</a></h3>
                  ${kindLabel ? html`<span class="queue-kind-chip">${kindLabel}</span>` : nothing}
                </div>
                <p class="queue-summary">${summaryText}</p>
                <div class="queue-meta">
                  <span class="queue-stage">${this.renderMiniSteps(stage.step, stage.tone)}<span>${stage.stageText}</span></span>
                  ${resourceName ? html`<span class="queue-meta-sep">·</span><span class="queue-meta-mono">${resourceName}</span>` : nothing}
                  ${typeof item.evidenceCount === 'number' ? html`<span class="queue-meta-sep">·</span><span class="queue-meta-mono">${item.evidenceCount} 项证据</span>` : nothing}
                  ${typeof item.gapCount === 'number' && item.gapCount > 0 ? html`<span class="queue-meta-sep">·</span><span class="queue-meta-gap">${item.gapCount} 项待核实</span>` : nothing}
                  <span class="queue-meta-sep">·</span>
                  <time class="queue-meta-mono" datetime=${item.updatedAt} title=${`精确更新时间：${displayTime(item.updatedAt)}`}>${formatRelativeTime(item.updatedAt)}</time>
                  ${item.expiresAt ? html`<span class="queue-meta-sep">·</span><span>有效期至 ${displayTime(item.expiresAt)}</span>` : nothing}
                </div>
              </div>
              <a class="btn btn-sm queue-cta ${isTechCta ? 'queue-cta--tech' : ''}" data-workbench-key=${item.investigationId}
                @click=${(e: MouseEvent) => openWorkbenchRecord(e, href, item.investigationId)} href=${href}>${stage.ctaLabel}</a>
            </article>`;
          })}
        </div>
        ${(nextCursor || this.loadMoreError) ? html`<div class="attention-load-more">
          ${nextCursor ? html`<button type="button" class="btn btn-sm" ?disabled=${this.loadingMore} @click=${() => void this.loadMore()}>${this.loadingMore ? '加载中…' : '加载更多'}</button>` : nothing}
          ${this.loadMoreError ? html`<span role="alert" style="color:var(--danger);font-size:12px;">加载更多失败：${this.loadMoreError}</span>` : nothing}
        </div>` : nothing}
      ` : unavailable ? nothing : html`<p class="attention-empty">${this.statusFilter !== 'all' ? '当前筛选状态下暂无待跟进调查。' : '当前没有需要跟进的调查或待审批计划。'}</p>`) : nothing}

      <div class="attention-footer">
        <span class="queue-meta-mono">${this.startedFromCursor ? '当前分页范围' : '按最近更新倒序'} · 仅展示未闭环记录</span>
        <a href="/workbench?workspaceTab=investigations" @click=${(e: MouseEvent) => navigateWorkbenchLink(e, '/workbench?workspaceTab=investigations')}>查看全部调查 →</a>
      </div>
    </app-card>`;
  }
}
