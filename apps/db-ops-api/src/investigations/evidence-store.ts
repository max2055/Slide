import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { ActorContext } from '../auth/actor-context.js';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { investigationEvidenceRetentionMs } from './observation-contracts.js';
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

const MAX_RAW_BYTES = 256 * 1024;
const RAW_SELECT = `SELECT *, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document FROM investigation_evidence`;
const EXPIRED_SELECT = `SELECT id, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document FROM investigation_evidence`;

export function prepareEvidence(input: EvidenceInput): Omit<EvidenceInput, 'raw'> & { raw: any; contentHash: string } {
  const nonEmpty = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;
  if (!input || !nonEmpty(input.source, 128) || !nonEmpty(input.summary, 2_000)
    || (input.endpoint !== undefined && (typeof input.endpoint !== 'string' || !input.endpoint.trim() || input.endpoint.trim().length > 256))
    || (input.collectionId !== undefined && !nonEmpty(input.collectionId, 240))
    || !instant(input.collectedAt) || (input.observedFrom === null) !== (input.observedTo === null)
    || (input.observedFrom !== null && (!instant(input.observedFrom) || !instant(input.observedTo!)
      || Date.parse(input.observedFrom) > Date.parse(input.observedTo!) || Date.parse(input.observedTo!) > Date.parse(input.collectedAt)))
    || !Array.isArray(input.resources) || input.resources.length > 20
    || input.resources.some(r => !r || !['instance', 'server', 'network_device'].includes(r.type) || !Number.isSafeInteger(r.id) || r.id < 1)
    || new Set(input.resources.map(r => `${r.type}:${r.id}`)).size !== input.resources.length) throw invalidObservation();
  let raw: unknown;
  try {
    if (Buffer.byteLength(JSON.stringify(input.raw)) > MAX_RAW_BYTES) throw invalidObservation();
    raw = JSON.parse(JSON.stringify(redactEvidence(input.raw)));
  } catch { throw invalidObservation(); }
  return {
    source: input.source, summary: redactEvidence(input.summary) as string,
    ...(typeof input.toolName === 'string' && input.toolName.trim() ? { toolName: input.toolName.trim().slice(0, 64) } : {}),
    ...(typeof input.endpoint === 'string' && input.endpoint.trim() ? { endpoint: input.endpoint.trim().slice(0, 256) } : {}),
    ...(input.collectionId === undefined ? {} : { collectionId: input.collectionId }),
    resources: input.resources.map(r => ({ type: r.type, id: r.id })).sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id),
    observedFrom: input.observedFrom, observedTo: input.observedTo, collectedAt: input.collectedAt,
    raw, contentHash: evidenceHash(raw),
  };
}

export class InvestigationEvidenceStore extends InvestigationObservationDatabase {
  async captureToolResult(c: PoolConnection, actor: ActorContext, investigation: Readonly<AdmissionInvestigation>,
    binding: ResultBinding, entry: { id: string; content: unknown; name?: string; tool_call_id?: string; timestamp?: string }): Promise<void> {
    if (entry.name === 'search_case_references') return;
    const key = `canonical-tool:${entry.id}`;
    const [existing] = await observationRows(c, 'SELECT metadata_json FROM investigation_evidence WHERE investigation_id = ? AND source_key = ?', [investigation.id, Buffer.from(key)]);
    const [clock] = await observationRows(c, 'SELECT NOW(3) AS collected_at');
    const meta = existing ? decode(existing.metadata_json) : null;
    const collectedAt = meta ? meta.collectedAt : new Date(clock.collected_at).toISOString();
    let raw = entry.content;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { /* bounded plain tool output */ } }
    const win = raw as { observedFrom?: unknown; observedTo?: unknown } | null;
    const hasWin = typeof win?.observedFrom === 'string' && instant(win.observedFrom) && typeof win?.observedTo === 'string' && instant(win.observedTo);
    const prepared = prepareEvidence({
      source: `tool:${entry.tool_call_id ?? entry.id}`.slice(0, 128),
      ...(entry.name ? { toolName: entry.name } : {}),
      summary: meta ? meta.summary : toolReceiptSummary(entry.name, raw),
      resources: investigation.resources.map(r => ({ type: r.type, id: r.id })),
      observedFrom: hasWin ? win!.observedFrom as string : null, observedTo: hasWin ? win!.observedTo as string : null, collectedAt, raw,
    });
    await this.putOnConnection(c, actor, investigation, { investigationId: binding.investigationId, requestId: binding.requestId, runId: binding.runId }, key, prepared);
  }

  async put(caller: ActorContext, binding: ResultBinding, key: string, input: EvidenceInput): Promise<InvestigationEvidence> {
    const prepared = prepareEvidence(structuredClone(input));
    const copy = { ...binding };
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw invalidObservation();
    return this.transaction(caller, copy.investigationId, async (c, inv, actor) => {
      await this.assertBinding(c, actor, inv, copy);
      return this.putOnConnection(c, actor, inv, copy, key, prepared);
    });
  }

  async putOnConnection(c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>,
    binding: ResultBinding, key: string, prepared: ReturnType<typeof prepareEvidence>): Promise<InvestigationEvidence> {
    if (prepared.resources.some(r => !inv.resources.some(x => r.type === x.type && r.id === x.id))) throw absentObservation();
    await this.authorization.authorize(c as never, actor, inv, 'content', prepared.resources);
    const payloadHash = evidenceHash({ binding, prepared });
    const legacyHash = prepared.toolName !== undefined ? evidenceHash({ binding, prepared: (({ toolName: _, ...rest }) => rest)(prepared) }) : null;
    const [existing] = await observationRows(c, `${RAW_SELECT} WHERE investigation_id = ? AND source_key = ? FOR UPDATE`, [inv.id, Buffer.from(key)]);
    if (existing) {
      if (existing.payload_hash !== payloadHash && (legacyHash === null || existing.payload_hash !== legacyHash))
        throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
      return this.view(existing);
    }
    const id = randomUUID(), expiresAt = new Date(Date.parse(prepared.collectedAt) + investigationEvidenceRetentionMs);
    const { raw, contentHash, ...metadata } = prepared;
    const { endpoint: _e, collectionId: _c, ...publicMeta } = metadata;
    const failureReceipt = isFailedEvidenceReceipt(metadata, raw);
    const faultIdentity = failureReceipt ? extractStoredFaultIdentity(raw, metadata) : null;
    const expired = expiresAt.getTime() <= Date.now();
    await c.execute(`INSERT INTO investigation_evidence (id, investigation_id, request_id, run_id, source_key, payload_hash, content_hash, metadata_json, raw_json, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, inv.id, binding.requestId, binding.runId, Buffer.from(key), payloadHash, contentHash,
      JSON.stringify({ ...metadata, failureReceipt, ...(faultIdentity ? { faultIdentity } : {}) }), JSON.stringify(raw), expiresAt]);
    await appendObservation(c, inv.id, `evidence:${id}`, { type: 'evidence.added', requestId: binding.requestId, runId: binding.runId, occurredAt: prepared.collectedAt, payload: { evidenceId: id } });
    return { ...publicMeta, ...binding, id, contentHash, expiresAt: expiresAt.toISOString(), status: expired ? 'expired' : 'available',
      failureReceipt, ...(expired ? { expiryReason: 'RETENTION_EXPIRED' as const } : {}) };
  }

  private parseRaw(row: any): { present: boolean; value: unknown } {
    if (row.raw_document == null && row.raw_json == null) return { present: false, value: undefined };
    try { return { present: true, value: row.raw_document != null ? JSON.parse(row.raw_document) : decode(row.raw_json) }; }
    catch { return { present: false, value: undefined }; }
  }

  private view(row: any): InvestigationEvidence {
    const expired = row.expired_at !== null || new Date(row.expires_at).getTime() <= Date.now();
    const meta = decode(row.metadata_json);
    const { endpoint: _e, collectionId: _c, faultIdentity: _f, failureReceipt: stored, ...publicMeta } = meta && typeof meta === 'object' ? meta : {};
    let failureReceipt: boolean | undefined = typeof stored === 'boolean' ? stored : undefined;
    if (!expired) { const parsed = this.parseRaw(row); if (parsed.present) failureReceipt = isFailedEvidenceReceipt(meta, parsed.value); }
    return { ...publicMeta, id: row.id, investigationId: row.investigation_id, requestId: row.request_id, runId: row.run_id,
      contentHash: row.content_hash, expiresAt: new Date(row.expires_at).toISOString(), status: expired ? 'expired' : 'available',
      ...(failureReceipt !== undefined ? { failureReceipt } : {}), ...(expired ? { expiryReason: 'RETENTION_EXPIRED' as const } : {}) };
  }

  private async purgeExpiredRow(c: PoolConnection, row: any): Promise<boolean | undefined> {
    const meta = decode(row.metadata_json), hasFlag = typeof meta?.failureReceipt === 'boolean';
    let flag: boolean | undefined = hasFlag ? meta.failureReceipt : undefined;
    let identity = meta?.faultIdentity ?? undefined;
    if (flag !== false) {
      const parsed = this.parseRaw(row);
      if (parsed.present) {
        if (!hasFlag) flag = isFailedEvidenceReceipt(meta, parsed.value);
        if (flag === true) identity = extractStoredFaultIdentity(parsed.value, meta) ?? undefined;
      }
    }
    const sets: string[] = [], params: string[] = [];
    let expr = 'metadata_json';
    if (!hasFlag && flag !== undefined) { expr = `JSON_SET(${expr}, '$.failureReceipt', CAST(? AS JSON))`; params.push(JSON.stringify(flag)); }
    if (flag === true && identity !== undefined) { expr = `JSON_SET(${expr}, '$.faultIdentity', CAST(? AS JSON))`; params.push(JSON.stringify(identity)); }
    if (params.length) sets.push(`metadata_json = ${expr}`);
    sets.push('raw_json = NULL', 'expired_at = COALESCE(expired_at, NOW(3))');
    params.push(row.id);
    await c.execute(`UPDATE investigation_evidence SET ${sets.join(', ')} WHERE id = ?`, params);
    return flag;
  }

  async get(caller: ActorContext, id: string, evidenceId: string, raw = false): Promise<InvestigationEvidence> {
    if (!isId(evidenceId)) throw invalidObservation();
    return this.transaction(caller, id, async (c, inv, actor) => {
      const [row] = await observationRows(c, `${RAW_SELECT} WHERE id = ? AND investigation_id = ? FOR UPDATE`, [evidenceId, id]);
      if (!row) throw absentObservation();
      const view = this.view(row);
      await this.authorization.authorize(c as never, actor, inv, 'content', view.resources);
      if (view.status === 'expired') {
        const derived = await this.purgeExpiredRow(c, row);
        if (derived !== undefined && view.failureReceipt === undefined) view.failureReceipt = derived;
        return view;
      }
      return raw ? { ...view, raw: decode(row.raw_document) } : view;
    });
  }

  async expire(caller: ActorContext, id: string, limit = 200): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalidObservation();
    return this.transaction(caller, id, async (c, inv, actor) => {
      await this.authorization.authorize(c as never, actor, inv, 'continue');
      const rows = await observationRows(c, `${EXPIRED_SELECT} WHERE investigation_id = ? AND expires_at <= NOW(3) AND raw_json IS NOT NULL ORDER BY expires_at, id LIMIT ? FOR UPDATE`, [id, limit]);
      for (const row of rows) await this.purgeExpiredRow(c, row);
      return rows.length;
    });
  }

  async purgeExpired(limit = 200): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalidObservation();
    const pool = this.poolProvider();
    if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const c = await pool.getConnection();
    try {
      await c.beginTransaction();
      const rows = await observationRows(c, `${EXPIRED_SELECT} WHERE expires_at <= NOW(3) AND raw_json IS NOT NULL ORDER BY expires_at, id LIMIT ? FOR UPDATE SKIP LOCKED`, [limit]);
      for (const row of rows) await this.purgeExpiredRow(c, row);
      await c.commit();
      return rows.length;
    } catch (error) { await c.rollback(); throw error; } finally { c.release(); }
  }
}
