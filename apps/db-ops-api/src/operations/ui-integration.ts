/** B15 thin domain ports. No dispatcher, model invocation or client-supplied registration. */
import { tb, type TbType } from '../validation/typebox-schema.js';
import { decisionSummary } from './decision-summary.js';
import type { FastifyInstance } from 'fastify';
import { ActorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { freezeInvestigationCaller, InvestigationAuthorization } from '../investigations/authorization.js';
import { InvestigationStoreError } from '../investigations/store.js';
import { InvestigationResultStore } from '../investigations/result-schema.js';
import { resultEvidenceIds } from '../investigations/result-schema.js';
import { OperationsError, operationsContentHash } from './contracts.js';
import { assertDemoActionAllowed, assertOperationsEnabled } from './feature-flags.js';
import { approvalAuthority } from './actions/approval-binding.js';
import type { ActionExecutionStore } from './actions/execution-store.js';
import { ActionPlanService } from './actions/plan-service.js';
import { PlanStore, planRows, decodePlanJson } from './actions/plan-store.js';
import { CaseCursorCodec } from './knowledge/search.js';
import { KnowledgeService } from './knowledge/service.js';

export const planDiscoverySchema = tb.strictObject({ planId: tb.string().uuid().optional(), investigationId: tb.string().uuid().optional(),
  state: tb.enum(['draft','pending_approval','approved','rejected','expired','superseded']).optional(),
  limit: tb.coerce.number().int().min(1).max(50).default(20), cursor: tb.string().max(2048).optional() });
export const trustedDraftSchema = tb.strictObject({ investigationId: tb.string().uuid(), resultVersion: tb.number().int().positive(),
  targetId: tb.number().int().positive(), impact: tb.string().trim().min(1).max(2000) });
export const manualCaseBindingSchema = tb.strictObject({ investigationId: tb.string().uuid(), resultVersion: tb.number().int().positive(),
  expectedVersion: tb.number().int().positive(), version: tb.number().int().positive(), contentHash: tb.string().regex(/^[a-f0-9]{64}$/),
  applicabilityConfirmed: tb.literal(true) });
export interface TrustedActionProposal {
  proposal(targetId: number): Promise<Record<string, unknown> & { validUntil: string }>;
}
function parse<T>(schema: TbType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new OperationsError('OPERATIONS_INPUT_INVALID');
  return result.data;
}
export class OperationsUiIntegration {
  constructor(readonly store: PlanStore, readonly plans: ActionPlanService, readonly knowledge: KnowledgeService,
    readonly cursors: CaseCursorCodec, readonly environment?: TrustedActionProposal,
    private readonly contexts = new ActorContextService(), private readonly investigations = new InvestigationAuthorization(), private readonly executions?:ActionExecutionStore) {}
  async discover(caller: ActorContext, input: unknown) {
    const q = parse(planDiscoverySchema, input), { cursor: _cursor, ...filter } = q;
    caller = freezeInvestigationCaller(caller);
    return this.store.transaction(async c => {
      const current = await this.contexts.loadInvestigationActorFrom(c, caller.userId, caller.principalKind ?? 'user', caller.sessionVersion, caller.requestId);
      if (![caller,current].every(a => hasPermission(new Set(a.permissions),'operations:actions:view')))
        throw new OperationsError('OPERATIONS_NOT_FOUND');
      const now = await this.store.now(c), fingerprint = operationsContentHash(filter), authority = operationsContentHash([approvalAuthority(caller),approvalAuthority(current)]);
      const position = q.cursor ? this.cursors.decode(q.cursor, fingerprint, authority, +now) : null;
      if (q.investigationId) {
        const inv = await this.investigations.load(c,q.investigationId);
        await this.investigations.authorize(c,caller,inv,'action-scope');
      }
      // Bounded scan; invisible records contribute no count or identifier. The
      // encrypted continuation is filter/authority bound, never a global ordinal.
      const candidates = await planRows(c, `SELECT id,updated_at FROM action_plans WHERE id>? AND created_at<=?
        ${q.investigationId ? 'AND investigation_id=?' : ''} ${q.planId ? 'AND id=?' : ''} ORDER BY id LIMIT 301 FOR SHARE`,
        [position?.after ?? '', new Date(position?.asOf ?? now), ...(q.investigationId ? [q.investigationId] : []), ...(q.planId ? [q.planId] : [])]);
      const items = []; let scanned = '', consumed = 0;
      for (const row of candidates.slice(0,300)) {
        scanned = row.id; consumed++;
        try {
          const plan = await this.plans.readIn(c,caller,row.id);
          if (q.state && plan.state !== q.state) continue;
          const executions = await planRows(c,'SELECT id,plan_version,state FROM action_executions WHERE plan_id=? ORDER BY created_at DESC LIMIT 20 FOR SHARE',[plan.id]);
          const [approval]=await planRows(c,`SELECT id,status FROM agent_tool_approvals WHERE tool_name='operations_action_plan'
            AND JSON_UNQUOTE(JSON_EXTRACT(args_redacted,'$.planId'))=?
            AND JSON_EXTRACT(args_redacted,'$.version')=?
            AND JSON_UNQUOTE(JSON_EXTRACT(args_redacted,'$.contentHash'))=? ORDER BY id DESC LIMIT 1 FOR SHARE`,[plan.id,plan.version,plan.contentHash]);
          const [target] = plan.content.target.type === 'server' ? await planRows(c,'SELECT label FROM servers WHERE id=? FOR SHARE',[plan.content.target.id]) : [];
          const latestExecution = executions.find(e => Number(e.plan_version) === plan.version);
          const [report] = latestExecution ? await planRows(c, 'SELECT state FROM action_verification_reports WHERE execution_id=? ORDER BY version DESC LIMIT 1 FOR SHARE', [latestExecution.id]) : [];
          items.push({ ...plan, targetName: target?.label || null, updatedAt: new Date(row.updated_at).toISOString(), verificationState: report?.state ?? null, approvalId:approval?String(approval.id):null, executions: executions.map(e => ({id:e.id,planVersion:Number(e.plan_version),state:e.state})) });
          if (items.length === q.limit) break;
        } catch (error) {
          if ((error instanceof OperationsError || error instanceof InvestigationStoreError) && [403,404].includes(error.statusCode)) continue;
          throw error;
        }
      }
      const more = consumed < candidates.length;
      return { items, authorizedCounts: { total: items.length }, countScope: 'page' as const, partial: more,
        nextCursor: more && scanned ? this.cursors.encode({after:scanned,asOf:position?.asOf ?? now.toISOString(),filter:fingerprint,authority,expires:+now+300000}) : null };
    });
  }
  async workspaceAttention(caller: ActorContext, input: unknown) {
    const q = parse(tb.strictObject({ limit:tb.coerce.number().int().min(1).max(50).default(20), cursor:tb.string().max(2048).optional() }), input);
    caller = freezeInvestigationCaller(caller);
    return this.store.transaction(async c => {
      const current = await this.contexts.loadInvestigationActorFrom(c,caller.userId,caller.principalKind ?? 'user',caller.sessionVersion,caller.requestId);
      if (![caller,current].every(a=>hasPermission(new Set(a.permissions),'chat:view'))) throw new OperationsError('OPERATIONS_NOT_FOUND');
      const now=await this.store.now(c), filter=operationsContentHash(['workspace-attention-v1',q.limit]);
      const authority=operationsContentHash([approvalAuthority(caller),approvalAuthority(current)]);
      const position=q.cursor ? this.cursors.decode(q.cursor,filter,authority,+now) : null;
      const candidates=await planRows(c,`SELECT * FROM investigations WHERE id>? AND created_at<=?
        AND lifecycle IN ('open','waiting') ORDER BY id LIMIT 301 FOR SHARE`,[position?.after ?? '',new Date(position?.asOf ?? now)]);
      const items=[]; let after='',consumed=0,unavailable=false;
      for (const row of candidates.slice(0,300)) {
        after=row.id; consumed++;
        try {
          const inv=await this.investigations.load(c,row.id);
          await this.investigations.authorize(c,caller,inv,'content');
          if ((caller.principalKind ?? 'user') !== 'user') continue;
          const [result]=await planRows(c,'SELECT * FROM investigation_results WHERE investigation_id=? ORDER BY version DESC LIMIT 1 FOR SHARE',[inv.id]);
          if(result) await new InvestigationResultStore(undefined,this.investigations).authorizedBindings(c as never,caller,inv,{investigationId:inv.id,requestId:result.request_id,runId:result.run_id},resultEvidenceIds(decodePlanJson(result.result_json)));
          const [creation]=await planRows(c,'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id=? LIMIT 1 FOR SHARE',[inv.id]);
          const context=creation?decodePlanJson(creation.command_snapshot)?.context:null;
          const source={context,investigationId:inv.id,investigationVersion:inv.version,scopeVersion:inv.scopeVersion,
            resultId:result?.id ?? null,resultVersion:result ? Number(result.version) : null,title:row.title,updatedAt:new Date(row.updated_at).toISOString()};
          let action=null;
          if ([caller,current].every(a=>hasPermission(new Set(a.permissions),'operations:actions:view'))) {
            if(this.executions) {
              const executions=await planRows(c,`SELECT e.id FROM action_executions e JOIN action_plans p ON p.id=e.plan_id
                WHERE p.investigation_id=? ORDER BY e.created_at DESC,e.id DESC FOR SHARE`,[inv.id]);
              for(const execution of executions) {
                try { action=await this.executions.attentionIn(c,caller,execution.id);if(action)break; }
                catch(error) {if((error instanceof OperationsError||error instanceof InvestigationStoreError)&&[403,404,409,410,422].includes(error.statusCode))continue;throw error;}
              }
            }
            const plans=await planRows(c,'SELECT id FROM action_plans WHERE investigation_id=? ORDER BY id FOR SHARE',[inv.id]);
            for (const plan of action?[]:plans) {
              try { const next=await this.plans.attentionIn(c,caller,plan.id); if(next){ action=next;break;} }
              catch(error) {
                if (!(error instanceof OperationsError || error instanceof InvestigationStoreError)) throw error;
                if ([403,404,409,410,422].includes(error.statusCode)) continue;
                if (error.statusCode===503) {unavailable=true;continue;}
                throw error;
              }
            }
          }
          if (action) {
            if(action.kind==='continue')await this.investigations.authorize(c,caller,inv,'patch');
            const [bound]=await planRows(c,'SELECT * FROM investigation_results WHERE investigation_id=? AND version=? FOR SHARE',[inv.id,action.plan.content.resultVersion]);
            // The selected plan can bind an older result than the investigation head.
            // Authorize that exact result's evidence before projecting any text.
            const boundResult=bound ? decodePlanJson(bound.result_json) : null;
            const evidenceIds=boundResult ? resultEvidenceIds(boundResult) : [];
            if(bound) await new InvestigationResultStore(undefined,this.investigations).authorizedBindings(c as never,caller,inv,
              {investigationId:inv.id,requestId:bound.request_id,runId:bound.run_id},evidenceIds);
            const [planHead]=await planRows(c,'SELECT updated_at FROM action_plans WHERE id=? FOR SHARE',[action.plan.id]);
            const [target]=await planRows(c,'SELECT label FROM servers WHERE id=? FOR SHARE',[action.plan.content.target.id]);
            const summary=decisionSummary({result:boundResult,resultId:bound?.id ?? null,resultVersion:bound ? Number(bound.version) : null,
              evidenceIds,asOf:bound?.created_at ? new Date(bound.created_at).toISOString() : null,plan:action.plan,displayName:target?.label ?? null});
            items.push({...source,decisionSummary:summary,planUpdatedAt:planHead?.updated_at ? new Date(planHead.updated_at).toISOString() : null,
            expiresAt:action.plan.content.validUntil,resultId:bound?.id ?? null,kind:action.kind,planId:action.plan.id,planVersion:action.plan.version,
            planHash:action.plan.contentHash,approvalId:action.approvalId,executionId:action.executionId,
            reportId:'reportId' in action?action.reportId:null,reportVersion:'reportVersion' in action?action.reportVersion:null,
            resultVersion:action.plan.content.resultVersion});
          } else if (!row.active_request_id && row.problem_status!=='resolved') {
            await this.investigations.authorize(c,caller,inv,'patch');
            items.push({...source,decisionSummary:decisionSummary({result:result ? decodePlanJson(result.result_json) : null,
              resultId:result?.id ?? null,resultVersion:result ? Number(result.version) : null,
              evidenceIds:result ? resultEvidenceIds(decodePlanJson(result.result_json)) : [],
              asOf:result?.created_at ? new Date(result.created_at).toISOString() : null}),planUpdatedAt:null,expiresAt:null,kind:'continue' as const,planId:null,planVersion:null,planHash:null,approvalId:null,executionId:null});
          }
          if(items.length===q.limit)break;
        } catch(error) {
          if ((error instanceof InvestigationStoreError || error instanceof OperationsError) && [403,404].includes(error.statusCode)) continue;
          throw error;
        }
      }
      return {items,unavailable,countScope:'page' as const,nextCursor:consumed<candidates.length&&after
        ? this.cursors.encode({after,asOf:position?.asOf ?? now.toISOString(),filter,authority,expires:+now+300000}):null};
    });
  }
  async executionContext(caller:ActorContext,id:string) {
    if(!this.executions||!tb.uuid().safeParse(id).success)throw new OperationsError('OPERATIONS_INPUT_INVALID');
    caller=freezeInvestigationCaller(caller);
    return this.store.transaction(c=>this.executions!.contextIn(c,caller,id));
  }
  async draft(caller: ActorContext, input: unknown) {
    const q = parse(trustedDraftSchema,input);
    const flags = this.plans.currentFlags();
    assertOperationsEnabled(flags, 'plans');
    assertDemoActionAllowed(flags, 'restart_demo_service');
    if (!this.environment) throw new OperationsError('OPERATIONS_DEPENDENCY_UNAVAILABLE');
    const material = await this.store.transaction(async c => {
      const inv = await this.investigations.load(c,q.investigationId);
      await this.investigations.authorize(c,caller,inv,'continue');
      if (!inv.resources.some(r => r.type === 'server' && r.id === q.targetId)) throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
      const [result] = await planRows(c,'SELECT * FROM investigation_results WHERE investigation_id=? ORDER BY version DESC LIMIT 1 FOR SHARE',[q.investigationId]);
      if (Number(result?.version) !== q.resultVersion) throw new OperationsError('OPERATIONS_VERSION_CONFLICT');
      const ids = resultEvidenceIds(decodePlanJson(result.result_json));
      if (!ids.length || ids.length>100) throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
      const evidence = [];
      for (const id of ids) {
        const [proof] = await planRows(c,`SELECT * FROM investigation_evidence WHERE id=? AND investigation_id=? AND request_id=? AND run_id=?
          AND expired_at IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR SHARE`,[id,q.investigationId,result.request_id,result.run_id]);
        if (!proof) throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
        evidence.push({id,version:1,hash:proof.content_hash,validUntil:new Date(proof.expires_at).toISOString()});
      }
      return evidence;
    });
    const { validUntil, ...registration } = await this.environment.proposal(q.targetId);
    const proposedTool = (registration as { tool?: { name?: unknown } }).tool?.name;
    if (typeof proposedTool === 'string') assertDemoActionAllowed(this.plans.currentFlags(), proposedTool);
    const lifetime = Math.min(600000,Date.parse(validUntil)-Date.now(),...material.map(e=>Date.parse(e.validUntil)-Date.now()));
    if (lifetime<1000) throw new OperationsError('OPERATIONS_EXPIRED');
    // create() repeats latest result/source/full ACL/environment validation under
    // its own atomic write transaction; these read facts never grant authority.
    return this.plans.create(caller,{...registration,schemaVersion:1,investigationId:q.investigationId,
      resultVersion:q.resultVersion,target:{type:'server',id:q.targetId},impact:q.impact,evidence:material,relations:[],baselines:[]},Math.floor(lifetime)-500);
  }
}
export async function registerOperationsUiRoutes(app: FastifyInstance, verify: (r:any,p:any)=>Promise<unknown>, service: OperationsUiIntegration) {
  await app.register(async scope => {
    scope.addHook('preHandler',verify);
    scope.addHook('onRequest',async(_r,p)=>{p.header('Cache-Control','private, no-store');});
    scope.setErrorHandler((error,_r,p)=>p.code(error instanceof OperationsError || error instanceof InvestigationStoreError ? error.statusCode : 503)
      .send({reasonCode:error instanceof OperationsError || error instanceof InvestigationStoreError ? error.code : 'OPERATIONS_DEPENDENCY_UNAVAILABLE'}));
    const actor = (r:any):ActorContext => { if(!r.user)throw new OperationsError('OPERATIONS_FORBIDDEN');return r.user; };
    scope.get('/api/operations/actions/execution-context/:id',r=>service.executionContext(actor(r),(r.params as {id:string}).id));
    scope.get('/api/operations/workspace-attention', r=>service.workspaceAttention(actor(r),r.query));
    scope.get('/api/operations/actions/plans', r=>service.discover(actor(r),r.query));
    scope.post('/api/operations/actions/drafts',async(r,p)=>p.code(201).send({plan:await service.draft(actor(r),r.body)}));
    scope.post('/api/operations/knowledge/:id/bind',async(r,p)=>p.code(201).send(await service.knowledge.bind(actor(r),(r.params as any).id,parse(manualCaseBindingSchema,r.body))));
  });
}
