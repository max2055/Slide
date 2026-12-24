import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, preHandlerHookHandler } from 'fastify';
import { requirePermission } from '../../auth/require-permission.js';
import { ErrorResponseSchema } from '../../contracts/public-api.js';
import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import { isSafeHertzBeatAppName } from './client.js';
import { HertzBeatTier2MetricQuerySchema, HertzBeatTier2MetricResultSchema, HertzBeatTier2MonitorListSchema, HertzBeatTier2MonitorMetricsSchema, HertzBeatTier2SummarySchema } from './contract.js';
import { noStore, rejectServiceActor } from './route-guards.js';
import { HertzBeatTier2Service, Tier2ActionError, hertzBeatTier2Service, type ListTier2MonitorsOptions, type Tier2MonitorStatusFilter, type Tier2RuntimeSource } from './tier2-service.js';

const ALLOWED_LIST_QUERY_KEYS = new Set(['category', 'app', 'status', 'keyword', 'page', 'pageSize']);
const SAFE_CATEGORY_QUERY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

const parseMonitorId = (raw: string): number | null => {
  if (!/^[1-9]\d{0,15}$/u.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
};
const parseIntQuery = (raw: unknown, min: number, max: number, fallback: number): number | null => {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !/^\d+$/u.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : null;
};
const sendTier2Error = (reply: FastifyReply, error: unknown) =>
  error instanceof Tier2ActionError ? reply.code(error.status).send({ error: error.code }) : reply.code(502).send({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });

export function registerHertzBeatTier2Routes(app: FastifyInstance, verifyToken: preHandlerHookHandler, runtimeOrService?: Tier2RuntimeSource | HertzBeatTier2Service): void {
  const service = runtimeOrService instanceof HertzBeatTier2Service ? runtimeOrService : runtimeOrService ? new HertzBeatTier2Service(runtimeOrService) : hertzBeatTier2Service;
  const preHandler = [verifyToken, rejectServiceActor, requirePermission('metric:view', 'config:view', 'admin:*')];
  const commonErrors = { 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema, 502: ErrorResponseSchema, 503: ErrorResponseSchema };

  app.get('/api/monitoring/hertzbeat/tier2/summary', { onRequest: noStore, preHandler, schema: { response: { 200: HertzBeatTier2SummarySchema, ...commonErrors } } }, async (request, reply) => {
    if (Object.keys((request.query ?? {}) as object).length) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    try { return reply.send(await service.getSummary()); } catch (e) { return sendTier2Error(reply, e); }
  });

  app.get('/api/monitoring/hertzbeat/tier2/monitors', { onRequest: noStore, preHandler, schema: { response: { 200: HertzBeatTier2MonitorListSchema, ...commonErrors } } }, async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some((k) => !ALLOWED_LIST_QUERY_KEYS.has(k) || (query[k] !== undefined && typeof query[k] !== 'string'))) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    const opts: ListTier2MonitorsOptions = {};
    const { category, app: rawApp, status, keyword } = query as Record<string, string | undefined>;
    if (category) {
      if (!SAFE_CATEGORY_QUERY_RE.test(category) || category.includes('..')) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
      opts.category = category;
    }
    if (rawApp) {
      if (!isSafeHertzBeatAppName(rawApp)) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
      if (ALLOWED_HERTZBEAT_APP_SET.has(rawApp)) return reply.code(400).send({ error: 'TIER1_APP_EXCLUDED' });
      opts.app = rawApp;
    }
    if (status) {
      if (status !== 'up' && status !== 'down' && status !== 'paused') return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
      opts.status = status as Tier2MonitorStatusFilter;
    }
    if (keyword) {
      if (keyword.length > 64 || CONTROL_CHARS_RE.test(keyword)) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
      opts.keyword = keyword;
    }
    const page = parseIntQuery(query.page, 0, 1_000, 0), pageSize = parseIntQuery(query.pageSize, 1, 50, 20);
    if (page === null || pageSize === null) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    opts.page = page; opts.pageSize = pageSize;
    try { return reply.send(await service.listMonitors(opts)); } catch (e) { return sendTier2Error(reply, e); }
  });

  app.get<{ Params: { monitorId: string } }>('/api/monitoring/hertzbeat/tier2/monitors/:monitorId/metrics', { onRequest: noStore, preHandler, schema: { response: { 200: HertzBeatTier2MonitorMetricsSchema, ...commonErrors } } }, async (request, reply) => {
    if (Object.keys((request.query ?? {}) as object).length) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    const monitorId = parseMonitorId(request.params.monitorId);
    if (!monitorId) return reply.code(400).send({ error: 'MONITOR_ID_INVALID' });
    try { return reply.send(await service.getMonitorMetrics(monitorId)); } catch (e) { return sendTier2Error(reply, e); }
  });

  app.post<{ Params: { monitorId: string } }>('/api/monitoring/hertzbeat/tier2/monitors/:monitorId/metrics/query', { onRequest: noStore, bodyLimit: 1_024, preHandler, schema: { response: { 200: HertzBeatTier2MetricResultSchema, ...commonErrors } } }, async (request, reply) => {
    if (Object.keys((request.query ?? {}) as object).length) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    const monitorId = parseMonitorId(request.params.monitorId);
    if (!monitorId) return reply.code(400).send({ error: 'MONITOR_ID_INVALID' });
    if (!Value.Check(HertzBeatTier2MetricQuerySchema, request.body)) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    try { return reply.send({ code: 0, data: await service.queryMonitorMetricGroup(monitorId, request.body.metricId, request.body.catalogRevision) }); }
    catch (e) { return sendTier2Error(reply, e); }
  });
}
