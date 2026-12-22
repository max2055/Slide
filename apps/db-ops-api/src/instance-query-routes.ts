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
  if (issue === 'not-connected') {
    return reply.code(503).send({ error: connectionMessage, code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' });
  }
  const { status, error } = sourceFailure[issue];
  return reply.code(status).send({ error });
}

async function replyMissingOrRemovedInstance(reply: FastifyReply, instanceId: number): Promise<boolean> {
  const instance = await instanceDatabaseService.getInstanceById(instanceId);
  if (!instance) {
    reply.code(404).send({ error: '实例不存在' });
    return true;
  }
  if (instance.lifecycle_state && instance.lifecycle_state !== 'available') {
    reply.code(410).send({ error: 'INSTANCE_REMOVED', lifecycle_state: instance.lifecycle_state });
    return true;
  }
  return false;
}

export async function handleInstanceDatabasesRequest(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const instanceId = Number(id);
  try {
    if (await replyMissingOrRemovedInstance(reply, instanceId)) return reply;
    const databases = await listDatabasesOnDemand(instanceId);
    if (databases !== null) return reply.send(databases);
    if (await replyMissingOrRemovedInstance(reply, instanceId)) return reply;
    return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
  } catch {
    return reply.code(502).send({ error: 'SOURCE_READ_FAILED' });
  }
}

async function readSnapshot(reply: FastifyReply, id: number, kind: 'sessions' | 'topsql' | 'capacity', actor: ActorContext) {
  try {
    const snapshot = await readDatabaseSnapshot(id, kind, actor);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('access-control-expose-headers', 'x-slide-query-source, x-slide-observed-at');
    reply.header('x-slide-query-source', `monitoring-${snapshot.app === 'postgresql' ? 'postgres' : snapshot.app}`);
    reply.header('x-slide-observed-at', new Date(snapshot.observedAt).toISOString());
    return snapshot;
  } catch (error) {
    if (error instanceof ActorAuthenticationError) reply.code(401).send({ error: 'UNAUTHORIZED' });
    else if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
    else reply.code(503).send({ error: databaseSnapshotError(error) });
  }
  return null;
}

// Shared by the platform server and real-service query acceptance tests.
export async function registerInstanceQueryRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler): Promise<void> {
  // 获取慢查询 (TopSQL)
  fastify.get('/api/database/instances/:id/topsql', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const { limit = 10 } = request.query as any;
      const requested = Number(limit);
      const size = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 10) : 10;
      const snapshot = await readSnapshot(reply, Number(id), 'topsql', (request as unknown as { user: ActorContext }).user);
      if (snapshot) return reply.send(projectDatabaseRanking(snapshot.rows).slice(0, size));
      return;
    } catch (error) {
      if (error instanceof Error && error.message === 'SOURCE_UNAVAILABLE') return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return queryFailure(reply, 'read-failed', '');
    }
  });

  // 获取会话列表
  fastify.get('/api/database/instances/:id/sessions', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const snapshot = await readSnapshot(reply, Number(id), 'sessions', (request as unknown as { user: ActorContext }).user);
      if (snapshot) return reply.send(projectDatabaseSessions(snapshot.rows));
      return;
    } catch (error) {
      if (error instanceof Error && error.message === 'SOURCE_UNAVAILABLE') return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return queryFailure(reply, 'read-failed', '');
    }
  });

  fastify.get('/api/database/instances/:id/schema-objects', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const instanceId = Number(id);
    try {
      if (await replyMissingOrRemovedInstance(reply, instanceId)) return reply;
      let issue: QueryReadIssue = 'not-connected';
      const objects = await databaseService.getSchemaObjects(instanceId, value => { issue = value; });
      if (objects !== null) return reply.send(objects);
      if (await replyMissingOrRemovedInstance(reply, instanceId)) return reply;
      return queryFailure(reply, issue, '无法获取结构目录，实例未连接');
    } catch {
      return queryFailure(reply, 'read-failed', '');
    }
  });

  fastify.get('/api/database/instances/:id/capacity', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const snapshot = await readSnapshot(reply, Number(id), 'capacity', (request as unknown as { user: ActorContext }).user);
      if (!snapshot) return;
      const capacity = projectDatabaseCapacity(snapshot);
      if (!capacity) return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return reply.send(capacity);
    } catch {
      return queryFailure(reply, 'read-failed', '');
    }
  });

}
