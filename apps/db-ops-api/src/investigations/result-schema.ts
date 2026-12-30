import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import { Value } from '@sinclair/typebox/value';
import type { ActorContext } from '../auth/actor-context.js';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { freezeInvestigationCaller, type InvestigationAuthorization } from './authorization.js';
import { InvestigationResultSchema, validateInvestigationResult, readInvestigationResult, type InvestigationResult } from './contracts.js';
import { executionSummary, contextDispatchStatus, contextStopKind, contextRecommendation, stopExplanation } from './execution-summary.js';
import { InvestigationObservationDatabase, appendObservation, observationRows, decode, invalidObservation, absentObservation, type ResultBinding } from './observation-db.js';
import { InvestigationStoreError, type AdmissionInvestigation } from './store.js';

export function resultEvidenceIds(r: InvestigationResult): string[] {
  return [...new Set([
    ...r.facts.flatMap(f => f.evidenceIds),
    ...r.claims.flatMap(c => [...c.supportingEvidenceIds, ...c.contradictingEvidenceIds]),
    ...r.hypotheses.flatMap(h => [...h.supportingEvidenceIds, ...h.contradictingEvidenceIds]),
    ...(r.rootCauseVerification.status === 'unverified' ? [] : r.rootCauseVerification.evidenceIds),
    ...(r.recoveryVerification?.evidenceIds ?? []),
  ])].sort();
}

export function validateMachineResult(value: unknown, bindings: ReadonlySet<string>) {
  const res = validateInvestigationResult(value, bindings);
  if (!res.ok) return res;
  if (['human_confirmed', 'experimentally_verified'].includes(res.value.rootCauseVerification.status) || res.value.recoveryVerification || res.value.problemStatus === 'resolved') {
    return { ok: false as const, error: 'INVESTIGATION_INPUT_INVALID' };
  }
  return res;
}

export function resultView(value: unknown, bindings: ReadonlySet<string>, legacyMarkdown = '') {
  const v = readInvestigationResult(value, legacyMarkdown, bindings);
  if (v.kind === 'v2') return { kind: 'v2' as const, readOnly: true, summary: v.value.summary, rootCauseVerification: v.value.rootCauseVerification, value: v.value };
  if (v.kind === 'v1') return { kind: 'v1' as const, readOnly: true, summary: v.value.conclusions.join('\n'), rootCauseVerification: { status: 'unverified' as const }, value: v.value };
  return { kind: 'legacy' as const, readOnly: true, summary: v.displayMarkdown, rootCauseVerification: { status: 'unverified' as const }, value: null };
}

export interface VersionedInvestigationResult extends ResultBinding { id: string; version: number; result: InvestigationResult; }

export async function loadEligiblePriorEvidence(
  c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>,
  maxAcceptedVersion: number, authorization: InvestigationAuthorization,
): Promise<any[]> {
  if (!Number.isSafeInteger(maxAcceptedVersion) || maxAcceptedVersion <= 0) return [];
  const rows = await observationRows(c,
    `SELECT e.id, e.metadata_json, CAST(e.raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document, e.expires_at, e.expired_at
     FROM investigation_evidence e
     JOIN investigation_requests r ON r.id = e.request_id AND r.investigation_id = e.investigation_id
     WHERE e.investigation_id = ? AND r.accepted_version < ?
       AND e.expired_at IS NULL AND e.expires_at > NOW(3)
     ORDER BY r.accepted_version DESC, e.id DESC LIMIT 200`,
    [inv.id, maxAcceptedVersion]);
  if (!rows.length) return [];
  const uniqueResources = new Map<string, { type: 'instance' | 'server' | 'network_device'; id: number }>();
  for (const row of rows) {
    const res = decode(row.metadata_json)?.resources;
    if (!Array.isArray(res)) throw absentObservation();
    for (const r of res) {
      if (!r || !['instance', 'server', 'network_device'].includes(r.type) || !Number.isSafeInteger(r.id) || r.id < 1) {
        throw absentObservation();
      }
      uniqueResources.set(`${r.type}:${r.id}`, { type: r.type, id: r.id });
    }
  }
  await authorization.authorize(c as never, actor, inv, 'content', [...uniqueResources.values()]);
  return rows.reverse();
}

export class InvestigationResultStore extends InvestigationObservationDatabase {
  async put(caller: ActorContext, binding: ResultBinding, key: string, expectedVersion: number, value: unknown): Promise<VersionedInvestigationResult> {
    binding = { ...binding }; value = structuredClone(value);
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255 || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw invalidObservation();
    return this.transaction(caller, binding.investigationId, async (c, inv, actor) => {
      const access = await this.assertBinding(c, actor, inv, binding), subject = access.snapshot.context?.subject, cand = value as InvestigationResult;
      if (!subject || evidenceHash(cand?.subject) !== evidenceHash(subject) || cand?.provenance?.runtimeRunId !== binding.runId) throw invalidObservation();
      return this.putOnConnection(c, actor, inv, binding, key, expectedVersion, value);
    });
  }

  async putOnConnection(c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>, binding: ResultBinding, key: string, expectedVersion: number, value: unknown): Promise<VersionedInvestigationResult> {
    if (!Value.Check(InvestigationResultSchema, value)) throw invalidObservation();
    const shape = validateMachineResult(value, new Set(resultEvidenceIds(value)));
    if (!shape.ok) throw invalidObservation();
    const bound = await this.authorizedBindings(c, actor, inv, binding, resultEvidenceIds(shape.value), true, true);
    const validated = validateMachineResult(value, bound);
    if (!validated.ok) throw invalidObservation();
    const result = redactEvidence(validated.value) as InvestigationResult, payloadHash = evidenceHash({ binding, expectedVersion, result });
    const [existing] = await observationRows(c, 'SELECT * FROM investigation_results WHERE investigation_id = ? AND source_key = ? FOR UPDATE', [inv.id, Buffer.from(key)]);
    if (existing) { if (existing.payload_hash !== payloadHash) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH'); return this.view(existing); }
    const [latest] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [inv.id]);
    if (Number(latest.version) !== expectedVersion || !Number.isSafeInteger(expectedVersion + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
    const id = randomUUID(), version = expectedVersion + 1;
    await c.execute(`INSERT INTO investigation_results (id, investigation_id, request_id, run_id, version, source_key, payload_hash, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, inv.id, binding.requestId, binding.runId, version, Buffer.from(key), payloadHash, JSON.stringify(result)]);
    await appendObservation(c, inv.id, `result:${id}`, { type: 'result.persisted', requestId: binding.requestId, runId: binding.runId, occurredAt: result.createdAt, payload: { resultId: id, resultVersion: version, schemaVersion: 2 } });
    return { ...binding, id, version, result };
  }

  async persistExecutionSummary(c: PoolConnection, actor: ActorContext, binding: ResultBinding): Promise<void> {
    const inv = await this.authorization.load(c as never, binding.investigationId);
    await this.authorization.authorize(c as never, actor, inv, 'content');
    const { request, run, snapshot } = await this.assertBinding(c, actor, inv, binding);
    if (run.state === 'running' || run.state === 'cancelled') throw invalidObservation();
    const source = `execution-summary:${run.id}`;
    if ((await observationRows(c, 'SELECT id FROM investigation_results WHERE investigation_id = ? AND source_key = ?', [inv.id, Buffer.from(source)]))[0]) return;
    const primary = snapshot.resources?.find((r: { role: string }) => r.role === 'primary');
    const subject = snapshot.context?.subject ?? (primary ? { kind: 'resource', resource: { type: primary.type, id: primary.id } } : null);
    if (!subject) throw invalidObservation();
    const [latest] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [inv.id]);
    const evidence = await observationRows(c, `SELECT id, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document, expires_at, expired_at FROM investigation_evidence WHERE investigation_id = ? AND request_id = ? AND run_id = ? ORDER BY id LIMIT 100`, [binding.investigationId, binding.requestId, binding.runId]);
    const acceptedVersion = request?.accepted_version !== undefined ? Number(request.accepted_version) : null;
    const priorEvidence = acceptedVersion !== null
      ? await loadEligiblePriorEvidence(c, actor, inv, acceptedVersion, this.authorization)
      : [];
    await this.putOnConnection(c, actor, inv, binding, source, Number(latest.version), executionSummary(run, subject, evidence, priorEvidence));
  }

  private view(row: any): VersionedInvestigationResult {
    return { id: row.id, investigationId: row.investigation_id, requestId: row.request_id, runId: row.run_id, version: Number(row.version), result: decode(row.result_json) };
  }

  async authorizedBindings(c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>, binding: ResultBinding, refs: readonly string[], requireAvailable = false, allowPrior = false): Promise<Set<string>> {
    const bound = new Set<string>();
    if (!refs.length) return bound;
    let maxVersion = 0;
    if (allowPrior) {
      const [bindingReq] = await observationRows(c, 'SELECT accepted_version FROM investigation_requests WHERE id = ? AND investigation_id = ? FOR SHARE', [binding.requestId, inv.id]);
      maxVersion = bindingReq ? Number(bindingReq.accepted_version) : NaN;
      if (!Number.isSafeInteger(maxVersion) || maxVersion <= 0) throw absentObservation();
    }
    for (const ref of refs) {
      const [row] = await observationRows(c,
        allowPrior
          ? `SELECT e.*, r.accepted_version AS request_accepted_version
             FROM investigation_evidence e
             JOIN investigation_requests r ON r.id = e.request_id AND r.investigation_id = e.investigation_id
             WHERE e.id = ? AND e.investigation_id = ?
             FOR SHARE`
          : 'SELECT * FROM investigation_evidence WHERE id = ? AND investigation_id = ? AND request_id = ? AND run_id = ? FOR SHARE',
        allowPrior ? [ref, inv.id] : [ref, inv.id, binding.requestId, binding.runId]);
      if (!row) throw absentObservation();
      if (allowPrior) {
        const sameRun = row.request_id === binding.requestId && row.run_id === binding.runId;
        const evVer = Number(row.request_accepted_version);
        const earlierRun = row.request_id !== binding.requestId && Number.isSafeInteger(evVer) && evVer > 0 && evVer < maxVersion;
        if (!sameRun && !earlierRun) throw absentObservation();
      }
      await this.authorization.authorize(c as never, actor, inv, 'content', decode(row.metadata_json).resources);
      const expMs = new Date(row.expires_at).getTime();
      if (requireAvailable && (row.expired_at || !Number.isFinite(expMs) || expMs <= Date.now())) throw new InvestigationStoreError('EVIDENCE_EXPIRED');
      bound.add(ref);
    }
    return bound;
  }

  async list(caller: ActorContext, id: string, before?: number, limit = 20): Promise<{ items: VersionedInvestigationResult[]; nextBefore: number | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw invalidObservation();
    return this.transaction(caller, id, async (c, inv, actor) => {
      const rows = await observationRows(c, `SELECT * FROM investigation_results WHERE investigation_id = ? ${before === undefined ? '' : 'AND version < ?'} ORDER BY version DESC LIMIT ?`, [id, ...(before === undefined ? [] : [before]), limit + 1]);
      const items: VersionedInvestigationResult[] = [];
      for (const row of rows.slice(0, limit)) {
        const v = this.view(row);
        await this.authorizedBindings(c, actor, inv, v, resultEvidenceIds(v.result), false, true);
        if (v.result.execution?.reasonCode === 'CONTEXT_UNRECOVERABLE' && (v.result.execution.dispatchStatus === undefined || v.result.execution.dispatchStatus === 'unknown')) {
          const [runRow] = await observationRows(c, 'SELECT result_json FROM agent_runs WHERE id = ? LIMIT 1', [v.runId]);
          const exec = runRow ? decode(runRow.result_json)?.investigationExecution : undefined, stopKind = contextStopKind(exec);
          let summary = v.result.summary, recommendations = v.result.recommendations;
          const suffix = summary.includes('\n') ? summary.slice(summary.indexOf('\n')) : '';
          const needsReconcile = summary.startsWith('执行未完成，请核对停止原因与已保留的检查记录')
            || (stopKind !== 'pre_request' && summary.includes('模型请求未发送'))
            || ((stopKind === 'unknown' || stopKind === 'dispatched_unknown_usage') && !summary.includes('此前已发送模型请求，但存在未确认回执或未知用量') && (stopKind === 'dispatched_unknown_usage' || !summary.includes('存在未确认的模型回执或未知用量')));
          if (needsReconcile) {
            const recText = contextRecommendation(stopKind);
            summary = `${stopExplanation('CONTEXT_UNRECOVERABLE', exec)}。${suffix}`;
            recommendations = recommendations?.length ? recommendations.map((r, i) => i === 0 ? { ...r, action: recText } : r) : [{ action: recText, priority: 'medium' }];
          }
          v.result = { ...v.result, summary, recommendations, execution: { ...v.result.execution, dispatchStatus: contextDispatchStatus(exec) } };
        }
        items.push(v);
      }
      return { items, nextBefore: rows.length > limit ? items.at(-1)!.version : null };
    });
  }

  async latestPageSummaries(caller: ActorContext, investigationIds: readonly string[]) {
    const result = new Map<string, { canOperate: boolean; latestOutcome: { resultId: string; resultVersion: number; summary: string; gaps: string[] } | null; derivedRunState: string | null; evidenceCount: number }>();
    if (!investigationIds.length) return result;
    const actor = freezeInvestigationCaller(caller), pool = this.poolProvider();
    if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const c = await pool.getConnection();
    try {
      await c.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await c.beginTransaction();
      const ph = investigationIds.map(() => '?').join(', ');
      const [latestRows, invRows, runRows, evCountRows] = await Promise.all([
        observationRows(c, `SELECT r.* FROM investigation_results r INNER JOIN (SELECT investigation_id, MAX(version) AS max_version FROM investigation_results WHERE investigation_id IN (${ph}) GROUP BY investigation_id) m ON r.investigation_id = m.investigation_id AND r.version = m.max_version`, [...investigationIds]),
        observationRows(c, `SELECT id, active_request_id FROM investigations WHERE id IN (${ph})`, [...investigationIds]),
        observationRows(c, `SELECT ir.investigation_id, ir.id AS request_id, ar.state, JSON_EXTRACT(ar.result_json, '$.resolution') AS resolution_json FROM investigation_requests ir JOIN investigations inv ON inv.id = ir.investigation_id JOIN agent_runs ar ON ar.session_id = inv.session_id AND ar.message_id = ir.message_id AND ar.actor_id = ir.actor_id AND ar.idempotency_key = CONCAT('investigation:', ir.id) WHERE ir.investigation_id IN (${ph}) ORDER BY ir.investigation_id, ir.accepted_version, ar.created_at, ar.id`, [...investigationIds]),
        observationRows(c, `SELECT investigation_id, COUNT(*) AS n FROM investigation_evidence WHERE investigation_id IN (${ph}) GROUP BY investigation_id`, [...investigationIds]),
      ]);
      const latestByInv = new Map(latestRows.map(r => [String(r.investigation_id), r]));
      const activeByInv = new Map(invRows.map(r => [String(r.id), r.active_request_id ? String(r.active_request_id) : null]));
      const evCountByInv = new Map(evCountRows.map(r => [String(r.investigation_id), Number(r.n ?? 0)]));
      const runsByInv = new Map<string, Array<{ requestId: string; state: string; unknown: boolean }>>();
      for (const r of runRows) {
        const res = decode(r.resolution_json), invId = String(r.investigation_id), list = runsByInv.get(invId) ?? [];
        list.push({ requestId: String(r.request_id), state: String(r.state), unknown: r.state === 'partial' && (/UNKNOWN/.test(res?.reasonCode ?? '') || res?.kind === 'outcome_unknown') });
        runsByInv.set(invId, list);
      }
      const isHuman = (actor.principalKind ?? 'user') === 'user';
      for (const id of investigationIds) {
        try {
          const inv = await this.authorization.load(c as never, id);
          await this.authorization.authorize(c as never, actor, inv, 'content');
          let canOperate = false;
          if (isHuman) {
            try { await this.authorization.authorize(c as never, actor, inv, 'patch'); canOperate = true; }
            catch (e) { if (!(e instanceof InvestigationStoreError && e.statusCode === 403)) throw e; }
          }
          const lr = latestByInv.get(id);
          let latestOutcome: { resultId: string; resultVersion: number; summary: string; gaps: string[] } | null = null;
          if (lr) {
            const v = this.view(lr);
            await this.authorizedBindings(c, actor, inv, v, resultEvidenceIds(v.result), false, true);
            latestOutcome = { resultId: v.id, resultVersion: v.version, summary: v.result.summary, gaps: v.result.unresolvedQuestions };
          }
          const activeId = activeByInv.get(id) ?? null, invRuns = runsByInv.get(id) ?? [];
          const matched = activeId ? invRuns.find(r => r.requestId === activeId) : invRuns.at(-1);
          result.set(id, { canOperate, latestOutcome, derivedRunState: matched ? (matched.unknown ? 'unknown' : matched.state) : activeId ? 'queued' : null, evidenceCount: evCountByInv.get(id) ?? 0 });
        } catch (e) { if (e instanceof InvestigationStoreError && [403, 404].includes(e.statusCode)) continue; throw e; }
      }
      await c.commit();
      return result;
    } catch (e) { await c.rollback().catch(() => undefined); throw e; }
    finally { c.release(); }
  }
}
