import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { withTransaction, type SqlTransactionalPool } from '../db/query-helper.js';
import type { ResourceDetail, ResourceRef, ResourceRelation, ResourceRelationType } from './types.js';

export interface ResourceRelationStore {
  exists(ref: ResourceRef): Promise<boolean>;
  existsOn?(executor: SqlQueryExecutor, ref: ResourceRef): Promise<boolean>;
  insertRelation(relation: ResourceRelation): Promise<void>;
  listRelations(ref: ResourceRef): Promise<ResourceRelation[]>;
  describe?(ref: ResourceRef): Promise<ResourceDetail | null>;
}
export interface SqlExecutor { execute<T = unknown>(sql: string, values?: unknown[]): Promise<[T, unknown?]>; }
export interface SqlQueryExecutor { execute(sql: string, values?: unknown[]): Promise<[unknown, unknown?]>; }

const relationTypes = new Set<ResourceRelationType>(['runs_on', 'hosts', 'replicates_to', 'depends_on', 'connected_to', 'serves']);
const RESOURCE_TABLES: Record<ResourceRef['type'], string> = { instance: 'database_instances', server: 'servers', network_device: 'network_devices' };

export function hasValidTopology(relation: Pick<ResourceRelation, 'source' | 'target' | 'relationType'>): boolean {
  const { source: s, target: t, relationType: r } = relation;
  if (r === 'runs_on') return s.type === 'instance' && t.type === 'server';
  if (r === 'hosts') return false;
  if (r === 'connected_to') return (s.type === 'server' && t.type === 'network_device') || (s.type === 'network_device' && t.type === 'server');
  if (r === 'serves') return s.type === 'network_device' && t.type === 'server';
  if (r === 'replicates_to') return s.type === 'instance' && t.type === 'instance';
  return true;
}

const hasPermission = (actor: ActorContext, perm: string) =>
  actor.permissions.includes('*') || actor.permissions.includes(perm) || actor.permissions.includes(`${perm.split(':')[0]}:*`);

function withinBoundary(actor: ActorContext, ref: ResourceRef): boolean {
  if (ref.type !== 'instance' && ref.type !== 'server' && ref.type !== 'network_device') return false;
  if (!actor.resourceBoundary) return true;
  const ids = ref.type === 'instance' ? actor.resourceBoundary.instanceIds : ref.type === 'server' ? actor.resourceBoundary.serverIds : actor.resourceBoundary.networkDeviceIds;
  return ids.includes(ref.id);
}

export function canReadResource(actor: ActorContext, ref: ResourceRef): boolean {
  if (!withinBoundary(actor, ref)) return false;
  if (ref.type === 'instance') return actor.permissions.includes('*') || actor.permissions.includes('instance:*') || Boolean(actor.instanceScopes[ref.id]);
  return hasPermission(actor, ref.type === 'server' ? 'servers:view' : 'network_devices:view');
}

export function canManageResource(actor: ActorContext, ref: ResourceRef): boolean {
  if (!withinBoundary(actor, ref)) return false;
  if (ref.type === 'server') return hasPermission(actor, 'servers:manage');
  if (ref.type === 'network_device') return hasPermission(actor, 'network_devices:manage');
  if (actor.permissions.includes('*') || actor.permissions.includes('instance:*')) return true;
  return hasPermission(actor, 'instance:manage') && (actor.instanceScopes[ref.id] === 'read-write' || actor.instanceScopes[ref.id] === 'admin');
}

export class ResourceService {
  constructor(private readonly store: ResourceRelationStore) {}

  async createRelation(actor: ActorContext, relation: ResourceRelation): Promise<void> {
    if (!relationTypes.has(relation.relationType)) throw new Error('RESOURCE_RELATION_TYPE_INVALID');
    if (!hasValidTopology(relation)) throw new Error('RESOURCE_RELATION_TOPOLOGY_INVALID');
    if (!Number.isInteger(relation.source.id) || relation.source.id < 1 || !Number.isInteger(relation.target.id) || relation.target.id < 1) throw new Error('RESOURCE_REF_INVALID');
    if (relation.source.type === relation.target.type && relation.source.id === relation.target.id) throw new Error('RESOURCE_RELATION_SELF');
    if (!relation.provenance.trim() || relation.provenance.length > 64) throw new Error('RESOURCE_PROVENANCE_INVALID');
    if (Number.isNaN(relation.validFrom.getTime()) || (relation.validUntil && (Number.isNaN(relation.validUntil.getTime()) || relation.validUntil <= relation.validFrom))) throw new Error('RESOURCE_RELATION_WINDOW_INVALID');
    if (!canManageResource(actor, relation.source) || !canManageResource(actor, relation.target)) throw new Error('RESOURCE_FORBIDDEN');
    if (!await this.store.exists(relation.source) || !await this.store.exists(relation.target)) throw new Error('RESOURCE_NOT_FOUND');
    await this.store.insertRelation(relation);
  }

  async currentRelations(actor: ActorContext, ref: ResourceRef, now = new Date()): Promise<ResourceRelation[]> {
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    return (await this.store.listRelations(ref)).filter((r) => {
      const other = r.source.type === ref.type && r.source.id === ref.id ? r.target : r.source;
      return r.validFrom <= now && (!r.validUntil || r.validUntil > now) && canReadResource(actor, other);
    });
  }

  async detail(actor: ActorContext, ref: ResourceRef): Promise<ResourceDetail> {
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    const detail = await this.store.describe?.(ref);
    if (!detail) throw new Error('RESOURCE_NOT_FOUND');
    return detail;
  }
}

function resourceTable(type: ResourceRef['type']): string {
  const table = RESOURCE_TABLES[type];
  if (!table) throw new Error('RESOURCE_TYPE_INVALID');
  return table;
}

export class MysqlResourceRelationStore implements ResourceRelationStore {
  constructor(private readonly poolProvider: () => SqlTransactionalPool | null = () => dbConnection.getPool() as unknown as SqlTransactionalPool | null) {}
  private pool(): SqlTransactionalPool { const p = this.poolProvider(); if (!p) throw new Error('RESOURCE_STORE_UNAVAILABLE'); return p; }

  async exists(ref: ResourceRef): Promise<boolean> { return this.existsOn(this.pool(), ref); }
  async existsOn(executor: SqlQueryExecutor, ref: ResourceRef): Promise<boolean> {
    const [rows] = await executor.execute(`SELECT id FROM ${resourceTable(ref.type)} WHERE id = ? AND lifecycle_state = 'available' LIMIT 1`, [ref.id]);
    return (rows as Array<{ id: number }>).length > 0;
  }

  async insertRelation(relation: ResourceRelation): Promise<void> {
    await withTransaction(this.pool(), async (conn) => {
      for (const type of ['instance', 'server', 'network_device'] as const) {
        const ids = [relation.source, relation.target].filter((r) => r.type === type).map((r) => r.id).sort((a, b) => a - b);
        if (!ids.length) continue;
        const [rows] = await conn.execute<Array<{ id: number }>>(
          `SELECT id FROM ${resourceTable(type)} WHERE id IN (${ids.map(() => '?').join(', ')}) AND lifecycle_state = 'available' ORDER BY id FOR UPDATE`, ids,
        );
        if (rows.length !== new Set(ids).size) throw new Error('RESOURCE_NOT_FOUND');
      }
      const [overlaps] = await conn.execute<Array<{ id: number }>>(
        `SELECT id FROM resource_relations WHERE source_type = ? AND source_id = ? AND target_type = ? AND target_id = ? AND relation_type = ?
         ${relation.validUntil ? 'AND valid_from < ?' : ''} AND (valid_until IS NULL OR valid_until > ?) LIMIT 1 FOR UPDATE`,
        [relation.source.type, relation.source.id, relation.target.type, relation.target.id, relation.relationType, ...(relation.validUntil ? [relation.validUntil] : []), relation.validFrom],
      );
      if (overlaps.length) throw new Error('RESOURCE_RELATION_OVERLAP');
      await conn.execute(
        `INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance, metadata, valid_from, valid_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [relation.source.type, relation.source.id, relation.target.type, relation.target.id, relation.relationType, relation.provenance, relation.metadata ? JSON.stringify(relation.metadata) : null, relation.validFrom, relation.validUntil ?? null],
      );
    });
  }

  async listRelations(ref: ResourceRef): Promise<ResourceRelation[]> {
    const [rows] = await this.pool().execute<any[]>(
      `SELECT source_type, source_id, target_type, target_id, relation_type, provenance, metadata, valid_from, valid_until
       FROM resource_relations WHERE (source_type = ? AND source_id = ?) OR (target_type = ? AND target_id = ?) ORDER BY valid_from DESC`,
      [ref.type, ref.id, ref.type, ref.id],
    );
    return rows.map((r) => ({
      source: { type: r.source_type, id: Number(r.source_id) }, target: { type: r.target_type, id: Number(r.target_id) },
      relationType: r.relation_type, provenance: r.provenance, metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata,
      validFrom: new Date(r.valid_from), validUntil: r.valid_until ? new Date(r.valid_until) : null,
    }));
  }

  async describe(ref: ResourceRef): Promise<ResourceDetail | null> {
    const sqlByType: Record<ResourceRef['type'], string> = {
      instance: "SELECT id, name, db_type, environment, host, port, status, health_status FROM database_instances WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
      server: "SELECT id, label, host, port, os_type, status, last_check_at, collection_enabled FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
      network_device: "SELECT id, name, label, host, site, vendor, model, os_version, status, last_check_at, collection_enabled FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
    };
    if (!sqlByType[ref.type]) throw new Error('RESOURCE_TYPE_INVALID');
    const [rows] = await this.pool().execute<any[]>(sqlByType[ref.type], [ref.id]);
    const row = rows[0];
    if (!row) return null;
    const lastCheckAt = row.last_check_at ? new Date(row.last_check_at).toISOString() : null;
    const attributes = ref.type === 'instance'
      ? { dbType: row.db_type, environment: row.environment, host: row.host, port: Number(row.port), healthStatus: row.health_status }
      : ref.type === 'server'
        ? { host: row.host, port: Number(row.port), osType: row.os_type, lastCheckAt, collectionEnabled: Boolean(row.collection_enabled) }
        : { host: row.host, site: row.site, vendor: row.vendor, model: row.model, osVersion: row.os_version, lastCheckAt, collectionEnabled: Boolean(row.collection_enabled) };
    return { resource: ref, label: ref.type === 'instance' ? row.name : row.label || row.name || row.host, status: row.status, attributes };
  }
}

export async function hasActiveServerRelations(executor: { execute(sql: string, values?: any[]): Promise<[unknown, unknown?]> }, serverId: number): Promise<boolean> {
  const [rows] = await executor.execute(
    `SELECT id FROM resource_relations WHERE ((source_type = 'server' AND source_id = ?) OR (target_type = 'server' AND target_id = ?))
     AND (valid_until IS NULL OR (valid_until > NOW(6) AND valid_until > valid_from)) LIMIT 1`, [serverId, serverId],
  );
  return Array.isArray(rows) && rows.length > 0;
}

export const resourceService = new ResourceService(new MysqlResourceRelationStore());
