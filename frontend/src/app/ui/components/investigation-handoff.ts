import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { InvestigationRecord } from '../controllers/investigation-api.ts';
import type { InvestigationResultPage } from '../../../api/generated/public-api.ts';
import type { InvestigationFeedbackRecord } from '../../../api/generated/public-api.ts';
import {OperationsResource,authorizedJson,operationLabels,type PlanRecord} from '../controllers/operations-api.ts';
import { formatHandoffReturnTo, formatHandoffSourceEvents } from './investigation-source-events.ts';
import { navigateWorkbenchLink } from '../workbench-position.ts';
import { operationsStyles } from '../views/operations-styles.ts';
import './app-card.ts';

type Result = InvestigationResultPage['items'][number];
const isClarificationOnly = (result: Result) => result.result.execution?.reasonCode === 'INVESTIGATION_CLARIFICATION_ONLY';
/** A projection of persisted records. No model, new fact, case publication or lifecycle write. */
export function handoffText(detail: InvestigationRecord, result?: Result, latestValidResult?: Result): string {
  const lines = [`调查交接草案：${detail.title}`, `来源调查：${detail.id} · 调查版本 ${detail.version}`,
    `绝对窗口：${detail.context?.from??'未记录'} — ${detail.context?.to??'未记录'}`,
    `来源事件：${formatHandoffSourceEvents(detail)}`, `返回来源：${formatHandoffReturnTo(detail)}`,
    `目标：${detail.goal}`, `对象：${detail.resources.map(r => `${r.type}:${r.id}`).join('、') || '平台范围以原调查为准'}`,
    `调查状态：${detail.lifecycle}；业务状态：${detail.problemStatus}；执行与恢复分别核对。`,
    '影响边界：此草案不新增影响结论；按原对象、窗口和证据独立核对。',
    '下一位处理人：尚未指定，交接前确认；本草案不分配权限。'];
  const effective = result ?? latestValidResult;
  if (!effective) return [...lines, `原调查链接：/workbench?investigation=${encodeURIComponent(detail.id)}`, '暂无已保存结果；不得推定根因或恢复。'].join('\n');
  const r = effective.result;
  lines.push(`原调查链接：/workbench?investigation=${encodeURIComponent(detail.id)}&resultVersion=${effective.version}`);
  if (result && latestValidResult && latestValidResult.version !== result.version) {
    const selectedWithoutConclusion = isClarificationOnly(result) || result.result.execution?.reasonCode === 'INVESTIGATION_ANALYSIS_REJECTED'
      || ((result.result.claims ?? []).length === 0 && result.result.execution?.state !== 'completed');
    if (selectedWithoutConclusion) {
      lines.push(`当前选中版本 V${result.version} 无有效定论，最近一条有效结论见 V${latestValidResult.version}：${latestValidResult.result.summary}`);
    } else {
      lines.push(`说明：当前选中历史结果 V${result.version}，最新有效结论另有 V${latestValidResult.version}。`);
    }
  }
  if (isClarificationOnly(effective)) {
    return [...lines, `结果 V${effective.version}：${effective.id} · Run ${effective.runId}`, `保存时间：${r.createdAt}`,
      `待澄清事项：${r.summary}`, ...(r.unresolvedQuestions ?? []).map(question => `- ${question}`),
      '当前证据不足，根因与恢复仍待核实。'].join('\n');
  }
  const claims = r.claims ?? [];
  const hypotheses = r.hypotheses ?? [];
  const isContextStop = r.execution?.reasonCode === 'CONTEXT_UNRECOVERABLE';
  const dispatchStatus = r.execution?.dispatchStatus;
  const suffix = r.summary.includes('\n') ? r.summary.slice(r.summary.indexOf('\n')) : '';
  const staleNotSent = isContextStop && dispatchStatus !== 'not_sent' && r.summary.includes('模型请求未发送');
  const genericLegacy = isContextStop && Boolean(dispatchStatus) && r.summary.startsWith('执行未完成，请核对停止原因与已保留的检查记录');
  let displaySummary = r.summary;
  let displayRecommendations = r.recommendations ?? [];
  if (staleNotSent || genericLegacy) {
    if (dispatchStatus === 'dispatched') {
      const unknownUsage = r.provenance?.usageStatus === 'partial' || r.provenance?.usageStatus === 'unavailable';
      displaySummary = unknownUsage
        ? `后续上下文预算校验未通过，执行已中止（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本记录，勿自动重放）；请新建分支调查或精简历史线索后重试。${suffix}`
        : `后续上下文预算校验未通过，执行已中止（此前已发生的模型调用与用量已按实结算）；请新建分支调查或精简历史线索后重试。${suffix}`;
      const targetRec = unknownUsage
        ? '此前已向模型发起请求且存在未确认回执或未知用量；请先核对账本对账记录，不要自动重放。'
        : '本轮部分步骤已调用模型；请核对已保留的检查记录与用量，或新建调查继续。';
      displayRecommendations = displayRecommendations.map((item, idx) =>
        (item.action.includes('未向模型发起请求') || (genericLegacy && idx === 0)) ? { ...item, action: targetRec } : item);
    } else if (dispatchStatus === 'not_sent') {
      displaySummary = `执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试。${suffix}`;
      displayRecommendations = displayRecommendations.map((item, idx) =>
        (genericLegacy && idx === 0) ? { ...item, action: '此轮未向模型发起请求；请新建调查或减少历史上下文负担后再提交。' } : item);
    } else {
      displaySummary = `上下文预算校验未通过，执行已中止（历史记录缺少执行与用量明细，无法确认是否已发送模型请求）；请新建分支调查或精简历史线索后重试。${suffix}`;
      displayRecommendations = displayRecommendations.map((item, idx) =>
        (item.action.includes('未向模型发起请求') || (genericLegacy && idx === 0))
          ? { ...item, action: '历史记录缺少执行与用量明细；请核对原执行记录后再决定是否新建调查。' }
          : item);
    }
  }
  lines.push(`结果 V${effective.version}：${effective.id} · Run ${effective.runId}`, `保存时间：${r.createdAt}`, `当前判断（原结果）：${displaySummary}`,
    '原结果陈述与证据引用（尚需核对，模型输出不等于事实）：', ...(r.facts ?? []).map(f => `- ${f.statement}；证据：${(f.evidenceIds ?? []).join('、') || '未绑定'}`),
    ...(claims.length ? ['原结果推断与证据引用（尚需核对）：', ...claims.map(c => `- ${c.statement}；支持证据：${(c.supportingEvidenceIds ?? []).join('、') || '无'}${(c.contradictingEvidenceIds ?? []).length ? `；反证：${c.contradictingEvidenceIds.join('、')}` : ''}`)] : []),
    ...(hypotheses.length ? ['待验证假设（未证实）：', ...hypotheses.map(h => `- ${h.statement}`)] : []),
    '反证引用：', ...claims.filter(c => (c.contradictingEvidenceIds ?? []).length).map(c => `- ${c.contradictingEvidenceIds.join('、')}`),
    '尚待核实的缺口：', ...((r.unresolvedQuestions ?? []).length ? r.unresolvedQuestions.map(q => `- ${q}`) : ['未记录具体缺口，不代表证据充分。']),
    '原结果建议（未执行）：', ...displayRecommendations.map(item => `- ${item.action}`),
    '证据有效期、后续批准、行动执行与恢复报告请在原记录核对；本草案不作恢复证明。');
  return lines.join('\n');
}
@customElement('investigation-handoff')
export class InvestigationHandoff extends LitElement {
  static styles = [operationsStyles, css`
    .handoff-intro { margin:0 0 12px; font-size:12.5px; color:var(--muted); line-height:1.55; }
    .handoff-fold { margin:0 0 12px; border:1px solid var(--border); border-radius:8px; background:#fafbfd; padding:0 12px; }
    .handoff-fold > summary { padding:9px 0; font-size:13px; font-weight:500; color:var(--accent-text); }
    .handoff-fold pre { margin:0 0 10px; padding:10px 12px; border-radius:6px; background:var(--card); border:1px solid var(--border); font-size:12px; line-height:1.6; max-height:260px; overflow:auto; }
    .handoff-footer { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
    .handoff-plans { margin:0 0 12px; padding:10px 12px; border-radius:8px; background:#f3f7fc; border:1px solid #d4e3f3; }
    .handoff-plans h3 { margin:0 0 6px; font-size:12.5px; color:var(--accent-text); }
    .handoff-plans p { margin:4px 0 0; font-size:12.5px; }
  `];
  @property({attribute:false}) detail?: InvestigationRecord;
  @property({attribute:false}) result?: Result;
  @property({attribute:false}) results: Result[] = [];
  @property({attribute:false}) historyMessages: Array<{ role?: string; content?: string; runId?: string }> = [];
  @property({type:Boolean}) autoLoad = false;
  @property({type:Boolean}) embedded = false;
  @property({type:Boolean}) canViewActions = true;
  @state() private copied = false;
  @state() private copying = false;
  @state() private error = '';
  private epoch = 0;
  private pendingReferences: { epoch: number; promise: Promise<void> } | null = null;
  private workflow = new OperationsResource<import('./investigation-workflow.ts').WorkflowPage>(this,undefined,authorizedJson);
  private actions = new OperationsResource<{items:PlanRecord[];nextCursor:string|null;partial?:boolean}>(this,undefined,authorizedJson);
  private feedback = new OperationsResource<{items:InvestigationFeedbackRecord[];nextBefore:number|null}>(this,undefined,authorizedJson);
  private readReferences(): Promise<void> {
    if(!this.detail)return Promise.resolve();
    if(this.pendingReferences && this.pendingReferences.epoch === this.epoch) {
      return this.pendingReferences.promise;
    }
    this.copied=false;this.error='';
    const refEpoch = this.epoch;
    const id=encodeURIComponent(this.detail.id);
    const promise = Promise.allSettled([
      this.workflow.load(`/api/investigations/${id}/workflow`),
      ...(this.canViewActions ? [this.actions.load(`/api/operations/actions/plans?investigationId=${id}&limit=20`)] : []),
      this.feedback.load(`/api/investigations/${id}/feedback`),
    ]).then(() => undefined).finally(() => {
      if (this.pendingReferences?.promise === promise) this.pendingReferences = null;
    });
    this.pendingReferences = { epoch: refEpoch, promise };
    return promise;
  }
  private text() {
    if(!this.detail)return '';
    const plans=this.actions.data,records=this.feedback.data;
    const validConcluded = [...this.results]
      .sort((a, b) => b.version - a.version)
      .find(item => !isClarificationOnly(item) && item.result.execution?.reasonCode !== 'INVESTIGATION_ANALYSIS_REJECTED'
        && ((item.result.claims ?? []).length > 0 || item.result.execution?.state === 'completed'));
    const humanMeasurements = (records?.items ?? [])
      .filter(r => r.command.note?.trim() || r.verification)
      .map(r => `- 人工核验 V${r.command.resultVersion} (${r.command.kind}) · ${r.createdAt}：${r.command.note || ''}${r.verification ? ` [${r.verification.method} ${r.verification.from}—${r.verification.to}]` : ''}${r.staleVerification ? '（已失效）' : ''}`);
    const runVersionById = new Map(this.results.map(item => [item.runId, item.version]));
    const selectedRunId = this.result?.runId;
    const selectedVersion = this.result?.version;
    const userSupplements = this.historyMessages
      .filter(m => {
        if (m.role !== 'user' || typeof m.content !== 'string' || !m.content.includes('核实当前结果中的缺口：')) return false;
        if (!selectedRunId) return true;
        if (m.runId) {
          if (m.runId === selectedRunId) return true;
          const version = runVersionById.get(m.runId);
          return version !== undefined && selectedVersion !== undefined && version <= selectedVersion;
        }
        return false;
      })
      .map(m => {
        const version = m.runId ? runVersionById.get(m.runId) : undefined;
        const tag = version !== undefined ? `V${version}` : m.runId ? `Run ${m.runId}` : '当前版本';
        return `- 用户补充说明（来源 ${tag}）：${String(m.content).replace(/\s+/g, ' ').trim()}`;
      });
    return [handoffText(this.detail,this.result,validConcluded),
      ...(userSupplements.length ? ['用户补充与人工输入（原对话记录，未独立验证）：', ...userSupplements] : []),
      '范围与无行动复测（原回执）：',...(this.workflow.data?this.workflow.data.receipts.map(r=>`- ${r.kind} · 调查 V${r.version} · ${r.createdAt} · ${r.conclusion??'范围已确认'} · ${r.from??''} — ${r.to??''}；缺口 ${(r.gaps??[]).join('、')}`):[this.workflow.error?'范围/复测记录读取失败。':'尚未读取范围与复测记录。']),...(this.workflow.data?.nextBefore?['范围/复测仅载入当前页。']:[]), '关联行动（原记录投影）：',
      ...(this.canViewActions
        ? (plans ? plans.items.length ? plans.items.map(p => `- 计划 ${p.id} V${p.version} · 来源结果 V${p.content.resultVersion} · ${operationLabels[p.state] ?? p.state}；执行记录 ${p.executions?.map(e => `${e.id}：${operationLabels[e.state] ?? e.state}`).join('；') || '本页未载入'}；执行与恢复分别核对。`) : ['本次授权查询未返回计划，不推定没有不可见记录。'] : [this.actions.error ? '行动读取失败或无权限，请核对原记录。' : '尚未读取关联行动。'])
        : ['当前账号无历史行动查看权限，相关记录未读取（复测与人工记录不受影响）。']),
      ...(plans?.nextCursor||plans?.partial?['行动仅载入当前页，存在未展开的记录。']:[]),
      '人工记录与核验测量值（原记录投影）：',
      ...(records?records.items.length?humanMeasurements.length?humanMeasurements:records.items.map(r=>`- 记录 ${r.id} · 结果 V${r.command.resultVersion} · ${r.command.kind} · ${r.createdAt}：${r.command.note}${r.staleResult?'（旧结果）':''}${r.staleVerification?'（验证已失效，不能证明当前恢复）':''}`):['当前页暂无人工记录。']:[this.feedback.error?'人工记录读取失败或无权限。':'尚未读取人工记录。']),
      ...(records?.nextBefore?['人工记录仅载入当前页，存在更早记录。']:[]),
    ].join('\n');
  }
  protected willUpdate(changed:Map<string,unknown>) {
    if(changed.has('detail')||changed.has('result')) {
      this.epoch++;this.copying=false;this.copied=false;this.error='';this.pendingReferences=null;
      const previous=changed.get('detail') as InvestigationRecord|undefined;
      const previousResult=changed.get('result') as Result|undefined;
      if(changed.has('detail')&&(previous?.id!==this.detail?.id||previous?.version!==this.detail?.version)
        ||changed.has('result')&&previousResult?.id!==this.result?.id){this.actions.reset();this.feedback.reset();this.workflow.reset();}
    }
  }
  protected updated(changed: Map<string, unknown>) {
    if (this.autoLoad && this.detail && (changed.has('autoLoad') || changed.has('detail'))) {
      const hasData = Boolean(this.workflow.data || this.actions.data || this.feedback.data);
      const loading = this.workflow.loading || this.actions.loading || this.feedback.loading;
      if (!hasData && !loading && !this.pendingReferences) void this.readReferences();
    }
  }
  disconnectedCallback() {this.epoch++;this.copying=false;this.pendingReferences=null;super.disconnectedCallback();}
  private async copy() {
    if(!this.detail || this.copying)return;
    const startEpoch = this.epoch;
    this.copying = true;
    this.copied = false;
    this.error = '';
    try {
      const needsLoad = !this.feedback.data || Boolean(this.feedback.error)
        || !this.workflow.data || Boolean(this.workflow.error)
        || (this.canViewActions && (!this.actions.data || Boolean(this.actions.error)));
      if (this.pendingReferences && this.pendingReferences.epoch === startEpoch) {
        await this.pendingReferences.promise;
      } else if (needsLoad) {
        await this.readReferences();
      }
      if (startEpoch !== this.epoch || !this.detail) return;
      const text = this.text();
      await navigator.clipboard.writeText(text);
      if (startEpoch === this.epoch) this.copied = true;
    } catch {
      if (startEpoch === this.epoch) this.error = '未能复制，请展开草案后选择文字复制。';
    } finally {
      if (startEpoch === this.epoch) this.copying = false;
    }
  }
  render() {
    if(!this.detail)return nothing;
    const planHref = (id: string) => `/workbench?workspaceTab=actions&plan=${encodeURIComponent(id)}`;
    const body = html`
      <div class="handoff-footer" style="justify-content:space-between;margin-bottom:10px;">
        <p class="handoff-intro" style="margin:0;">从当前已加载记录整理，交接前请核对原始证据与最新行动记录；不会调用模型或发布案例。</p>
        <button class="btn btn-refresh" ?disabled=${this.actions.locked||this.feedback.locked||this.workflow.locked} @click=${this.readReferences}>刷新关联记录</button>
      </div>
      ${this.actions.loading||this.feedback.loading||this.workflow.loading?html`<p class="muted" role="status">正在读取原记录…</p>`:nothing}
      ${this.canViewActions && this.actions.error?html`<p class="muted" role="status">关联行动记录暂不可访问：${this.actions.error}</p>`:nothing}${this.feedback.error?html`<p class="muted" role="status">人工记录暂不可访问：${this.feedback.error}</p>`:nothing}
      ${!this.canViewActions?html`<p class="muted" role="status">当前账号无历史行动查看权限，交接草案已保留已授权的复测与人工记录。</p>`:nothing}
      ${this.canViewActions && this.actions.data?.items.length?html`<section class="handoff-plans" aria-label="原计划待办投影"><h3>关联原计划记录</h3>${this.actions.data.items.filter(p=>['pending_approval','approved'].includes(p.state)).map(p=>html`<p><a href=${planHref(p.id)} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, planHref(p.id))}>${p.content.resultVersion!==this.result?.version?'旧结果计划，仅供核对':p.state==='pending_approval'?'计划等待独立审批':'计划已批准，请核对原执行与验证状态'} · V${p.version}</a></p>`)}</section>`:nothing}
      <details class="handoff-fold" ?open=${this.embedded}><summary>核对交接内容</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${this.text()}</pre></details>
      <div class="handoff-footer">
        <button class="btn-primary btn-sm" ?disabled=${this.copying} @click=${this.copy}>${this.copying ? '读取并复制中…' : '复制交接草案'}</button>
        ${this.copied?html`<span class="muted" role="status">已复制当前草案</span>`:nothing}
      </div>
      ${this.error?html`<p role="alert">${this.error}</p>`:nothing}`;
    if (this.embedded) return body;
    return html`<app-card><span slot="header">交接草案</span>${body}</app-card>`;
  }
}
