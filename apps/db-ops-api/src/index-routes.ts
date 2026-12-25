import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { IndexUsageReadError, indexService } from './index-service.js';
import { indexDatabaseService } from './index-database-service.js';

export function registerIndexRoutes(fastify: FastifyInstance, security: { manage: preHandlerHookHandler[]; view: preHandlerHookHandler[] }): void {
  fastify.post('/api/index/collect/:instanceId', { preHandler: security.manage }, async (req, reply) => {
    try {
      const res = await indexService.collectIndexes(Number((req.params as any).instanceId));
      return 'error' in res ? reply.code(400).send({ success: false, error: res.error }) : reply.send({ success: true, data: res });
    } catch (err: any) { return reply.code(500).send({ error: err.message }); }
  });

  fastify.post('/api/index/detect/:instanceId', { preHandler: security.manage }, async (req, reply) => {
    try {
      const res = await indexService.detectRedundantIndexes(Number((req.params as any).instanceId));
      return 'error' in res ? reply.code(400).send({ success: false, error: res.error }) : reply.send(res);
    } catch (err: any) { return reply.code(500).send({ error: err.message }); }
  });

  fastify.get('/api/indexes/:instanceId', { preHandler: security.view }, async (req, reply) => {
    try { return reply.send(await indexDatabaseService.getIndexesByInstance(Number((req.params as any).instanceId))); }
    catch (err: any) { return reply.code(500).send({ error: err.message }); }
  });

  fastify.get('/api/indexes/:instanceId/redundancy', { preHandler: security.view }, async (req, reply) => {
    try { return reply.send(await indexDatabaseService.getRedundancyReport(Number((req.params as any).instanceId))); }
    catch (err: any) { return reply.code(500).send({ error: err.message }); }
  });

  fastify.get('/api/indexes/:instanceId/unused', { preHandler: security.view }, async (req, reply) => {
    try {
      const { rows, evidence } = await indexService.readUnusedIndexObservation(Number((req.params as any).instanceId));
      return reply.header('access-control-expose-headers', 'x-slide-index-usage').header('x-slide-index-usage', JSON.stringify(evidence)).send(rows);
    } catch (err: any) {
      return reply.code(err instanceof IndexUsageReadError ? 503 : 500).send({ error: err.message });
    }
  });

  fastify.get('/api/indexes/:instanceId/:tableName', { preHandler: security.view }, async (req, reply) => {
    try {
      const { instanceId, tableName } = req.params as any;
      return reply.send(await indexDatabaseService.getIndexesByTable(Number(instanceId), tableName));
    } catch (err: any) { return reply.code(500).send({ error: err.message }); }
  });
}
