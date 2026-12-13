import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { requirePermission } from './auth/require-permission.js';
import { requireInstanceAccess } from './auth/require-instance-access.js';
import { sensitiveOperationRateLimitConfig } from './security/http-security.js';

// Share the production handlers with isolated real-database browser acceptance.
export async function registerQueryAnalysisRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler): Promise<void> {
  // 查询性能分析（QAN）
  fastify.get('/api/database/instances/:id/qan', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
  });

  // EXPLAIN 执行计划（JSON 格式）
  fastify.get('/api/database/instances/:id/explain', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:query'), requireInstanceAccess('read-only')],
  }, async (_request, reply) => {
    return reply.code(409).send({ error: 'DATABASE_INVESTIGATION_ONLY' });
  });

}
