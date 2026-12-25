import { randomUUID, createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import type { PoolConnection } from 'mysql2/promise';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { evidenceHash } from '../analysis/analysis-evidence.js';
import { MysqlRelationSession, type StoredRelation } from '../operations/relations/store.js';
import { InvestigationEvidenceStore, prepareEvidence } from './evidence-store.js';
import { PolicyError } from '../resources/policy-primitives.js';
import { readInvestigationMetrics } from '../monitoring/hertzbeat/investigation-monitoring.js';
import { readHertzBeatInvestigationSourceOnConnection } from '../monitoring/hertzbeat/events-investigations.js';
import { eventExecutor } from '../monitoring/hertzbeat/events-read.js';
import { eventPollIntervalMs } from '../monitoring/hertzbeat/events-source.js';
import { freezeInvestigationCaller } from './authorization.js';
import { InvestigationScopeCommand, InvestigationRetestCommand, type ScopeCommand, type RetestCommand } from './workflow-contracts.js';
import { InvestigationObservationDatabase, observationRows, decode, invalidObservation, absentObservation, appendObservation, instant, isId } from './observation-db.js';
import { InvestigationStoreError, type AdmissionInvestigation } from './store.js';
import type { InvestigationEntryContext } from './entry-contracts.js';

const keyOf = (ref: { type: string; id: number }) => `${ref.type}:${ref.id}`;
const actorIsHuman = (a: ActorContext) => { if ((a.principalKind ?? 'user') !== 'user') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN'); };
const nonEmptyText = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v.trim() : null;

function toEpochMs(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : NaN;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : NaN;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return NaN;
    return /^\d+(?:\.\d+)?$/.test(t) ? (Number.isFinite(Number(t)) ? Math.round(Number(t)) : NaN) : Date.parse(t);
  }
  return NaN;
}
const epochFromRow = (msVal: unknown, fallbackVal: unknown) => { const p = toEpochMs(msVal); return Number.isFinite(p) ? p : toEpochMs(fallbackVal); };

function conservativeSqlDisposalMs(intentCreatedMs: number, intentUpdatedMs: number, opFinishedMs: number): number {
  const hasPrecise = Number.isFinite(intentUpdatedMs) || Number.isFinite(intentCreatedMs);
  const preciseMs = Math.max(Number.isFinite(intentCreatedMs) ? intentCreatedMs : -Infinity, Number.isFinite(intentUpdatedMs) ? intentUpdatedMs : -Infinity);
  const opUpperMs = Number.isFinite(opFinishedMs) ? opFinishedMs + 999 : -Infinity;
  if (!hasPrecise) return Number.isFinite(opFinishedMs) ? opUpperMs : NaN;
  return Number.isFinite(opFinishedMs) && Math.floor(opFinishedMs / 1000) > Math.floor(preciseMs / 1000) ? Math.max(preciseMs, opUpperMs) : preciseMs;
}

const METRIC_GAP_CODES = new Set([
  'OBSERVATIONS_UNAVAILABLE', 'OBSERVATION_WINDOW_GAP', 'MONITOR_TARGET_MISMATCH', 'MONITOR_REVISION_MISMATCH',
  'ALERT_DIMENSION_UNVERIFIED', 'ALERT_DIMENSION_MISMATCH', 'INSUFFICIENT_SAMPLES', 'MISSING_SAMPLE_VALUES',
  'PRE_DISPOSAL_WINDOW', 'PRE_RESOLUTION_WINDOW', 'LIVE_ALERT_STATUS_UNVERIFIED', 'LIVE_ALERT_VERIFICATION_PENDING',
  'ALERT_RULE_MISMATCH', 'ALERT_SYNC_STALE',
]);

export interface WorkflowDisposalCandidate {
  operationId: string; approvalRequestId: number; instanceId: number; targetDatabase: string | null;
  expectedTargetDatabase: string | null; targetMatches: boolean; authorizationSource: string | null;
  riskLevel: string | null; completedAt: string; actorId: string;
}
export interface WorkflowReceipt { id: string; kind: 'scope' | 'retest'; investigationId: string; actorId: number; version: number; scopeVersion: string; createdAt: string; [key: string]: unknown; }

type VerifiedDisposal =
  | { kind: 'action_execution'; executionId: string; verificationReportId: string; completedAt: string; completedMs: number }
  | { kind: 'sql_operation'; operationId: string; approvalRequestId: number; targetDatabase: string | null; expectedTargetDatabase: string | null; authorizationSource: string | null; riskLevel: string | null; completedAt: string; completedMs: number };

export class InvestigationWorkflow extends InvestigationObservationDatabase {
  private async idle(c: PoolConnection, inv: Readonly<AdmissionInvestigation>, expected: number) {
    const [row] = await observationRows(c, 'SELECT * FROM investigations WHERE id=? FOR UPDATE', [inv.id]);
    if (inv.version !== expected || !Number.isSafeInteger(inv.version + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
    if (row.active_request_id) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
    if (['closed', 'archived'].includes(inv.lifecycle)) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    return row;
  }

  private async prior(c: PoolConnection, actor: ActorContext, id: string, kind: string, key: string, command: unknown) {
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw invalidObservation();
    const [row] = await observationRows(c, 'SELECT * FROM investigation_workflow_receipts WHERE investigation_id=? AND actor_id=? AND kind=? AND idempotency_key=?', [id, actor.userId, kind, Buffer.from(key)]);
    if (!row) return null;
    if (row.command_hash !== evidenceHash(command)) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
    const value = decode(row.payload) as WorkflowReceipt;
    const inv = await this.authorization.load(c as never, id);
    await this.authorization.authorize(c as never, actor, inv, 'content', [...(value.resources as any[] ?? []), ...(value.previousResources as any[] ?? [])]);
    return value;
  }

  private async save(c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>, key: string, command: unknown,
    payload: Omit<WorkflowReceipt, 'id' | 'actorId' | 'version' | 'createdAt' | 'investigationId'>, problemStatus: string) {
    const [clock] = await observationRows(c, 'SELECT CURRENT_TIMESTAMP(3) AS now');
    const createdAt = new Date(clock.now).toISOString(), version = inv.version + 1;
    const receipt = { ...payload, id: randomUUID(), actorId: actor.userId, investigationId: inv.id, version, createdAt } as WorkflowReceipt;
    await c.execute('INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,?,?,?,?,?,?)',
      [receipt.id, inv.id, actor.userId, receipt.kind, Buffer.from(key), evidenceHash(command), version, JSON.stringify(receipt)]);
    await c.execute('UPDATE investigations SET version=?,problem_status=? WHERE id=?', [version, problemStatus, inv.id]);
    await appendObservation(c, inv.id, `workflow:${receipt.id}`, { type: 'investigation.changed', occurredAt: createdAt, payload: { version, lifecycle: inv.lifecycle, problemStatus: problemStatus as 'unconfirmed' } });
    return receipt;
  }

  private async suggestions(c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>) {
    if (inv.profileId !== 'ops') return [];
    const session = new MysqlRelationSession(c), items = new Map<string, { relation: StoredRelation; resource: { type: 'instance' | 'server' | 'network_device'; id: number } }>();
    for (const current of inv.resources) for (const r of await session.adjacent(current, 101)) {
      const resource = keyOf(r.source) === keyOf(current) ? r.target : r.source;
      if (inv.resources.some(x => keyOf(x) === keyOf(resource)) || !['suggested', 'confirmed'].includes(r.state)
        || Date.parse(r.validFrom) > Date.now() || (r.validUntil && Date.parse(r.validUntil) <= Date.now())) continue;
      try { await this.authorization.authorize(c as never, actor, inv, 'content', [resource]); }
      catch (e) { if (e instanceof InvestigationStoreError && [403, 404].includes(e.statusCode)) continue; throw e; }
      items.set(r.relationId, { relation: r, resource });
      if (items.size >= 100) break;
    }
    return [...items.values()].slice(0, 100).map(({ relation: r, resource }) => ({
      relationId: r.relationId, version: r.version, hash: r.contentHash, resource, source: r.source, target: r.target,
      relationType: r.relationType, origin: r.origin, state: r.state, observedAt: r.observedAt, validUntil: r.validUntil,
    }));
  }

  async canOperate(caller: ActorContext, id: string) {
    return this.transaction(caller, id, async (c, inv, actor) => {
      try { actorIsHuman(actor); await this.authorization.authorize(c as never, actor, inv, 'patch'); return true; }
      catch (e) { if (e instanceof InvestigationStoreError && e.statusCode === 403) return false; throw e; }
    });
  }

  async latestRetest(caller: ActorContext, id: string, currentScopeVersion?: string): Promise<{
    version: number; scopeVersion: string; conclusion: 'recovered' | 'not_improved' | 'insufficient_evidence';
    gaps: string[]; createdAt: string; stale: boolean;
  } | null> {
    try {
      return await this.transaction(caller, id, async (c, inv) => {
        const [row] = await observationRows(c, `SELECT accepted_version, payload, created_at FROM investigation_workflow_receipts WHERE investigation_id = ? AND kind = 'retest' ORDER BY accepted_version DESC LIMIT 1`, [id]);
        if (!row) return null;
        const payload = decode(row.payload), conclusion = payload?.conclusion;
        if (conclusion !== 'recovered' && conclusion !== 'not_improved' && conclusion !== 'insufficient_evidence') return null;
        const scopeVersion = String(payload?.scopeVersion ?? ''), targetScope = currentScopeVersion ?? inv.scopeVersion;
        return {
          version: Number(row.accepted_version), scopeVersion, conclusion,
          gaps: Array.isArray(payload?.gaps) ? payload.gaps.map(String) : [],
          createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(payload?.createdAt ?? row.created_at ?? ''),
          stale: Boolean(scopeVersion && targetScope && scopeVersion !== targetScope),
        };
      });
    } catch { return null; }
  }

  async read(caller: ActorContext, id: string, before?: number) {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw invalidObservation();
    return this.transaction(caller, id, async (c, inv, actor) => {
      const receipts = await observationRows(c, `SELECT payload FROM investigation_workflow_receipts WHERE investigation_id=? ${before ? 'AND accepted_version<?' : ''} ORDER BY accepted_version DESC LIMIT 21`, [id, ...(before ? [before] : [])]);
      const items: WorkflowReceipt[] = [];
      for (const row of receipts.slice(0, 20)) {
        const value = decode(row.payload);
        await this.authorization.authorize(c as never, actor, inv, 'content', [...(value.resources ?? []), ...(value.previousResources ?? [])]);
        items.push(value);
      }
      const suggestions = await this.suggestions(c, actor, inv);
      await this.authorization.authorize(c as never, actor, inv, 'content');
      let canOperate = true;
      try { actorIsHuman(actor); await this.authorization.authorize(c as never, actor, inv, 'patch'); }
      catch (e) { if (e instanceof InvestigationStoreError && e.statusCode === 403) canOperate = false; else throw e; }
      const disposalCandidates = canOperate && inv.profileId === 'ops' ? await this.listDisposalCandidates(c, actor, id, inv) : [];
      return { canOperate, investigationId: id, version: inv.version, scopeVersion: inv.scopeVersion, resources: inv.resources, suggestions, disposalCandidates, partial: suggestions.length === 100, receipts: items, nextBefore: receipts.length > 20 ? items.at(-1)!.version : null };
    });
  }

  private async loadLiveDisposalVisibility(c: PoolConnection, actor: ActorContext) {
    const liveActor = await actorContextService.revalidateActorOn({ execute: c.execute.bind(c) }, actor, actor.requestId, true);
    return { liveActor, canViewApprovals: hasPermission(new Set(liveActor.permissions), 'approval:view') };
  }

  private async listDisposalCandidates(c: PoolConnection, actor: ActorContext, id: string, inv: Readonly<AdmissionInvestigation>): Promise<WorkflowDisposalCandidate[]> {
    const [creation] = await observationRows(c, 'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id=?', [id]);
    const ctx = decode(creation?.command_snapshot)?.context as Record<string, any> | undefined;
    if (ctx?.externalSource !== 'hertzbeat') return [];
    const contextTargetDb = nonEmptyText(ctx?.targetDatabase) ?? nonEmptyText(ctx?.database);
    const [latestBasis] = await observationRows(c,
      `SELECT ir.created_at, UNIX_TIMESTAMP(ir.created_at) * 1000 AS created_at_ms, q.request_snapshot
       FROM investigation_results ir JOIN investigation_requests q ON q.id = ir.request_id WHERE ir.investigation_id = ? ORDER BY ir.version DESC LIMIT 1`, [id]);
    const basisMs = latestBasis && decode(latestBasis.request_snapshot)?.scopeVersion === inv.scopeVersion ? epochFromRow(latestBasis.created_at_ms, latestBasis.created_at) : NaN;
    if (!Number.isFinite(basisMs)) return [];
    const { liveActor, canViewApprovals } = await this.loadLiveDisposalVisibility(c, actor);
    const instanceIds = inv.resources.filter(r => r.type === 'instance' && hasInstanceAccess(liveActor, r.id, 'read-only')).map(r => r.id);
    if (!instanceIds.length) return [];
    const rows = await observationRows(c,
      `SELECT i.operation_id, i.approval_request_id, i.instance_id, i.actor_id, i.target_database AS intent_target_database,
        i.created_at AS intent_created_at, i.updated_at AS intent_updated_at, UNIX_TIMESTAMP(i.created_at) * 1000 AS intent_created_ms, UNIX_TIMESTAMP(i.updated_at) * 1000 AS intent_updated_ms,
        o.state AS operation_state, o.finished_at AS operation_finished_at, UNIX_TIMESTAMP(o.finished_at) * 1000 AS operation_finished_ms,
        ar.target_database AS approval_target_database, ar.authorization_source, ar.risk_level, di.database_name AS instance_default_database
       FROM sql_execution_intents i LEFT JOIN operations o ON o.id = i.operation_id LEFT JOIN approval_requests ar ON ar.id = i.approval_request_id
       LEFT JOIN database_instances di ON di.id = i.instance_id LEFT JOIN investigation_disposal_bindings idb ON idb.operation_id = i.operation_id
       WHERE i.instance_id IN (${instanceIds.map(() => '?').join(',')}) AND i.state = 'succeeded' AND (o.state IS NULL OR o.state = 'succeeded')
         AND (idb.operation_id IS NULL OR (idb.status = 'bound' AND idb.investigation_id = ?))
         ${canViewApprovals ? '' : 'AND (o.actor_id = ? OR CAST(i.actor_id AS UNSIGNED) = ? OR i.reviewer_id = ?)'}
       ORDER BY i.updated_at DESC LIMIT 20`,
      [...instanceIds, id, ...(canViewApprovals ? [] : [liveActor.userId, liveActor.userId, liveActor.userId])]);
    const candidates: WorkflowDisposalCandidate[] = [];
    for (const row of rows) {
      const completedMs = conservativeSqlDisposalMs(epochFromRow(row.intent_created_ms, row.intent_created_at), epochFromRow(row.intent_updated_ms, row.intent_updated_at), epochFromRow(row.operation_finished_ms, row.operation_finished_at));
      if (!Number.isFinite(completedMs) || completedMs < basisMs) continue;
      const expectedTargetDatabase = contextTargetDb ?? nonEmptyText(row.instance_default_database);
      const targetDatabase = nonEmptyText(row.intent_target_database) ?? nonEmptyText(row.approval_target_database);
      candidates.push({
        operationId: String(row.operation_id), approvalRequestId: Number(row.approval_request_id), instanceId: Number(row.instance_id),
        targetDatabase, expectedTargetDatabase, targetMatches: !expectedTargetDatabase || targetDatabase === expectedTargetDatabase,
        authorizationSource: nonEmptyText(row.authorization_source), riskLevel: nonEmptyText(row.risk_level),
        completedAt: new Date(completedMs).toISOString(), actorId: String(row.actor_id ?? ''),
      });
    }
    return candidates;
  }

  async changeScope(caller: ActorContext, id: string, key: string, input: unknown) {
    if (!Value.Check(InvestigationScopeCommand, input)) throw invalidObservation();
    const command = structuredClone(input) as ScopeCommand;
    if (!command.add.length && !command.remove.length) throw invalidObservation();
    return this.transaction(caller, id, async (c, inv, actor) => {
      actorIsHuman(actor); await this.authorization.authorize(c as never, actor, inv, 'patch');
      const prior = await this.prior(c, actor, id, 'scope', key, command); if (prior) return prior;
      await this.idle(c, inv, command.expectedVersion); if (inv.profileId !== 'ops') throw invalidObservation();
      const remove = new Set(command.remove.map(keyOf));
      if (remove.size !== command.remove.length || command.remove.some(r => !inv.resources.some(old => keyOf(old) === keyOf(r) && old.role === 'related'))) throw invalidObservation();
      const validSources: StoredRelation[] = [], resources = inv.resources.filter(r => !remove.has(keyOf(r))).map(r => ({ ...r })), sources = [];
      const session = new MysqlRelationSession(c);
      for (const ref of [...command.add].sort((a, b) => a.relationId.localeCompare(b.relationId))) {
        await session.lockHead(ref.relationId);
        const rel = await session.head(ref.relationId);
        if (!rel || rel.version !== ref.version || rel.contentHash !== ref.hash || !['suggested', 'confirmed'].includes(rel.state)
          || Date.parse(rel.validFrom) > Date.now() || (rel.validUntil && Date.parse(rel.validUntil) <= Date.now())
          || (rel.version === 0 && !await session.legacyValidity(rel, new Date()))) throw new InvestigationStoreError('VERSION_CONFLICT');
        const old = inv.resources.find(r => keyOf(r) === keyOf(rel.source) || keyOf(r) === keyOf(rel.target));
        if (!old || remove.has(keyOf(old))) throw invalidObservation();
        const resource = keyOf(old) === keyOf(rel.source) ? rel.target : rel.source;
        if (resources.some(r => keyOf(r) === keyOf(resource))) throw invalidObservation();
        validSources.push(rel); resources.push({ ...resource, role: 'related' });
        sources.push({ relationId: ref.relationId, version: ref.version, hash: ref.hash, origin: rel.origin, state: rel.state, resource });
      }
      if (resources.length > 20) throw invalidObservation();
      resources.sort((a, b) => a.role.localeCompare(b.role) || a.type.localeCompare(b.type) || a.id - b.id);
      const updated = { ...inv, resources, scopeRevision: (inv.scopeRevision ?? 0) + 1 };
      await this.authorization.authorize(c as never, actor, updated, 'patch');
      const scopeVersion = createHash('sha256').update(JSON.stringify({ resources, revision: updated.scopeRevision })).digest('hex');
      await c.execute('DELETE FROM investigation_resources WHERE investigation_id=?', [id]);
      for (const r of resources) await c.execute('INSERT INTO investigation_resources(investigation_id,resource_type,resource_id,role) VALUES(?,?,?,?)', [id, r.type, r.id, r.role]);
      for (const r of [...inv.resources, ...resources]) await c.execute('INSERT IGNORE INTO investigation_scope_resources(investigation_id,resource_type,resource_id) VALUES(?,?,?)', [id, r.type, r.id]);
      await c.execute('UPDATE investigations SET scope_version=?,scope_revision=scope_revision+1 WHERE id=?', [scopeVersion, id]);
      const receipt = await this.save(c, actor, inv, key, command, { kind: 'scope', scopeVersion, previousScopeVersion: inv.scopeVersion, resources, previousResources: inv.resources, sources, removed: command.remove, confirmed: true }, 'unconfirmed');
      await this.authorization.authorize(c as never, actor, updated, 'patch');
      for (const rel of validSources) if ((rel.validUntil && Date.parse(rel.validUntil) <= Date.now()) || (rel.version === 0 && !await session.legacyValidity(rel, new Date()))) throw new InvestigationStoreError('VERSION_CONFLICT');
      return receipt;
    });
  }

  async retest(caller: ActorContext, id: string, key: string, input: unknown, metricReader: typeof readInvestigationMetrics = readInvestigationMetrics) {
    if (!isId(id) || !Value.Check(InvestigationRetestCommand, input)) throw invalidObservation();
    const command = structuredClone(input) as RetestCommand, fromMs = Date.parse(command.from), toMs = Date.parse(command.to);
    if (!instant(command.from) || !instant(command.to) || fromMs >= toMs || toMs > Date.now() || toMs - fromMs > 86_400_000) throw invalidObservation();
    const frozenCaller = freezeInvestigationCaller(caller);
    actorIsHuman(frozenCaller);
    const pool = this.poolProvider();
    if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');

    let prepared: { kind: 'legacy' } | {
      kind: 'hertzbeat'; scopeVersion: string; sourceId: string; latestResultCreatedMs: number | null; contextTargetDatabase: string | null;
      member: { eventId: number; ruleId?: number; monitorId: number; monitorRevision?: string; startedAt: number; resource: { type: 'instance' | 'server' | 'network_device'; id: number }; historical: { metricId: string; expectedDimensions: string[] } };
    };
    const readConn = await pool.getConnection();
    try {
      await readConn.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await readConn.beginTransaction();
      const inv = await this.authorization.load(readConn as never, id);
      await this.authorization.authorize(readConn as never, frozenCaller, inv, 'content');
      await this.authorization.authorize(readConn as never, frozenCaller, inv, 'patch');
      if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw invalidObservation();
      const [existing] = await observationRows(readConn, 'SELECT * FROM investigation_workflow_receipts WHERE investigation_id=? AND actor_id=? AND kind=? AND idempotency_key=?', [id, frozenCaller.userId, 'retest', Buffer.from(key)]);
      if (existing) {
        if (existing.command_hash !== evidenceHash(command)) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
        const value = decode(existing.payload) as WorkflowReceipt;
        await this.authorization.authorize(readConn as never, frozenCaller, inv, 'content', [...(value.resources as any[] ?? []), ...(value.previousResources as any[] ?? [])]);
        await readConn.commit();
        return value;
      }
      const [invRow] = await observationRows(readConn, 'SELECT active_request_id, lifecycle FROM investigations WHERE id=?', [id]);
      if (inv.version !== command.expectedVersion || !Number.isSafeInteger(inv.version + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
      if (invRow?.active_request_id) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
      if (['closed', 'archived'].includes(invRow?.lifecycle ?? inv.lifecycle)) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
      if (inv.profileId !== 'ops') throw invalidObservation();
      const [creation] = await observationRows(readConn, 'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id=?', [id]);
      const createdContext = decode(creation?.command_snapshot)?.context as Record<string, any> | undefined;
      if (createdContext?.externalSource === 'hertzbeat') {
        const source = await readHertzBeatInvestigationSourceOnConnection(eventExecutor(readConn), frozenCaller, id);
        const member = source?.members.find(m => m.eventId === command.eventId);
        if (!source || !member) throw absentObservation();
        if (fromMs < member.startedAt || !inv.resources.some(r => keyOf(r) === keyOf(member.resource))) throw invalidObservation();
        const [latestRes] = await observationRows(readConn, 'SELECT created_at, UNIX_TIMESTAMP(created_at) * 1000 AS created_at_ms FROM investigation_results WHERE investigation_id=? ORDER BY version DESC LIMIT 1', [id]);
        const latestMs = latestRes ? epochFromRow(latestRes.created_at_ms, latestRes.created_at) : NaN;
        const expectedDimensions = [...new Set<string>((Array.isArray((member.historical as any)?.series) ? (member.historical as any).series : [])
          .map((s: any) => typeof s?.dimension === 'string' && s.dimension ? s.dimension : null).filter((d: string | null): d is string => d !== null))];
        prepared = {
          kind: 'hertzbeat', scopeVersion: inv.scopeVersion, sourceId: source.sourceId,
          latestResultCreatedMs: Number.isFinite(latestMs) ? latestMs : null,
          contextTargetDatabase: nonEmptyText(createdContext?.targetDatabase) ?? nonEmptyText(createdContext?.database),
          member: {
            eventId: member.eventId, ruleId: typeof (member as any).ruleId === 'number' ? (member as any).ruleId : undefined,
            monitorId: member.monitorId, monitorRevision: (member as any).monitorRevision != null ? String((member as any).monitorRevision) : undefined,
            startedAt: member.startedAt, resource: member.resource, historical: { metricId: member.historical.metricId, expectedDimensions },
          },
        };
      } else prepared = { kind: 'legacy' };
      await readConn.commit();
    } catch (e) { await readConn.rollback().catch(() => undefined); throw e; }
    finally { readConn.release(); }

    if (prepared.kind === 'legacy') {
      return this.transaction(caller, id, async (c, inv, actor) => {
        actorIsHuman(actor); await this.authorization.authorize(c as never, actor, inv, 'patch');
        const prior = await this.prior(c, actor, id, 'retest', key, command); if (prior) return prior;
        await this.idle(c, inv, command.expectedVersion); if (inv.profileId !== 'ops') throw invalidObservation();
        const [creation] = await observationRows(c, 'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id=?', [id]);
        const legacyCtx = (decode(creation?.command_snapshot)?.context as Record<string, any> | undefined)?.entry as InvestigationEntryContext | undefined;
        if (!legacyCtx?.sourceEventIds?.includes(command.eventId) || fromMs < Date.parse(legacyCtx.to)) throw invalidObservation();
        const receipt = await this.save(c, actor, inv, key, command, {
          kind: 'retest', source: 'legacy', scopeVersion: inv.scopeVersion, resources: inv.resources, eventId: command.eventId,
          from: command.from, to: command.to, conclusion: 'insufficient_evidence', gaps: ['LEGACY_METRIC_SOURCE_RETIRED'],
          evidenceId: null, modelInvoked: false, actionExecuted: false,
        }, 'unconfirmed');
        await this.authorization.authorize(c as never, actor, inv, 'patch');
        return receipt;
      });
    }

    const { member, sourceId, scopeVersion: preparedScopeVersion, latestResultCreatedMs, contextTargetDatabase } = prepared;
    const metricId = member.historical.metricId;
    let metricUnit = '', coverage: string | undefined, readTruncated = false, readUnavailable = false, readMonitorId: number | undefined, readMonitorRevision: string | undefined;
    let seriesList: Array<{ dimension?: string; points: Array<{ time: number; value: number | null }> }> = [];
    try {
      const read = await metricReader(frozenCaller, member.resource, { ids: [metricId], window: { from: fromMs, to: toMs }, limit: 100 });
      readMonitorId = typeof (read as any)?.monitorId === 'number' ? (read as any).monitorId : undefined;
      readMonitorRevision = (read as any)?.monitorRevision != null ? String((read as any).monitorRevision) : undefined;
      const entry = (read.metrics as Array<Record<string, any>>).find(m => m.id === metricId);
      metricUnit = typeof entry?.unit === 'string' ? entry.unit : '';
      coverage = typeof entry?.coverage === 'string' ? entry.coverage : undefined;
      readTruncated = Boolean((read as any)?.truncated || entry?.truncated);
      seriesList = Array.isArray(entry?.series) ? entry.series.map((s: any) => ({ dimension: typeof s?.dimension === 'string' ? s.dimension : undefined, points: Array.isArray(s?.points) ? s.points : [] })) : [];
      if (!entry || entry.status === 'unsupported' || entry.status === 'unknown') readUnavailable = true;
    } catch (e) {
      if ((e instanceof PolicyError && [403, 404].includes(e.status)) || (e instanceof Error && e.message === 'RESOURCE_FORBIDDEN')) throw absentObservation();
      readUnavailable = true;
    }

    return this.transaction(caller, id, async (c, inv, actor) => {
      actorIsHuman(actor); await this.authorization.authorize(c as never, actor, inv, 'patch');
      const prior = await this.prior(c, actor, id, 'retest', key, command); if (prior) return prior;
      await this.idle(c, inv, command.expectedVersion);
      if (inv.profileId !== 'ops') throw invalidObservation();
      if (inv.scopeVersion !== preparedScopeVersion) throw new InvestigationStoreError('VERSION_CONFLICT');
      if (!inv.resources.some(r => keyOf(r) === keyOf(member.resource))) throw invalidObservation();

      const gaps: string[] = [];
      const addGap = (code: string) => { if (!gaps.includes(code)) gaps.push(code); };
      if (inv.resources.some(r => keyOf(r) !== keyOf(member.resource))) addGap('RELATED_SCOPE_NOT_COVERED');
      if (readUnavailable) addGap('OBSERVATIONS_UNAVAILABLE');
      else if (coverage !== 'observed' || readTruncated) addGap('OBSERVATION_WINDOW_GAP');
      if (readMonitorId !== undefined && Number(readMonitorId) !== Number(member.monitorId)) addGap('MONITOR_TARGET_MISMATCH');
      if (member.monitorRevision !== undefined && readMonitorRevision !== undefined && readMonitorRevision !== member.monitorRevision) addGap('MONITOR_REVISION_MISMATCH');

      const [basis] = await observationRows(c,
        `SELECT ir.id,ir.version AS result_version,ir.request_id,ir.run_id,ir.created_at,UNIX_TIMESTAMP(ir.created_at) * 1000 AS created_at_ms,q.request_snapshot,r.session_id,r.message_id,q.message_id AS request_message
         FROM investigation_results ir JOIN investigation_requests q ON q.id=ir.request_id JOIN agent_runs r ON r.id=ir.run_id AND r.idempotency_key=CONCAT('investigation:',q.id)
         WHERE ir.investigation_id=? ORDER BY ir.version DESC LIMIT 1 FOR SHARE`, [id]);
      const validBasis = Boolean(basis && decode(basis.request_snapshot)?.scopeVersion === inv.scopeVersion && basis.session_id === inv.sessionId && basis.message_id === basis.request_message);
      if (!validBasis) addGap('INVESTIGATION_RESULT_MISSING');
      const basisCreatedMs = validBasis && basis ? epochFromRow(basis.created_at_ms, basis.created_at) : (latestResultCreatedMs ?? NaN);
      const baseDisposal = { investigationId: id, scopeVersion: inv.scopeVersion, resultVersion: validBasis && basis?.result_version !== undefined ? Number(basis.result_version) : null, targetResource: member.resource };

      let verifiedDisposal: VerifiedDisposal | null = null, disposalCompletedMs = NaN, existingSqlOwner: string | null = null;
      let priorCriterion: { operator: string; threshold: number; confirmedBy: number | null; receiptVersion: number; disposalOperationId?: string | null } | null = null;
      let disposalRecord: Record<string, unknown> = { kind: 'none', verified: false, ...baseDisposal };

      if (!command.disposalOperationId) addGap('DISPOSAL_ACTION_MISSING');
      else if (member.resource.type !== 'instance') {
        addGap('DISPOSAL_ACTION_NOT_VERIFIED');
        disposalRecord = { kind: 'sql_operation', verified: false, operationId: command.disposalOperationId, ...baseDisposal };
      } else {
        const { liveActor, canViewApprovals } = await this.loadLiveDisposalVisibility(c, actor);
        await observationRows(c, 'SELECT operation_id FROM sql_execution_intents WHERE operation_id = ? AND instance_id = ? FOR UPDATE', [command.disposalOperationId, member.resource.id]);
        const [intentRow] = await observationRows(c,
          `SELECT i.operation_id, i.approval_request_id, i.instance_id, i.state AS intent_state, i.actor_id AS intent_actor_id, i.reviewer_id AS intent_reviewer_id,
            i.target_database AS intent_target_database, i.created_at AS intent_created_at, i.updated_at AS intent_updated_at,
            UNIX_TIMESTAMP(i.created_at) * 1000 AS intent_created_ms, UNIX_TIMESTAMP(i.updated_at) * 1000 AS intent_updated_ms,
            o.actor_id AS operation_actor_id, o.state AS operation_state, o.resource_type AS operation_resource_type, o.resource_id AS operation_resource_id,
            o.finished_at AS operation_finished_at, UNIX_TIMESTAMP(o.finished_at) * 1000 AS operation_finished_ms,
            ar.target_database AS approval_target_database, ar.authorization_source, ar.risk_level, di.database_name AS instance_default_database
           FROM sql_execution_intents i LEFT JOIN operations o ON o.id = i.operation_id LEFT JOIN approval_requests ar ON ar.id = i.approval_request_id LEFT JOIN database_instances di ON di.id = i.instance_id
           WHERE i.operation_id = ? AND i.instance_id = ? LIMIT 1`, [command.disposalOperationId, member.resource.id]);
        const visible = intentRow && hasInstanceAccess(liveActor, member.resource.id, 'read-only')
          && (canViewApprovals || [intentRow.operation_actor_id, intentRow.intent_actor_id, intentRow.intent_reviewer_id].some(x => Number(x) === liveActor.userId)) ? intentRow : undefined;
        const completedMs = visible ? conservativeSqlDisposalMs(epochFromRow(visible.intent_created_ms, visible.intent_created_at), epochFromRow(visible.intent_updated_ms, visible.intent_updated_at), epochFromRow(visible.operation_finished_ms, visible.operation_finished_at)) : NaN;
        const opMatches = !visible?.operation_resource_type || (visible.operation_resource_type === 'database-instance' && Number(visible.operation_resource_id) === member.resource.id);
        const intentOk = visible?.intent_state === 'succeeded' && (!visible?.operation_state || visible.operation_state === 'succeeded') && opMatches;
        const afterBasis = !Number.isFinite(basisCreatedMs) || (Number.isFinite(completedMs) && completedMs >= basisCreatedMs);
        const expectedTargetDatabase = contextTargetDatabase ?? nonEmptyText(visible?.instance_default_database);
        const actualTargetDatabase = nonEmptyText(visible?.intent_target_database) ?? nonEmptyText(visible?.approval_target_database);
        const authorizationSource = nonEmptyText(visible?.authorization_source), riskLevel = nonEmptyText(visible?.risk_level);
        if (visible && intentOk && Number.isFinite(completedMs)) disposalCompletedMs = completedMs;

        let eligible = true;
        if (!visible || !intentOk || !Number.isFinite(completedMs) || !afterBasis) { addGap('DISPOSAL_ACTION_NOT_VERIFIED'); eligible = false; }
        else {
          if (expectedTargetDatabase && actualTargetDatabase !== expectedTargetDatabase) { addGap('DISPOSAL_TARGET_MISMATCH'); eligible = false; }
          const [existingBinding] = await observationRows(c, 'SELECT investigation_id, status FROM investigation_disposal_bindings WHERE operation_id = ? FOR UPDATE', [command.disposalOperationId]);
          if (existingBinding) {
            if (String(existingBinding.status ?? 'bound') === 'conflict') { addGap('DISPOSAL_BINDING_CONFLICT'); eligible = false; }
            else {
              existingSqlOwner = String(existingBinding.investigation_id);
              if (existingSqlOwner !== id) { addGap('DISPOSAL_ALREADY_BOUND_OTHER_INVESTIGATION'); eligible = false; }
            }
          }
          if (!command.recoveryCriterion || !Number.isFinite(command.recoveryCriterion.threshold)) { addGap('RECOVERY_CRITERION_MISSING'); eligible = false; }
          else {
            for (const row of await observationRows(c, `SELECT accepted_version, payload FROM investigation_workflow_receipts WHERE investigation_id = ? AND kind = 'retest' ORDER BY accepted_version ASC`, [id])) {
              const prev = decode(row.payload);
              if (prev?.scopeVersion === inv.scopeVersion && Number(prev?.eventId) === command.eventId && prev?.disposal?.verified === true
                && typeof prev?.recoveryCriterion?.operator === 'string' && typeof prev?.recoveryCriterion?.threshold === 'number' && Number.isFinite(prev.recoveryCriterion.threshold)) {
                if (prev.recoveryCriterion.operator !== command.recoveryCriterion.operator || prev.recoveryCriterion.threshold !== command.recoveryCriterion.threshold) {
                  priorCriterion = {
                    operator: prev.recoveryCriterion.operator, threshold: prev.recoveryCriterion.threshold,
                    confirmedBy: typeof prev.recoveryCriterion.confirmedBy === 'number' ? prev.recoveryCriterion.confirmedBy : null,
                    receiptVersion: Number(row.accepted_version), disposalOperationId: typeof prev.disposalOperationId === 'string' ? prev.disposalOperationId : null,
                  };
                  addGap('RECOVERY_CRITERION_DRIFT'); eligible = false;
                }
                break;
              }
            }
          }
        }
        if (eligible && visible && Number.isFinite(completedMs)) {
          verifiedDisposal = {
            kind: 'sql_operation', operationId: String(visible.operation_id), approvalRequestId: Number(visible.approval_request_id),
            targetDatabase: actualTargetDatabase, expectedTargetDatabase, authorizationSource, riskLevel,
            completedAt: new Date(completedMs).toISOString(), completedMs,
          };
        }
        disposalRecord = {
          kind: 'sql_operation', verified: Boolean(verifiedDisposal), operationId: command.disposalOperationId,
          approvalRequestId: visible ? Number(visible.approval_request_id) : null, ...baseDisposal,
          expectedTargetDatabase, actualTargetDatabase, authorizationSource, riskLevel,
          completedAt: Number.isFinite(completedMs) ? new Date(completedMs).toISOString() : null, completedMs: Number.isFinite(completedMs) ? completedMs : null,
        };
      }

      const postDisposalFloorMs = Math.max(Number.isFinite(basisCreatedMs) ? basisCreatedMs : 0, Number.isFinite(disposalCompletedMs) ? disposalCompletedMs : 0);
      if (postDisposalFloorMs > 0 && fromMs < postDisposalFloorMs) addGap('PRE_DISPOSAL_WINDOW');

      let stillFiring = false, resolvedEndedMs = NaN;
      const [liveOcc] = await observationRows(c, `SELECT id, source_status, ended_ms, rule_id, binding_key, dimension_key, verification_pending FROM hertzbeat_alert_occurrences WHERE source_id = ? AND id = ? LIMIT 1`, [sourceId, member.eventId]);
      if (!liveOcc) addGap('LIVE_ALERT_STATUS_UNVERIFIED');
      else {
        if (Boolean(liveOcc.verification_pending)) addGap('LIVE_ALERT_VERIFICATION_PENDING');
        if (member.ruleId !== undefined && Number(liveOcc.rule_id) !== Number(member.ruleId)) addGap('ALERT_RULE_MISMATCH');
        if (liveOcc.dimension_key && !member.historical.expectedDimensions.length) addGap('ALERT_DIMENSION_UNVERIFIED');
        if (liveOcc.source_status === 'firing' || liveOcc.ended_ms === null) stillFiring = true;
        else {
          const endedMs = Number(liveOcc.ended_ms);
          if (Number.isFinite(endedMs)) { resolvedEndedMs = endedMs; if (fromMs < endedMs) addGap('PRE_RESOLUTION_WINDOW'); }
          if (liveOcc.rule_id !== null && liveOcc.binding_key) {
            const [rec] = await observationRows(c, `SELECT id FROM hertzbeat_alert_occurrences WHERE source_id = ? AND rule_id = ? AND binding_key = ? AND id <> ? AND started_ms >= ? AND (source_status = 'firing' OR ended_ms IS NULL OR ended_ms > ?) LIMIT 1`, [sourceId, liveOcc.rule_id, liveOcc.binding_key, member.eventId, member.startedAt, fromMs]);
            if (rec) stillFiring = true;
          }
          const syncRows = await observationRows(c, 'SELECT lane, last_success_ms, last_failure_ms, last_complete_ms FROM hertzbeat_alert_sync WHERE source_id = ?', [sourceId]);
          const nowMs = Date.now(), staleMs = eventPollIntervalMs * 4;
          if (syncRows.length !== 2 || !syncRows.every(r => r.last_success_ms !== null && (r.last_failure_ms === null || Number(r.last_failure_ms) < Number(r.last_success_ms)) && nowMs - Number(r.last_success_ms) <= staleMs && r.last_complete_ms !== null && nowMs - Number(r.last_complete_ms) <= 30 * 60_000)) addGap('ALERT_SYNC_STALE');
        }
      }

      const expectedDims = member.historical.expectedDimensions;
      let matchedSeries = seriesList;
      if (expectedDims.length) {
        const set = new Set(expectedDims);
        matchedSeries = seriesList.filter(s => typeof s.dimension === 'string' && set.has(s.dimension));
        const observed = new Set(matchedSeries.map(s => s.dimension));
        if (expectedDims.some(d => !observed.has(d))) addGap('ALERT_DIMENSION_MISMATCH');
      }

      const sampleFloorMs = Math.max(postDisposalFloorMs, Number.isFinite(resolvedEndedMs) ? resolvedEndedMs : 0);
      const validSamples: Array<{ time: number; value: number; dimension?: string }> = [];
      let missingValues = false, insufficientSeries = !matchedSeries.length;
      for (const s of matchedSeries) {
        let count = 0;
        for (const pt of s.points) {
          const t = Number(pt?.time);
          if (!Number.isFinite(t) || t < fromMs || t > toMs || (sampleFloorMs > 0 && t <= sampleFloorMs)) continue;
          if (typeof pt?.value === 'number' && Number.isFinite(pt.value)) { count++; validSamples.push({ time: t, value: pt.value, ...(s.dimension ? { dimension: s.dimension } : {}) }); }
          else missingValues = true;
        }
        if (count < 2) insufficientSeries = true;
      }
      if (insufficientSeries || validSamples.length < 2) addGap('INSUFFICIENT_SAMPLES');
      if (missingValues) addGap('MISSING_SAMPLE_VALUES');
      if (command.recoveryCriterion && validSamples.length) {
        const { operator: op, threshold: th } = command.recoveryCriterion;
        if (validSamples.some(s => op === 'lt' ? !(s.value < th) : op === 'lte' ? !(s.value <= th) : op === 'gt' ? !(s.value > th) : !(s.value >= th))) stillFiring = true;
      }

      let conclusion = stillFiring ? 'not_improved' : gaps.length ? 'insufficient_evidence' : 'recovered';
      await this.authorization.authorize(c as never, actor, inv, 'patch');

      let claimedSqlBinding = false;
      if (conclusion === 'recovered' && validBasis && basis && verifiedDisposal?.kind === 'sql_operation' && existingSqlOwner !== id) {
        try {
          await c.execute(`INSERT INTO investigation_disposal_bindings (operation_id, investigation_id, scope_version, event_id, bound_by, receipt_id) VALUES (?, ?, ?, ?, ?, NULL)`, [verifiedDisposal.operationId, id, inv.scopeVersion, command.eventId, actor.userId]);
          claimedSqlBinding = true;
        } catch (err: any) {
          if (err?.code !== 'ER_DUP_ENTRY') throw err;
          addGap('DISPOSAL_ALREADY_BOUND_OTHER_INVESTIGATION'); verifiedDisposal = null;
          disposalRecord = { ...disposalRecord, verified: false }; conclusion = 'insufficient_evidence';
        }
      }

      const criterionRecord = command.recoveryCriterion ? {
        operator: command.recoveryCriterion.operator, threshold: command.recoveryCriterion.threshold,
        source: 'operator_confirmed' as const, confirmedBy: actor.userId, establishedLock: Boolean(verifiedDisposal && !priorCriterion),
        ruleId: member.ruleId ?? null, monitorId: member.monitorId, monitorRevision: readMonitorRevision ?? member.monitorRevision ?? null,
        metricId, ...(priorCriterion ? { priorCriterion } : {}),
      } : null;

      const dKind = verifiedDisposal?.kind ?? (command.disposalOperationId ? 'sql_operation' : 'none');
      const verificationLayers = {
        disposalLinkage: {
          kind: dKind, status: verifiedDisposal ? 'linked' : 'unlinked',
          note: verifiedDisposal?.kind === 'sql_operation' ? '已核对授权 SQL 处置记录、实例与目标库归属；不代表业务动作已复测通过。'
            : verifiedDisposal?.kind === 'action_execution' ? '已核对行动执行记录与关联验证报告。' : '未绑定或未通过核验的处置记录。',
        },
        metricObservation: { source: 'hertzbeat', metricId, unit: metricUnit, sampleCount: validSamples.length, status: stillFiring ? 'not_improved' : gaps.some(g => METRIC_GAP_CODES.has(g)) ? 'insufficient_evidence' : 'satisfied' },
        businessVerification: {
          kind: dKind,
          status: verifiedDisposal?.kind === 'action_execution' ? (stillFiring ? 'not_improved' : conclusion === 'recovered' ? 'passed' : 'unverified') : (stillFiring ? 'not_improved' : 'unverified'),
          note: verifiedDisposal?.kind === 'action_execution' ? (conclusion === 'recovered' ? '已关联通过验证的行动效果报告及处置后指标观测。' : '行动验证报告或处置后指标观测未确认业务恢复。')
            : verifiedDisposal?.kind === 'sql_operation' ? '受控 SQL 处置仅完成指标侧复测，不包含原故障业务动作验证；关闭故障须补充独立业务复核。' : '无已通过验证的处置或业务复测。',
        },
      };

      let evidenceId: string | null = null;
      if (conclusion === 'recovered' && validBasis && basis && verifiedDisposal) {
        const proof = await new InvestigationEvidenceStore(this.poolProvider, this.authorization).putOnConnection(
          c, actor, inv, { investigationId: id, requestId: basis.request_id, runId: basis.run_id }, `retest:${evidenceHash([id, key, actor.userId])}`,
          prepareEvidence({
            source: 'retest:hertzbeat-observations', summary: 'HertzBeat 来源下的处置后独立复测；由人工显式复测读取，不是模型输出。',
            resources: [member.resource], observedFrom: command.from, observedTo: command.to, collectedAt: new Date().toISOString(),
            raw: {
              basisResultId: basis.id, disposalKind: verifiedDisposal.kind,
              ...(verifiedDisposal.kind === 'action_execution'
                ? { disposalExecutionId: verifiedDisposal.executionId, disposalVerificationReportId: verifiedDisposal.verificationReportId }
                : { disposalOperationId: verifiedDisposal.operationId, disposalApprovalRequestId: verifiedDisposal.approvalRequestId, disposalTargetDatabase: verifiedDisposal.targetDatabase, disposalExpectedTargetDatabase: verifiedDisposal.expectedTargetDatabase, disposalAuthorizationSource: verifiedDisposal.authorizationSource }),
              disposal: disposalRecord, ...(criterionRecord ? { recoveryCriterion: criterionRecord } : {}), verificationLayers,
              disposalCompletedAt: verifiedDisposal.completedAt, disposalCompletedMs: verifiedDisposal.completedMs, capturedBy: actor.userId,
              sourceId, eventId: member.eventId, monitorId: member.monitorId, monitorRevision: readMonitorRevision ?? member.monitorRevision ?? null,
              metricId, expectedDimensions: expectedDims, coverage, sampleCount: validSamples.length,
            },
          }));
        evidenceId = proof.id;
      }

      const receipt = await this.save(c, actor, inv, key, command, {
        kind: 'retest', source: 'hertzbeat', scopeVersion: inv.scopeVersion, resources: inv.resources, eventId: command.eventId,
        from: command.from, to: command.to, conclusion, gaps, evidenceId, disposalOperationId: command.disposalOperationId ?? null,
        disposal: disposalRecord, recoveryCriterion: criterionRecord, verificationLayers,
        rule: { metric: metricId, unit: metricUnit, resource: member.resource, sourceId, ruleId: member.ruleId ?? null, monitorId: member.monitorId, monitorRevision: readMonitorRevision ?? member.monitorRevision ?? null },
        observations: validSamples, modelInvoked: false, actionExecuted: false,
      }, conclusion === 'not_improved' ? 'in_progress' : 'unconfirmed');
      if (claimedSqlBinding && verifiedDisposal?.kind === 'sql_operation') {
        await c.execute('UPDATE investigation_disposal_bindings SET receipt_id = ? WHERE operation_id = ? AND investigation_id = ? AND receipt_id IS NULL', [receipt.id, verifiedDisposal.operationId, id]);
      }
      await this.authorization.authorize(c as never, actor, inv, 'patch');
      return receipt;
    });
  }
}
