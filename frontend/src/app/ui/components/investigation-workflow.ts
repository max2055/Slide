import {LitElement,css,html,nothing} from 'lit';
import {customElement,property,state} from 'lit/decorators.js';
import {investigationApi,InvestigationApiError,investigationErrorText} from '../controllers/investigation-api.ts';
import {operationsStyles} from '../views/operations-styles.ts';
import {displayTime} from '../views/diagnosis-presentation.ts';
import type {InvestigationCreateRequest} from '../../../api/generated/public-api.ts';
import {currentUserId} from '../controllers/operations-api.ts';
import { friendlyResourceName } from '../controllers/investigations.ts';
import { generateUUID } from '../uuid.ts';
import './app-card.ts';import './app-badge.ts';import './app-form-field.ts';
export interface WorkflowDisposalCandidate {
  operationId: string;
  approvalRequestId: number;
  instanceId: number;
  targetDatabase: string | null;
  expectedTargetDatabase: string | null;
  targetMatches: boolean;
  authorizationSource: string | null;
  riskLevel: string | null;
  completedAt: string;
  actorId: string;
}
export interface RetestRecoveryPrefill {
  evidenceId: string;
  from: string;
  to: string;
  receiptId?: string;
  disposalOperationId?: string | null;
}
export interface WorkflowPage {
  canOperate?:boolean;investigationId:string;version:number;scopeVersion:string;resources:InvestigationCreateRequest['resourceRefs'];
  suggestions:Array<{relationId:string;version:number;hash:string;resource:{type:'instance'|'server'|'network_device';id:number};origin:string;state:string;relationType:string;observedAt:string;validUntil:string|null}>;
  disposalCandidates?:WorkflowDisposalCandidate[];
  partial:boolean;receipts:Array<{
    id:string;kind:string;version:number;scopeVersion:string;conclusion?:string;from?:string;to?:string;gaps?:string[];createdAt:string;observations?:unknown[];
    evidenceId?:string|null;disposalOperationId?:string|null;disposal?:Record<string,unknown>;
    recoveryCriterion?:{operator?:string;threshold?:number;source?:string;confirmedBy?:number|null;metricId?:string|null}|null;
    verificationLayers?:{
      disposalLinkage?:{kind?:string;status?:string;note?:string};
      metricObservation?:{status?:string;sampleCount?:number;metricId?:string;unit?:string};
      businessVerification?:{kind?:string;status?:string;note?:string};
    };
  }>;nextBefore:number|null;
}
const labels={recovered:'恢复',not_improved:'未改善',insufficient_evidence:'证据不足'};
const operatorLabels:Record<string,string>={lte:'<=',lt:'<',gte:'>=',gt:'>'};
const localDate=(value:string)=>value?new Date(Date.parse(value)-new Date(value).getTimezoneOffset()*60000).toISOString().slice(0,23):'';
@customElement('investigation-workflow')
export class InvestigationWorkflowView extends LitElement {
  static styles=[operationsStyles, css`
    .wf-intro { margin:0 0 14px; font-size:12.5px; color:var(--muted); line-height:1.55; }
    .wf-sections { display:grid; gap:14px; }
    .wf-section { padding:12px 14px; border:1px solid var(--border); border-radius:8px; background:#fafbfd; display:grid; gap:10px; }
    .wf-section h3 { margin:0; font-size:13px; font-weight:600; color:var(--text-strong); }
    .wf-section p { margin:0; font-size:12.5px; color:var(--muted-strong); line-height:1.55; }
    .wf-scope-list { margin:0; padding:0; list-style:none; display:flex; flex-wrap:wrap; gap:8px; }
    .wf-scope-item { display:inline-flex; align-items:center; gap:8px; padding:5px 10px; border-radius:6px; border:1px solid var(--border); background:var(--card); font-size:12.5px; color:var(--text-strong); }
    .wf-scope-ref { font-family:var(--font-mono,monospace); font-weight:600; font-size:12px; }
    .wf-confirm-bar { padding-top:10px; border-top:1px solid var(--border); display:grid; gap:10px; justify-items:start; }
    .wf-time-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
    .wf-disposal-box { padding:10px 12px; border:1px solid var(--border); border-radius:6px; background:var(--card); display:grid; gap:10px; }
    .wf-disposal-basis { padding:8px 10px; border:1px solid var(--border); border-radius:6px; background:#f8fafc; font-size:12px; color:var(--text-strong); display:grid; gap:4px; }
    .wf-disposal-warn { color:#b45309; font-weight:500; }
    .wf-receipt-meta { display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:12px; color:var(--muted-strong); margin:4px 0; }
    .wf-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
    .wf-recovered-banner {
      display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;
      padding:10px 12px; border:1px solid color-mix(in srgb, var(--ok) 35%, var(--border));
      border-radius:6px; background:var(--ok-subtle, #ecfdf5); font-size:12.5px; color:var(--text-strong);
    }
    .wf-receipt { border:1px solid var(--border); border-radius:6px; background:var(--card); padding:0 12px; }
    .wf-receipt > summary { padding:8px 0; font-size:12.5px; font-weight:500; color:var(--text-strong); }
    .wf-receipt pre { margin:8px 0 10px; padding:8px 10px; border-radius:6px; background:#0f172a; color:#f1f5f9; font-size:11.5px; max-height:220px; overflow:auto; }
    @media(max-width:720px) { .wf-time-grid { grid-template-columns:minmax(0,1fr); } }
  `];
  @property() investigationId='';
  @property({type:Number}) version=0;
  @property({attribute:false}) eventIds:number[]=[];
  @property() originUntil='';
  @property({type:Boolean}) active=false;
  @property({type:Boolean}) readonly=false;
  @property({attribute:false}) resourceNames: Record<string, string> = {};
  @state() private accessWithdrawn=false;
  @state() private data:WorkflowPage|null=null;
  @state() private selected:string[]=[];
  @state() private removed:string[]=[];
  @state() private scopeConfirmed=false;
  @state() private retestConfirmed=false;
  @state() private eventId=0;
  @state() private from='';
  @state() private to='';
  @state() private disposalOperationId='';
  @state() private criterionOperator:''|'lte'|'lt'|'gte'|'gt'='';
  @state() private criterionThreshold='';
  @state() private busy=false;
  @state() private loading=false;
  @state() private error='';
  @state() private pending:{kind:'scope'|'retest';body:unknown;key:string}|null=null;
  private ownerKey='';
  private epoch=0;private readOrdinal=0;
  private storageKey(){return this.ownerKey||=( `slide-investigation-workflow:${currentUserId()??'unknown'}:${this.investigationId}`);}
  private erase=()=>{try{sessionStorage.removeItem(this.storageKey());}catch{}this.ownerKey='';this.epoch++;this.readOrdinal++;this.data=null;this.selected=[];this.removed=[];this.pending=null;this.scopeConfirmed=false;this.retestConfirmed=false;this.from='';this.to='';this.disposalOperationId='';this.criterionOperator='';this.criterionThreshold='';this.error='权限或登录状态已变化，请重新打开调查核验。';this.accessWithdrawn=true;this.busy=false;this.loading=false;};
  connectedCallback(){super.connectedCallback();window.addEventListener('slide-session-expired',this.erase);window.addEventListener('slide-permissions-loaded',this.erase);}
  disconnectedCallback(){this.epoch++;this.readOrdinal++;window.removeEventListener('slide-session-expired',this.erase);window.removeEventListener('slide-permissions-loaded',this.erase);super.disconnectedCallback();}
  protected updated(changed:Map<string,unknown>){
    if(changed.has('investigationId')){
      this.ownerKey='';this.epoch++;this.data=null;this.pending=null;this.selected=[];this.removed=[];this.scopeConfirmed=false;this.retestConfirmed=false;this.disposalOperationId='';this.criterionOperator='';this.criterionThreshold='';this.eventId=this.eventIds[0]??0;this.window();
      try{const saved=JSON.parse(sessionStorage.getItem(this.storageKey())||'null');if(saved&&['scope','retest'].includes(saved.kind)&&typeof saved.key==='string'&&saved.body&&typeof saved.body==='object')this.pending=saved;}catch{this.error='未能读取原请求标识，暂不提交新请求。';this.accessWithdrawn=true;}
      void this.load();
    }else if(changed.has('version')&&!this.busy)void this.load();
  }
  private window(){const now=Date.now();this.to=new Date(now).toISOString();this.from=new Date(Math.max(Date.parse(this.originUntil)||now-300000,now-86400000)).toISOString();}
  private get retestInputsReady(): boolean {
    if (!this.retestConfirmed || !this.eventId || !this.from || !this.to) return false;
    const disposalId = this.disposalOperationId.trim();
    if (!disposalId) return true;
    const thresholdNum = Number(this.criterionThreshold);
    return Boolean(
      this.criterionOperator
      && this.criterionThreshold.trim() !== ''
      && Number.isFinite(thresholdNum),
    );
  }
  private async load(before?:number){
    if(!this.investigationId)return;const epoch=this.epoch,ordinal=++this.readOrdinal;this.loading=true;
    try{const value=await investigationApi<WorkflowPage>(`/${encodeURIComponent(this.investigationId)}/workflow${before?`?before=${before}`:''}`);
      if(epoch===this.epoch&&ordinal===this.readOrdinal){
        const identity=(v:WorkflowPage)=>JSON.stringify([v.scopeVersion,v.suggestions.map(s=>[s.relationId,s.version,s.hash])]);
        if(this.data&&!this.pending&&identity(this.data)!==identity(value)){this.selected=[];this.removed=[];this.scopeConfirmed=false;this.retestConfirmed=false;this.disposalOperationId='';this.criterionOperator='';this.criterionThreshold='';}
        this.accessWithdrawn=false;this.error='';
        this.data=before&&this.data?{...value,receipts:[...this.data.receipts,...value.receipts]}:value;
      }
    }catch(e){if(epoch===this.epoch&&ordinal===this.readOrdinal){if(e instanceof InvestigationApiError&&[401,403,404].includes(e.status))this.erase();else this.error=investigationErrorText(e);}}
    finally{if(epoch===this.epoch&&ordinal===this.readOrdinal)this.loading=false;}
  }
  private async send(kind:'scope'|'retest'){
    if(!currentUserId()||this.busy||this.readonly||this.accessWithdrawn||this.data?.canOperate===false||this.active||!this.data||this.pending&&this.pending.kind!==kind)return;
    if(!this.pending){
      if(kind==='scope'&&(!this.scopeConfirmed||!this.selected.length&&!this.removed.length)||kind==='retest'&&!this.retestInputsReady)return;
      const disposalId = this.disposalOperationId.trim();
      const retestBody: Record<string, unknown> = {
        expectedVersion: this.version,
        eventId: this.eventId,
        from: this.from,
        to: this.to,
        confirmed: true,
      };
      if (disposalId) {
        retestBody.disposalOperationId = disposalId;
        retestBody.recoveryCriterion = {
          operator: this.criterionOperator,
          threshold: Number(this.criterionThreshold),
        };
      }
      const body=kind==='scope'?{expectedVersion:this.version,confirmed:true,add:this.data.suggestions.filter(s=>this.selected.includes(s.relationId)).map(s=>({relationId:s.relationId,version:s.version,hash:s.hash})),remove:this.data.resources.filter(r=>this.removed.includes(`${r.type}:${r.id}`)).map(({type,id})=>({type,id}))}
        :retestBody;
      this.pending={kind,body,key:generateUUID()};
      try{sessionStorage.setItem(this.storageKey(),JSON.stringify(this.pending));}catch{this.pending=null;this.error='无法保存原请求标识，未提交。';return;}
    }
    const pending=this.pending,epoch=this.epoch;this.busy=true;this.error='';
    try{await investigationApi(`/${encodeURIComponent(this.investigationId)}/${kind}`,{method:'POST',headers:{'Idempotency-Key':pending.key},body:JSON.stringify(pending.body)});
      if(epoch!==this.epoch)return;sessionStorage.removeItem(this.storageKey());this.pending=null;this.scopeConfirmed=false;this.retestConfirmed=false;this.selected=[];this.removed=[];
      if (kind === 'retest') { this.disposalOperationId=''; this.criterionOperator=''; this.criterionThreshold=''; }
      await this.load();this.dispatchEvent(new CustomEvent('investigation-workflow-saved',{bubbles:true,composed:true}));
    }catch(e){if(epoch!==this.epoch)return;
      if(e instanceof InvestigationApiError&&e.status<500){sessionStorage.removeItem(this.storageKey());this.pending=null;if([401,403,404].includes(e.status))this.erase();else this.error=investigationErrorText(e);}
      else this.error='提交结果未知，请核对原请求；不会使用新标识重复提交。';
    }finally{if(epoch===this.epoch)this.busy=false;}
  }
  private triggerRecoveryConfirmClose(receipt: WorkflowPage['receipts'][number]) {
    if (!receipt.evidenceId || !receipt.from || !receipt.to) return;
    this.dispatchEvent(new CustomEvent<RetestRecoveryPrefill>('investigation-retest-confirm-close', {
      bubbles: true,
      composed: true,
      detail: {
        evidenceId: receipt.evidenceId,
        from: receipt.from,
        to: receipt.to,
        receiptId: receipt.id,
        disposalOperationId: receipt.disposalOperationId ?? null,
      },
    }));
  }
  render(){const locked=this.busy||!!this.pending||this.readonly||this.accessWithdrawn||this.data?.canOperate===false||this.active,d=this.data;
    const canConfirmRecovered = !this.readonly && !this.active && !this.accessWithdrawn && this.data?.canOperate !== false;
    // Only the latest retest receipt on the current scopeVersion can authorize recovery confirm-close
    // (never skip a newer not_improved / insufficient_evidence receipt to surface a stale recovered one).
    const latestRetestReceipt = d?.receipts.find(r => r.kind === 'retest');
    const latestRecoveredReceipt = latestRetestReceipt
      && latestRetestReceipt.conclusion === 'recovered'
      && Boolean(latestRetestReceipt.evidenceId)
      && Boolean(latestRetestReceipt.from)
      && Boolean(latestRetestReceipt.to)
      && (!d?.scopeVersion || !latestRetestReceipt.scopeVersion || latestRetestReceipt.scopeVersion === d.scopeVersion)
      ? latestRetestReceipt
      : undefined;
    const hasEditableScope = Boolean(d && (d.suggestions.length > 0 || d.resources.some(r => r.role !== 'primary') || this.pending?.kind === 'scope'));
    return html`<app-card>
      <span slot="header">关联范围与无行动复测</span>
      <button slot="header" class="btn btn-refresh" ?disabled=${this.busy} @click=${()=>this.load()}>刷新范围与复测记录</button>
      <p class="wf-intro">确认范围后只影响后续调查；无行动复测读取原事件规则与后续正式观测，不执行变更、不关闭事件。</p>
      ${this.error?html`<p role="alert">${this.error}</p>`:nothing}${this.loading?html`<p class="muted" role="status">正在核对原记录…</p>`:nothing}
      ${d?html`<div class="wf-sections">
        <section class="wf-section">
          <h3>当前调查范围</h3>
          <ul class="wf-scope-list">${d.resources.map(r=>{const label=friendlyResourceName(r,this.resourceNames);return html`<li class="wf-scope-item">
            <span class="wf-scope-ref" title=${`${r.type}:${r.id}`}>${label}</span>
            ${r.role==='primary'?html`<app-badge variant="info">主对象</app-badge>`:html`<label class="check"><input aria-label=${`移除关联对象 ${label}`} type="checkbox" .checked=${this.removed.includes(`${r.type}:${r.id}`)} ?disabled=${locked} @change=${(e:Event)=>{const key=`${r.type}:${r.id}`;this.removed=(e.target as HTMLInputElement).checked?[...this.removed,key]:this.removed.filter(k=>k!==key);this.scopeConfirmed=false;}}>下一范围移除此关联对象</label>`}
          </li>`;})}</ul>
          ${d.suggestions.length?html`
            <h3 style="margin-top:4px;">有来源的关联建议</h3>
            ${d.suggestions.map(s=>{const label=friendlyResourceName(s.resource,this.resourceNames);return html`<app-form-field label=${label} hint=${`来源：${s.origin} · ${s.relationType} · ${s.state==='confirmed'?'关系已确认':'建议关系，纳入不代表事实确认'} · ${displayTime(s.observedAt)}`}><label class="check"><input aria-label=${`纳入关联对象 ${label}`} type="checkbox" .checked=${this.selected.includes(s.relationId)} ?disabled=${locked} @change=${(e:Event)=>{this.selected=(e.target as HTMLInputElement).checked?[...this.selected,s.relationId]:this.selected.filter(k=>k!==s.relationId);this.scopeConfirmed=false;}}>纳入下一调查范围</label></app-form-field>`;})}
          `:html`<p>暂无可用的授权关联建议，不自动添加对象。</p>`}
          ${d.partial?html`<p>仅展示当前有界关联页，不推定已枚举全部关系。</p>`:nothing}
          ${hasEditableScope ? html`
            <div class="wf-confirm-bar">
              <label class="check"><input aria-label="确认关联范围变化" type="checkbox" .checked=${this.scopeConfirmed} ?disabled=${locked} @change=${(e:Event)=>this.scopeConfirmed=(e.target as HTMLInputElement).checked}><span>确认所选加入/移除；原请求与结果保留，旧批准不适用于新范围。</span></label>
              <button class="btn-primary btn-sm" ?disabled=${this.busy||this.readonly||this.accessWithdrawn||this.data?.canOperate===false||this.active||!this.pending&&(!this.scopeConfirmed||!this.selected.length&&!this.removed.length)||!!this.pending&&this.pending.kind!=='scope'} @click=${()=>this.send('scope')}>${this.pending?.kind==='scope'?'核对原范围提交':'保存确认的范围'}</button>
            </div>
          ` : nothing}
        </section>

        <section class="wf-section">
          <h3>后续观测与处置后复测</h3>
          ${this.eventIds.length?(() => {
            const hasInstanceResource = d.resources.some(r => r.type === 'instance');
            const candidates = d.disposalCandidates ?? [];
            const trimmedDisposal = this.disposalOperationId.trim();
            const hasDisposal = Boolean(trimmedDisposal);
            const selectedCandidate = hasDisposal ? candidates.find(c => c.operationId === trimmedDisposal) : undefined;
            return html`
            <app-form-field label="原事件规则"><select aria-label="原事件规则" .value=${String(this.eventId)} ?disabled=${locked} @change=${(e:Event)=>{this.eventId=Number((e.target as HTMLSelectElement).value);this.retestConfirmed=false;}}>${this.eventIds.map(id=>html`<option value=${id}>原事件 ${id} 的固定规则</option>`)}</select></app-form-field>
            <div class="wf-time-grid">
              ${(['from','to'] as const).map(field=>html`<app-form-field label=${field==='from'?'复测开始时间':'复测结束时间'}><input aria-label=${field==='from'?'复测开始时间':'复测结束时间'} type="datetime-local" step="0.001" .value=${localDate(this[field])} ?disabled=${locked} @input=${(e:Event)=>{const value=(e.target as HTMLInputElement).value;this[field]=value&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():'';this.retestConfirmed=false;}}></app-form-field>`)}
            </div>
            ${hasInstanceResource ? html`
              <div class="wf-disposal-box">
                <app-form-field label="关联已授权 SQL 处置（可选）" hint="留空时执行无行动观测（不会签发恢复证明）；绑定已提交成功的 SQL 处置并明确确认判据后，服务端将核验目标库、完成时间与处置后指标。">
                  <select aria-label="选择已授权 SQL 处置操作" .value=${selectedCandidate ? selectedCandidate.operationId : ''} ?disabled=${locked} @change=${(e:Event)=>{this.disposalOperationId=(e.target as HTMLSelectElement).value;this.retestConfirmed=false;}}>
                    <option value="">不绑定处置（仅无行动观测）</option>
                    ${candidates.map(c => html`<option value=${c.operationId}>操作 ${c.operationId} · 审批 #${c.approvalRequestId} · 库 ${c.targetDatabase ?? '未指定'}${c.targetMatches ? '' : '（与目标库不匹配）'} · ${displayTime(c.completedAt)}</option>`)}
                  </select>
                </app-form-field>
                <app-form-field label="处置操作号" hint="可从上方选择或直接粘贴已完成 SQL 变更的操作号；未绑定处置时留空。">
                  <input aria-label="处置操作号" type="text" placeholder="留空表示无行动观测" .value=${this.disposalOperationId} ?disabled=${locked} @input=${(e:Event)=>{this.disposalOperationId=(e.target as HTMLInputElement).value;this.retestConfirmed=false;}}>
                </app-form-field>
                ${selectedCandidate ? html`
                  <div class="wf-disposal-basis" role="note">
                    <div><strong>处置依据</strong> · 操作号 ${selectedCandidate.operationId} · 审批单 #${selectedCandidate.approvalRequestId} · 实例 #${selectedCandidate.instanceId}</div>
                    <div>目标库：${selectedCandidate.targetDatabase ?? '未记录'}（期望：${selectedCandidate.expectedTargetDatabase ?? '未限定'}） · 授权来源：${selectedCandidate.authorizationSource ?? '未知'} · 完成时间：${displayTime(selectedCandidate.completedAt)}</div>
                    ${!selectedCandidate.targetMatches ? html`<div class="wf-disposal-warn">该 SQL 处置的目标库与当前调查目标库不一致，服务端将拒绝将其作为有效处置依据。</div>` : nothing}
                  </div>
                ` : nothing}
                <div class="wf-time-grid">
                  <app-form-field label="恢复判据比较符" hint="绑定 SQL 处置时须由操作员明确确认判据（同一处置不支持事后放宽阈值）">
                    <select aria-label="恢复判据比较符" .value=${this.criterionOperator} ?disabled=${locked || !hasDisposal} @change=${(e:Event)=>{this.criterionOperator=(e.target as HTMLSelectElement).value as ''|'lte'|'lt'|'gte'|'gt';this.retestConfirmed=false;}}>
                      <option value="">请选择比较符</option>
                      <option value="lte">&lt;=（小于等于）</option>
                      <option value="lt">&lt;（小于）</option>
                      <option value="gte">&gt;=（大于等于）</option>
                      <option value="gt">&gt;（大于）</option>
                    </select>
                  </app-form-field>
                  <app-form-field label="恢复判据阈值">
                    <input aria-label="恢复判据阈值" type="number" step="any" placeholder="例如 100" .value=${this.criterionThreshold} ?disabled=${locked || !hasDisposal} @input=${(e:Event)=>{this.criterionThreshold=(e.target as HTMLInputElement).value;this.retestConfirmed=false;}}>
                  </app-form-field>
                </div>
              </div>
            ` : nothing}
            <p class="muted">复测窗口：${displayTime(this.from)} — ${displayTime(this.to)}（缺测、处置前样本或未核验处置均记为证据不足）</p>
            <label class="check"><input aria-label=${hasDisposal ? '确认处置后复测窗口与判据' : '确认无行动复测窗口'} type="checkbox" .checked=${this.retestConfirmed} ?disabled=${locked} @change=${(e:Event)=>this.retestConfirmed=(e.target as HTMLInputElement).checked}><span>${hasDisposal ? '确认按所选授权处置与恢复判据读取此后续窗口；不执行变更、不自动关闭事件。' : '确认读取此后续窗口；调查恢复状态与原事件状态分别保留。'}</span></label>
            <div class="wf-actions">
              <button class="btn-primary btn-sm" ?disabled=${this.busy||this.readonly||this.accessWithdrawn||this.data?.canOperate===false||this.active||!this.pending&&!this.retestInputsReady||!!this.pending&&this.pending.kind!=='retest'} @click=${()=>this.send('retest')}>${this.pending?.kind==='retest'?'核对原复测提交':(hasDisposal?'按处置与判据复测':'按后续观测复测')}</button>
              <button class="btn btn-sm" ?disabled=${locked} @click=${()=>{this.window();this.retestConfirmed=false;}}>使用原窗口之后至现在</button>
            </div>`;
          })():html`<p>未关联可核验的原资源事件规则；此处不凭空设置阈值。平台异常请使用其原异常复测入口。</p>`}
          ${this.active?html`<p role="status">本轮执行中，范围与复测等待其结束；正式采集和事件保持原状态。</p>`:nothing}
        </section>

        <section class="wf-section">
          <h3>原范围与复测回执</h3>
          ${latestRecoveredReceipt && canConfirmRecovered ? html`
            <div class="wf-recovered-banner" role="status">
              <span>最新复测回执已观测到恢复（证据 <code>${latestRecoveredReceipt.evidenceId}</code>），可一键带入证据与时间窗口完成人工确认并关单。</span>
              <button type="button" class="btn-primary btn-sm" @click=${() => this.triggerRecoveryConfirmClose(latestRecoveredReceipt)}>基于本次复测确认恢复并关闭</button>
            </div>
          ` : nothing}
          ${d.receipts.length?d.receipts.map(r=>{
            const canUseReceipt = Boolean(canConfirmRecovered && latestRecoveredReceipt && r.id === latestRecoveredReceipt.id);
            return html`<details class="wf-receipt"><summary>${r.kind==='scope'?'范围确认':`${labels[r.conclusion as keyof typeof labels]??'待核对'}（观测结论，人工确认另记）`} · 调查 V${r.version} · ${displayTime(r.createdAt)}</summary><p>${r.from&&r.to?`${displayTime(r.from)} — ${displayTime(r.to)} · `:''}${r.observations?.length??0} 条观测</p>${r.kind==='retest'?html`<div class="wf-receipt-meta">
            ${r.disposalOperationId?html`<span>处置操作：${r.disposalOperationId}</span>`:html`<span>处置操作：未绑定</span>`}
            ${r.recoveryCriterion?.operator!==undefined&&r.recoveryCriterion?.threshold!==undefined?html`<span>判据：${operatorLabels[r.recoveryCriterion.operator]??r.recoveryCriterion.operator} ${r.recoveryCriterion.threshold}（来源：${r.recoveryCriterion.source==='operator_confirmed'?'操作员确认':'规则'}${r.recoveryCriterion.confirmedBy?` #${r.recoveryCriterion.confirmedBy}`:''}）</span>`:nothing}
            ${r.verificationLayers?.disposalLinkage?.status?html`<span>处置核对：${r.verificationLayers.disposalLinkage.status==='linked'?'已核对处置':'未核对'}</span>`:nothing}
            ${r.verificationLayers?.businessVerification?.status?html`<span>业务复测：${r.verificationLayers.businessVerification.status==='passed'?'已通过':r.verificationLayers.businessVerification.status==='not_improved'?'未改善':'待独立业务复核'}</span>`:nothing}
            ${r.evidenceId?html`<span>恢复观测证据：${r.evidenceId}</span>`:html`<span>未签发恢复证据</span>`}
          </div>`:nothing}${canUseReceipt ? html`<div class="wf-actions" style="margin:6px 0;"><button type="button" class="btn-primary btn-sm" @click=${() => this.triggerRecoveryConfirmClose(r)}>基于本次复测确认恢复并关闭</button></div>` : nothing}${r.gaps?.map(g=>html`<p>${g}</p>`)}<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${JSON.stringify(r,null,2)}</pre></details>`;
          }):html`<p>暂无范围或复测回执；分析结束不代表业务已恢复。</p>`}
          ${d.nextBefore?html`<div><button class="btn btn-sm" ?disabled=${this.loading} @click=${()=>this.load(d.nextBefore!)}>加载更早范围与复测记录</button></div>`:nothing}
        </section>
      </div>`:nothing}
    </app-card>`;
  }
}
