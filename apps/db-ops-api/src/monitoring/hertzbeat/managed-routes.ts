import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { requireInstanceAccess, hasUnrestrictedInstanceAccess } from '../../auth/require-instance-access.js';
import { requirePermission } from '../../auth/require-permission.js';
import { dbConnection } from '../../db-connection.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { loadManagedBindings, managedDatabasesEnabled, managedAppEnabled, managedDatabaseApps, type ManagedDatabaseApp, type ManagedMonitorRow } from './managed-bindings.js';
import { monitorInterval, databaseMonitorConfig, type ManagedSnapshot, type DatabaseMonitorTarget } from './managed-native.js';
import { credential, object, readBoundedBody, type HertzBeatConnection } from './transport.js';
import type { HertzBeatBinding } from './bindings.js';
import { hertzBeatRuntime } from './runtime.js';

const base = '/api/database/instances';
const scoped = base + '/:id/managed-monitor';
const actorOf = (request: FastifyRequest) => (request as FastifyRequest & { user: ActorContext }).user;

class MonitorActionError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

interface TargetRow extends RowDataPacket, ManagedMonitorRow {
  host: string;
  port: number;
  database_name: string;
  db_type: ManagedDatabaseApp;
}

export function registerManagedDatabases(app: FastifyInstance, verify: preHandlerHookHandler, connection?: HertzBeatConnection) {
  const enabled = managedDatabasesEnabled() && Boolean(connection);
  const writeToken = credential(process.env, 'SLIDE_HERTZBEAT_WRITE_TOKEN');
  if (enabled) writeToken();

  const send = async <T>(engine: ManagedDatabaseApp, input: object): Promise<T> => {
    const response = await fetch(new URL(engine === 'mysql' ? '/v1/manage-mysql84' : '/v1/manage-postgres', connection!.origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8500),
      headers: { authorization: `Bearer ${writeToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const result = object(JSON.parse(await readBoundedBody(response)));
    if (!Object.hasOwn(result, 'data')) throw new Error('MONITOR_REQUEST_UNAVAILABLE');
    return result.data as T;
  };

  const authorize = async (request: FastifyRequest) => {
    if (!enabled) throw new MonitorActionError(404, 'MANAGED_MONITOR_UNAVAILABLE');
    if (!actorOf(request) || actorOf(request).principalKind === 'service') throw new MonitorActionError(403, 'MANAGED_MONITOR_FORBIDDEN');
    const state = await hertzBeatRuntime.inspectConfigState();
    if (state === 'error') throw new MonitorActionError(503, 'PLATFORM_UNAVAILABLE');
    if (state !== 'absent') throw new MonitorActionError(404, 'MANAGED_MONITOR_UNAVAILABLE');
    const pool = dbConnection.getPool();
    if (!pool) throw new MonitorActionError(503, 'PLATFORM_UNAVAILABLE');
    return pool;
  };

  const readTarget = async (executor: Pick<PoolConnection, 'execute'>, id: number) => {
    const [[row]] = await executor.execute<TargetRow[]>(`SELECT m.*, i.host, i.port, i.database_name, i.db_type
      FROM hertzbeat_managed_monitors m JOIN database_instances i ON i.id=m.instance_id
      WHERE i.id=? AND i.lifecycle_state='available'`, [id]);
    if (!row || !managedAppEnabled(row.db_type) || row.source_id !== connection!.sourceId) throw new MonitorActionError(404, 'MANAGED_MONITOR_NOT_FOUND');
    return row;
  };

  async function acquire(db: PoolConnection, id: number): Promise<string> {
    const lock = 'slide-hb-db:' + id;
    const [[result]] = await db.execute<RowDataPacket[]>(
      "SELECT GET_LOCK(LEFT(CONCAT(COALESCE(DATABASE(), ''), ':', ?), 64), 0) AS acquired",
      [lock],
    );
    if (Number(result.acquired) !== 1) throw new MonitorActionError(409, 'MANAGED_MONITOR_BUSY');
    return lock;
  }

  async function release(db: PoolConnection, lock?: string) {
    try {
      if (lock) {
        await db.execute("DO RELEASE_LOCK(LEFT(CONCAT(COALESCE(DATABASE(), ''), ':', ?), 64))", [lock]);
      }
      db.release();
    } catch {
      db.destroy();
    }
  }

  async function locked<T>(request: FastifyRequest, id: number, work: (db: PoolConnection, row: TargetRow) => Promise<T>) {
    const db = await (await authorize(request)).getConnection();
    let lock: string | undefined;
    try {
      lock = await acquire(db, id);
      return await work(db, await readTarget(db, id));
    } finally { await release(db, lock); }
  }

  function binding(row: TargetRow, remote: ManagedSnapshot): HertzBeatBinding {
    return {
      sourceId: row.source_id, resourceKind: 'instance', resourceId: row.instance_id, app: row.db_type,
      resourceHost: row.host, resourcePort: row.port, monitorHost: row.host, monitorPort: row.port, database: row.database_name,
      monitorId: remote.monitorId, monitorRevision: remote.revision, monitorInstance: remote.instance,
      verifiedFromMs: remote.jobStartedAt, historyFromMs: row.binding?.historyFromMs ?? remote.jobStartedAt, managed: true,
    };
  }

  async function save(db: PoolConnection, row: TargetRow, remote: ManagedSnapshot) {
    if (remote.unsupportedVersion && remote.paused) {
      await db.execute(`UPDATE hertzbeat_managed_monitors SET state='retired', monitor_id=? WHERE instance_id=?`,
        [remote.monitorId, row.instance_id]);
      return { state: 'retired' as const, interval: row.collection_interval, unsupportedVersion: true };
    }
    const mapped = binding(row, remote);
    const all = await loadManagedBindings(db);
    if (all.some(value => value.sourceId === mapped.sourceId && value.resourceId !== mapped.resourceId
      && (value.monitorId === mapped.monitorId || value.app === mapped.app && value.monitorInstance === mapped.monitorInstance))) {
      throw new MonitorActionError(409, 'MANAGED_MONITOR_TARGET_CONFLICT');
    }
    const state = remote.paused ? 'retired' : 'active';
    await db.execute(`UPDATE hertzbeat_managed_monitors
      SET state=?, monitor_id=?, binding=?, collection_interval=? WHERE instance_id=?`,
    [state, remote.monitorId, JSON.stringify(mapped), remote.interval, row.instance_id]);
    return { state, interval: remote.interval };
  }

  const target = (row: TargetRow): DatabaseMonitorTarget => ({ host: row.host, port: row.port, database: row.database_name });
  const identity = (row: TargetRow) => ({ ...target(row), key: row.owner_key, ...(row.monitor_id ? { monitorId: Number(row.monitor_id) } : {}) });
  const publicState = (row: TargetRow) => ({ state: row.state, interval: row.collection_interval,
    ...(row.db_type === 'mysql' && row.state === 'retired' && !row.binding ? { unsupportedVersion: true } : {}) });

  type Handler = (request: FastifyRequest) => Promise<object>;
  const action = (handler: Handler) => async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
    reply.header('Cache-Control', 'private, no-store');
    try { return await handler(request); }
    catch (error) {
      if (error instanceof MonitorActionError) return reply.code(error.status).send({ error: error.message });
      const validation = error instanceof Error && /^MONITOR_(TARGET|CREDENTIAL|INTERVAL)_INVALID$/.test(error.message);
      return validation ? reply.code(400).send({ error: error.message })
        : reply.code(502).send({ error: 'MANAGED_MONITOR_UNAVAILABLE' });
    }
  };
  const params = (request: FastifyRequest) => Number((request.params as { id: string }).id);
  const createAccess = [verify, requirePermission('instance:create'), requirePermission('instance:manage')];
  const updateAccess = [verify, requirePermission('instance:update'), requirePermission('instance:manage'), requireInstanceAccess('read-write')];

  for (const engine of managedDatabaseApps) {
    if (!managedAppEnabled(engine)) continue;
    const endpoint = base + (engine === 'mysql' ? '/managed-mysql84' : '/managed-postgres');
    app.post(endpoint + '/detect', { preHandler: createAccess, bodyLimit: 2048 }, action(async request => {
      await authorize(request);
      return send<{ detected: boolean }>(engine, { ...databaseMonitorConfig(object(request.body)), operation: 'detect' });
    }));

    app.post(endpoint, { preHandler: createAccess, bodyLimit: 4096 }, action(async request => {
      const pool = await authorize(request);
      const raw = object(request.body);
      const config = databaseMonitorConfig(raw);
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      const environment = typeof raw.environment === 'string' ? raw.environment : '';
      const investigationUsername = typeof raw.investigationUsername === 'string' ? raw.investigationUsername.trim() : '';
      const investigationPassword = typeof raw.investigationPassword === 'string' ? raw.investigationPassword : '';
      if (Boolean(investigationUsername) !== Boolean(investigationPassword) || investigationUsername.length > 100
        || investigationPassword.length > 100 || investigationUsername && investigationUsername === config.username) {
        throw new MonitorActionError(400, 'INVESTIGATION_CREDENTIAL_INVALID');
      }
      const description = typeof raw.description === 'string' ? raw.description : '';
      if (!name || name.length > 100 || !['development', 'testing', 'staging', 'production'].includes(environment) || description.length > 1000) {
        throw new MonitorActionError(400, 'MANAGED_RESOURCE_INVALID');
      }
      const actor = actorOf(request);
      // A delegated account restricted to an explicit set cannot expand its own boundary.
      if (actor.resourceBoundary) throw new MonitorActionError(403, 'MANAGED_MONITOR_FORBIDDEN');
      const db = await pool.getConnection();
      let lock: string | undefined;
      let committed = false;
      try {
        await db.beginTransaction();
        if (engine === 'mysql') {
          const [[same]] = await db.execute<RowDataPacket[]>(`SELECT id FROM database_instances
            WHERE host=? AND port=? AND db_type='mysql' AND lifecycle_state='available' LIMIT 1`, [config.host, config.port]);
          if (same) throw new MonitorActionError(409, 'MANAGED_MONITOR_TARGET_CONFLICT');
        }
        const all = await loadManagedBindings(db);
        if (all.some(value => value.sourceId === connection!.sourceId && value.app === engine
          && value.monitorInstance === `${config.host}:${config.port}`)) {
          throw new MonitorActionError(409, 'MANAGED_MONITOR_TARGET_CONFLICT');
        }
        const created = await instanceDatabaseService.createInstance({
          name, environment, description, db_type: engine, host: config.host, port: config.port,
          username: investigationUsername, password: investigationPassword, database_name: config.database, created_by: actor.userId,
        }, db);
        if (!created.success || !created.instanceId) throw new MonitorActionError(409, 'MANAGED_RESOURCE_CONFLICT');
        const id = created.instanceId;
        await db.execute(`INSERT INTO hertzbeat_managed_monitors
          (instance_id, source_id, monitor_endpoint, owner_key, state, collection_interval) VALUES (?, ?, ?, ?, 'creating', ?)`,
        [id, connection!.sourceId, `${config.host}:${config.port}`, randomUUID(), config.interval]);
        if (!hasUnrestrictedInstanceAccess(actor)) {
          await db.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')", [actor.userId, id]);
        }
        lock = await acquire(db, id);
        await db.commit();
        committed = true;

        // The create intent is durable before dispatch. Reconciliation never replays creation.
        const result = await (async () => {
          const row = await readTarget(db, id);
          const remote = await send<ManagedSnapshot | null>(engine, { ...config, operation: 'create', key: row.owner_key });
          return remote ? save(db, row, remote) : publicState(row);
        })().catch(() => ({ state: 'creating' as const, interval: config.interval }));
        return { id, ...result };
      } catch (error) {
        if (!committed) await db.rollback();
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
          throw new MonitorActionError(409, 'MANAGED_MONITOR_TARGET_CONFLICT');
        }
        throw error;
      } finally { await release(db, lock); }
    }));

  }

  app.get(scoped, { preHandler: [verify, requirePermission('instance:view'), requireInstanceAccess()] }, action(async request =>
    publicState(await readTarget(await authorize(request), params(request)))));

  app.post(scoped + '/reconcile', { preHandler: updateAccess }, action(request =>
    locked(request, params(request), async (db, row) => {
      if (row.state === 'retired' && !row.binding) return publicState(row);
      const remote = await send<ManagedSnapshot | null>(row.db_type, { ...identity(row), operation: 'lookup' });
      if (!remote || (row.state === 'retiring' || row.state === 'retired') && !remote.paused) return publicState(row);
      return save(db, row, remote);
    })));

  app.put(scoped, { preHandler: updateAccess, bodyLimit: 2048 }, action(request =>
    locked(request, params(request), async (db, row) => {
      if (row.state !== 'active' || !row.monitor_id) throw new MonitorActionError(409, 'MANAGED_MONITOR_NOT_ACTIVE');
      const raw = object(request.body);
      const interval = monitorInterval(raw.interval);
      const config = raw.password === undefined ? {} : databaseMonitorConfig({ ...raw, ...target(row), interval });
      const remote = await send<ManagedSnapshot | null>(row.db_type, { ...config, ...identity(row), interval, operation: 'edit' });
      if (!remote || remote.interval !== interval) throw new MonitorActionError(502, 'MANAGED_MONITOR_UPDATE_UNVERIFIED');
      return save(db, row, remote);
    })));

  app.post(scoped + '/retire', {
    preHandler: [verify, requirePermission('instance:delete'), requireInstanceAccess('admin')],
  }, action(request => locked(request, params(request), async (db, row) => {
    if (row.state === 'retired') return publicState(row);
    if (!row.monitor_id) throw new MonitorActionError(409, 'MANAGED_MONITOR_NOT_ACTIVE');
    await db.execute("UPDATE hertzbeat_managed_monitors SET state='retiring' WHERE instance_id=?", [row.instance_id]);
    const remote = await send<ManagedSnapshot | null>(row.db_type, { ...identity(row), operation: 'retire' }).catch(() => null);
    return remote?.paused ? save(db, row, remote) : { ...publicState(row), state: 'retiring' };
  })));
}
