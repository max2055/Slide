import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { ActorContextService, type ActorContext } from '../auth/actor-context.js';
import { ChatDatabaseService, type ChatMessageRecord } from '../chat-database-service.js';
import { databaseService } from '../database-service.js';
import { recordMessageParts } from '../adapter/message-parts.js';
import { CanonicalStore } from '../adapter/canonical-store.js';
import type { TransactionConnection, OutboxInput } from '../workflows/outbox-service.js';
import { InvestigationAuthorization, freezeInvestigationCaller, type InvestigationAuthoritySnapshot } from './authorization.js';
import { investigationBudgetConfiguration, type InvestigationBudgetConfiguration } from './budget-configuration.js';
import { loadVerifiedLegacyDomainPolicy, MysqlInvestigationBudgetLedger, type BudgetPolicy } from './budget-ledger.js';
import { assertContinuationDeadline } from './continuation.js';
import { InvestigationEffectiveBudgetService, resolveAdmissionConfiguration, type InvestigationAdmissionConfiguration } from './effective-budget.js';
import { InvestigationEvidenceStore } from './evidence-store.js';
import { freezeExecutionAllocation, readExecutionAllocation, taskExecutionConfiguration, type TaskExecutionConfiguration } from './execution-allocation.js';
import { resolveInvestigationProfile } from './profiles.js';
import { InvestigationResultStore } from './result-schema.js';
import { MysqlInvestigationStore, InvestigationStoreError, type InvestigationAdmission, type InvestigationCreate, type InvestigationAcceptance, type InvestigationRecord, type InvestigationCancellation } from './store.js';
import { InvestigationStreamStore, publicDocument } from './stream.js';
import { InvestigationWorkflow } from './workflow.js';

type RequestCommand = Omit<InvestigationAdmission, 'actor'>;
type CreateCommand = Omit<InvestigationCreate, 'actor'>;
const decode = (v: any) => typeof v === 'string' ? JSON.parse(v) : v;

export { investigationBudgetConfiguration } from './budget-configuration.js';
export type { InvestigationBudgetConfiguration } from './budget-configuration.js';

export class InvestigationSessionBridge {
  private readonly chat: ChatDatabaseService;
  private readonly ledger: MysqlInvestigationBudgetLedger;
  private readonly budgetDomain: string;
  private readonly maxExecutionTokens?: number;
  private readonly taskExecution?: Readonly<TaskExecutionConfiguration>;
  private readonly budgetPolicy: BudgetPolicy;
  private readonly baseConfiguration: InvestigationBudgetConfiguration;
  private readonly effectiveBudget: InvestigationEffectiveBudgetService;

  constructor(private readonly poolProvider: () => Pool | null, private readonly authorization = new InvestigationAuthorization(),
    cfg: { domain: string; policy: BudgetPolicy; maxExecutionTokens?: number; taskExecution?: TaskExecutionConfiguration } = investigationBudgetConfiguration()) {
    this.budgetPolicy = Object.freeze(structuredClone(cfg.policy));
    this.taskExecution = cfg.taskExecution && taskExecutionConfiguration(cfg.taskExecution, cfg.domain, this.budgetPolicy);
    this.chat = new ChatDatabaseService(poolProvider, authorization);
    this.budgetDomain = cfg.domain;
    this.maxExecutionTokens = cfg.maxExecutionTokens;
    this.baseConfiguration = Object.freeze({ domain: cfg.domain, policy: this.budgetPolicy, ...(cfg.maxExecutionTokens === undefined ? {} : { maxExecutionTokens: cfg.maxExecutionTokens }) });
    this.effectiveBudget = new InvestigationEffectiveBudgetService(poolProvider, undefined, undefined, () => this.baseConfiguration);
    this.ledger = new MysqlInvestigationBudgetLedger(poolProvider, this.budgetPolicy, this.maxExecutionTokens, this.taskExecution);
  }

  private admissionLedger(admission: InvestigationAdmissionConfiguration) {
    return this.taskExecution ? this.ledger : new MysqlInvestigationBudgetLedger(this.poolProvider, admission.policy, this.maxExecutionTokens);
  }
  storeFor(actor: ActorContext) {
    return new MysqlInvestigationStore(this.poolProvider, this.authorization.forActor(actor), (c, v) => this.cancelBudgetOnConnection(c, v));
  }
  workflowService() { return new InvestigationWorkflow(this.poolProvider, this.authorization); }
  observationServices() {
    return { stream: new InvestigationStreamStore(this.poolProvider, this.authorization), evidence: new InvestigationEvidenceStore(this.poolProvider, this.authorization), results: new InvestigationResultStore(this.poolProvider, this.authorization) };
  }

  async defaultOpsProfileVersion(resources: ReadonlyArray<{ type: string; id: number }>): Promise<number> {
    if (resources.some(r => (r.type === 'server' || r.type === 'network_device') && Number.isSafeInteger(r.id) && r.id > 0)) return 6;
    const ids = [...new Set(resources.filter(r => r.type === 'instance' && Number.isSafeInteger(r.id) && r.id > 0).map(r => r.id))];
    const pool = ids.length ? this.poolProvider() : null;
    if (!pool) return 1;
    const [rows] = await pool.execute(`SELECT id, db_type, hertzbeat_sync_status, hertzbeat_monitor_id FROM database_instances WHERE id IN (${ids.map(() => '?').join(',')})`, ids) as [RowDataPacket[], unknown];
    const eligible = (r: RowDataPacket) => databaseService.isOnDemandMode() || (r.hertzbeat_sync_status === 'synced' && r.hertzbeat_monitor_id != null);
    if (rows.some(r => (r.db_type === 'oracle' || r.db_type === 'dameng') && eligible(r))) return 6;
    return rows.some(r => (r.db_type === 'mysql' || r.db_type === 'postgresql') && eligible(r)) ? 5 : 1;
  }

  async facts(actor: ActorContext, id: string, limit = 200, before?: string) {
    return this.storeFor(actor).transaction(async c => {
      const page = await new CanonicalStore(this.poolProvider as never, this.authorization).getObservationPage(c as never, actor, id, limit, before);
      return { documents: page.messages.flatMap(m => m.messageParts ? [publicDocument(m.messageParts)] : []), nextBefore: page.nextBefore };
    });
  }

  private async cancelBudgetOnConnection(c: TransactionConnection, v: Readonly<InvestigationCancellation>): Promise<void> {
    const snap = decode(v.snapshot), inv = v.investigation;
    if (!snap || snap.id !== inv.id || snap.sessionId !== inv.sessionId || snap.profileId !== inv.profileId || snap.profileVersion !== inv.profileVersion
      || !isDeepStrictEqual(snap.actor, v.actor) || !isDeepStrictEqual(snap.authority?.actor, v.actor)
      || snap.authority?.investigationId !== inv.id || snap.authority?.sessionId !== inv.sessionId || !v.messageId || v.job.leaseActive) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const [runs] = await c.execute('SELECT * FROM agent_runs WHERE idempotency_key = ? FOR UPDATE', [`investigation:${v.requestId}`]) as [RowDataPacket[], unknown];
    for (const run of runs) {
      const exec = decode(run.result_json)?.investigationExecution;
      if (run.actor_id !== v.actor.id || run.session_id !== inv.sessionId || run.message_id !== v.messageId
        || (exec && (exec.requestId !== v.requestId || exec.jobId !== v.job.id || !Number.isSafeInteger(exec.fencingToken) || exec.fencingToken > v.job.fencingToken))) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    }
    const mode = v.actor.kind === 'service' ? 'automatic' : 'manual';
    if (!snap.budgetReceipt) {
      const [allocs] = await c.execute('SELECT id FROM investigation_budget_ledger WHERE request_id = ? FOR UPDATE', [v.requestId]) as [RowDataPacket[], unknown];
      if (mode === 'automatic' || allocs.length) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
      return;
    }
    const receiptDomain = (snap.budgetReceipt as { domain?: unknown }).domain;
    if (typeof receiptDomain !== 'string' || !receiptDomain) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const res = await this.ledger.reuseExecutionInTransaction(c, v.requestId, { domain: receiptDomain, mode, profile: resolveInvestigationProfile(inv.profileId, inv.profileVersion) });
    if (res.state === 'settled' || res.state === 'cancelled') return;
    if (!runs.length && res.state === 'reserved') await this.ledger.cancelUnsentInTransaction(c, res.id);
    else await this.ledger.retainUnknownInTransaction(c, res.id);
  }

  async create(actor: ActorContext, command: CreateCommand, firstRequest?: Omit<RequestCommand, 'investigationId' | 'expectedVersion'>): Promise<{ investigation: InvestigationRecord; acceptance?: InvestigationAcceptance }> {
    actor = freezeInvestigationCaller(actor);
    const input = { ...command, actor: { kind: actor.principalKind ?? 'user', id: actor.userId }, resources: command.resources.map(r => ({ ...r })) };
    const first = firstRequest && { ...firstRequest };
    return this.storeFor(actor).transaction((c, append) => this.createOnConnection(actor, c, append, input, first));
  }

  async createOnConnection(actor: ActorContext, c: TransactionConnection, append: (event: OutboxInput) => Promise<string>,
    command: CreateCommand, firstRequest?: Omit<RequestCommand, 'investigationId' | 'expectedVersion'>): Promise<{ investigation: InvestigationRecord; acceptance?: InvestigationAcceptance }> {
    actor = freezeInvestigationCaller(actor);
    if (firstRequest && this.taskExecution?.id === 'MAX-222/task-v1') await this.ledger.prepareDomainInTransaction(c, this.budgetDomain);
    const store = this.storeFor(actor);
    const inv = await store.createInTransaction(c, { ...command, actor: { kind: actor.principalKind ?? 'user', id: actor.userId }, resources: command.resources.map(r => ({ ...r })) });
    if (!firstRequest) return { investigation: inv };
    const acceptance = await this.admitOnConnection(actor, store, c, append, { ...firstRequest, investigationId: inv.id, expectedVersion: inv.version });
    return { investigation: { ...inv, version: acceptance.version, activeRequestId: acceptance.requestId }, acceptance };
  }

  async admit(actor: ActorContext, command: RequestCommand): Promise<InvestigationAcceptance> {
    actor = freezeInvestigationCaller(actor);
    const input = structuredClone(command), store = this.storeFor(actor);
    return store.transaction((c, append) => this.admitOnConnection(actor, store, c, append, input));
  }

  private async admitOnConnection(actor: ActorContext, store: MysqlInvestigationStore, c: TransactionConnection, append: (e: OutboxInput) => Promise<string>, command: RequestCommand): Promise<InvestigationAcceptance> {
    if (this.taskExecution?.id === 'MAX-222/task-v1') await this.ledger.prepareDomainInTransaction(c, this.budgetDomain);
    const { acceptance, isNew } = await store.admitInTransaction(c, append, { ...command, actor: { kind: actor.principalKind ?? 'user', id: actor.userId } });
    if (!isNew) {
      const [reqs] = await c.execute('SELECT request_snapshot, execution_domain FROM investigation_requests WHERE id = ? FOR UPDATE', [acceptance.requestId]) as [RowDataPacket[], unknown];
      const req = reqs[0];
      if (this.taskExecution?.id === 'MAX-222/task-v1' || req.execution_domain != null) {
        try {
          const snap = decode(req.request_snapshot), legacy = await loadVerifiedLegacyDomainPolicy(c, this.budgetDomain, this.budgetPolicy);
          readExecutionAllocation(snap.executionAllocation, { requestId: acceptance.requestId, investigationId: acceptance.investigationId, domain: this.budgetDomain, mode: snap.actor.kind === 'service' ? 'automatic' : 'manual', profile: resolveInvestigationProfile(snap.profileId, snap.profileVersion), executionDomain: req.execution_domain?.toString() ?? null }, this.budgetPolicy, this.taskExecution, legacy);
        } catch { throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN'); }
      }
      return acceptance;
    }
    if (this.taskExecution?.id === 'MAX-222/task-v1') {
      const [prior] = await c.execute(`SELECT id FROM investigation_requests WHERE id <> ? AND execution_domain = ? LIMIT 1`, [acceptance.requestId, this.budgetDomain]) as [RowDataPacket[], unknown];
      if (prior.length) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    }
    const inv = await this.authorization.load(c, acceptance.investigationId);
    let execActor = actor, frozen: InvestigationAuthoritySnapshot | undefined;
    if (command.continuationOf) {
      const [prev] = await c.execute('SELECT actor_kind, actor_id, request_snapshot FROM investigation_requests WHERE id = ? FOR UPDATE', [command.continuationOf.requestId]) as [RowDataPacket[], unknown];
      if (prev[0]?.actor_kind === 'service') {
        frozen = decode(prev[0].request_snapshot)?.authority;
        if (!frozen || frozen.actor.kind !== 'service' || frozen.actor.id !== Number(prev[0].actor_id)) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
        const cur = await new ActorContextService().loadInvestigationActorFrom(c, frozen.actor.id, 'service', frozen.sessionVersion);
        execActor = { ...cur, permissions: frozen.permissions, instanceScopes: frozen.instanceScopes, resourceBoundary: frozen.resourceBoundary };
      }
    }
    const authorized = await this.authorization.authorize(c, execActor, inv, 'continue', [], frozen);
    if (frozen) execActor = authorized.actor;
    const authority = this.authorization.freeze(authorized), subject = { kind: execActor.principalKind ?? 'user', id: execActor.userId };
    const [rows] = await c.execute('SELECT request_snapshot FROM investigation_requests WHERE id = ? FOR UPDATE', [acceptance.requestId]) as [RowDataPacket[], unknown];
    const snap = decode(rows[0].request_snapshot), profile = resolveInvestigationProfile(inv.profileId, inv.profileVersion);
    const alloc = this.taskExecution && freezeExecutionAllocation(this.taskExecution, { requestId: acceptance.requestId, investigationId: inv.id, profile, domain: this.budgetDomain, mode: subject.kind === 'service' ? 'automatic' : 'manual' }, this.budgetPolicy);
    if (this.taskExecution?.id === 'MAX-222/task-v1') await c.execute('UPDATE investigation_requests SET execution_domain = ? WHERE id = ?', [this.budgetDomain, acceptance.requestId]);
    await c.execute('UPDATE investigation_requests SET actor_kind = ?, actor_id = ?, request_snapshot = ? WHERE id = ?', [
      subject.kind, subject.id, JSON.stringify({ ...snap, actor: subject, authority, ...(alloc ? { executionAllocation: alloc } : {}), ...(frozen ? { continuationOperator: { kind: actor.principalKind ?? 'user', id: actor.userId } } : {}) }), acceptance.requestId,
    ]);
    await this.chat.appendInvestigationMessage(execActor, acceptance.investigationId, acceptance.version, acceptance.requestId, { messageId: randomUUID(), role: 'user', content: snap.message }, c);
    if (frozen) {
      const storedBudget = await this.effectiveBudget.readStoredFrom(c), limit = storedBudget?.runtime.maxExecutionTokens ?? this.maxExecutionTokens;
      const admission = this.taskExecution ? undefined : resolveAdmissionConfiguration(storedBudget, this.baseConfiguration);
      const resv = await (admission ? this.admissionLedger(admission) : this.ledger).reserveExecutionInTransaction(c, {
        requestId: acceptance.requestId, domain: admission?.domain ?? this.budgetDomain, mode: 'automatic', profile,
        reserveTokens: alloc?.configuration.maxTotalTokens ?? limit ?? profile.budget.maxTokens, ...(alloc ? { executionAllocation: alloc } : {}),
      }, limit);
      if (!resv.accepted) throw new InvestigationStoreError('INVESTIGATION_BUDGET_EXHAUSTED');
    }
    await assertContinuationDeadline(c, command.continuationOf?.notAfter);
    return acceptance;
  }

  async messages(actor: ActorContext, investigationId: string, limit = 200): Promise<ChatMessageRecord[]> {
    actor = freezeInvestigationCaller(actor);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    return this.storeFor(actor).transaction(async c => {
      const inv = await this.authorization.load(c, investigationId);
      await this.authorization.authorize(c, actor, inv, 'content');
      const [rows] = await c.execute(`SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?`, [inv.sessionId, limit]) as [RowDataPacket[], unknown];
      return rows.reverse().map(r => ({ ...r, sequence: Number(r.id), messageParts: recordMessageParts(r as never).messageParts })) as ChatMessageRecord[];
    });
  }

  async requestAuthority(actor: ActorContext, investigationId: string, requestId: string): Promise<InvestigationAuthoritySnapshot> {
    actor = freezeInvestigationCaller(actor);
    return this.storeFor(actor).transaction(async c => {
      const inv = await this.authorization.load(c, investigationId);
      await this.authorization.authorize(c, actor, inv, 'content');
      const [rows] = await c.execute(`SELECT request_snapshot FROM investigation_requests WHERE id = ? AND investigation_id = ? FOR SHARE`, [requestId, investigationId]) as [RowDataPacket[], unknown];
      if (!rows[0]) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
      const authority = decode(rows[0].request_snapshot).authority as InvestigationAuthoritySnapshot | undefined;
      if (!authority) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
      await this.authorization.authorize(c, actor, inv, 'content', [], authority);
      return Object.freeze({
        ...authority, actor: Object.freeze({ ...authority.actor }), permissions: Object.freeze([...authority.permissions]),
        instanceScopes: Object.freeze({ ...authority.instanceScopes }),
        resourceBoundary: Object.freeze({ instanceIds: Object.freeze([...authority.resourceBoundary.instanceIds]), serverIds: Object.freeze([...authority.resourceBoundary.serverIds]), networkDeviceIds: Object.freeze([...authority.resourceBoundary.networkDeviceIds]) }),
        toolAllowlist: Object.freeze([...authority.toolAllowlist]),
      });
    });
  }
}
