import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActorContext } from '../../auth/actor-context.js';
import { instanceAccessLifecycle } from '../../resources/instance-access-lifecycle.js';
import { readHertzBeatBindings, type HertzBeatBinding } from './bindings.js';
import {
  HertzBeatCapabilities, HertzBeatMetricProfile, HertzBeatMetricQuery, HertzBeatMetricResult,
} from './contract.js';
import { describeHertzBeatMetrics } from './metric-catalog.js';
import { createHertzBeatMetricReader, HertzBeatCatalogChanged } from './metrics.js';
import type { HertzBeatEventOptions } from './events-sync.js';
import { registerHertzBeatMonitoringSummary, type ResourceOverviewMonitoringReader } from './monitoring-summary.js';
import { hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant } from './resource-access.js';
import { createHertzBeatReader, readHertzBeatConnection, type HertzBeatConnection } from './transport.js';

import { managedPostgresEnabled, managedMysql84Enabled, platformManagedBindings } from './managed-bindings.js';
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
    connection, bindings = readHertzBeatBindings(), request: upstreamFetch, available = hasHertzBeatResourceEndpoint,
    now = Date.now, eventOptions, resolveRuntime, onConfigChange, poolProvider,
  }: MetricOptions = { connection: readHertzBeatConnection() },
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

  app.get('/api/monitoring/hertzbeat/capabilities', {
    ...authenticated, schema: { response: { 200: HertzBeatCapabilities } },
  }, async (_request, reply) => {
    if (resolveRuntime) {
      const rt = await resolveRuntime().catch(() => null);
      const legacyActive = rt?.mode === 'legacy';
      return reply.send({
        managedPostgres: legacyActive && managedPostgresEnabled(),
        managedMysql84: legacyActive && managedMysql84Enabled(),
        configured: Boolean(rt),
        managedInventory: rt?.mode === 'db',
        ...(rt?.uiOrigin ? { uiOrigin: rt.uiOrigin } : {}),
      });
    }
    return reply.send({
      managedPostgres: managedPostgresEnabled(),
      managedMysql84: managedMysql84Enabled(),
      configured: Boolean(connection),
      managedInventory: false,
    });
  });

  async function resolveRequestContext(request: MetricRequest, reply: FastifyReply) {
    if (resolveRuntime) {
      const rt = await resolveRuntime().catch(() => null);
      if (!rt) {
        reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
        return;
      }
      const current = await rt.bindings();
      const binding = current.find(candidate => candidate.sourceId === rt.sourceId
        && candidate.resourceKind === request.params.kind
        && String(candidate.resourceId) === request.params.id);
      if (!binding) {
        reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
        return;
      }
      return {
        binding,
        reader: createHertzBeatMetricReader(rt.reader, now),
        viewerOrigin: rt.viewerOrigin,
      };
    }
    const current = await platformManagedBindings(bindings);
    const binding = current.find(candidate => candidate.sourceId === connection?.sourceId && candidate.resourceKind === request.params.kind
      && String(candidate.resourceId) === request.params.id);
    if (!binding || !staticReader || (staticViewerOrigin === undefined && !binding.managed)) {
      reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
      return;
    }
    return { binding, reader: staticReader, viewerOrigin: staticViewerOrigin };
  }

  async function authorize(request: MetricRequest, reply: FastifyReply, binding: HertzBeatBinding): Promise<boolean> {
    if (reply.sent) return false;
    if (!hasHertzBeatResourceGrant(request.user, binding)) {
      reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
      return false;
    }
    try {
      if (!await available(binding)) {
        reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
        return false;
      }
    } catch {
      reply.code(503).send({ error: 'PLATFORM_UNAVAILABLE' });
      return false;
    }

    await verifyToken(request, reply);
    if (reply.sent) return false;
    if (!hasHertzBeatResourceGrant(request.user, binding)) {
      reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
      return false;
    }
    if (binding.resourceKind === 'instance' && instanceAccessLifecycle.isRevoked(binding.resourceId)) {
      reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
      return false;
    }
    return true;
  }

  app.get<{ Params: MetricRequest['params'] }>(metricsPath, {
    ...authenticated, schema: { response: { 200: HertzBeatMetricProfile } },
  }, async (request, reply) => {
    const ctx = await resolveRequestContext(request, reply);
    if (!ctx || !await authorize(request, reply, ctx.binding)) return;
    const { binding, reader, viewerOrigin } = ctx;
    if (Object.keys(request.query ?? {}).length > 0) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    const history = binding.historyFromMs !== undefined;
    const reauthorize = () => authorize(request, reply, binding);
    try {
      const native = await reader.catalog(binding, reauthorize);
      return reply.send({
        source: 'hertzbeat', profileVersion: 1,
        ...(viewerOrigin ? { viewerOrigin } : {}),
        metrics: [...describeHertzBeatMetrics(binding.app, history), ...native.metrics],
        groups: native.groups, catalogRevision: native.catalogRevision, monitor: native.monitor,
      });
    } catch (error) {
      if (!await reauthorize()) return;
      if (error instanceof HertzBeatCatalogChanged) return reply.code(409).send({ error: 'HERTZBEAT_CATALOG_CHANGED' });
      return reply.code(502).send({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    }
  });

  app.post<{ Params: MetricRequest['params'] }>(`${metricsPath}/query`, {
    ...authenticated, bodyLimit: 1024, schema: { response: { 200: HertzBeatMetricResult } },
  }, async (request, reply) => {
    const ctx = await resolveRequestContext(request, reply);
    if (!ctx || !await authorize(request, reply, ctx.binding)) return;
    const { binding, reader } = ctx;
    const query = request.body;
    // Check the unmodified body. Fastify's default validator strips unknown keys.
    if (!Value.Check(HertzBeatMetricQuery, query) || Object.keys(request.query ?? {}).length > 0) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    let data;
    const reauthorize = () => authorize(request, reply, binding);
    try {
      data = await reader.query(binding, query, reauthorize);
    } catch (error) {
      // Return a fixed message. Upstream exceptions can contain private values.
      if (!await reauthorize()) return;
      if (error instanceof HertzBeatCatalogChanged) return reply.code(409).send({ error: 'HERTZBEAT_CATALOG_CHANGED' });
      return reply.code(502).send({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    }
    if (!data) return reply.code(400).send({ error: 'HERTZBEAT_METRIC_UNAVAILABLE' });
    return reply.send({ code: 0, data });
  });
  return overview;
}
