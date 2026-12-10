import type { FastifyInstance, FastifyReply, preHandlerHookHandler } from 'fastify';
import { requirePermission } from './auth/require-permission.js';
import { requireInstanceAccess } from './auth/require-instance-access.js';
import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { databaseSnapshotError, databaseMonitoringOnly, projectDatabaseCapacity, projectDatabaseRanking, projectDatabaseSessions, readDatabaseSnapshot } from './monitoring/hertzbeat/database-snapshots.js';
import { hertzBeatMonitoringCutoverEnabled } from './monitoring/hertzbeat/cutover.js';
import { databaseService, type QueryReadIssue } from './database-service.js';

const sourceFailure = {
  'source-unavailable': { status: 503, error: 'SOURCE_UNAVAILABLE' },
  'source-forbidden': { status: 424, error: 'SOURCE_PERMISSION_DENIED' },
  'read-failed': { status: 502, error: 'SOURCE_READ_FAILED' },
} as const;

export function queryFailure(reply: FastifyReply, issue: QueryReadIssue, connectionMessage: string) {
  if (issue === 'not-connected') return reply.code(404).send({ error: connectionMessage, code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' });
  const { status, error } = sourceFailure[issue];
  return reply.code(status).send({ error });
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
export async function registerInstanceQueryRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler,
  isMonitoringOnly = databaseMonitoringOnly): Promise<void> {
  // 获取慢查询 (TopSQL)
  fastify.get('/api/database/instances/:id/topsql', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const { limit = 10 } = request.query as any;
      const requested = Number(limit);
      const size = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 10) : 10;
      if (hertzBeatMonitoringCutoverEnabled() || await isMonitoringOnly(Number(id))) {
        const snapshot = await readSnapshot(reply, Number(id), 'topsql', (request as unknown as { user: ActorContext }).user);
        if (snapshot) return reply.send(projectDatabaseRanking(snapshot.rows).slice(0, size));
        return;
      }
      let source = 'unknown';
      let issue: QueryReadIssue = 'not-connected';
      const queries = await databaseService.getSlowQueries(Number(id), size, value => { source = value; }, value => { issue = value; });
      if (!queries) {
        return queryFailure(reply, issue, '无法获取慢查询，实例未连接');
      }
      return reply.header('access-control-expose-headers', 'x-slide-query-source').header('x-slide-query-source', source).send(queries);
    } catch (error) {
      if (error instanceof Error && error.message === 'SOURCE_UNAVAILABLE') return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return queryFailure(reply, 'read-failed', '');
    }
  });

  // 获取会话列表
  fastify.get('/api/database/instances/:id/sessions', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      let issue: QueryReadIssue = 'not-connected';
      if (hertzBeatMonitoringCutoverEnabled() || await isMonitoringOnly(Number(id))) {
        const snapshot = await readSnapshot(reply, Number(id), 'sessions', (request as unknown as { user: ActorContext }).user);
        if (snapshot) return reply.send(projectDatabaseSessions(snapshot.rows));
        return;
      }
      const sessions = await databaseService.getActiveSessions(Number(id), value => { issue = value; });
      if (!sessions) {
        return queryFailure(reply, issue, '无法获取会话，实例未连接');
      }
      return reply.send(sessions);
    } catch (error) {
      if (error instanceof Error && error.message === 'SOURCE_UNAVAILABLE') return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return queryFailure(reply, 'read-failed', '');
    }
  });

  fastify.get('/api/database/instances/:id/schema-objects', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      let issue: QueryReadIssue = 'not-connected';
      if (hertzBeatMonitoringCutoverEnabled() || await isMonitoringOnly(Number(id))) return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
      const objects = await databaseService.getSchemaObjects(Number(id), value => { issue = value; });
      if (objects === null) return queryFailure(reply, issue, '无法获取结构目录，实例未连接');
      return reply.send(objects);
    } catch {
      return queryFailure(reply, 'read-failed', '');
    }
  });

  fastify.get('/api/database/instances/:id/capacity', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      let issue: QueryReadIssue = 'not-connected';
      if (hertzBeatMonitoringCutoverEnabled() || await isMonitoringOnly(Number(id))) {
        const snapshot = await readSnapshot(reply, Number(id), 'capacity', (request as unknown as { user: ActorContext }).user);
        if (!snapshot) return;
        const capacity = projectDatabaseCapacity(snapshot);
        if (!capacity) return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
        return reply.send(capacity);
      }
      const capacity = await databaseService.getCapacityInfo(Number(id), value => { issue = value; });
      if (capacity === null) return queryFailure(reply, issue, '无法获取容量信息，实例未连接');
      return reply.send(capacity);
    } catch {
      return queryFailure(reply, 'read-failed', '');
    }
  });

}
