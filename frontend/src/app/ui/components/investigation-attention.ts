import { LitElement, html, nothing, css } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { OperationsApiError, OperationsResource, authorizedJson, operationLabels, operationsErrorText } from '../controllers/operations-api.ts';
import { operationsStyles } from '../views/operations-styles.ts';
import './app-card.ts';
import './app-badge.ts';
import {navigateWorkbenchLink, openWorkbenchRecord, restoreWorkbenchPosition} from '../workbench-position.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import { investigationSubject, recordExcerpt } from '../views/record-summary.ts';
export interface WorkspaceDecisionSummary {
  conclusion: string|null; recommendation: string|null; asOf: string|null;
  sourceRef: {type:'investigation_result';id:string;version:number}|null;
  targetRef: {type:'server';id:number}|null; displayName:string|null; impact:string|null; stage:string|null;
}
export interface WorkspaceAttentionItem {
  decisionSummary?: WorkspaceDecisionSummary|null;
  planUpdatedAt?:string|null; expiresAt?:string|null;
  investigationId:string; investigationVersion:number; scopeVersion:string; resultId:string|null; resultVersion:number|null;
  context?:{from?:string;to?:string;entry?:{sourceEventIds?:number[];metric?:{id:string}}}|null;
  reportId?:string|null;reportVersion?:number|null;
  title:string; updatedAt:string; kind:'continue'|'approve'|'execute'|'verify'|'reconcile';
  planId:string|null; planVersion:number|null; planHash:string|null; approvalId:string|null; executionId:string|null;
}
interface Page {items:WorkspaceAttentionItem[];nextCursor:string|null;unavailable:boolean}
const labels={continue:'继续调查',approve:'审批计划',execute:'核对执行',verify:'确认验证',reconcile:'核对回执'};
export function attentionUrl(item:WorkspaceAttentionItem) {
  const source=new URL(location.href);
  const returnTo=source.pathname==='/workbench' && source.searchParams.get('workspaceTab')==='home' ? source.pathname+source.search : '/workbench';
  const q=new URLSearchParams({investigation:item.investigationId,attentionVersion:String(item.investigationVersion),returnTo});
  if(item.resultId)q.set('attentionResult',item.resultId);
  if(item.resultVersion!==null)q.set('attentionResultVersion',String(item.resultVersion));
  if(item.reportId){q.set('attentionReport',item.reportId);q.set('attentionReportVersion',String(item.reportVersion));}
  if(item.executionId)q.set('attentionExecution',item.executionId);
  if(item.kind==='continue'&&item.planId){q.set('attentionSourcePlan',item.planId);q.set('attentionSourcePlanVersion',String(item.planVersion));}
  if(!item.planId||item.kind==='continue')return `/workbench?${q}`;
  q.delete('investigation');q.set('sourceInvestigation',item.investigationId);q.set('plan',item.planId);
  q.set('attentionPlanVersion',String(item.planVersion));q.set('attentionPlanHash',item.planHash!);
  if(item.executionId)q.set('attentionExecution',item.executionId);
  if(item.approvalId)q.set('attentionApproval',item.approvalId);
  return `/workbench?workspaceTab=actions&${q}`;
}
/** A read projection, with its own server page. No client-wide list scan or task state. */
@customElement('investigation-attention')
export class InvestigationAttention extends LitElement {
  @property({type:Boolean}) canViewActions = false;
  static styles=[operationsStyles, css`
    .decision-grid { display:grid; grid-template-columns:minmax(0,1.98fr) minmax(280px,1fr); gap:var(--space-lg); margin-block:var(--space-lg); align-items:start; }
    .decision { --border:color-mix(in srgb,var(--accent) 24%,var(--bg-elevated)); }
    .decision h2 { font-size:var(--text-xl); line-height:1.4; margin:0 0 var(--space-sm); overflow-wrap:anywhere; }
    .decision p { margin:var(--space-sm) 0; }
    .decision .next { border-top:1px solid var(--border); padding-top:var(--space-sm); margin-top:var(--space-md); }
    .decision details { margin-bottom:0; }
    .facts { font-size:var(--text-sm); color:var(--muted); overflow-wrap:anywhere; }
    .queue-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:var(--space-md); align-items:center; padding-block:var(--space-md); border-bottom:1px solid var(--border); }
    .queue-row:first-child { padding-top:0; }
    .queue-row:last-child { border-bottom:0; padding-bottom:0; }
    .queue-row h3 { font-size:15px; color:var(--text-strong); line-height:1.4; }
    .queue-row .meta { margin-top:var(--space-xs); }
    .attention-summary { display:inline-flex; align-items:center; gap:var(--space-xs); flex-wrap:wrap; }
    .relations { display:grid; gap:var(--space-lg); }
    .relations p { margin:var(--space-xs) 0; }
    .scope { font-size:12px; color:var(--muted); }
    @media(max-width:950px) { .decision-grid { grid-template-columns:minmax(0,1fr); } }
  `];
  private page=new OperationsResource<Page>(this,undefined,authorizedJson);
  @state() private accumulatedItems: WorkspaceAttentionItem[] = [];
  @state() private nextCursor: string | null = null;
  @state() private hasLoadedMore = false;
  @state() private partialUnavailable = false;
  @state() private loadingMore = false;
  @state() private loadMoreError = '';
  @state() private startedFromCursor = false;
  private loadGeneration = 0;

  protected firstUpdated(){
    const initialCursor = new URL(location.href).searchParams.get('attentionCursor') ?? undefined;
    void this.load(initialCursor, false);
  }

  private async load(cursor?:string, updateUrl=true){
    const generation = ++this.loadGeneration;
    this.loadingMore = false;
    this.loadMoreError = '';
    this.startedFromCursor = Boolean(cursor);
    if(updateUrl && location.pathname==='/workbench') {
      const url=new URL(location.href);
      if(cursor) {url.searchParams.set('workspaceTab','home');url.searchParams.set('attentionCursor',cursor);}
      else url.searchParams.delete('attentionCursor');
      history.replaceState(history.state,'',url);
    }
    this.accumulatedItems = [];
    this.nextCursor = null;
    this.hasLoadedMore = false;
    this.partialUnavailable = false;
    await this.page.load(`/api/operations/workspace-attention?limit=20${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`);
    if (generation !== this.loadGeneration) return;
    if (this.page.data && !this.page.error && !this.page.accessInvalidated) {
      this.accumulatedItems = Array.isArray(this.page.data.items) ? [...this.page.data.items] : [];
      this.nextCursor = this.page.data.nextCursor ?? null;
      this.partialUnavailable = Boolean(this.page.data.unavailable);
    }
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
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      if (error instanceof OperationsApiError && (error.status === 401 || error.status === 403)) {
        this.accumulatedItems = [];
        this.nextCursor = null;
        this.hasLoadedMore = false;
        this.partialUnavailable = false;
        this.loadMoreError = '';
        this.page.invalidate(operationsErrorText(error));
        return;
      }
      this.loadMoreError = error instanceof Error && error.message ? error.message : '加载更多待处理事项失败，请重试';
    } finally {
      if (generation === this.loadGeneration) this.loadingMore = false;
    }
  }
  protected updated() { if(this.page.data && !this.page.loading) restoreWorkbenchPosition(this.shadowRoot!); }
  private facts(item: WorkspaceAttentionItem) {
    return html`<div class="facts">来源调查：${item.title} · V${item.investigationVersion}<br>
      调查更新 <time datetime=${item.updatedAt}>${displayTime(item.updatedAt)}</time>
      ${item.planId ? html`<br>计划 V${item.planVersion} · 计划更新时间：${item.planUpdatedAt ? displayTime(item.planUpdatedAt) : '未提供'}` : nothing}
      ${item.resultVersion !== null ? html` · 结果 V${item.resultVersion}` : nothing}
      ${item.decisionSummary?.sourceRef ? html`<br>摘要来源：结果 V${item.decisionSummary.sourceRef.version} · 结果记录时间 ${item.decisionSummary.asOf ? displayTime(item.decisionSummary.asOf) : '未提供'}` : nothing}
      ${item.reportVersion ? html` · 验证报告 V${item.reportVersion}` : nothing}</div>`;
  }
  render() {
    const p=this.page;
    const hasLoaded = Boolean(p.data) && !p.loading && !p.error && !p.accessInvalidated;
    const items = hasLoaded ? (this.accumulatedItems.length ? this.accumulatedItems : (p.data?.items ?? [])) : [];
    const unavailable = hasLoaded && (this.partialUnavailable || Boolean(p.data?.unavailable));
    const nextCursor = hasLoaded ? (this.hasLoadedMore ? this.nextCursor : (this.nextCursor ?? p.data?.nextCursor ?? null)) : null;
    const statusSummary = p.loading
      ? '正在加载待处理事项…'
      : p.error
        ? '待处理事项读取失败'
        : !hasLoaded
          ? '等待读取待处理事项'
          : items.length > 0
            ? (nextCursor
              ? `已加载 ${items.length} 项待处理（还有更多）`
              : this.startedFromCursor
                ? `当前范围已加载 ${items.length} 项待处理`
                : `共 ${items.length} 项待处理`)
            : unavailable
              ? '部分待处理事项暂不可核验'
              : '暂无待处理事项';
    return html`<div class="toolbar" style="justify-content:space-between;margin-bottom:var(--space-sm);">
        <span class="attention-summary">
          ${hasLoaded
            ? unavailable && items.length === 0
              ? html`<app-badge variant="warn">待核验</app-badge>`
              : html`<app-badge variant=${items.length > 0 ? 'info' : 'muted'}>${items.length}${nextCursor ? '+' : ''}</app-badge>`
            : nothing}
          <span class="facts">${statusSummary}</span>
        </span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <a class="btn-ghost btn-sm" href="/workbench?workspaceTab=investigations" @click=${(e: MouseEvent) => navigateWorkbenchLink(e, '/workbench?workspaceTab=investigations')}>全部调查</a>
          ${this.canViewActions ? html`<a class="btn-ghost btn-sm" href="/workbench?workspaceTab=actions" @click=${(e: MouseEvent) => navigateWorkbenchLink(e, '/workbench?workspaceTab=actions')}>历史行动</a>` : nothing}
          <button class="btn btn-refresh" ?disabled=${p.loading||this.loadingMore||p.accessInvalidated} @click=${()=>this.load()}>刷新</button>
        </div>
      </div>
      ${p.loading ? html`<p role="status">正在加载待处理事项…</p>` : nothing}
      ${p.error ? html`<p role="alert">待处理事项读取失败：${p.error}</p>` : nothing}
      ${unavailable ? html`<p class="notice warn" role="status">部分行动状态暂不可核验，请进入对应调查查看。</p>` : nothing}
      ${hasLoaded ? (items.length ? html`
        <div>
          ${items.map(item => html`<article class="queue-row">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <app-badge variant=${item.kind === 'approve' ? 'warn' : 'info'}>${labels[item.kind]}</app-badge>
                <h3 style="margin:0;">${recordExcerpt(investigationSubject(item.title, item.context?.entry), 80)}</h3>
                ${item.decisionSummary?.displayName ? html`<span class="facts">${item.decisionSummary.displayName}</span>` : nothing}
              </div>
              <p style="margin:4px 0 0;color:var(--text);">${recordExcerpt(item.decisionSummary?.conclusion?.trim() || item.decisionSummary?.recommendation?.trim() || '请打开记录查看详情与下一步操作。', 120)}</p>
              <div class="meta facts">更新于 ${displayTime(item.updatedAt)}${item.expiresAt ? ` · 有效期至 ${displayTime(item.expiresAt)}` : ''}</div>
            </div>
            <a class="btn btn-sm" data-workbench-key=${item.investigationId} @click=${(e:MouseEvent)=>openWorkbenchRecord(e,attentionUrl(item),item.investigationId)} href=${attentionUrl(item)}>${labels[item.kind]}</a>
          </article>`)}
          ${this.loadMoreError ? html`<p role="alert" style="margin-top:var(--space-sm);">加载更多失败：${this.loadMoreError}</p>` : nothing}
          ${nextCursor ? html`<div style="margin-top:var(--space-sm);"><button class="btn btn-sm" ?disabled=${this.loadingMore} @click=${()=>void this.loadMore()}>${this.loadingMore ? '加载中…' : '加载更多'}</button></div>` : nothing}
        </div>`
        : unavailable ? nothing : html`<p class="muted" style="margin:0;">当前没有需要跟进的调查或待审批计划。</p>`) : nothing}`;
  }
}
