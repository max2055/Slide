import { investigationEvidenceRetentionMs } from './observation-contracts.js';
import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { ActorContext } from '../auth/actor-context.js';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { InvestigationStoreError, type AdmissionInvestigation, type InvestigationResource } from './store.js';
import { toolReceiptSummary } from './execution-summary.js';
import { extractStoredFaultIdentity, isFailedEvidenceReceipt } from './evidence-classification.js';
import { InvestigationObservationDatabase, appendObservation, observationRows, decode, instant,
  invalidObservation, absentObservation, isId, type ResultBinding } from './observation-db.js';

export interface EvidenceInput {
  source: string; summary: string; toolName?: string; endpoint?: string; collectionId?: string;
  resources: Array<Pick<InvestigationResource, 'type' | 'id'>>;
  observedFrom: string | null; observedTo: string | null; collectedAt: string; raw: unknown;
}
export interface InvestigationEvidence extends Omit<EvidenceInput, 'raw' | 'endpoint' | 'collectionId'>, ResultBinding {
  id: string; contentHash: string; expiresAt: string; status: 'available' | 'expired';
  expiryReason?: 'RETENTION_EXPIRED'; failureReceipt?: boolean; raw?: unknown;
}
const maxRawBytes = 256 * 1024;
export function prepareEvidence(input: EvidenceInput): Omit<EvidenceInput, 'raw'> & { raw: any; contentHash: string } {
  if (!input || ![input.source, input.summary].every(v => typeof v === 'string' && !!v.trim())
    || input.source.length > 128 || input.summary.length > 2_000
    || (input.endpoint !== undefined && (typeof input.endpoint !== 'string' || !input.endpoint.trim() || input.endpoint.trim().length > 256))
    || (input.collectionId !== undefined && (typeof input.collectionId !== 'string' || !input.collectionId.trim() || input.collectionId.length > 240))
    || !instant(input.collectedAt) || (input.observedFrom === null) !== (input.observedTo === null)
    || input.observedFrom !== null && (!instant(input.observedFrom) || !instant(input.observedTo!)
      || Date.parse(input.observedFrom) > Date.parse(input.observedTo!) || Date.parse(input.observedTo!) > Date.parse(input.collectedAt))
    || !Array.isArray(input.resources) || input.resources.length > 20 || input.resources.some(r => !r
      || !['instance', 'server', 'network_device'].includes(r.type) || !Number.isSafeInteger(r.id) || r.id < 1)
    || new Set(input.resources.map(r => `${r.type}:${r.id}`)).size !== input.resources.length) throw invalidObservation();
  let raw: unknown;
  try {
    if (Buffer.byteLength(JSON.stringify(input.raw)) > maxRawBytes) throw invalidObservation();
    raw = JSON.parse(JSON.stringify(redactEvidence(input.raw)));
  } catch { throw invalidObservation(); }
  return { source: input.source, summary: redactEvidence(input.summary) as string,
    ...(typeof input.toolName === 'string' && input.toolName.trim() ? { toolName: input.toolName.trim().slice(0, 64) } : {}),
    ...(typeof input.endpoint === 'string' && input.endpoint.trim() ? { endpoint: input.endpoint.trim().slice(0, 256) } : {}),
    ...(input.collectionId === undefined ? {} : { collectionId: input.collectionId }),
    resources: input.resources.map(r => ({ type: r.type, id: r.id })).sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id),
    observedFrom: input.observedFrom, observedTo: input.observedTo, collectedAt: input.collectedAt,
    raw, contentHash: evidenceHash(raw) };
}

/** Trusted execution port; no public append endpoint. A read share/viewer can
 * read an authorized snapshot but cannot create evidence or result facts. */
export class InvestigationEvidenceStore extends InvestigationObservationDatabase {
  /** Called only by the canonical checkpoint owner on its fenced transaction.
   * Unknown observation windows stay null; collection time is the first SQL
   * receipt, reused across recovery rather than invented on each replay. */
  async captureToolResult(c: PoolConnection, actor: ActorContext, investigation: Readonly<AdmissionInvestigation>,
    binding: ResultBinding, entry: { id: string; content: unknown; name?: string; tool_call_id?: string; timestamp?: string }): Promise<void> {
    // Historical case text is reference material, never current observation.
    if (entry.name === 'search_case_references') return;
    const key = `canonical-tool:${entry.id}`;
    const [existing] = await observationRows(c, 'SELECT metadata_json FROM investigation_evidence WHERE investigation_id = ? AND source_key = ?', [investigation.id, Buffer.from(key)]);
    const [clock] = await observationRows(c, 'SELECT NOW(3) AS collected_at');
    const collectedAt = existing ? decode(existing.metadata_json).collectedAt : new Date(clock.collected_at).toISOString();
    let raw = entry.content;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { /* bounded plain tool output */ } }
    const window = raw as { observedFrom?: unknown; observedTo?: unknown } | null;
    const observedFrom = typeof window?.observedFrom === 'string' && instant(window.observedFrom) ? window.observedFrom : null;
    const observedTo = typeof window?.observedTo === 'string' && instant(window.observedTo) ? window.observedTo : null;
    const prepared = prepareEvidence({ source: `tool:${entry.tool_call_id ?? entry.id}`.slice(0, 128),
      ...(entry.name ? { toolName: entry.name } : {}),
      summary: existing ? decode(existing.metadata_json).summary : toolReceiptSummary(entry.name, raw),
      resources: investigation.resources.map(r => ({ type: r.type, id: r.id })),
      observedFrom: observedFrom && observedTo ? observedFrom : null, observedTo: observedFrom && observedTo ? observedTo : null, collectedAt, raw });
    await this.putOnConnection(c, actor, investigation, { investigationId: binding.investigationId, requestId: binding.requestId, runId: binding.runId }, key, prepared);
  }
  async put(caller: ActorContext, binding: ResultBinding, key: string, input: EvidenceInput): Promise<InvestigationEvidence> {
    const prepared = prepareEvidence(structuredClone(input));
    binding = { ...binding };
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw invalidObservation();
    return this.transaction(caller, binding.investigationId, async (c, investigation, actor) => {
      await this.assertBinding(c, actor, investigation, binding);
      return this.putOnConnection(c, actor, investigation, binding, key, prepared);
    });
  }

  /** Caller must already have checked the original request/Run binding. This
   * server-only port composes capture and content under one transaction. */
  async putOnConnection(c: PoolConnection, actor: ActorContext, investigation: Readonly<AdmissionInvestigation>,
    binding: ResultBinding, key: string, prepared: ReturnType<typeof prepareEvidence>): Promise<InvestigationEvidence> {
    for (const r of prepared.resources) if (!investigation.resources.some(x => r.type === x.type && r.id === x.id)) throw absentObservation();
    await this.authorization.authorize(c as never, actor, investigation, 'content', prepared.resources);
    const payloadHash = evidenceHash({ binding, prepared });
    const legacyPayloadHash = prepared.toolName !== undefined
      ? evidenceHash({ binding, prepared: (({ toolName: _toolName, ...rest }) => rest)(prepared) })
      : null;
    const [existing] = await observationRows(c, `SELECT *, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
      FROM investigation_evidence WHERE investigation_id = ? AND source_key = ? FOR UPDATE`, [investigation.id, Buffer.from(key)]);
    if (existing) {
      if (existing.payload_hash !== payloadHash && (legacyPayloadHash === null || existing.payload_hash !== legacyPayloadHash)) {
        throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
      }
      return this.view(existing);
    }
    const id = randomUUID(), expiresAt = new Date(Date.parse(prepared.collectedAt) + investigationEvidenceRetentionMs);
    const { raw, contentHash, ...metadata } = prepared;
    const { endpoint: _internalEndpoint, collectionId: _internalCollectionId, ...publicMeta } = metadata;
    const failureReceipt = isFailedEvidenceReceipt(metadata, raw);
    const faultIdentity = failureReceipt ? extractStoredFaultIdentity(raw, metadata) : null;
    const expired = expiresAt.getTime() <= Date.now();
    await c.execute(`INSERT INTO investigation_evidence
      (id, investigation_id, request_id, run_id, source_key, payload_hash, content_hash, metadata_json, raw_json, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, investigation.id, binding.requestId, binding.runId, Buffer.from(key), payloadHash,
      contentHash, JSON.stringify({ ...metadata, failureReceipt, ...(faultIdentity ? { faultIdentity } : {}) }), JSON.stringify(raw), expiresAt]);
    await appendObservation(c, investigation.id, `evidence:${id}`, { type: 'evidence.added', requestId: binding.requestId, runId: binding.runId,
      occurredAt: prepared.collectedAt, payload: { evidenceId: id } });
    return { ...publicMeta, ...binding, id, contentHash, expiresAt: expiresAt.toISOString(),
      status: expired ? 'expired' : 'available', failureReceipt,
      ...(expired ? { expiryReason: 'RETENTION_EXPIRED' as const } : {}) };
  }
  private parseRawFromRow(row: any): { present: boolean; value: unknown } {
    const hasRawDoc = row.raw_document !== undefined && row.raw_document !== null;
    const hasRawJson = row.raw_json !== undefined && row.raw_json !== null;
    if (!hasRawDoc && !hasRawJson) return { present: false, value: undefined };
    try {
      return { present: true, value: hasRawDoc ? JSON.parse(row.raw_document) : decode(row.raw_json) };
    } catch {
      // Malformed legacy raw text fails on raw=true reads; omit classification cleanly here.
      return { present: false, value: undefined };
    }
  }
  private view(row: any): InvestigationEvidence {
    const expired = row.expired_at !== null || new Date(row.expires_at).getTime() <= Date.now();
    const meta = decode(row.metadata_json);
    const { endpoint: _internalEndpoint, collectionId: _internalCollectionId, faultIdentity: _internalFaultIdentity,
      failureReceipt: storedFailureReceipt, ...publicMeta } = meta && typeof meta === 'object' ? meta : {};
    let failureReceipt: boolean | undefined = typeof storedFailureReceipt === 'boolean' ? storedFailureReceipt : undefined;
    if (!expired) {
      const parsed = this.parseRawFromRow(row);
      if (parsed.present) failureReceipt = isFailedEvidenceReceipt(meta, parsed.value);
    }
    return { ...publicMeta, id: row.id, investigationId: row.investigation_id, requestId: row.request_id,
      runId: row.run_id, contentHash: row.content_hash, expiresAt: new Date(row.expires_at).toISOString(),
      status: expired ? 'expired' : 'available',
      ...(failureReceipt !== undefined ? { failureReceipt } : {}),
      ...(expired ? { expiryReason: 'RETENTION_EXPIRED' as const } : {}) };
  }
  private async purgeExpiredRow(c: PoolConnection, row: any): Promise<boolean | undefined> {
    const meta = decode(row.metadata_json);
    const hasStoredFlag = typeof meta?.failureReceipt === 'boolean';
    const hasStoredIdentity = meta?.faultIdentity !== undefined && meta?.faultIdentity !== null;
    let derivedFlag: boolean | undefined = hasStoredFlag ? meta.failureReceipt : undefined;
    let derivedIdentity = hasStoredIdentity ? meta.faultIdentity : undefined;
    if (derivedFlag !== false) {
      const parsed = this.parseRawFromRow(row);
      if (parsed.present) {
        if (!hasStoredFlag) derivedFlag = isFailedEvidenceReceipt(meta, parsed.value);
        if (derivedFlag === true) {
          derivedIdentity = extractStoredFaultIdentity(parsed.value, meta) ?? undefined;
        }
      }
    }
    const sets: string[] = [];
    const params: string[] = [];
    let metadataExpr = 'metadata_json';
    if (!hasStoredFlag && derivedFlag !== undefined) {
      metadataExpr = `JSON_SET(${metadataExpr}, '$.failureReceipt', CAST(? AS JSON))`;
      params.push(JSON.stringify(derivedFlag));
    }
    if (derivedFlag === true && derivedIdentity !== undefined) {
      metadataExpr = `JSON_SET(${metadataExpr}, '$.faultIdentity', CAST(? AS JSON))`;
      params.push(JSON.stringify(derivedIdentity));
    }
    if (params.length > 0) {
      sets.push(`metadata_json = ${metadataExpr}`);
    }
    sets.push('raw_json = NULL', 'expired_at = COALESCE(expired_at, NOW(3))');
    params.push(row.id);
    await c.execute(`UPDATE investigation_evidence SET ${sets.join(', ')} WHERE id = ?`, params);
    return derivedFlag;
  }
  async get(caller: ActorContext, id: string, evidenceId: string, raw = false): Promise<InvestigationEvidence> {
    if (!isId(evidenceId)) throw invalidObservation();
    return this.transaction(caller, id, async (c, investigation, actor) => {
      // mysql2 eagerly decodes JSON scalars. A plain JS string cannot tell us
      // whether it is a JSON document or the document's string value. Cast at
      // the storage boundary, then parse exactly once; malformed data throws.
      const [row] = await observationRows(c, `SELECT *, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
        FROM investigation_evidence WHERE id = ? AND investigation_id = ? FOR UPDATE`, [evidenceId, id]);
      if (!row) throw absentObservation();
      const view = this.view(row);
      await this.authorization.authorize(c as never, actor, investigation, 'content', view.resources);
      if (view.status === 'expired') {
        const derived = await this.purgeExpiredRow(c, row);
        if (derived !== undefined && view.failureReceipt === undefined) view.failureReceipt = derived;
        // Commit purge first; the outer HTTP/WS boundary maps the returned
        // tombstone to 410 only for an explicitly requested raw snapshot.
        return view;
      }
      if (raw) return { ...view, raw: decode(row.raw_document) };
      return view;
    });
  }
  /** Explicit bounded maintenance; no timer or paid/external work. */
  async expire(caller: ActorContext, id: string, limit = 200): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalidObservation();
    return this.transaction(caller, id, async (c, investigation, actor) => {
      await this.authorization.authorize(c as never, actor, investigation, 'continue');
      const rows = await observationRows(c, `SELECT id, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
        FROM investigation_evidence WHERE investigation_id = ? AND expires_at <= NOW(3) AND raw_json IS NOT NULL ORDER BY expires_at, id LIMIT ? FOR UPDATE`, [id, limit]);
      for (const row of rows) await this.purgeExpiredRow(c, row);
      return rows.length;
    });
  }
  /** Trusted server maintenance deletes expired sensitive bodies only. It
   * cannot expose content, create facts, change authorization or remove hashes.
   * No model/tool/public route receives this maintenance capability. */
  async purgeExpired(limit = 200): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalidObservation();
    const pool = this.poolProvider();
    if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const c = await pool.getConnection();
    try {
      await c.beginTransaction();
      const rows = await observationRows(c, `SELECT id, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
        FROM investigation_evidence WHERE expires_at <= NOW(3) AND raw_json IS NOT NULL
        ORDER BY expires_at, id LIMIT ? FOR UPDATE SKIP LOCKED`, [limit]);
      for (const row of rows) await this.purgeExpiredRow(c, row);
      await c.commit(); return rows.length;
    } catch (error) { await c.rollback(); throw error; } finally { c.release(); }
  }
}
