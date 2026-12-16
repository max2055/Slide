import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { ActorContext } from '../auth/actor-context.js';
import { freezeInvestigationCaller } from './authorization.js';
import { Value } from '@sinclair/typebox/value';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { InvestigationResultSchema, validateInvestigationResult, readInvestigationResult, type InvestigationResult } from './contracts.js';
import { InvestigationStoreError, type AdmissionInvestigation } from './store.js';
import { executionSummary, contextDispatchStatus, contextStopKind, contextRecommendation, stopExplanation } from './execution-summary.js';
import { InvestigationObservationDatabase, appendObservation, observationRows, decode,
  invalidObservation, absentObservation, type ResultBinding } from './observation-db.js';

export function resultEvidenceIds(result: InvestigationResult): string[] {
  return [...new Set([...result.facts.flatMap(f => f.evidenceIds),
    ...result.claims.flatMap(c => [...c.supportingEvidenceIds, ...c.contradictingEvidenceIds]),
    ...result.hypotheses.flatMap(h => [...h.supportingEvidenceIds, ...h.contradictingEvidenceIds]),
    ...(result.rootCauseVerification.status === 'unverified' ? [] : result.rootCauseVerification.evidenceIds),
    ...(result.recoveryVerification?.evidenceIds ?? [])])].sort();
}
export function validateMachineResult(value: unknown, bindings: ReadonlySet<string>) {
  const result = validateInvestigationResult(value, bindings);
  if (!result.ok) return result;
  if (['human_confirmed', 'experimentally_verified'].includes(result.value.rootCauseVerification.status)
    || result.value.recoveryVerification || result.value.problemStatus === 'resolved') return { ok: false as const, error: 'INVESTIGATION_INPUT_INVALID' };
  return result;
}
export function resultView(value: unknown, bindings: ReadonlySet<string>, legacyMarkdown = '') {
  const view = readInvestigationResult(value, legacyMarkdown, bindings);
  if (view.kind === 'v2') return { kind: 'v2' as const, readOnly: true, summary: view.value.summary,
    rootCauseVerification: view.value.rootCauseVerification, value: view.value };
  if (view.kind === 'v1') return { kind: 'v1' as const, readOnly: true, summary: view.value.conclusions.join('\n'),
    rootCauseVerification: { status: 'unverified' as const }, value: view.value };
  return { kind: 'legacy' as const, readOnly: true, summary: view.displayMarkdown, rootCauseVerification: { status: 'unverified' as const }, value: null };
}
export interface VersionedInvestigationResult extends ResultBinding {
  id: string; version: number; result: InvestigationResult;
}

export class InvestigationResultStore extends InvestigationObservationDatabase {
  async put(caller: ActorContext, binding: ResultBinding, key: string, expectedVersion: number, value: unknown): Promise<VersionedInvestigationResult> {
    binding = { ...binding }; value = structuredClone(value);
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255 || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw invalidObservation();
    return this.transaction(caller, binding.investigationId, async (c, investigation, actor) => {
      const access = await this.assertBinding(c, actor, investigation, binding);
      const subject = access.snapshot.context?.subject;
      const candidate = value as InvestigationResult;
      if (!subject || evidenceHash(candidate?.subject) !== evidenceHash(subject) || candidate?.provenance?.runtimeRunId !== binding.runId) throw invalidObservation();
      return this.putOnConnection(c, actor, investigation, binding, key, expectedVersion, value);
    });
  }
  async putOnConnection(c: PoolConnection, actor: ActorContext, investigation: Readonly<AdmissionInvestigation>,
    binding: ResultBinding, key: string, expectedVersion: number, value: unknown): Promise<VersionedInvestigationResult> {
    // Shape first, then bind every reference to its exact original execution.
    if (!Value.Check(InvestigationResultSchema, value)) throw invalidObservation();
    const shape = validateMachineResult(value, new Set(resultEvidenceIds(value)));
    if (!shape.ok) throw invalidObservation();
    const refs = resultEvidenceIds(shape.value);
    const bound = await this.authorizedBindings(c, actor, investigation, binding, refs, true);
    const validated = validateMachineResult(value, bound);
    if (!validated.ok) throw invalidObservation();
    const result = redactEvidence(validated.value) as InvestigationResult;
    const payloadHash = evidenceHash({ binding, expectedVersion, result });
    const [existing] = await observationRows(c, 'SELECT * FROM investigation_results WHERE investigation_id = ? AND source_key = ? FOR UPDATE', [investigation.id, Buffer.from(key)]);
    if (existing) {
      if (existing.payload_hash !== payloadHash) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
      return this.view(existing);
    }
    const [latest] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [investigation.id]);
    if (Number(latest.version) !== expectedVersion || !Number.isSafeInteger(expectedVersion + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
    const id = randomUUID(), version = expectedVersion + 1;
    await c.execute(`INSERT INTO investigation_results
      (id, investigation_id, request_id, run_id, version, source_key, payload_hash, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, investigation.id, binding.requestId, binding.runId, version, Buffer.from(key), payloadHash, JSON.stringify(result)]);
    await appendObservation(c, investigation.id, `result:${id}`, { type: 'result.persisted', requestId: binding.requestId,
      runId: binding.runId, occurredAt: result.createdAt, payload: { resultId: id, resultVersion: version, schemaVersion: 2 } });
    return { ...binding, id, version, result };
  }
  /** Called only by the fenced Run terminal owner on its completion transaction.
   * Readers never manufacture a version. No staged answer or reasoning is used. */
  async persistExecutionSummary(c: PoolConnection, actor: ActorContext, binding: ResultBinding): Promise<void> {
    const investigation = await this.authorization.load(c as never, binding.investigationId);
    await this.authorization.authorize(c as never, actor, investigation, 'content');
    const { run, snapshot } = await this.assertBinding(c, actor, investigation, binding);
    if (run.state === 'running' || run.state === 'cancelled') throw invalidObservation();
    const source = `execution-summary:${run.id}`;
    const [existing] = await observationRows(c, 'SELECT id FROM investigation_results WHERE investigation_id = ? AND source_key = ?', [investigation.id, Buffer.from(source)]);
    if (existing) return;
    // Older admitted requests omit context.subject but still persist their
    // primary resource. Use that declared subject, never invent a target.
    const primary = snapshot.resources?.find((resource: { role: string }) => resource.role === 'primary');
    const subject = snapshot.context?.subject ?? (primary ? { kind: 'resource', resource: { type: primary.type, id: primary.id } } : null);
    if (!subject) throw invalidObservation();
    const [latest] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [investigation.id]);
    const evidence = await observationRows(c, `SELECT id, metadata_json,
      CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document, expires_at, expired_at
      FROM investigation_evidence
      WHERE investigation_id = ? AND request_id = ? AND run_id = ? ORDER BY id LIMIT 100`,
    [binding.investigationId, binding.requestId, binding.runId]);
    await this.putOnConnection(c, actor, investigation, binding, source, Number(latest.version), executionSummary(run, subject, evidence));
  }
  private view(row: any): VersionedInvestigationResult {
    return { id: row.id, investigationId: row.investigation_id, requestId: row.request_id, runId: row.run_id,
      version: Number(row.version), result: decode(row.result_json) };
  }
  async authorizedBindings(c: PoolConnection, actor: ActorContext, investigation: Readonly<AdmissionInvestigation>,
    binding: ResultBinding, refs: readonly string[], requireAvailable = false): Promise<Set<string>> {
    const bound = new Set<string>();
    for (const ref of refs) {
      const [row] = await observationRows(c, 'SELECT * FROM investigation_evidence WHERE id = ? AND investigation_id = ? AND request_id = ? AND run_id = ? FOR SHARE',
        [ref, investigation.id, binding.requestId, binding.runId]);
      if (!row) throw absentObservation();
      await this.authorization.authorize(c as never, actor, investigation, 'content', decode(row.metadata_json).resources);
      if (requireAvailable && (row.expired_at || new Date(row.expires_at).getTime() <= Date.now())) throw new InvestigationStoreError('EVIDENCE_EXPIRED');
      bound.add(ref);
    }
    return bound;
  }
  async list(caller: ActorContext, id: string, before?: number, limit = 20): Promise<{ items: VersionedInvestigationResult[]; nextBefore: number | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw invalidObservation();
    return this.transaction(caller, id, async (c, investigation, actor) => {
      const rows = await observationRows(c, `SELECT * FROM investigation_results WHERE investigation_id = ? ${before === undefined ? '' : 'AND version < ?'} ORDER BY version DESC LIMIT ?`, [id, ...(before === undefined ? [] : [before]), limit + 1]);
      const items = [];
      for (const row of rows.slice(0, limit)) {
        const view = this.view(row);
        // Expired references remain historical tombstones, never new proof.
        await this.authorizedBindings(c, actor, investigation, view, resultEvidenceIds(view.result));
        // Project authoritative dispatchStatus and reconcile stale/generic text for legacy/unknown CONTEXT_UNRECOVERABLE results on read.
        if (view.result.execution?.reasonCode === 'CONTEXT_UNRECOVERABLE'
          && (view.result.execution.dispatchStatus === undefined || view.result.execution.dispatchStatus === 'unknown')) {
          const [runRow] = await observationRows(c, 'SELECT result_json FROM agent_runs WHERE id = ? LIMIT 1', [view.runId]);
          const runJson = runRow ? decode(runRow.result_json) : null;
          const exec = runJson?.investigationExecution;
          const stopKind = contextStopKind(exec);
          const dispatchStatus = contextDispatchStatus(exec);
          let summary = view.result.summary;
          let recommendations = view.result.recommendations;
          const suffix = summary.includes('\n') ? summary.slice(summary.indexOf('\n')) : '';
          const isGenericLegacy = summary.startsWith('执行未完成，请核对停止原因与已保留的检查记录');
          const contradictsNotSent = stopKind !== 'pre_request' && summary.includes('模型请求未发送');
          const needsUnknownReconcile = (stopKind === 'unknown' || stopKind === 'dispatched_unknown_usage')
            && !summary.includes('此前已发送模型请求，但存在未确认回执或未知用量')
            && (stopKind === 'dispatched_unknown_usage' || !summary.includes('存在未确认的模型回执或未知用量'));
          if (isGenericLegacy || contradictsNotSent || needsUnknownReconcile) {
            const reconciledRec = contextRecommendation(stopKind);
            summary = `${stopExplanation('CONTEXT_UNRECOVERABLE', exec)}。${suffix}`;
            recommendations = recommendations?.length
              ? recommendations.map((rec, idx) => idx === 0 ? { ...rec, action: reconciledRec } : rec)
              : [{ action: reconciledRec, priority: 'medium' }];
          }
          view.result = {
            ...view.result,
            summary,
            recommendations,
            execution: {
              ...view.result.execution,
              dispatchStatus,
            },
          };
        }
        items.push(view);
      }
      return { items, nextBefore: rows.length > limit ? items.at(-1)!.version : null };
    });
  }

  /**
   * Batched read-only page hydration for GET /api/investigations (E1).
   * Replaces 2N per-item FOR UPDATE transactions with 1 READ COMMITTED transaction
   * while preserving identical per-investigation content authorization, evidence
   * binding authorization, and canOperate patch permission checks.
   */
  async latestPageSummaries(
    caller: ActorContext,
    investigationIds: readonly string[],
  ): Promise<Map<string, {
    canOperate: boolean;
    latestOutcome: { resultId: string; resultVersion: number; summary: string; gaps: string[] } | null;
    derivedRunState: string | null;
  }>> {
    const result = new Map<string, {
      canOperate: boolean;
      latestOutcome: { resultId: string; resultVersion: number; summary: string; gaps: string[] } | null;
      derivedRunState: string | null;
    }>();
    if (!investigationIds.length) return result;
    const actor = freezeInvestigationCaller(caller);
    const pool = this.poolProvider();
    if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const c = await pool.getConnection();
    try {
      await c.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await c.beginTransaction();
      const placeholders = investigationIds.map(() => '?').join(', ');
      const [latestRows, invRows, runRows] = await Promise.all([
        observationRows(
          c,
          `SELECT r.* FROM investigation_results r
           INNER JOIN (
             SELECT investigation_id, MAX(version) AS max_version
             FROM investigation_results
             WHERE investigation_id IN (${placeholders})
             GROUP BY investigation_id
           ) m ON r.investigation_id = m.investigation_id AND r.version = m.max_version`,
          [...investigationIds],
        ),
        observationRows(
          c,
          `SELECT id, active_request_id FROM investigations WHERE id IN (${placeholders})`,
          [...investigationIds],
        ),
        observationRows(
          c,
          `SELECT ir.investigation_id, ir.id AS request_id, ar.state,
                  JSON_EXTRACT(ar.result_json, '$.resolution') AS resolution_json
           FROM investigation_requests ir
           JOIN investigations inv ON inv.id = ir.investigation_id
           JOIN agent_runs ar
             ON ar.session_id = inv.session_id
            AND ar.message_id = ir.message_id
            AND ar.actor_id = ir.actor_id
            AND ar.idempotency_key = CONCAT('investigation:', ir.id)
           WHERE ir.investigation_id IN (${placeholders})
           ORDER BY ir.investigation_id, ir.accepted_version, ar.created_at, ar.id`,
          [...investigationIds],
        ),
      ]);
      const latestByInv = new Map<string, any>();
      for (const row of latestRows) latestByInv.set(String(row.investigation_id), row);
      const activeByInv = new Map<string, string | null>();
      for (const row of invRows) activeByInv.set(String(row.id), row.active_request_id ? String(row.active_request_id) : null);
      const runsByInv = new Map<string, Array<{ requestId: string; state: string; unknown: boolean }>>();
      for (const row of runRows) {
        const invId = String(row.investigation_id);
        const res = decode(row.resolution_json);
        const unknown = row.state === 'partial' && (/UNKNOWN/.test(res?.reasonCode ?? '') || res?.kind === 'outcome_unknown');
        const list = runsByInv.get(invId) ?? [];
        list.push({ requestId: String(row.request_id), state: String(row.state), unknown });
        runsByInv.set(invId, list);
      }

      const isHuman = (actor.principalKind ?? 'user') === 'user';
      for (const id of investigationIds) {
        try {
          const investigation = await this.authorization.load(c as never, id);
          await this.authorization.authorize(c as never, actor, investigation, 'content');
          let canOperate = false;
          if (isHuman) {
            try {
              await this.authorization.authorize(c as never, actor, investigation, 'patch');
              canOperate = true;
            } catch (error) {
              if (!(error instanceof InvestigationStoreError && error.statusCode === 403)) throw error;
            }
          }
          const latestRow = latestByInv.get(id);
          let latestOutcome: { resultId: string; resultVersion: number; summary: string; gaps: string[] } | null = null;
          if (latestRow) {
            const view = this.view(latestRow);
            await this.authorizedBindings(c, actor, investigation, view, resultEvidenceIds(view.result));
            latestOutcome = {
              resultId: view.id,
              resultVersion: view.version,
              summary: view.result.summary,
              gaps: view.result.unresolvedQuestions,
            };
          }
          const activeRequestId = activeByInv.get(id) ?? null;
          const invRuns = runsByInv.get(id) ?? [];
          const matchedRun = activeRequestId
            ? invRuns.find(r => r.requestId === activeRequestId)
            : invRuns.at(-1);
          const derivedRunState = matchedRun
            ? (matchedRun.unknown ? 'unknown' : matchedRun.state)
            : activeRequestId ? 'queued' : null;
          result.set(id, { canOperate, latestOutcome, derivedRunState });
        } catch (error) {
          if (error instanceof InvestigationStoreError && [403, 404].includes(error.statusCode)) continue;
          throw error;
        }
      }
      await c.commit();
      return result;
    } catch (error) {
      await c.rollback().catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }
}
