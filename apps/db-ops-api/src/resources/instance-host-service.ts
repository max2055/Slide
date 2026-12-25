import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { withTransaction, type SqlTransactionalPool } from '../db/query-helper.js';
import { canManageResource, canReadResource } from './resource-service.js';

export type InstanceHostRole = 'standalone' | 'primary' | 'replica' | 'shard' | 'arbiter' | 'unknown';
export interface InstanceHostMapping { serverId: number; role: InstanceHostRole; notes?: string | null; }
export interface InstanceHostDetail extends InstanceHostMapping {
  host: string; port: number; label: string | null; osType: string; status: string; collectionEnabled: boolean; validFrom: Date;
}
export interface HostedInstanceDetail extends InstanceHostMapping {
  instanceId: number; name: string; dbType: string; environment: string; status: string; healthStatus: string; validFrom: Date;
}
export interface InstanceHostStore {
  instanceExists(id: number): Promise<boolean>;
  serversExist(ids: number[]): Promise<number[]>;
  replaceInstanceHosts(instanceId: number, mappings: InstanceHostMapping[], now?: Date, serverScope?: ReadonlySet<number>): Promise<InstanceHostDetail[]>;
  expireInstanceHost(instanceId: number, serverId: number, now?: Date): Promise<boolean>;
  listInstanceHosts(instanceId: number): Promise<InstanceHostDetail[]>;
  listServerInstances(serverId: number): Promise<HostedInstanceDetail[]>;
  countActiveForServer(serverId: number): Promise<number>;
}

const roles = new Set<InstanceHostRole>(['standalone', 'primary', 'replica', 'shard', 'arbiter', 'unknown']);
const hasPermission = (actor: ActorContext, permission: string) =>
  actor.permissions.includes('*') || actor.permissions.includes(permission) || actor.permissions.includes(`${permission.split(':')[0]}:*`);

function normalizeRowMapping(row: any): InstanceHostMapping {
  let meta: { role?: unknown; notes?: unknown } = {};
  if (typeof row.metadata === 'string') { try { meta = JSON.parse(row.metadata); } catch { /* ignore */ } }
  else if (row.metadata && typeof row.metadata === 'object') meta = row.metadata;
  return {
    serverId: Number(row.server_id ?? row.target_id),
    role: roles.has(meta.role as InstanceHostRole) ? meta.role as InstanceHostRole : 'unknown',
    notes: typeof meta.notes === 'string' ? meta.notes : null,
  };
}

const mapHostDetail = (row: any): InstanceHostDetail => ({
  ...normalizeRowMapping(row), host: row.host, port: Number(row.port), label: row.label,
  osType: row.os_type, status: row.status, collectionEnabled: Boolean(row.collection_enabled), validFrom: new Date(row.valid_from),
});

export class InstanceHostService {
  constructor(private readonly store: InstanceHostStore) {}

  async listHosts(actor: ActorContext, instanceId: number): Promise<InstanceHostDetail[]> {
    this.assertId(instanceId);
    if (!canReadResource(actor, { type: 'instance', id: instanceId }) || !hasPermission(actor, 'servers:view')) throw new Error('RESOURCE_FORBIDDEN');
    if (!await this.store.instanceExists(instanceId)) throw new Error('INSTANCE_NOT_FOUND');
    return (await this.store.listInstanceHosts(instanceId)).filter(({ serverId }) => canReadResource(actor, { type: 'server', id: serverId }));
  }

  async replaceHosts(actor: ActorContext, instanceId: number, rawMappings: InstanceHostMapping[]): Promise<InstanceHostDetail[]> {
    this.assertId(instanceId);
    if (!canManageResource(actor, { type: 'instance', id: instanceId }) || !hasPermission(actor, 'servers:manage')) throw new Error('RESOURCE_FORBIDDEN');
    const mappings = this.normalizeMappings(rawMappings);
    if (mappings.some(({ serverId }) => !canManageResource(actor, { type: 'server', id: serverId }))) throw new Error('RESOURCE_FORBIDDEN');
    if (!await this.store.instanceExists(instanceId)) throw new Error('INSTANCE_NOT_FOUND');
    const existingIds = new Set(await this.store.serversExist(mappings.map((m) => m.serverId)));
    if (mappings.some((m) => !existingIds.has(m.serverId))) throw new Error('SERVER_NOT_FOUND');
    return this.store.replaceInstanceHosts(instanceId, mappings, undefined, actor.resourceBoundary ? new Set(actor.resourceBoundary.serverIds) : undefined);
  }

  async unlinkHost(actor: ActorContext, instanceId: number, serverId: number): Promise<boolean> {
    this.assertId(instanceId); this.assertId(serverId);
    if (!canManageResource(actor, { type: 'instance', id: instanceId }) || !canManageResource(actor, { type: 'server', id: serverId })) throw new Error('RESOURCE_FORBIDDEN');
    return this.store.expireInstanceHost(instanceId, serverId);
  }

  async listInstances(actor: ActorContext, serverId: number): Promise<HostedInstanceDetail[]> {
    this.assertId(serverId);
    if (!canReadResource(actor, { type: 'server', id: serverId })) throw new Error('RESOURCE_FORBIDDEN');
    return (await this.store.listServerInstances(serverId)).filter((r) => canReadResource(actor, { type: 'instance', id: r.instanceId }));
  }

  async assertServerDeletable(serverId: number): Promise<void> {
    this.assertId(serverId);
    if (await this.store.countActiveForServer(serverId) > 0) throw new Error('SERVER_HAS_INSTANCE_RELATIONS');
  }

  private normalizeMappings(rawMappings: InstanceHostMapping[]): InstanceHostMapping[] {
    if (!Array.isArray(rawMappings)) throw new Error('INSTANCE_HOST_PAYLOAD_INVALID');
    if (rawMappings.length > 32) throw new Error('INSTANCE_HOST_LIMIT');
    const seen = new Set<number>();
    return rawMappings.map((raw) => {
      this.assertId(raw?.serverId);
      if (seen.has(raw.serverId)) throw new Error('INSTANCE_HOST_DUPLICATE');
      seen.add(raw.serverId);
      if (!roles.has(raw.role)) throw new Error('INSTANCE_HOST_ROLE_INVALID');
      const notes = raw.notes == null ? null : String(raw.notes).trim();
      if (notes && notes.length > 500) throw new Error('INSTANCE_HOST_NOTES_INVALID');
      return { serverId: raw.serverId, role: raw.role, notes: notes || null };
    });
  }
  private assertId(id: number): void { if (!Number.isSafeInteger(id) || id <= 0) throw new Error('RESOURCE_REF_INVALID'); }
}

const HOST_SELECT_SQL = `SELECT rr.target_id AS server_id, rr.metadata, rr.valid_from, s.host, s.port, s.label, s.os_type, s.status, s.collection_enabled
  FROM resource_relations rr JOIN servers s ON s.id = rr.target_id AND s.lifecycle_state <> 'deleted'
  WHERE rr.source_type = 'instance' AND rr.source_id = ? AND rr.target_type = 'server' AND rr.relation_type = 'runs_on'`;

export class MysqlInstanceHostStore implements InstanceHostStore {
  constructor(private readonly poolProvider: () => SqlTransactionalPool | null = () => dbConnection.getPool() as unknown as SqlTransactionalPool | null) {}
  private pool(): SqlTransactionalPool { const p = this.poolProvider(); if (!p) throw new Error('RESOURCE_STORE_UNAVAILABLE'); return p; }

  async instanceExists(id: number): Promise<boolean> {
    const [rows] = await this.pool().execute<any[]>('SELECT id FROM database_instances WHERE id = ? LIMIT 1', [id]);
    return rows.length > 0;
  }

  async serversExist(ids: number[]): Promise<number[]> {
    if (!ids.length) return [];
    const [rows] = await this.pool().execute<any[]>(`SELECT id FROM servers WHERE id IN (${ids.map(() => '?').join(', ')}) AND lifecycle_state = 'available'`, ids);
    return rows.map((r) => Number(r.id));
  }

  async replaceInstanceHosts(instanceId: number, mappings: InstanceHostMapping[], now = new Date(), serverScope?: ReadonlySet<number>): Promise<InstanceHostDetail[]> {
    return withTransaction(this.pool(), async (conn) => {
      const [instances] = await conn.execute<any[]>("SELECT id FROM database_instances WHERE id = ? AND lifecycle_state = 'available' FOR UPDATE", [instanceId]);
      if (!instances.length) throw new Error('INSTANCE_NOT_FOUND');
      if (mappings.length) {
        const serverIds = mappings.map((m) => m.serverId).sort((a, b) => a - b);
        const [servers] = await conn.execute<any[]>(`SELECT id FROM servers WHERE id IN (${serverIds.map(() => '?').join(', ')}) AND lifecycle_state = 'available' ORDER BY id FOR UPDATE`, serverIds);
        const existing = new Set(servers.map((r) => Number(r.id)));
        if (serverIds.some((id) => !existing.has(id))) throw new Error('SERVER_NOT_FOUND');
      }
      const [rows] = await conn.execute<any[]>(
        `SELECT id, target_id AS server_id, metadata, valid_from, valid_until FROM resource_relations
         WHERE source_type = 'instance' AND source_id = ? AND target_type = 'server' AND relation_type = 'runs_on' AND (valid_until IS NULL OR valid_until > ?)
         ORDER BY target_id, (valid_until IS NULL) DESC, valid_from, id FOR UPDATE`, [instanceId, now],
      );
      const desired = new Map(mappings.map((m) => [m.serverId, m])), unchanged = new Set<number>();
      for (const row of rows) {
        if (serverScope && !serverScope.has(Number(row.server_id))) continue;
        const cur = normalizeRowMapping(row), next = desired.get(cur.serverId), validFrom = new Date(row.valid_from);
        if (!unchanged.has(cur.serverId) && validFrom <= now && next && next.role === cur.role && (next.notes ?? null) === (cur.notes ?? null)) {
          unchanged.add(cur.serverId);
        } else if (validFrom >= now) await conn.execute('DELETE FROM resource_relations WHERE id = ?', [row.id]);
        else await conn.execute('UPDATE resource_relations SET valid_until = ? WHERE id = ?', [now, row.id]);
      }
      for (const m of mappings) {
        if (unchanged.has(m.serverId)) continue;
        await conn.execute(
          `INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance, metadata, valid_from, valid_until)
           VALUES ('instance', ?, 'server', ?, 'runs_on', 'manual', ?, ?, NULL)`,
          [instanceId, m.serverId, JSON.stringify({ role: m.role, notes: m.notes ?? null }), now],
        );
      }
      const [enrichedRows] = await conn.execute<any[]>(`${HOST_SELECT_SQL} AND rr.valid_from <= ? AND (rr.valid_until IS NULL OR rr.valid_until > ?) ORDER BY s.host, s.port`, [instanceId, now, now]);
      return (serverScope ? enrichedRows.filter((r) => serverScope.has(Number(r.server_id))) : enrichedRows).map(mapHostDetail);
    });
  }

  async expireInstanceHost(instanceId: number, serverId: number, now = new Date()): Promise<boolean> {
    return withTransaction(this.pool(), async (conn) => {
      const [instances] = await conn.execute<any[]>("SELECT id FROM database_instances WHERE id = ? AND lifecycle_state = 'available' FOR UPDATE", [instanceId]);
      if (!instances.length) throw new Error('INSTANCE_NOT_FOUND');
      const [rows] = await conn.execute<any[]>(
        `SELECT id, valid_from FROM resource_relations WHERE source_type = 'instance' AND source_id = ? AND target_type = 'server' AND target_id = ?
         AND relation_type = 'runs_on' AND (valid_until IS NULL OR valid_until > ?) ORDER BY id FOR UPDATE`, [instanceId, serverId, now],
      );
      let affectedRows = 0;
      for (const row of rows) {
        const [res] = new Date(row.valid_from) >= now
          ? await conn.execute<any>('DELETE FROM resource_relations WHERE id = ?', [row.id])
          : await conn.execute<any>('UPDATE resource_relations SET valid_until = ? WHERE id = ?', [now, row.id]);
        affectedRows += Number(res.affectedRows ?? 0);
      }
      return affectedRows > 0;
    });
  }

  async listInstanceHosts(instanceId: number): Promise<InstanceHostDetail[]> {
    const [rows] = await this.pool().execute<any[]>(`${HOST_SELECT_SQL} AND rr.valid_from <= NOW(6) AND (rr.valid_until IS NULL OR rr.valid_until > NOW(6)) ORDER BY s.host, s.port`, [instanceId]);
    return rows.map(mapHostDetail);
  }

  async listServerInstances(serverId: number): Promise<HostedInstanceDetail[]> {
    const [rows] = await this.pool().execute<any[]>(
      `SELECT rr.source_id AS instance_id, rr.target_id AS server_id, rr.metadata, rr.valid_from, i.name, i.db_type, i.environment, i.status, i.health_status
       FROM resource_relations rr JOIN database_instances i ON i.id = rr.source_id
       WHERE rr.source_type = 'instance' AND rr.target_type = 'server' AND rr.target_id = ? AND rr.relation_type = 'runs_on'
         AND rr.valid_from <= NOW(6) AND (rr.valid_until IS NULL OR rr.valid_until > NOW(6)) ORDER BY i.name`, [serverId],
    );
    return rows.map((r) => ({
      ...normalizeRowMapping(r), instanceId: Number(r.instance_id), name: r.name, dbType: r.db_type,
      environment: r.environment, status: r.status, healthStatus: r.health_status, validFrom: new Date(r.valid_from),
    }));
  }

  async countActiveForServer(serverId: number): Promise<number> {
    const [rows] = await this.pool().execute<any[]>(
      `SELECT COUNT(*) AS count FROM resource_relations WHERE source_type = 'instance' AND target_type = 'server' AND target_id = ?
       AND relation_type = 'runs_on' AND (valid_until IS NULL OR valid_until > NOW(6))`, [serverId],
    );
    return Number(rows[0]?.count ?? 0);
  }
}

export const instanceHostService = new InstanceHostService(new MysqlInstanceHostStore());
