import { randomBytes } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { ResourceRef } from '../../resources/types.js';
import { operationsContentHash, type OperationsPrincipal, type RelationRevision } from '../contracts.js';

export interface StoredRelation extends RelationRevision {
  origin: 'manual' | 'collector' | 'model' | 'legacy';
  author: OperationsPrincipal | null;
  confirmedBy: number | null;
  confirmedAt: string | null;
  withdrawalReason: string | null;
}

const iso = (value: string | Date): string => new Date(value).toISOString();

function revision(row: any): StoredRelation {
  const provenance = typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance;
  return {
    schemaVersion: 1, id: String(row.relation_id), relationId: String(row.relation_id), version: Number(row.version),
    contentHash: row.content_hash, source: { type: row.source_type, id: Number(row.source_id) },
    target: { type: row.target_type, id: Number(row.target_id) }, relationType: row.relation_type,
    state: row.state, evidence: provenance.evidence, origin: provenance.origin, author: provenance.author,
    observedAt: iso(row.observed_at), validFrom: iso(row.valid_from), validUntil: row.valid_until ? iso(row.valid_until) : null,
    legacyProvenance: row.legacy_provenance, confirmedBy: row.confirmed_by === null ? null : Number(row.confirmed_by),
    confirmedAt: row.confirmed_at ? iso(row.confirmed_at) : null, withdrawalReason: row.withdrawal_reason,
  };
}

function legacy(row: any): StoredRelation {
  const reverse = row.relation_type === 'hosts';
  const value: StoredRelation = {
    schemaVersion: 1, id: String(row.id), relationId: String(row.id), version: 0, contentHash: '',
    source: { type: reverse ? row.target_type : row.source_type, id: Number(reverse ? row.target_id : row.source_id) },
    target: { type: reverse ? row.source_type : row.target_type, id: Number(reverse ? row.source_id : row.target_id) },
    relationType: reverse ? 'runs_on' : row.relation_type, state: 'suggested', origin: 'legacy', author: null, evidence: [],
    legacyProvenance: row.provenance, observedAt: iso(row.valid_from), validFrom: iso(row.valid_from),
    validUntil: row.valid_until ? iso(row.valid_until) : null, confirmedBy: null, confirmedAt: null, withdrawalReason: null,
  };
  value.contentHash = relationHash(value);
  return value;
}

export function relationHash(value: StoredRelation): string {
  const { contentHash: _ignored, ...content } = value;
  return operationsContentHash(content);
}

export function newRelationId(): string { return String(2 ** 50 + randomBytes(6).readUIntBE(0, 6)); }

export class MysqlRelationSession {
  constructor(readonly connection: PoolConnection) {}
  async lockHead(id: string): Promise<void> {
    await this.connection.execute('SELECT version FROM resource_relation_revisions WHERE relation_id=? ORDER BY version DESC LIMIT 1 FOR UPDATE', [id]);
  }
  async legacyValidity(value: StoredRelation, now: Date): Promise<{ validUntil: string | null } | null> {
    if (value.legacyProvenance === null) return { validUntil: null };
    const [rows] = await this.connection.execute<any[]>(
      'SELECT valid_from,valid_until FROM resource_relations WHERE id=? FOR UPDATE', [value.relationId]);
    const row = rows[0];
    if (!row || +new Date(row.valid_from) > +now || row.valid_until && +new Date(row.valid_until) <= +now) return null;
    return { validUntil: row.valid_until ? iso(row.valid_until) : null };
  }
  async head(id: string): Promise<StoredRelation | null> {
    const [rows] = await this.connection.execute<any[]>(
      'SELECT * FROM resource_relation_revisions WHERE relation_id = ? ORDER BY version DESC LIMIT 1', [id]);
    if (rows[0]) return revision(rows[0]);
    const [old] = await this.connection.execute<any[]>('SELECT * FROM resource_relations WHERE id = ?', [id]);
    return old[0] ? legacy(old[0]) : null;
  }
  async adjacent(ref: ResourceRef, limit: number): Promise<StoredRelation[]> {
    const [ids] = await this.connection.execute<any[]>(`SELECT relation_id FROM (
      SELECT r.relation_id FROM resource_relation_revisions r
      WHERE ((r.source_type = ? AND r.source_id = ?) OR (r.target_type = ? AND r.target_id = ?))
        AND NOT EXISTS (SELECT 1 FROM resource_relation_revisions n WHERE n.relation_id=r.relation_id AND n.version>r.version)
      UNION ALL SELECT l.id FROM resource_relations l
      WHERE ((l.source_type = ? AND l.source_id = ?) OR (l.target_type = ? AND l.target_id = ?))
        AND NOT EXISTS (SELECT 1 FROM resource_relation_revisions r WHERE r.relation_id=l.id)
      ) candidates ORDER BY relation_id LIMIT ${limit}`, [ref.type, ref.id, ref.type, ref.id, ref.type, ref.id, ref.type, ref.id]);
    const result: StoredRelation[] = [];
    for (const row of ids) { const value = await this.head(String(row.relation_id)); if (value) result.push(value); }
    return result;
  }
  async append(value: StoredRelation): Promise<void> {
    await this.connection.execute(`INSERT INTO resource_relation_revisions
      (relation_id,version,schema_version,source_type,source_id,target_type,target_id,relation_type,state,content_hash,
       provenance,legacy_provenance,observed_at,confirmed_by,confirmed_at,valid_from,valid_until,withdrawal_reason)
      VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [value.relationId, value.version, value.source.type, value.source.id,
      value.target.type, value.target.id, value.relationType, value.state, value.contentHash,
      JSON.stringify({ evidence: value.evidence, origin: value.origin, author: value.author }), value.legacyProvenance,
      new Date(value.observedAt), value.confirmedBy, value.confirmedAt ? new Date(value.confirmedAt) : null,
      new Date(value.validFrom), value.validUntil ? new Date(value.validUntil) : null, value.withdrawalReason]);
  }
}
