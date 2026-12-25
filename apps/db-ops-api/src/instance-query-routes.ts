import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { requirePermission } from './auth/require-permission.js';
import { requireInstanceAccess } from './auth/require-instance-access.js';
import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { databaseService, type QueryReadIssue } from './database-service.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { listDatabasesOnDemand } from './on-demand-db.js';
import { databaseSnapshotError, projectDatabaseCapacity, projectDatabaseRanking, projectDatabaseSessions, readDatabaseSnapshot } from './monitoring/hertzbeat/database-snapshots.js';

const sourceFailure = {
  'source-unavailable': { status: 503, error: 'SOURCE_UNAVAILABLE' },
  'source-forbidden': { status: 424, error: 'SOURCE_PERMISSION_DENIED' },
  'read-failed': { status: 502, error: 'SOURCE_READ_FAILED' },
} as const;

export function queryFailure(reply: FastifyReply, issue: QueryReadIssue, connectionMessage: string) {
  if (issue === 'not-connected') return reply.code(503).send({ error: connectionMessage, code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' });
  const { status, error } = sourceFailure[issue];
  return reply.code(status).send({ error });
}

async function replyMissingOrRemovedInstance(reply: FastifyReply, instanceId: number): Promise<boolean> {
  const inst = await instanceDatabaseService.getInstanceById(instanceId);
  if (!inst) { reply.code(404).send({ error: '实例不存在' }); return true; }
  if (inst.lifecycle_state && inst.lifecycle_state !== 'available') { reply.code(410).send({ error: 'INSTANCE_REMOVED', lifecycle_state: inst.lifecycle_state }); return true; }
  return false;
}

export async function handleInstanceDatabasesRequest(request: FastifyRequest, reply: FastifyReply) {
  const instanceId = Number((request.params as { id: string }).id);
  try {
    if (await replyMissingOrRemovedInstance(reply, instanceId)) return reply;
    const dbs = await listDatabasesOnDemand(instanceId);
    if (dbs !== null) return reply.send(dbs);
    if (await replyMissingOrRemovedInstance(reply, instanceId)) return reply;
    return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
  } catch { return reply.code(502).send({ error: 'SOURCE_READ_FAILED' }); }
}

async function readSnapshot(reply: FastifyReply, id: number, kind: 'sessions' | 'topsql' | 'capacity', actor: ActorContext) {
  try {
    const snap = await readDatabaseSnapshot(id, kind, actor);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('access-control-expose-headers', 'x-slide-query-source, x-slide-observed-at');
    reply.header('x-slide-query-source', `monitoring-${snap.app === 'postgresql' ? 'postgres' : snap.app}`);
    reply.header('x-slide-observed-at', new Date(snap.observedAt).toISOString());
    return snap;
  } catch (err) {
    if (err instanceof ActorAuthenticationError) reply.code(401).send({ error: 'UNAUTHORIZED' });
    else if (err instanceof Error && err.message === 'RESOURCE_FORBIDDEN') reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
    else reply.code(503).send({ error: databaseSnapshotError(err) });
  }
  return null;
}

export async function registerInstanceQueryRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler): Promise<void> {
  fastify.get('/api/database/instances/:id/topsql', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (req, reply) => {
    try {
      const requested = Number((req.query as any).limit ?? 10);
      const size = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 10) : 10;
      const snap = await readSnapshot(reply, Number((req.params as any).id), 'topsql', (req as unknown as { user: ActorContext }).user);
      if (snap) return reply.send(projectDatabaseRanking(snap.rows).slice(0, size));
      return;
    } catch (err) {
      if (err instanceof Error && err.message === 'SOURCE_UNAVAILABLE') return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return queryFailure(reply, 'read-failed', '');
    }
  });

  fastify.get('/api/database/instances/:id/sessions', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (req, reply) => {
    try {
      const snap = await readSnapshot(reply, Number((req.params as any).id), 'sessions', (req as unknown as { user: ActorContext }).user);
      if (snap) return reply.send(projectDatabaseSessions(snap.rows));
      return;
    } catch (err) {
      if (err instanceof Error && err.message === 'SOURCE_UNAVAILABLE') return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return queryFailure(reply, 'read-failed', '');
    }
  });

  fastify.get('/api/database/instances/:id/schema-objects', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    try {
      if (await replyMissingOrRemovedInstance(reply, id)) return reply;
      let issue: QueryReadIssue = 'not-connected';
      const objects = await databaseService.getSchemaObjects(id, v => { issue = v; });
      if (objects !== null) return reply.send(objects);
      if (await replyMissingOrRemovedInstance(reply, id)) return reply;
      return queryFailure(reply, issue, '无法获取结构目录，实例未连接');
    } catch { return queryFailure(reply, 'read-failed', ''); }
  });

  fastify.get('/api/database/instances/:id/capacity', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (req, reply) => {
    try {
      const snap = await readSnapshot(reply, Number((req.params as { id: string }).id), 'capacity', (req as unknown as { user: ActorContext }).user);
      if (!snap) return;
      const cap = projectDatabaseCapacity(snap);
      return cap ? reply.send(cap) : reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
    } catch { return queryFailure(reply, 'read-failed', ''); }
  });
}
