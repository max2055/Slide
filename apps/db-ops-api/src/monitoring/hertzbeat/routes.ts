import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActorContext } from '../../auth/actor-context.js';
import { instanceAccessLifecycle } from '../../resources/instance-access-lifecycle.js';
import type { HertzBeatBinding } from './bindings.js';
import {
  HertzBeatCapabilities, HertzBeatMetricProfile, HertzBeatMetricQuery, HertzBeatMetricResult,
} from './contract.js';
import { describeHertzBeatMetrics } from './metric-catalog.js';
import { createHertzBeatMetricReader, HertzBeatCatalogChanged } from './metrics.js';
import type { HertzBeatEventOptions } from './events-sync.js';
import { registerHertzBeatMonitoringSummary, type ResourceOverviewMonitoringReader } from './monitoring-summary.js';
import { hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant } from './resource-access.js';
import { createHertzBeatReader, type HertzBeatConnection } from './transport.js';

import type { ActiveHertzBeatRuntime } from './runtime.js';

const metricsPath = '/api/resources/:kind/:id/hertzbeat/metrics';
type VerifyToken = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

async function cacheControl(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.header('Cache-Control', 'private, no-store');
}

type MetricRequest = FastifyRequest<{ Params: { kind: string; id: string } }> & { user?: ActorContext };

interface MetricOptions {
  connection: HertzBeatConnection | undefined;
  bindings?: readonly HertzBeatBinding[];
  request?: typeof fetch;
  available?: typeof hasHertzBeatResourceEndpoint;
  now?: () => number;
  eventOptions?: HertzBeatEventOptions;
  resolveRuntime?: () => Promise<ActiveHertzBeatRuntime | null>;
  onConfigChange?: (listener: () => void) => () => void;
  poolProvider?: () => ReturnType<HertzBeatEventOptions['pool']>;
}

export function registerHertzBeatMetricRoutes(
  app: FastifyInstance,
  verifyToken: VerifyToken,
  {
    connection, bindings = [], request: upstreamFetch, available = hasHertzBeatResourceEndpoint,
    now = Date.now, eventOptions, resolveRuntime, onConfigChange, poolProvider,
  }: MetricOptions = { connection: undefined },
): ResourceOverviewMonitoringReader {
  const staticViewerOrigin = connection?.viewerOrigin;
  const staticReader = connection && createHertzBeatMetricReader(createHertzBeatReader(connection, upstreamFetch), now);
  const readSummary = connection && ((binding: HertzBeatBinding) => createHertzBeatMetricReader(
    createHertzBeatReader(connection, upstreamFetch, AbortSignal.timeout(5_000)), now,
  ).monitoringSummary(binding));
  const overview = registerHertzBeatMonitoringSummary(app, verifyToken, {
    bindings, available, now, readSnapshot: readSummary, sourceId: connection?.sourceId, eventOptions,
    resolveRuntime, onConfigChange, poolProvider,
  });
  const authenticated = { onRequest: cacheControl, preHandler: verifyToken };
  const findBinding = (list: readonly HertzBeatBinding[], sourceId: string | undefined, params: MetricRequest['params']) =>
    list.find(c => c.sourceId === sourceId && c.resourceKind === params.kind && String(c.resourceId) === params.id);

  app.get('/api/monitoring/hertzbeat/capabilities', {
    ...authenticated, schema: { response: { 200: HertzBeatCapabilities } },
  }, async (_request, reply) => {
    if (!resolveRuntime) return reply.send({ configured: Boolean(connection), managedInventory: false });
    const rt = await resolveRuntime().catch(() => null);
    return reply.send({
      configured: Boolean(rt), managedInventory: rt?.mode === 'db', ...(rt?.uiOrigin ? { uiOrigin: rt.uiOrigin } : {}),
    });
  });

  async function resolveRequestContext(request: MetricRequest, reply: FastifyReply) {
    if (resolveRuntime) {
      const rt = await resolveRuntime().catch(() => null);
      const binding = rt ? findBinding(await rt.bindings(), rt.sourceId, request.params) : undefined;
      if (!rt || !binding) { reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' }); return; }
      return { binding, reader: createHertzBeatMetricReader(rt.reader, now), viewerOrigin: rt.viewerOrigin };
    }
    const binding = findBinding(bindings, connection?.sourceId, request.params);
    if (!binding || !staticReader || (staticViewerOrigin === undefined && !binding.managed)) {
      reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
      return;
    }
    return { binding, reader: staticReader, viewerOrigin: staticViewerOrigin };
  }

  async function authorize(request: MetricRequest, reply: FastifyReply, binding: HertzBeatBinding): Promise<boolean> {
    if (reply.sent) return false;
    const fail = (code: number, error: string) => { reply.code(code).send({ error }); return false; };
    if (!hasHertzBeatResourceGrant(request.user, binding)) return fail(403, 'RESOURCE_FORBIDDEN');
    try {
      if (!await available(binding)) return fail(404, 'HERTZBEAT_BINDING_UNAVAILABLE');
    } catch { return fail(503, 'PLATFORM_UNAVAILABLE'); }

    await verifyToken(request, reply);
    if (reply.sent) return false;
    if (!hasHertzBeatResourceGrant(request.user, binding)) return fail(403, 'RESOURCE_FORBIDDEN');
    if (binding.resourceKind === 'instance' && instanceAccessLifecycle.isRevoked(binding.resourceId)) {
      return fail(404, 'HERTZBEAT_BINDING_UNAVAILABLE');
    }
    return true;
  }

  async function withAuthorized<T>(
    request: MetricRequest, reply: FastifyReply,
    fn: (ctx: NonNullable<Awaited<ReturnType<typeof resolveRequestContext>>>, reauthorize: () => Promise<boolean>) => Promise<T>,
  ) {
    const ctx = await resolveRequestContext(request, reply);
    if (!ctx || !await authorize(request, reply, ctx.binding)) return;
    const reauthorize = () => authorize(request, reply, ctx.binding);
    try {
      return await fn(ctx, reauthorize);
    } catch (error) {
      // Return a fixed message. Upstream exceptions can contain private values.
      if (!await reauthorize()) return;
      return reply.code(error instanceof HertzBeatCatalogChanged ? 409 : 502)
        .send({ error: error instanceof HertzBeatCatalogChanged ? 'HERTZBEAT_CATALOG_CHANGED' : 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    }
  }

  app.get<{ Params: MetricRequest['params'] }>(metricsPath, {
    ...authenticated, schema: { response: { 200: HertzBeatMetricProfile } },
  }, (request, reply) => withAuthorized(request, reply, async ({ binding, reader, viewerOrigin }, reauthorize) => {
    if (Object.keys(request.query ?? {}).length > 0) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    const native = await reader.catalog(binding, reauthorize);
    return reply.send({
      source: 'hertzbeat', profileVersion: 1,
      ...(viewerOrigin ? { viewerOrigin } : {}),
      metrics: [...describeHertzBeatMetrics(binding.app, binding.historyFromMs !== undefined), ...native.metrics],
      groups: native.groups, catalogRevision: native.catalogRevision, monitor: native.monitor,
    });
  }));

  app.post<{ Params: MetricRequest['params'] }>(`${metricsPath}/query`, {
    ...authenticated, bodyLimit: 1024, schema: { response: { 200: HertzBeatMetricResult } },
  }, (request, reply) => withAuthorized(request, reply, async ({ binding, reader }, reauthorize) => {
    const query = request.body;
    // Check the unmodified body. Fastify's default validator strips unknown keys.
    if (!Value.Check(HertzBeatMetricQuery, query) || Object.keys(request.query ?? {}).length > 0) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    const data = await reader.query(binding, query, reauthorize);
    return data ? reply.send({ code: 0, data }) : reply.code(400).send({ error: 'HERTZBEAT_METRIC_UNAVAILABLE' });
  }));
  return overview;
}
