import {navigateWorkbenchLink, rememberWorkbenchPosition, restoreWorkbenchPosition, returnToWorkbench} from '../workbench-position.ts';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { LitElement, html, nothing, css } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { OperationsResource, authorizedJson, operationLabels, resourceLabel, currentUserId, validRecord, type PlanRecord } from '../controllers/operations-api.ts';
import { hasSlidePermission } from '../app-settings.ts';
import { generateUUID } from '../uuid.ts';
import { resourceDetailUrl } from '../components/resource-investigation-links.ts';
import { operationsStyles } from './operations-styles.ts';
import { displayTime } from './diagnosis-presentation.ts';
import { recordExcerpt } from './record-summary.ts';
import '../components/app-card.ts';
import '../components/app-badge.ts';
import '../components/app-empty-state.ts';
import '../components/app-dialog.ts';
import '../components/app-form-field.ts';
import '../components/app-data-table.ts';
import type { InvestigationRecord, InvestigationEvidence } from '../controllers/investigation-api.ts';
import { resultEvidenceIdsOf } from '../controllers/investigations.ts';
import type { InvestigationResult } from '../../../api/generated/public-api.ts';
import '../components/investigation-feedback.ts';

interface PlanApproval { id: number | string; status: string; args_redacted: unknown; tool_name: string }
interface ApprovalPage { items: Array<PlanApproval & { kind?: string }> }
const planVerificationLabels: Record<string, string> = {
  pending: '待验证', observing: '恢复观察中', passed: '验证通过', verified_recovered: '验证通过', failed: '验证未通过', inconclusive: '证据不足，无法确认恢复',
};
function planActionTitle(toolName?: string | null): string {
  if (toolName === 'restart_demo_service') return '历史演练动作（已停用）';
  return toolName?.trim() || '历史行动计划';
}
function planBusinessRecoverySummary(
  verificationState: string | null | undefined,
  versionExecutions: NonNullable<PlanRecord['executions']>,
): string {
  // Backend action_executions is ordered by created_at DESC (newest first).
  const latest = versionExecutions[0];
  if (verificationState === 'passed' || verificationState === 'verified_recovered') {
    return '已通过恢复观测（人工确认见来源调查）';
  }
  if (verificationState === 'failed') return '验证未通过，未确认恢复';
  if (verificationState === 'inconclusive') return '证据不足，无法确认恢复';
  if (verificationState === 'observing') return '恢复观察中，尚未确认';
  if (verificationState === 'pending') return '待验证，尚未确认';
  if (latest?.state === 'outcome_unknown') return '原执行结果未知，请先核对原回执';
  if (latest?.state === 'failed') return '执行失败，未确认恢复';
  if (latest?.state === 'cancelled') return '执行已取消';
  if (!versionExecutions.length) return '当前版本尚未执行（未产生恢复验证）';
  return '待核对原执行与观察窗口';
}
export function approvalPlanBinding(row: PlanApproval) {
  if (row.tool_name !== 'operations_action_plan' || !row.args_redacted || typeof row.args_redacted !== 'object') return null;
  const args = row.args_redacted as Record<string,unknown>;
  if (args.kind !== 'operations-action-plan-v1' || typeof args.planId !== 'string' || typeof args.version !== 'number' || typeof args.contentHash !== 'string') return null;
  return { planId:args.planId,version:args.version,contentHash:args.contentHash,approvalId:String(row.id),status:row.status };
}
function approvalConditions(plan:PlanRecord) {
  const c=plan.content;
  return html`<dl class="approval-conditions"><dt>动作 / 参数</dt><dd>${c.tool.name} · ${c.parameters.unit}</dd>
    <dt>影响与风险</dt><dd>${c.impact} · ${operationLabels[c.risk] || c.risk}</dd>
    <dt>开始条件</dt><dd>${c.preconditions.map(v=>html`<p>${v.kind}：${v.expected}</p>`)}</dd>
    <dt>停止与回退</dt><dd>${c.rollback.description}</dd>
    <dt>验证条件</dt><dd>执行前 ${c.verifier.beforeSeconds} 秒；就绪 ${c.verifier.readinessSeconds} 秒；观察 ${c.verifier.observationSeconds} 秒；每 ${c.verifier.intervalSeconds} 秒采样；额外重启上限 ${c.verifier.maxExtraRestarts}；${c.verifier.requireAllHealthy ? '要求全部健康' : '按计划验证规则判定'}。</dd>
    <dt>有效至</dt><dd>${new Date(c.validUntil).toLocaleString('zh-CN')}</dd>
    <dt>版本 / 内容标识</dt><dd>${plan.id} · v${plan.version} · ${plan.contentHash}</dd></dl>
    <details><summary>审阅绑定依据</summary><pre>${JSON.stringify({evidence:c.evidence,baselines:c.baselines,relations:c.relations},null,2)}</pre></details>`;
}
@customElement('operations-actions')
export class OperationsActions extends LitElement {
  static styles = [operationsStyles, css`
    .decision { --card:color-mix(in srgb,var(--accent) 9%,var(--bg-elevated)); margin-block:var(--space-lg); }
    .decision h2 { font-size:28px; line-height:1.43; }
    .decision .muted { font-size:13px; }
    .list-layout { display:block; }
    .list-layout > aside { margin-top:var(--space-lg); }
    .list-layout > section > app-card { margin-top:var(--space-lg); }
    .plan-list-filters { margin:0; padding:var(--space-md); border-bottom:1px solid var(--border); }
    .plan-list-filters label { max-width:240px; }
    .plan-list-table { overflow:auto; }
    .plan-list-table table { min-width:760px; table-layout:fixed; }
    .plan-list-table th { background:var(--bg-muted); border-bottom-width:1px; }
    .plan-list-table td { vertical-align:top; overflow-wrap:anywhere; }
    .plan-list-table tr:last-child td { border-bottom:0; }
    .plan-list-table .skeleton-line { min-height:var(--space-md); }
    .plan-list-cell { display:grid; justify-items:start; gap:var(--space-xs); }
    .plan-list-cell strong { color:var(--text-strong); }
    .plan-list-cell small { color:var(--muted); font-size:var(--text-xs); }
    .plan-list-message { margin:var(--space-md); }
    .plan-list-footer { padding:var(--space-sm) var(--space-md); border-top:1px solid var(--border); }
    .layout { grid-template-columns:minmax(0,1.98fr) minmax(280px,1fr); }
    .approval-conditions { margin-block:var(--space-md); }
    .outcome-strip { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); padding:var(--space-md); border:1px solid var(--border); border-radius:var(--radius-md); margin-bottom:var(--space-lg); }
    .outcome-strip > div + div { border-left:1px solid var(--border); padding-left:var(--space-md); }
    .outcome-strip dt { color:var(--muted); }
    .outcome-strip dd { margin:var(--space-xs) 0 0; }
  `];
  @property({ attribute:false }) permissions: Set<string> | null = null;
  @state() private planId = '';
  @state() private approvalId = '';
  @state() private note = '';
  @state() private filter = 'pending';
  @state() private confirmAction: 'approve' | 'reject' | '' = '';
  @state() private editing = false;
  @state() private impact = '';
  @state() private formError = '';
  @state() private investigation = '';
  @state() private stateFilter = '';
  @state() private executionIds: string[] = [];
  private source = new OperationsResource<InvestigationRecord & {latestResult:{id:string;version:number;result:{summary:string}}|null}>(this, undefined, authorizedJson);
  private async loadSource() {
    if (!hasSlidePermission(this.permissions, 'chat:view')) return;
    if (!this.investigation) {this.source.reset();return;}
    await this.source.load(`/api/investigations/${encodeURIComponent(this.investigation)}`);
  }
  private discovery = new OperationsResource<{items:PlanRecord[];partial:boolean;nextCursor:string|null;authorizedCounts:{total:number}}>(this);

  private plans = new OperationsResource<{plan:PlanRecord;reportReference?:{id:string;version:number}|null}>(this, () => this.clearDrafts());
  private approvals = new OperationsResource<ApprovalPage>(this, () => this.clearDrafts(), authorizedJson);
  private clearDrafts() { this.approvalId='';this.note='';this.confirmAction='';this.editing=false;this.impact='';this.formError=''; }
  private can(action:string) { return hasSlidePermission(this.permissions,`operations:actions:${action}`); }
  private pop = () => { this.plans.reset(); this.discovery.reset(); this.firstUpdated(); };
  connectedCallback() { super.connectedCallback();window.addEventListener('popstate',this.pop); }
  disconnectedCallback() { window.removeEventListener('popstate',this.pop);super.disconnectedCallback(); }
  protected firstUpdated() {
    this.source.reset();
    this.stateFilter=new URL(location.href).searchParams.get('actionState') ?? '';
    this.planId=new URL(location.href).searchParams.get('plan') ?? '';
    this.investigation=new URL(location.href).searchParams.get('sourceInvestigation') ?? '';
    if (this.planId) void this.open(this.planId,false); else {void this.discover(new URL(location.href).searchParams.get('actionCursor') ?? undefined, false);if(this.investigation)void this.loadSource();}
    if (hasSlidePermission(this.permissions,'approval:view')) void this.loadApprovals();
  }
  private async loadApprovals() {
    await this.approvals.load(`/api/approval/unified?status=${this.filter}`);
    const p=this.plans.data?.plan;
    if(p) this.bindApproval(p);
  }
  private bindApproval(p:PlanRecord) {
    const binding=(this.approvals.data?.items ?? []).filter(row=>row.kind==='agent').map(approvalPlanBinding).find(b=>b?.planId===p.id && b.version===p.version && b.contentHash===p.contentHash);
    if(binding)this.approvalId=binding.approvalId;
  }
  protected updated() { if(this.discovery.data && !this.discovery.loading && !this.plans.data && !this.plans.loading) restoreWorkbenchPosition(this.shadowRoot!); }
  private async open(id:string,push=true) {
    this.clearDrafts();this.executionIds=[];this.planId=id;
    if(push) { const origin=rememberWorkbenchPosition(id);const u=new URL(location.href);u.searchParams.set('returnTo',origin);u.searchParams.set('plan',id);u.pathname='/workbench';u.searchParams.set('workspaceTab','actions');history.pushState({workbenchOrigin:origin},'',u); }
    const focusedExecution=new URL(location.href).searchParams.get('attentionExecution');
    const result=await this.plans.load(focusedExecution?`/actions/execution-context/${encodeURIComponent(focusedExecution)}`:`/actions/plans/${encodeURIComponent(id)}`);
    if(result) {
      if(!result.plan || typeof result.plan.id !== 'string' || !result.plan.content) {
        this.plans.invalidate('计划数据格式异常，请重试。');
        return;
      }
      await this.updateComplete; this.shadowRoot?.querySelector<HTMLElement>('.plan-title')?.focus();
      if(focusedExecution){this.executionIds=[focusedExecution];}
      else {
        this.bindApproval(result.plan);
        if(result.plan.state==='approved' && this.filter!=='processed'){this.filter='processed';void this.loadApprovals();}
      }
      const page=await this.discovery.load(`/actions/plans?planId=${encodeURIComponent(id)}`);
      if(this.plans.data?.plan.id===id) {
        const current=page?.items?.find(p=>p.id===id);
        if(current) {
          this.plans.data={
            ...this.plans.data,
            plan:{
              ...this.plans.data.plan,
              executions: current.executions ?? this.plans.data.plan.executions,
              verificationState: current.verificationState !== undefined ? current.verificationState : this.plans.data.plan.verificationState,
              targetName: current.targetName !== undefined ? current.targetName : this.plans.data.plan.targetName,
              approvalId: current.approvalId !== undefined ? current.approvalId : this.plans.data.plan.approvalId,
            },
          };
          if(!focusedExecution) {
            const expectedExecution=new URL(location.href).searchParams.get('attentionExecution');
            this.executionIds=current.executions?.filter(e=>!expectedExecution||e.id===expectedExecution&&e.planVersion===result.plan.version).map(e=>e.id) ?? [];
            if(current.approvalId)this.approvalId=current.approvalId;
          }
          this.requestUpdate();
        }
      }
    }
  }
  private async discover(cursor?:string, push=true) {
    if(push) {
      const u=new URL(location.href);
      if(cursor)u.searchParams.set('actionCursor',cursor);else u.searchParams.delete('actionCursor');
      if(this.stateFilter)u.searchParams.set('actionState',this.stateFilter);else u.searchParams.delete('actionState');
      if(this.investigation)u.searchParams.set('sourceInvestigation',this.investigation);else u.searchParams.delete('sourceInvestigation');
      history.pushState({},'',u);
    }
    const q=new URLSearchParams({limit:'20'});
    if(this.investigation.trim())q.set('investigationId',this.investigation.trim());
    if(this.stateFilter)q.set('state',this.stateFilter);
    if(cursor)q.set('cursor',cursor);
    await this.discovery.load(`/actions/plans?${q}`);
  }
  private discoveryRow(plan: PlanRecord) {
    const { content } = plan;
    const execution = plan.executions?.find(item => item.planVersion === plan.version);
    const verification = execution && plan.verificationState;
    const target = plan.targetName || resourceLabel(content.target);
    const requester = `${content.requester.kind === 'service' ? '服务账号' : '用户'} #${content.requester.id}`;
    const title = planActionTitle(content.tool.name);
    const phase = plan.state === 'pending_approval' ? '待独立审批' : operationLabels[plan.state] ?? '计划状态未知';
    const variant = plan.state === 'approved' ? 'info' : plan.state === 'pending_approval' || plan.state === 'expired' ? 'warn' : 'muted';
    const openLabel = plan.state === 'pending_approval' ? '查看审批条件'
      : execution?.state === 'outcome_unknown' ? '核对原执行'
      : execution?.state === 'succeeded' ? '查看验证要求' : execution ? '查看执行记录' : '查看计划';
    return {
      plan: html`<div class="plan-list-cell"><strong>${title}</strong><span>${target}</span>
        <small>计划 V${plan.version}${plan.updatedAt ? ` · ${displayTime(plan.updatedAt)}` : ''}</small>
        ${hasSlidePermission(this.permissions, 'chat:view') ? html`<a href=${`/workbench?investigation=${encodeURIComponent(content.investigationId)}&resultVersion=${encodeURIComponent(String(content.resultVersion))}&returnTo=${encodeURIComponent(location.pathname + location.search)}`}>查看来源调查 · 结果 V${content.resultVersion}</a>` : nothing}</div>`,
      owner: html`<div class="plan-list-cell">
        ${plan.state === 'pending_approval' ? html`<strong>独立审批人</strong><small>提交者 ${requester}</small>`
          : html`<span>${plan.state === 'draft' ? '提议人' : '提交者'} ${requester}</span>`}
      </div>`,
      phase: html`<div class="plan-list-cell"><app-badge variant=${variant}>${phase}</app-badge>
        ${execution ? html`<span>${execution.state === 'failed' ? '执行失败' : operationLabels[execution.state] ?? '执行状态未知'}</span>`
          : plan.state === 'approved' ? html`<small>当前版本暂无执行记录</small>` : nothing}
        ${verification ? html`<span>${planVerificationLabels[verification] ?? '验证状态未知'}</span>`
          : execution?.state === 'succeeded' ? html`<small>尚无验证报告</small>` : nothing}
      </div>`,
      impact: html`<div class="plan-list-cell"><span>${recordExcerpt(content.impact)}</span>
        <small>风险 ${operationLabels[content.risk] ?? '未提供'}</small>
        ${execution?.state === 'succeeded' ? html`<small>恢复观察 ${content.verifier.observationSeconds} 秒，每 ${content.verifier.intervalSeconds} 秒采样</small>` : nothing}
      </div>`,
      open: html`<button class="btn-ghost btn-sm" data-plan=${plan.id} data-workbench-key=${plan.id} @click=${() => void this.open(plan.id)}>${openLabel}</button>`,
    };
  }
  private discoveryView() {
    const d=this.discovery;
    return html`<app-card .compact=${true}><div class="toolbar plan-list-filters">
      <label>计划状态<select aria-label="计划状态筛选" @change=${(e: Event) => { this.stateFilter = (e.target as HTMLSelectElement).value; void this.discover(); }}>
        <option value="" .selected=${!this.stateFilter}>全部状态</option>
        ${['draft', 'pending_approval', 'approved', 'rejected', 'expired'].map(state => html`<option value=${state} .selected=${state === this.stateFilter}>${operationLabels[state]}</option>`)}
      </select></label>
      <button class="btn btn-refresh" ?disabled=${d.locked} @click=${()=>this.discover()}>查找计划</button></div>
      ${this.source.data ? html`<p class="plan-list-message">来源调查：${this.source.data.title}</p>` : nothing}
      ${d.loading ? html`<p class="plan-list-message" role="status">正在查找计划…</p>` : nothing}
      ${d.error ? html`<p class="plan-list-message" role="alert">行动计划列表读取失败。${d.error}</p>` : nothing}
      <app-data-table class="plan-list-table" tabindex="0" role="region" aria-label="行动计划表"
        .striped=${false} .loading=${d.loading} .emptyMessage=${d.error ? '行动列表暂不可用' : d.data ? '没有匹配计划' : '等待读取计划'} .columns=${[
          {key:'plan',label:'行动计划与资源',width:'24%'}, {key:'owner',label:'处理角色 / 提交者',width:'16%'},
          {key:'phase',label:'行动阶段',width:'18%'}, {key:'impact',label:'影响或验证要求',width:'26%'}, {key:'open',label:'操作',width:'16%'}
        ]} .rows=${(d.data?.items ?? []).map(plan => this.discoveryRow(plan))}></app-data-table>
      ${d.data?.items?.length === 0 && !d.data.partial && !d.loading && hasSlidePermission(this.permissions, 'chat:view') ? html`
        <div class="plan-list-footer">${this.source.data
          ? html`<a href=${`/workbench?investigation=${encodeURIComponent(this.source.data.id)}`}>返回来源调查</a>`
          : html`<a href="/workbench?workspaceTab=investigations">在调查列表定位来源</a>`}</div>` : nothing}
      ${d.data?.partial || d.data?.nextCursor ? html`<div class="plan-list-footer">
        ${d.data.partial?html`<p>本页 ${d.data.authorizedCounts.total} 条可见计划，可继续翻页。</p>`:nothing}
        ${d.data.nextCursor?html`<button class="btn" ?disabled=${d.locked} @click=${()=>this.discover(d.data!.nextCursor!)}>下一页计划</button>`:nothing}
      </div>`:nothing}
    </app-card>`;
  }
  private async submit() {
    const p=this.plans.data?.plan;if(!p)return;
    const result=await this.plans.write<{plan:PlanRecord;approvalId:string}>(`/actions/plans/${encodeURIComponent(p.id)}/submit`,{expectedVersion:p.version});
    if(result) { this.plans.data={plan:result.plan};this.approvalId=result.approvalId;this.requestUpdate();void this.loadApprovals(); }
  }
  private async review() {
    const p=this.plans.data?.plan, action=this.confirmAction;
    if(!p || !action || !/^[1-9]\d{0,19}$/.test(this.approvalId)) return;
    this.confirmAction='';
    const result=await this.plans.write<{plan:PlanRecord}>(`/actions/plans/${encodeURIComponent(p.id)}/review`,{expectedVersion:p.version,approvalId:this.approvalId,action,note:this.note.trim()});
    if(result) { this.plans.data=result;this.note='';this.requestUpdate();void this.loadApprovals(); }
  }
  private async revise() {
    const p=this.plans.data?.plan;if(!p || !this.impact.trim())return;
    const {author:_a,requester:_r,validFrom:_f,validUntil:_u,...content}=p.content;
    const result=await this.plans.write<{plan:PlanRecord}>(`/actions/plans/${encodeURIComponent(p.id)}/versions`,{expectedVersion:p.version,content:{...content,impact:this.impact.trim()}});
    if(result) {this.plans.data=result;this.clearDrafts();this.requestUpdate();}
  }
  private focusPlanSection(id:string) {
    const target=this.shadowRoot?.getElementById(id);
    target?.focus({preventScroll:true}); target?.scrollIntoView({block:'nearest'});
  }
  private renderPlan(p:PlanRecord) {
    const c=p.content,own=[c.author.id,c.requester.id].includes(currentUserId() ?? -1),fresh=validRecord(c);
    const actionTitle = planActionTitle(c.tool.name);
    const targetName = p.targetName || resourceLabel(c.target);
    const versionExecutions = (p.executions ?? []).filter(e => e.planVersion === p.version);
    const latestExecution = versionExecutions[0];
    const recoverySummary = planBusinessRecoverySummary(p.verificationState, versionExecutions);
    const phaseLabel = !fresh ? '已过期' : p.state === 'pending_approval' ? '待独立审批' : (operationLabels[p.state] || p.state);
    const phaseVariant = !fresh ? 'warn' : p.state === 'approved' ? 'ok' : p.state === 'pending_approval' ? 'warn' : 'muted';
    const nextStepText = !fresh
      ? '计划已超过有效期，不可直接审批或执行；如需继续，请编辑为新计划版本并重新提交。'
      : p.state === 'draft'
        ? '当前为草案：请核对目标、预计影响、回退条件与来源依据后，提交独立人工审批。'
        : p.state === 'pending_approval'
          ? '当前待独立审批：请由非提交者/作者核对行动条件、回退限制与依据后决定批准或驳回。'
          : p.state === 'rejected'
            ? '当前版本已驳回：如需调整后继续，请编辑为新计划版本并重新提交审批。'
            : p.state === 'approved'
              ? latestExecution?.state === 'outcome_unknown'
                ? '原执行结果未知：请先在下方只读核对原执行记录，切勿盲目重试。'
                : latestExecution?.state === 'succeeded'
                  ? (p.verificationState === 'verified_recovered' || p.verificationState === 'passed')
                    ? '当前版本已执行且恢复验证已完成：可核对验证报告确认业务恢复。'
                    : `已执行待验证：请在 ${c.verifier.observationSeconds} 秒观察窗口内完成恢复验证并核对验证报告。`
                  : latestExecution?.state === 'running' || latestExecution?.state === 'pending'
                    ? '当前版本正在执行：请等待执行终态后再进入效果验证。'
                    : '已批准待执行：当前版本尚未完成执行，请在下方「受控执行」确认并触发执行。'
              : '请先审阅当前版本的参数、依据及审批条件。';
    return html`<app-card class="decision"><span slot="header">行动计划 · V${p.version} · <app-badge variant=${phaseVariant}>${phaseLabel}</app-badge> · 风险 ${operationLabels[c.risk] ?? c.risk}</span>
      <h2 class="plan-title" tabindex="-1">${actionTitle} · ${targetName}</h2>
      <p><strong>预计影响：</strong>${c.impact}</p>
      <p><strong>建议下一步：</strong>${nextStepText}</p>
      <div class="toolbar"><button class="btn-primary" @click=${() => this.focusPlanSection('plan-conditions')}>审阅行动条件</button><button class="btn" @click=${() => this.focusPlanSection('plan-evidence')}>核对依据</button></div>
      <p class="muted">计划更新：${p.updatedAt ? new Date(p.updatedAt).toLocaleString('zh-CN') : '未提供'} · 有效至：${new Date(c.validUntil).toLocaleString('zh-CN')}</p>
    </app-card>
    <dl class="outcome-strip" aria-label="行动结果状态"><div><dt>执行结果</dt><dd>${versionExecutions.length ? versionExecutions.map(e=>operationLabels[e.state] || e.state).join('、') : '当前版本未提供执行记录'}</dd></div><div><dt>恢复验证</dt><dd>${p.verificationState ? planVerificationLabels[p.verificationState] || operationLabels[p.verificationState] || p.verificationState : '尚未读取验证报告'}</dd></div><div><dt>业务恢复</dt><dd>${recoverySummary}</dd></div></dl>
    <div class="layout"><div class="stack"><app-card><h3 slot="header" id="plan-evidence" tabindex="-1">判断依据</h3>
      <p>当前计划未提供绑定结果的结论摘要；具体调查建议未提供。以下为当前计划绑定的依据引用，未提供事实摘要与限制，不能据此确认根因或恢复。</p>
      ${c.evidence.length ? c.evidence.map(ref=>html`<dl><dt>证据 ${ref.id} · V${ref.version}</dt><dd>有效至 ${new Date(ref.validUntil).toLocaleString('zh-CN')}</dd><dd>内容标识：${ref.hash}</dd></dl>`) : html`<p>当前计划未提供证据引用。</p>`}
      ${hasSlidePermission(this.permissions,'chat:view') ? html`<a href=${`/workbench?investigation=${encodeURIComponent(c.investigationId)}&resultVersion=${encodeURIComponent(String(c.resultVersion))}&returnTo=${encodeURIComponent(`/workbench?workspaceTab=actions&plan=${encodeURIComponent(p.id)}`)}`}>读取来源调查，核对结果版本 ${c.resultVersion}</a>` : html`<p>当前身份仅可读取授权行动内容。</p>`}
    </app-card><app-card><h3 slot="header" id="plan-conditions" tabindex="-1">行动条件 · ${actionTitle}</h3>
      <div class="toolbar" aria-label="行动步骤"><span>1 确认计划</span><span>2 独立审批</span><span>3 受控执行</span><span>4 效果验证</span></div>
      <dl><dt>目标资源</dt><dd><a href=${resourceDetailUrl(c.target.type,c.target.id)}>${resourceLabel(c.target)}</a></dd><dt>目标服务</dt><dd>${c.parameters.unit}</dd>
      <dt>预计影响</dt><dd>${c.impact}</dd><dt>风险</dt><dd>${operationLabels[c.risk] ?? c.risk}</dd><dt>有效期至</dt><dd>${new Date(c.validUntil).toLocaleString('zh-CN')}</dd><dt>回退能力</dt><dd>${c.rollback.description}</dd></dl>
      ${c.tool.name === 'restart_demo_service' ? html`<p class="notice warn">该演练动作（restart_demo_service）已在生产环境停用，仅保留历史计划与回执供核验；原进程状态不可恢复。</p>` : nothing}
      ${hasSlidePermission(this.permissions,'chat:view') ? html`<a href=${`/workbench?investigation=${encodeURIComponent(c.investigationId)}&resultVersion=${encodeURIComponent(String(c.resultVersion))}&returnTo=${encodeURIComponent(`/workbench?workspaceTab=actions&plan=${encodeURIComponent(p.id)}`)}`}>返回来源调查 · 结果版本 ${c.resultVersion}</a>` : nothing}
    </app-card><app-card><span slot="header">执行前置与验证标准</span><ul>${c.preconditions.map(v=>html`<li>${v.kind}：${v.expected}</li>`)}</ul>
      <dl><dt>执行前观测</dt><dd>${c.verifier.beforeSeconds} 秒</dd><dt>就绪等待</dt><dd>${c.verifier.readinessSeconds} 秒</dd><dt>恢复观察</dt><dd>${c.verifier.observationSeconds} 秒 · 每 ${c.verifier.intervalSeconds} 秒采样</dd><dt>额外重启上限</dt><dd>${c.verifier.maxExtraRestarts}</dd></dl>
      <p>执行成功与业务恢复分别判断；缺数据保持无法确认，未改善为验证失败。</p>
    </app-card><operations-action-outcome .plan=${p} .approvalId=${this.approvalId} .executionIds=${this.executionIds} .canExecute=${this.can("execute")} .canReadInvestigation=${hasSlidePermission(this.permissions,"chat:view")} .blocked=${this.plans.locked}></operations-action-outcome></div><aside class="stack"><app-card><span slot="header">行动范围与职责分离</span><dl><dt>影响目标</dt><dd>${p.targetName || resourceLabel(c.target)}</dd><dt>计划影响</dt><dd>${c.impact}</dd><dt>风险</dt><dd>${operationLabels[c.risk] || c.risk}</dd><dt>有效至</dt><dd>${new Date(c.validUntil).toLocaleString('zh-CN')}</dd><dt>计划状态</dt><dd><app-badge variant=${p.state==='approved'&&fresh?'ok':'warn'}>${fresh?operationLabels[p.state]:'已过期'}</app-badge></dd><dt>当前版本</dt><dd>v${p.version}</dd><dt>作者</dt><dd>#${c.author.id}</dd><dt>提交者</dt><dd>#${c.requester.id}</dd></dl>
      <details><summary>计划标识、摘要与来源</summary><pre>${JSON.stringify({id:p.id,version:p.version,hash:p.contentHash,tool:c.tool,evidence:c.evidence,relations:c.relations,baselines:c.baselines},null,2)}</pre></details>
      ${p.state==='draft'&&this.can('propose') ? html`<button class="btn-primary" ?disabled=${this.plans.locked||!fresh} @click=${this.submit}>提交当前版本审批</button>`:nothing}
      ${this.can('propose') ? html`<button class="btn" ?disabled=${this.plans.locked} @click=${()=>{this.editing=true;this.impact=c.impact;}}>编辑为新计划版本</button>`:nothing}
      ${this.editing ? html`<label>预计影响<textarea aria-label="预计影响" maxlength="2000" .value=${this.impact} ?disabled=${this.plans.locked} @input=${(e:Event)=>this.impact=(e.target as HTMLTextAreaElement).value}></textarea></label><p class="notice warn">保存新版本使旧批准失效，必须重新提交审核。</p><button class="btn-primary" ?disabled=${this.plans.locked||!this.impact.trim()} @click=${this.revise}>保存新计划版本</button>`:nothing}
    </app-card>${p.state==='pending_approval'&&this.can('approve') ? html`<app-card><span slot="header">独立人工审批</span><p>提交者与作者不能自批。批准仅绑定当前内容版本，且仍需显式执行。</p>
      <p>${this.approvalId?'已关联当前版本的审批记录。':'尚未找到当前版本审批记录，请刷新核对；不能手工替换审批绑定。'}</p><details><summary>审批记录标识</summary><input aria-label="审批记录号" readonly .value=${this.approvalId}></details>
      <label>审批备注（选填）<textarea aria-label="审批备注" maxlength="1000" .value=${this.note} ?disabled=${this.plans.locked} @input=${(e:Event)=>this.note=(e.target as HTMLTextAreaElement).value}></textarea></label>
      <button class="btn-primary" ?disabled=${this.plans.locked||own||!fresh||!/^[1-9]\d{0,19}$/.test(this.approvalId)} @click=${()=>this.confirmAction='approve'}>批准当前版本</button>
      <button class="btn" ?disabled=${this.plans.locked||own||!fresh||!/^[1-9]\d{0,19}$/.test(this.approvalId)} @click=${()=>this.confirmAction='reject'}>驳回当前版本</button>
    </app-card>`:nothing}</aside></div>`;
  }
  render() {
    const params=new URL(location.href).searchParams;
    const returnTo=workspaceReturnTo(params.get('returnTo'));
    const destination=returnTo ? new URL(returnTo,location.origin) : null;
    const returnPermission=destination?.pathname==='/approval' ? 'approval:view' : destination?.pathname==='/events' ? 'alert:view' : destination?.searchParams.get('workspaceTab')==='actions' ? 'operations:actions:view' : 'chat:view';
    const canReturn=returnTo && hasSlidePermission(this.permissions,returnPermission);
    const planRecord=this.plans.data?.plan ?? null;
    const stale=!!planRecord&&(planRecord.id!==this.planId||params.has('attentionPlanVersion')&&params.get('attentionPlanVersion')!==String(planRecord.version)||params.has('attentionPlanHash')&&params.get('attentionPlanHash')!==planRecord.contentHash||params.has('sourceInvestigation')&&params.get('sourceInvestigation')!==planRecord.content.investigationId||params.has('attentionApproval')&&!!this.approvalId&&params.get('attentionApproval')!==this.approvalId||params.has('attentionExecution')&&!this.executionIds.includes(params.get('attentionExecution')!)||params.has('attentionReport')&&(params.get('attentionReport')!==this.plans.data?.reportReference?.id||params.get('attentionReportVersion')!==String(this.plans.data?.reportReference?.version)));
    const p=this.plans, bindings=(this.approvals.data?.items ?? []).filter(row=>row.kind==='agent').map(approvalPlanBinding).filter(b=>b!==null);
    return html`
      ${canReturn?html`<a href=${returnTo!} @click=${(e:MouseEvent)=>returnToWorkbench(e,returnTo!)}>返回来源页面</a>`:params.has("returnTo")?html`<p role="status">来源位置无效或当前无权访问。<a href="/workbench?workspaceTab=actions" @click=${(e: MouseEvent) => navigateWorkbenchLink(e, '/workbench?workspaceTab=actions')}>返回授权行动计划列表</a></p>`:nothing}
      ${planRecord?html`<button class="btn btn-refresh" type="button" ?disabled=${p.loading||p.writing||p.accessInvalidated} @click=${()=>void this.open(planRecord.id,false)}>刷新原计划</button>`:nothing}
      ${p.error?html`<p role="alert">${p.error}</p>`:nothing}${p.mutationUnknown?html`<p class="notice warn" role="status">操作接受结果未知。仅可只读刷新核对原计划，当前页面不会重发。</p>`:nothing}${p.loading?html`<div class="skeleton" role="status">正在读取计划…</div>`:nothing}
      ${stale&&planRecord?html`<p role="alert">提醒引用的计划版本已变化，操作暂不可用。<a href=${`/workbench?workspaceTab=actions&plan=${encodeURIComponent(planRecord.id)}${params.has("attentionExecution")?`&attentionExecution=${encodeURIComponent(params.get("attentionExecution")!)}`:""}`} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, `/workbench?workspaceTab=actions&plan=${encodeURIComponent(planRecord.id)}${params.has("attentionExecution")?`&attentionExecution=${encodeURIComponent(params.get("attentionExecution")!)}`:""}`)}>打开当前原计划并重新确认</a></p>`:planRecord?this.renderPlan(planRecord):html`<div class="list-layout"><section>${this.discoveryView()}<details><summary>统一审批记录</summary><app-card><span slot="header">审批历史</span><p class="muted">审批记录保留审核历史；计划与执行请使用上方授权列表。</p>
        ${hasSlidePermission(this.permissions,'approval:view')?html`<div class="toolbar"><label>审批状态<select aria-label="行动审批状态" .value=${this.filter} ?disabled=${this.approvals.loading||this.approvals.accessInvalidated} @change=${(e:Event)=>{this.filter=(e.target as HTMLSelectElement).value;void this.loadApprovals();}}><option value="pending">待审批</option><option value="processed">已处理</option></select></label><button class="btn btn-refresh" ?disabled=${this.approvals.loading||this.approvals.accessInvalidated} @click=${this.loadApprovals}>刷新已提交计划</button></div>`:html`<p>需要审批查看权限才能发现已提交记录；仍可按计划标识读取授权内容。</p>`}
        ${this.approvals.loading?html`<p role="status">正在读取审批记录…</p>`:nothing}${this.approvals.error ? html`<p role="alert">审批记录列表读取失败。${this.approvals.error}</p>` : nothing}
        ${bindings.map(b=>html`<div class="row"><button class="btn-ghost" @click=${()=>void this.open(b.planId)}>审批记录 ${b.approvalId} · 计划 ${b.planId} · v${b.version}</button><span class="muted">${operationLabels[b.status]??b.status} · 打开后核对当前版本</span></div>`)}
        ${this.approvals.data&&!bindings.length?html`<app-empty-state title="没有可见的已提交计划" description="此结果不包含未提交草稿，也不代表没有在途执行。"></app-empty-state>`:nothing}
      </app-card></details></section><aside><app-card><span slot="header">历史行动记录（只读核验）</span><p>演练动作（restart_demo_service）已停用，本页仅用于核验历史行动计划、审批与执行回执。数据库受控变更请前往 SQL 工作台，并在调查页关联处置操作号复测恢复。</p><div class="toolbar">${hasSlidePermission(this.permissions,'instance:query') ? html`<a class="btn btn-sm" href="/sql-console">前往 SQL 工作台</a>` : nothing}${hasSlidePermission(this.permissions,'chat:view') ? (() => { const target = this.investigation ? `/workbench?investigation=${encodeURIComponent(this.investigation)}` : '/workbench'; return html`<a class="btn-ghost btn-sm" href=${target} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, target)}>返回 AI 工作台</a>`; })() : nothing}</div></app-card></aside></div>`}
      <details><summary>按计划标识打开（高级）</summary>
        ${!p.data ? html`<form class="toolbar" @submit=${(e:Event) => { e.preventDefault(); void this.loadSource(); void this.discover(); }}>
          <label>来源调查<input aria-label="计划来源调查" .value=${this.investigation} @input=${(e:Event) => {
            this.investigation = (e.target as HTMLInputElement).value; this.source.reset();
          }}></label><button class="btn" ?disabled=${this.discovery.locked}>按调查筛选</button></form>` : nothing}
        <form class="toolbar" @submit=${(e:Event)=>{e.preventDefault();if(this.planId.trim())void this.open(this.planId.trim());}}><label>打开计划<input aria-label="打开计划" placeholder="输入计划标识" required maxlength="128" .value=${this.planId} @input=${(e:Event)=>this.planId=(e.target as HTMLInputElement).value}></label><button class="btn" ?disabled=${p.loading||p.writing||p.accessInvalidated}>读取计划</button></form></details>
      <app-dialog .open=${!!this.confirmAction && !!planRecord} title="确认当前计划审批" @app-dialog-close=${()=>this.confirmAction=''}><p>目标：${planRecord?resourceLabel(planRecord.content.target):''} · 版本 ${planRecord?.version}</p><p class="notice warn">${planRecord?.content.rollback.description}</p><p>此批准不执行动作；更改版本后需重新审批。</p>${planRecord ? approvalConditions(planRecord) : nothing}<div slot="footer"><button class="btn" @click=${()=>this.confirmAction=''}>取消</button><button class="btn-primary" ?disabled=${p.locked} @click=${this.review}>确认${this.confirmAction==='approve'?'批准':'驳回'}当前版本</button></div></app-dialog>`;
  }
}

interface ExecutionView { id:string; version:number; planId:string; planVersion:number; operationId:string; state:string; sentAt:string|null; receipt:unknown; errorCode:string|null; cancelRequestedAt:string|null }
interface ReportView {planId:string;planVersion:number;id:string;version:number;contentHash:string;state:string;reason:string|null;executionId:string;investigationId:string;resultVersion:number;investigationVersion:number;
  observedFrom:string|null;observedUntil:string|null;validUntil:string;missingSamples:number;evidence:Array<{id:string}>;before:unknown[];readiness:unknown[];observation:unknown[]}
interface OutcomeInvestigation {id:string;version:number;lifecycle:string;activeRequestId:string|null;latestResult:{id:string;version:number;result?:InvestigationResult}|null}
/** Explicit commands only. Reading a receipt never enqueues another action. */
@customElement('operations-action-outcome')
export class OperationsActionOutcome extends LitElement {
  static styles=operationsStyles;
  @property({attribute:false}) plan!:PlanRecord;
  @property() approvalId='';
  @property({attribute:false}) executionIds:string[]=[];
  @property({type:Boolean}) canExecute=false;
  @property({type:Boolean}) canReadInvestigation=false;
  @property({type:Boolean}) blocked=false;
  @state() private selected='';
  @state() private confirm=false;
  @state() private reportVersion=0;
  @state() private evidenceList: InvestigationEvidence[] = [];
  private execution=new OperationsResource<{execution:ExecutionView}>(this,()=>{this.confirm=false;});
  private report=new OperationsResource<{verification:ReportView}>(this);
  private investigation=new OperationsResource<OutcomeInvestigation>(this,()=>{this.evidenceList=[];},authorizedJson);
  protected willUpdate(changed:Map<string,unknown>) {
    if(changed.has('plan')) {this.execution.reset();this.report.reset();this.investigation.reset();this.selected='';this.reportVersion=0;this.confirm=false;this.evidenceList=[];}
  }
  private async read(id=this.selected) {
    if(!id)return;this.selected=id;this.reportVersion=0;this.report.reset();this.evidenceList=[];
    const result=await this.execution.load(`/action-executions/${encodeURIComponent(id)}`);
    if(result && result.execution.planId===this.plan.id) {
      await this.report.load(`/action-executions/${encodeURIComponent(id)}/verification`);
      if(this.selected===id && this.canReadInvestigation){
        const inv = await this.investigation.load(`/api/investigations/${encodeURIComponent(this.plan.content.investigationId)}`);
        const resIds = resultEvidenceIdsOf(inv?.latestResult?.result);
        const planEvIds = this.plan.content.evidence.map(e => e.id);
        const allIds = [...new Set([...resIds, ...planEvIds])];
        if (inv && allIds.length > 0 && this.selected === id) {
          try {
            const loaded = await Promise.all(allIds.map(eid =>
              authorizedJson<InvestigationEvidence>(`/api/investigations/${encodeURIComponent(inv.id)}/evidence/${encodeURIComponent(eid)}`)));
            if (this.selected === id && this.investigation.data?.id === inv.id) this.evidenceList = loaded;
          } catch {
            if (this.selected === id) this.evidenceList = [];
          }
        }
      }
    } else if(result) this.execution.invalidate('执行不属于当前计划版本。');
  }
  private async execute() {
    if(!this.canExecute||this.blocked||this.execution.locked||this.plan.state!=='approved'||!validRecord(this.plan.content)||!this.approvalId)return;
    this.confirm=false;
    const result=await this.execution.write<{execution:ExecutionView}>(`/action-plans/${encodeURIComponent(this.plan.id)}/versions/${this.plan.version}/execute`,{approvalId:this.approvalId,requestKey:generateUUID()});
    if(result) {this.selected=result.execution.id;this.execution.data=result;this.requestUpdate();}
  }
  private async command(kind:'cancel'|'reconcile') {
    if(!this.selected||!this.canExecute)return;
    const result=await this.execution.write<{execution:ExecutionView}>(`/action-executions/${encodeURIComponent(this.selected)}/${kind}`,{});
    if(result) {this.execution.data=result;this.requestUpdate();await this.report.load(`/action-executions/${encodeURIComponent(this.selected)}/verification`);}
    else if(!this.execution.mutationUnknown&&!this.execution.accessInvalidated) {
      // A rejected receipt check grants no result. Restore the original record
      // with a read so an explicit rejection cannot erase the unknown state.
      const error=this.execution.error;await this.read();
      this.execution.error=kind==='reconcile'?'尚无可核验的原回执，执行结果保持未知。':error;this.requestUpdate();
    }
  }
  private async reopen() {
    const inv=this.investigation.data;if(!inv)return;
    const value=await this.investigation.write<OutcomeInvestigation>(`/api/investigations/${encodeURIComponent(inv.id)}`,{expectedVersion:inv.version,lifecycle:'open'},'PATCH');
    if(value){this.investigation.data=value;this.report.invalidate('调查已重开，原报告不能再用于确认恢复或结案。');this.requestUpdate();}
  }
  private async history(version:number) {
    if(!this.selected||version<1)return;
    const value=await this.report.load(`/action-executions/${encodeURIComponent(this.selected)}/verification/versions/${version}`);
    if(value)this.reportVersion=version;
  }
  render() {
    if(!this.plan)return nothing;
    const x=this.execution,e=x.data?.execution,r=this.report.data?.verification,inv=this.investigation.data;
    const bound=r&&e&&r.executionId===e.id&&r.investigationId===this.plan.content.investigationId&&r.resultVersion===this.plan.content.resultVersion;
    const valid=!this.reportVersion&&bound&&r.planId===this.plan.id&&r.planVersion===this.plan.version&&e.planVersion===this.plan.version&&r.state==='passed'&&e.state==='succeeded'&&validRecord(r)&&inv?.version===r.investigationVersion&&inv?.latestResult?.version===r.resultVersion&&inv.lifecycle==='open';
    return html`<app-card><span slot="header">执行与恢复</span><p>批准不会自动执行。执行状态与业务恢复分别核对，未知结果不重发。</p>
      <div class="toolbar">${this.executionIds.map(id=>html`<button class="btn-ghost" ?disabled=${x.loading||x.writing||x.accessInvalidated} @click=${()=>this.read(id)}>读取执行 ${id}</button>`)}
      ${this.canExecute&&this.plan.state==='approved'?html`<button class="btn-primary" ?disabled=${this.blocked||x.locked||!!e||!validRecord(this.plan.content)||!this.approvalId} @click=${()=>this.confirm=true}>执行当前批准版本</button>`:nothing}
      ${this.selected?html`<button class="btn btn-refresh" ?disabled=${x.loading||x.writing||x.accessInvalidated} @click=${()=>this.read()}>只读刷新原执行</button>`:nothing}</div>
      ${x.loading?html`<p role="status">正在读取原执行…</p>`:nothing}${x.error?html`<p role="alert">${x.error}</p>`:nothing}${x.mutationUnknown?html`<p class="notice warn" role="status">执行操作接受结果未知，禁止重发。请刷新原计划发现已持久化执行，再只读核对。</p>`:nothing}
      ${e?html`<dl><dt>执行绑定版本</dt><dd>v${e.planVersion}${e.planVersion!==this.plan.version?' · 历史版本，仅供核对':''}</dd><dt>执行状态</dt><dd>${operationLabels[e.state]??e.state}</dd><dt>恢复状态</dt><dd>${bound?operationLabels[r.state]??r.state:'尚无可用验证报告'}</dd><dt>取消申请</dt><dd>${e.cancelRequestedAt?'已提出，需核对实际终态':'未提出'}</dd></dl>
      ${e.state==='outcome_unknown'?html`<p class="notice warn">发送结果未知不等于未执行或已取消。只核对原 operation，不创建新行动。</p>`:nothing}
      <div class="toolbar">${this.canExecute&&['queued','prechecking','dispatching','outcome_unknown'].includes(e.state)?html`<button class="btn" ?disabled=${x.locked} @click=${()=>this.command('cancel')}>申请取消原执行</button>`:nothing}
      ${this.canExecute&&e.state==='outcome_unknown'?html`<button class="btn" ?disabled=${x.locked} @click=${()=>this.command('reconcile')}>核对原回执（不重发）</button>`:nothing}</div>
      <details><summary>原执行与回执</summary><pre>${JSON.stringify(e,null,2)}</pre></details>`:html`<p class="muted">尚未选择执行记录；不能据此判断目标是否已执行。</p>`}
    </app-card><app-card><span slot="header">不可变效果报告与人工结案</span>
      ${this.report.loading?html`<p role="status">正在读取报告…</p>`:nothing}${this.report.error?html`<p role="alert">${this.report.error}</p>`:nothing}
      ${r?html`<dl><dt>报告结论</dt><dd>${operationLabels[r.state]??r.state}</dd><dt>版本</dt><dd>v${r.version}</dd><dt>缺失采样</dt><dd>${r.missingSamples}</dd><dt>观测窗口</dt><dd>${r.observedFrom??'未知'} — ${r.observedUntil??'未知'}</dd><dt>有效期至</dt><dd>${r.validUntil}</dd></dl>
      <p class="notice warn">${r.reason??'执行前 120 秒、就绪 60 秒、恢复观察 300 秒、间隔 10 秒。'} 执行返回成功不能替代恢复验证；报告仅证明观测关联。</p>
      ${!valid?html`<p class="notice warn">此报告不能直接用于当前调查结案。历史版本、过期、调查重开或结果变化需重新核验。</p>`:nothing}
      <div class="toolbar"><label>报告历史版本<input aria-label="报告历史版本" type="number" min="1" max=${r.version} .value=${String(this.reportVersion||r.version)} @input=${(event:Event)=>this.reportVersion=Number((event.target as HTMLInputElement).value)}></label><button class="btn" ?disabled=${this.report.locked} @click=${()=>this.history(this.reportVersion||r.version)}>读取历史报告</button><button class="btn btn-refresh" ?disabled=${x.loading||x.writing} @click=${()=>this.read()}>读取最新报告</button></div>
      <details><summary>报告摘要、证据与逐窗采样</summary><pre>${JSON.stringify(r,null,2)}</pre></details>
      ${valid&&inv?.latestResult?html`<investigation-feedback .evidence=${this.evidenceList} .resultEvidenceIds=${resultEvidenceIdsOf(inv.latestResult.result)} .investigationId=${inv.id} .resultId=${inv.latestResult.id} .resultVersion=${inv.latestResult.version} .investigationVersion=${inv.version} .activeRequest=${!!inv.activeRequestId} .actionReport=${r} .readonly=${!this.canExecute} @investigation-feedback-saved=${()=>void this.read()}></investigation-feedback>`:nothing}`:html`<app-empty-state title="尚无可用验证报告" description="缺数据时保持无法确认恢复，不提供虚构结案依据。"></app-empty-state>`}
      ${this.investigation.error?html`<p role="alert">${this.investigation.error}</p>`:nothing}${this.canExecute&&inv&&['closed','archived'].includes(inv.lifecycle)?html`<p>重开后旧恢复确认失效。</p><button class="btn" ?disabled=${this.investigation.locked} @click=${this.reopen}>重新打开调查并使旧确认失效</button>`:nothing}
    </app-card><app-dialog .open=${this.confirm} title="确认执行当前批准版本" @app-dialog-close=${()=>this.confirm=false}><p>${resourceLabel(this.plan.content.target)} · ${this.plan.content.parameters.unit} · v${this.plan.version}</p><p>${this.plan.content.impact}</p>${approvalConditions(this.plan)}<p class="notice warn">${this.plan.content.rollback.description}</p><div slot="footer"><button class="btn" @click=${()=>this.confirm=false}>取消</button><button class="btn-primary" ?disabled=${this.blocked||x.locked} @click=${this.execute}>确认执行一次</button></div></app-dialog>`;
  }
}

/** Investigation-local projection; opens the same canonical plan detail. */
@customElement('investigation-action-list')
export class InvestigationActionList extends LitElement {
  static styles = operationsStyles;
  @property() investigationId = '';
  private page = new OperationsResource<{items: PlanRecord[]; partial: boolean; nextCursor: string | null}>(this);
  protected updated(changed: Map<string, unknown>) {
    if (changed.has('investigationId')) { this.page.reset(); if (this.investigationId) void this.read(); }
  }
  private async read(cursor?: string) {
    const q = new URLSearchParams({investigationId: this.investigationId, limit: '20'});
    if (cursor) q.set('cursor', cursor);
    await this.page.load(`/actions/plans?${q}`);
  }
  render() {
    const p = this.page;
    return html`${p.loading ? html`<p role="status">正在读取关联计划…</p>` : nothing}
      ${p.error ? html`<p role="alert">${p.error}</p>` : nothing}
      ${p.data?.items.map(plan => {
        const href = `/workbench?workspaceTab=actions&plan=${encodeURIComponent(plan.id)}&attentionPlanVersion=${plan.version}&attentionPlanHash=${plan.contentHash}&sourceInvestigation=${encodeURIComponent(this.investigationId)}&returnTo=${encodeURIComponent('/workbench?investigation=' + this.investigationId)}`;
        return html`<p><a href=${href} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, href)}>${plan.content.impact} · V${plan.version}</a> · ${operationLabels[plan.state]}</p>`;
      })}
      ${p.data?.items.length === 0 ? html`<p>当前授权范围内暂无关联计划；无需行动时可继续只读复测。</p>` : nothing}
      ${p.data?.partial ? html`<p>本页仅为部分授权记录。</p>` : nothing}
      ${p.data?.nextCursor ? html`<button class="btn" ?disabled=${p.locked} @click=${() => this.read(p.data!.nextCursor!)}>下一页关联计划</button>` : nothing}
      <button class="btn btn-refresh" ?disabled=${p.locked} @click=${() => this.read()}>刷新关联计划</button>`;
  }
}
