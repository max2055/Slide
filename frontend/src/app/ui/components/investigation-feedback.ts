import { LitElement, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { InvestigationFeedbackRequest, InvestigationFeedbackRecord, InvestigationEvidence } from '../../../api/generated/public-api.ts';
import { investigationApi, InvestigationApiError, investigationErrorText } from '../controllers/investigation-api.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import { generateUUID } from '../uuid.ts';
import './app-card.ts';
import './app-badge.ts';
import './app-form-field.ts';
import './app-empty-state.ts';

function localDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(+date) ? new Date(+date - date.getTimezoneOffset()*60000).toISOString().slice(0,23) : '';
}

const kindLabels = { rating: '结果反馈', handling: '外部处理记录', root_cause: '人工根因确认', recovery: '业务恢复验证', close: '关闭调查' };
const problemLabels = { unconfirmed: '未确认', in_progress: '处理中', resolved: '已验证恢复', not_applicable: '不适用' };

/** Human feedback bound to the latest result and live investigation revision. */
@customElement('investigation-feedback')
export class InvestigationFeedback extends LitElement {
  @property({attribute:false}) actionReport: {id:string;version:number;contentHash:string;state:string;validUntil:string;observedFrom:string|null;observedUntil:string|null;evidence:Array<{id:string}>} | null = null;
  @state() private useActionReport = false;
  @property({attribute:false}) evidence: InvestigationEvidence[] = [];
  @property() investigationId = '';
  @property() resultId = '';
  @property({ type: Number }) resultVersion = 0;
  @property({ type: Number }) investigationVersion = 0;
  @property({ type: Boolean }) activeRequest = false;
  @property({ type: Boolean }) readonly = false;
  @state() private kind: InvestigationFeedbackRequest['kind'] = 'rating';
  @state() private rating = 'helpful';
  @state() private problemStatus = 'not_applicable';
  @state() private note = '';
  @state() private method = '';
  @state() private from = '';
  @state() private to = '';
  @state() private performedAt = '';
  @state() private ids = '';
  @state() private items: InvestigationFeedbackRecord[] = [];
  @state() private nextBefore: number | null = null;
  @state() private busy = false;
  @state() private loading = false;
  @state() private error = '';
  @state() private accessWithdrawn = false;
  private epoch = 0;
  private historyEpoch = 0;
  private pending: { body: InvestigationFeedbackRequest; key: string } | null = null;
  createRenderRoot() { return this; }
  private erase() {
    this.useActionReport=false; this.epoch++; this.historyEpoch++; this.pending = null; this.items = []; this.nextBefore = null;
    this.note = ''; this.method = ''; this.from = ''; this.to = ''; this.performedAt = ''; this.ids = '';
    this.error = ''; this.busy = false; this.loading = false; this.kind = 'rating'; this.rating = 'helpful'; this.problemStatus = 'not_applicable';
  }
  private authorityChanged = () => { this.erase(); this.accessWithdrawn = true; };
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-session-expired', this.authorityChanged);
    window.addEventListener('slide-permissions-loaded', this.authorityChanged);
  }
  disconnectedCallback() {
    window.removeEventListener('slide-session-expired', this.authorityChanged);
    window.removeEventListener('slide-permissions-loaded', this.authorityChanged);
    this.erase(); super.disconnectedCallback();
  }
  protected willUpdate(changed: Map<string, unknown>) {
    if(changed.has('actionReport') && changed.get('actionReport') && (changed.get('actionReport') as typeof this.actionReport)?.contentHash!==this.actionReport?.contentHash){this.useActionReport=false;}
    if (changed.has('investigationId')) { this.erase(); this.accessWithdrawn = false; if (this.investigationId) void this.load(); }
    else if (changed.has('resultId') || changed.has('resultVersion')) {
      if (changed.get('resultId') !== undefined || changed.get('resultVersion') !== undefined) {
        this.erase(); if (!this.accessWithdrawn && this.investigationId) void this.load();
      }
    }
  }
  private failure(error: unknown) {
    if (error instanceof InvestigationApiError && (error.status === 401 || error.status === 404
      || error.status === 403 && error.code !== 'INVESTIGATION_OPERATION_FORBIDDEN')) this.authorityChanged();
    this.error = investigationErrorText(error);
  }
  private async load(more = false) {
    if (this.accessWithdrawn || this.loading) return;
    const epoch = this.epoch, historyEpoch = ++this.historyEpoch; this.loading = true;
    try {
      const page = await investigationApi<{ items: InvestigationFeedbackRecord[]; nextBefore: number | null }>(
        `/${encodeURIComponent(this.investigationId)}/feedback${more && this.nextBefore ? `?before=${this.nextBefore}` : ''}`);
      if (epoch !== this.epoch || historyEpoch !== this.historyEpoch) return;
      this.items = more ? [...this.items, ...page.items] : page.items; this.nextBefore = page.nextBefore;
    } catch (error) { if (epoch === this.epoch && historyEpoch === this.historyEpoch) this.failure(error); }
    finally { if (epoch === this.epoch && historyEpoch === this.historyEpoch) this.loading = false; }
  }
  private async submit() {
    if (this.accessWithdrawn || this.readonly || this.busy || !this.resultId || !this.resultVersion || !this.investigationVersion
      || this.activeRequest && this.kind === 'close') return;
    this.error = '';
    if (!this.pending) {
      const base = { resultId: this.resultId, resultVersion: this.resultVersion, expectedVersion: this.investigationVersion, note: this.note.trim() || `人工提交：${kindLabels[this.kind]}${this.kind === 'rating' ? `（${this.rating}）` : '；依据所选记录，仍保留原始证据与缺口'}` };
      const evidenceIds = [...new Set(this.ids.split(',').map(id => id.trim()).filter(Boolean))];
      let body: InvestigationFeedbackRequest;
      try {
        const requiresVerification = this.kind === 'root_cause' || this.kind === 'recovery' || this.kind === 'close' && this.problemStatus === 'resolved';
        if (requiresVerification && (!this.method.trim() || (!this.useActionReport && !evidenceIds.length) || !this.from || !this.to || Date.parse(this.from) >= Date.parse(this.to))) throw new Error();
        const report=this.useActionReport?this.actionReport:null;
        if(report && (report.state!=='passed'||Date.parse(report.validUntil)<=Date.now()))throw new Error();
        const verification = requiresVerification ? { ...(report?{actionReport:{id:report.id,version:report.version,hash:report.contentHash}}:{}), method: this.method.trim(), evidenceIds, from: new Date(this.from).toISOString(), to: new Date(this.to).toISOString() } : undefined;
        if (this.kind === 'rating') body = { ...base, kind: 'rating', rating: this.rating as 'helpful' | 'unhelpful' | 'incorrect' };
        else if (this.kind === 'handling') body = { ...base, kind: 'handling', performedAt: new Date(this.performedAt).toISOString(), evidenceIds };
        else if (this.kind === 'close') body = { ...base, kind: 'close', lifecycle: 'closed', problemStatus: this.problemStatus as 'not_applicable' | 'resolved' | 'unconfirmed' | 'in_progress', ...(verification ? { verification } : {}) };
        else body = { ...base, kind: this.kind, verification: verification! };
      } catch { this.error = '请填写有效时间窗口、验证方法与证据 ID。'; return; }
      this.pending = { body, key: generateUUID() };
    }
    const epoch = this.epoch, pending = this.pending;
    this.busy = true;
    try {
      const record = await investigationApi<InvestigationFeedbackRecord>(`/${encodeURIComponent(this.investigationId)}/feedback`, {
        method: 'POST', headers: { 'Idempotency-Key': pending.key }, body: JSON.stringify(pending.body) });
      if (epoch !== this.epoch) return;
      this.investigationVersion = record.version;
      this.historyEpoch++; this.loading = false;
      this.pending = null; this.note = ''; this.method = ''; this.ids = ''; this.from = ''; this.to = ''; this.performedAt = '';
      this.items = [record, ...this.items.filter(item => item.id !== record.id)];
      this.dispatchEvent(new CustomEvent('investigation-feedback-saved', { bubbles: true, composed: true, detail: record }));
    } catch (error) {
      if (epoch !== this.epoch) return;
      // Unknown acceptance retains the exact command/key. An explicit rejection
      // lets the user correct a draft without pretending it was accepted.
      if (error instanceof InvestigationApiError && error.status < 500) this.pending = null;
      this.failure(error);
    } finally { if (epoch === this.epoch) this.busy = false; }
  }
  render() {
    if (this.accessWithdrawn) return html`<p role="status">反馈内容已清空，请重新核验访问权限。</p>`;
    const verified = this.kind === 'root_cause' || this.kind === 'recovery' || this.kind === 'close' && this.problemStatus === 'resolved';
    const disabled = this.busy || !!this.pending;
    const field = (label: string, value: string, setter: (value: string) => void, type = 'text') => html`<app-form-field label=${label}><input aria-label=${label} type=${type} step="0.001" .value=${type === 'datetime-local' && value ? localDate(value) : value}
      ?disabled=${disabled} @input=${(e: Event) => setter((e.target as HTMLInputElement).value)}></app-form-field>`;
    return html`<style>${sharedBtnStyles.cssText}
      investigation-feedback { display:block; min-width:0; }
      investigation-feedback input, investigation-feedback textarea, investigation-feedback select { box-sizing:border-box; width:100%; min-width:0; background:var(--input-bg); color:var(--text); border:1px solid var(--border-strong); border-radius:var(--radius-sm); padding:8px 10px; font:inherit; font-size:var(--text-base); }
      investigation-feedback input[type=checkbox] { width:auto; margin:3px 0 0; accent-color:var(--accent); }
      investigation-feedback .fb-intro { margin:0 0 12px; font-size:12.5px; color:var(--muted); line-height:1.55; }
      investigation-feedback form { display:grid; gap:12px; }
      investigation-feedback .fb-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
      investigation-feedback .fb-check { display:inline-flex; align-items:flex-start; gap:8px; font-size:12.5px; color:var(--text); cursor:pointer; }
      investigation-feedback .fb-actions { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding-top:2px; }
      investigation-feedback .fb-section-head { margin:18px 0 10px; padding-top:14px; border-top:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; font-size:13px; font-weight:600; color:var(--text-strong); }
      investigation-feedback .feedback-history { display:grid; gap:10px; padding:0; margin:0; list-style:none; }
      investigation-feedback .feedback-history li { border:1px solid var(--border); border-radius:8px; background:#fafbfd; padding:10px 12px; display:grid; gap:6px; overflow-wrap:anywhere; }
      investigation-feedback .fb-item-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
      investigation-feedback .fb-item-tags { display:inline-flex; align-items:center; gap:6px; flex-wrap:wrap; }
      investigation-feedback .fb-item-meta { font-size:11.5px; color:var(--muted); }
      investigation-feedback .fb-item-note { margin:0; font-size:13px; color:var(--text-strong); line-height:1.55; }
      investigation-feedback .fb-item-sub { margin:0; font-size:12px; color:var(--muted-strong); }
      investigation-feedback .fb-item-warn { margin:0; font-size:12px; color:var(--warn); }
      investigation-feedback [role=alert] { color:var(--danger); margin:4px 0; font-size:12.5px; }
      @media(max-width:720px) { investigation-feedback .fb-pair { grid-template-columns:minmax(0,1fr); } }
    </style><app-card><span slot="header">人工反馈与关闭验证</span>
      <p class="fb-intro">当前结果版本 ${this.resultVersion ? `V${this.resultVersion}` : '暂无'} · 根因确认与业务恢复分别记录，外部处理不自动执行，旧证据不覆盖更新记录。</p>
      ${this.readonly ? html`<p class="fb-intro">当前为只读查看。</p>` : html`<form @submit=${(e: Event) => { e.preventDefault(); void this.submit(); }}>
        <div class=${this.kind === 'rating' || this.kind === 'close' ? 'fb-pair' : ''}>
          <app-form-field label="记录类型"><select aria-label="记录类型" .value=${this.kind} ?disabled=${disabled}
            @change=${(e: Event) => this.kind = (e.target as HTMLSelectElement).value as InvestigationFeedbackRequest['kind']}>
            ${Object.entries(kindLabels).map(([value, label]) => html`<option value=${value}>${label}</option>`)}</select></app-form-field>
          ${this.kind === 'rating' ? html`<app-form-field label="反馈评价"><select aria-label="反馈评价" .value=${this.rating} ?disabled=${disabled}
            @change=${(e: Event) => this.rating = (e.target as HTMLSelectElement).value}><option value="helpful">有帮助</option><option value="unhelpful">无帮助</option><option value="incorrect">判断有误</option></select></app-form-field>` : nothing}
          ${this.kind === 'close' ? html`<app-form-field label="业务问题状态"><select aria-label="业务问题状态" .value=${this.problemStatus} ?disabled=${disabled}
            @change=${(e: Event) => this.problemStatus = (e.target as HTMLSelectElement).value}>${Object.entries(problemLabels).map(([value, label]) => html`<option value=${value}>${label}</option>`)}</select></app-form-field>` : nothing}
        </div>
        <app-form-field label="反馈与处理依据（选填）"><textarea aria-label="反馈与处理依据" rows="3" maxlength="4000" placeholder="记录人工核验结论、处理方式或反馈原因…" .value=${this.note} ?disabled=${disabled}
          @input=${(e: Event) => this.note = (e.target as HTMLTextAreaElement).value}></textarea></app-form-field>
        ${this.kind === 'handling' ? field('外部处理时间', this.performedAt, value => this.performedAt = value, 'datetime-local') : nothing}
        ${verified && this.actionReport ? html`<label class="fb-check"><input aria-label="使用当前效果报告" type="checkbox" .checked=${this.useActionReport} ?disabled=${disabled} @change=${(e:Event)=>{this.useActionReport=(e.target as HTMLInputElement).checked;const r=this.actionReport;if(this.useActionReport&&r){this.method='人工核对行动效果报告';this.from=r.observedFrom??'';this.to=r.observedUntil??'';this.ids='';}}}><span>使用当前效果报告 v${this.actionReport.version}（仍需人工确认）</span></label>` : nothing}
        ${verified ? html`${field('验证方法', this.method, value => this.method = value)}<div class="fb-pair">${field('观察开始时间', this.from, value => this.from = value, 'datetime-local')}${field('观察结束时间', this.to, value => this.to = value, 'datetime-local')}</div>` : nothing}
        ${(verified || this.kind === 'handling') && !this.useActionReport ? html`
          <app-form-field label="验证证据" hint="从已授权证据选择；时间只从该证据的实际窗口带入，缺失时需核对原记录。">
            <select aria-label="验证证据" .value=${this.ids} ?disabled=${disabled} @change=${(e:Event)=>{
              this.ids=(e.target as HTMLSelectElement).value;
              const proof=this.evidence.find(item=>item.id===this.ids);
              this.from=proof?.observedFrom??'';this.to=proof?.observedTo??'';
              this.method=proof?'人工核对所选观测证据':'';
            }}><option value="">请选择证据</option>${this.evidence.filter(item=>item.status==='available'&&Date.parse(item.expiresAt)>Date.now()).map(item=>html`<option value=${item.id}>${item.summary}${item.observedFrom && item.observedTo ? ` · ${item.observedFrom} — ${item.observedTo}` : ' · 未记录观察窗口'}</option>`)}</select>
          </app-form-field><details><summary>兼容旧证据标识输入（高级）</summary>${field('证据 ID（逗号分隔）', this.ids, value => this.ids = value)}</details>` : nothing}
        ${this.activeRequest && this.kind === 'close' ? html`<p class="fb-item-warn">执行进行中，结束后才能关闭调查。</p>` : nothing}
        <div class="fb-actions">
          <button class="btn-primary btn-sm" type="submit" ?disabled=${this.busy || !this.resultId || this.activeRequest && this.kind === 'close'}>${this.busy ? '正在保存…' : this.pending ? '核对原提交' : '保存人工记录'}</button>
        </div>
      </form>`}
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
      ${this.loading ? html`<p class="fb-intro" role="status">正在加载人工记录…</p>` : nothing}
      <div class="fb-section-head"><span>历史人工记录${this.items.length ? `（${this.items.length}）` : ''}</span></div>
      <ul class="feedback-history" aria-label="人工记录">${this.items.map(item => html`<li>
        <div class="fb-item-head">
          <div class="fb-item-tags">
            <app-badge variant="info">${kindLabels[item.command.kind]}</app-badge>
            <app-badge variant="muted">结果 V${item.command.resultVersion}</app-badge>
            ${item.command.kind === 'rating' ? html`<app-badge variant=${item.command.rating === 'helpful' ? 'ok' : item.command.rating === 'incorrect' ? 'danger' : 'muted'}>${{ helpful: '有帮助', unhelpful: '无帮助', incorrect: '判断有误' }[item.command.rating]}</app-badge>` : nothing}
            ${item.command.kind === 'close' ? html`<app-badge variant=${item.command.problemStatus === 'resolved' ? 'ok' : 'muted'}>${problemLabels[item.command.problemStatus]}</app-badge>` : nothing}
          </div>
          <span class="fb-item-meta">记录人 #${item.actorId} · ${displayTime(item.createdAt)}</span>
        </div>
        ${item.staleResult || item.command.resultId !== this.resultId ? html`<p class="fb-item-warn">旧结果引用，不能用于当前结论。</p>` : nothing}
        ${item.staleVerification ? html`<p class="fb-item-warn">验证依据已被后续记录取代或失效，仅保留历史人工确认，不能证明当前恢复。</p>` : nothing}
        <p class="fb-item-note">${item.command.note}</p>
        ${item.verification ? html`<p class="fb-item-sub">人工确认 · ${item.verification.method} · ${displayTime(item.verification.from)} 至 ${displayTime(item.verification.to)} · 确认人 #${item.verification.verifiedBy} · ${displayTime(item.verification.verifiedAt)}</p>` : nothing}
        ${item.references.map(ref => html`<p class="fb-item-sub">证据 ${ref.id} · ${ref.status === 'expired' ? '已过期，不能作为新验证依据' : '可用'}</p>`)}
      </li>`)}</ul>
      ${!this.loading && !this.items.length ? html`<app-empty-state title="暂无人工记录"></app-empty-state>` : nothing}
      ${this.nextBefore ? html`<div style="margin-top:10px;"><button class="btn btn-sm" ?disabled=${this.loading} @click=${() => void this.load(true)}>加载更早记录</button></div>` : nothing}
    </app-card>`;
  }
}
