import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasInstanceAccess } from '../../auth/require-instance-access.js';
import { hasPermission } from '../../auth/require-permission.js';
import { dbConnection } from '../../db-connection.js';
import { instanceAccessLifecycle } from '../../resources/instance-access-lifecycle.js';
import {
  createHertzBeatClient, readHertzBeatPilotConfig, type HertzBeatPilotConfig,
} from './client.js';
import { readHertzBeatBindings, type HertzBeatBinding } from './bindings.js';
import {
  HertzBeatCapabilities, HertzBeatMetricProfile, HertzBeatMetricQuery, HertzBeatMetricResult,
  HertzBeatPilotAvailability, HertzBeatPilotQuery, HertzBeatPilotResult,
} from './contract.js';
import { describeHertzBeatMetrics } from './metric-catalog.js';
import { createHertzBeatMetricReader, HertzBeatCatalogChanged } from './metrics.js';
import type { HertzBeatEventOptions } from './events-sync.js';
import { registerHertzBeatMonitoringSummary, type ResourceOverviewMonitoringReader } from './monitoring-summary.js';
import { hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant } from './resource-access.js';
import { createHertzBeatReader, readHertzBeatConnection, type HertzBeatConnection } from './transport.js';

import { managedPostgresEnabled, managedMysql84Enabled, platformManagedBindings } from './managed-bindings.js';

const pilotPath = '/api/resources/instance/:id/hertzbeat';
const metricsPath = '/api/resources/:kind/:id/hertzbeat/metrics';
type VerifyToken = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
type PilotRequest = FastifyRequest<{ Params: { id: string } }> & { user?: ActorContext };

interface PilotOptions {
  config: HertzBeatPilotConfig | undefined;
  request?: typeof fetch;
  available?: typeof isPostgresAvailable;
}

async function cacheControl(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.header('Cache-Control', 'private, no-store');
}

async function isPostgresAvailable(id: number, expectedEndpoint: string): Promise<boolean> {
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('PLATFORM_UNAVAILABLE');
  const [rows] = await pool.execute<(RowDataPacket & { host: string; port: number })[]>(
    "SELECT host, port FROM database_instances WHERE id = ? AND db_type = 'postgresql' AND lifecycle_state = 'available'",
    [id],
  );
  if (rows.length !== 1) return false;
  const { host, port } = rows[0];
  const endpointHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${endpointHost}:${port}` === expectedEndpoint;
}

function canReadInstance(actor: ActorContext | undefined, id: number): boolean {
  return Boolean(actor && actor.principalKind !== 'service'
    && hasPermission(new Set(actor.permissions), 'instance:view') && hasInstanceAccess(actor, id));
}

export function registerHertzBeatPilotRoutes(
  app: FastifyInstance,
  verifyToken: VerifyToken,
  { config, request: upstreamFetch, available = isPostgresAvailable }: PilotOptions = { config: readHertzBeatPilotConfig() },
): void {
  const client = config && createHertzBeatClient(config, upstreamFetch);

  async function authorize(request: PilotRequest, reply: FastifyReply): Promise<boolean> {
    if (!config || request.params.id !== String(config.instanceId)) {
      reply.code(404).send({ error: 'HERTZBEAT_PILOT_UNAVAILABLE' });
      return false;
    }
    const id = config.instanceId;
    if (!canReadInstance(request.user, id)) {
      reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
      return false;
    }
    try {
      if (instanceAccessLifecycle.isRevoked(id) || !await available(id, config.resourceEndpoint)) {
        reply.code(404).send({ error: 'HERTZBEAT_PILOT_UNAVAILABLE' });
        return false;
      }
    } catch {
      reply.code(503).send({ error: 'PLATFORM_UNAVAILABLE' });
      return false;
    }

    // Reuse the authorization path for JWT expiration, current session version and live grants.
    await verifyToken(request, reply);
    if (reply.sent) return false;
    if (!canReadInstance(request.user, id)) {
      reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
      return false;
    }
    if (instanceAccessLifecycle.isRevoked(id)) {
      reply.code(404).send({ error: 'HERTZBEAT_PILOT_UNAVAILABLE' });
      return false;
    }
    return true;
  }

  const authenticated = { onRequest: cacheControl, preHandler: verifyToken };
  app.get<{ Params: { id: string } }>(pilotPath, {
    ...authenticated, schema: { response: { 200: HertzBeatPilotAvailability } },
  }, async (request, reply) => {
    if (await authorize(request, reply)) return reply.send({ viewerOrigin: config!.viewerOrigin });
  });

  app.post<{ Params: { id: string } }>(`${pilotPath}/query`, {
    ...authenticated, bodyLimit: 1024, schema: { response: { 200: HertzBeatPilotResult } },
  }, async (request, reply) => {
    if (!await authorize(request, reply)) return;
    const query = request.body;
    // Fastify's default request validator strips additional properties. The pilot rejects them.
    if (!Value.Check(HertzBeatPilotQuery, query) || Object.keys(request.query ?? {}).length > 0) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }

    let data;
    try {
      const monitor = await client!.readBoundMonitor();
      if (!await authorize(request, reply)) return;
      if (query.operation === 'latest') {
        const latest = await client!.latest(monitor.staleAfterMs);
        if (!await authorize(request, reply)) return;
        const current = await client!.readBoundMonitor();
        data = { ...latest, staleAfterMs: current.staleAfterMs };
      } else {
        await client!.assertExclusiveHistoryKey();
        if (!await authorize(request, reply)) return;
        const history = await client!.history(query.range);
        if (!await authorize(request, reply)) return;
        await client!.readBoundMonitor();
        if (!await authorize(request, reply)) return;
        await client!.assertExclusiveHistoryKey();
        data = history;
      }
    } catch {
      // Upstream errors and thrown response fragments can contain private details.
    }
    if (!await authorize(request, reply)) return;
    if (!data) return reply.code(502).send({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    return reply.send({ code: 0, data });
  });
}

type MetricRequest = FastifyRequest<{ Params: { kind: string; id: string } }> & { user?: ActorContext };

interface MetricOptions {
  connection: HertzBeatConnection | undefined;
  bindings?: readonly HertzBeatBinding[];
  request?: typeof fetch;
  available?: typeof hasHertzBeatResourceEndpoint;
  now?: () => number;
  eventOptions?: HertzBeatEventOptions;
  monitoringCutover?: boolean;
}

export function registerHertzBeatMetricRoutes(
  app: FastifyInstance,
  verifyToken: VerifyToken,
  {
    connection, bindings = readHertzBeatBindings(), request: upstreamFetch, available = hasHertzBeatResourceEndpoint, now = Date.now, eventOptions, monitoringCutover,
  }: MetricOptions = { connection: readHertzBeatConnection() },
): ResourceOverviewMonitoringReader {
  const viewerOrigin = connection?.viewerOrigin;
  const reader = connection && createHertzBeatMetricReader(createHertzBeatReader(connection, upstreamFetch), now);
  const readSummary = connection && ((binding: HertzBeatBinding) => createHertzBeatMetricReader(
    createHertzBeatReader(connection, upstreamFetch, AbortSignal.timeout(5_000)), now,
  ).monitoringSummary(binding));
  const overview = registerHertzBeatMonitoringSummary(app, verifyToken, {
    bindings, available, now, readSnapshot: readSummary, sourceId: connection?.sourceId, eventOptions, monitoringCutover,
  });
  const authenticated = { onRequest: cacheControl, preHandler: verifyToken };

  app.get('/api/monitoring/hertzbeat/capabilities', {
    ...authenticated, schema: { response: { 200: HertzBeatCapabilities } },
  }, async (_request, reply) => reply.send({ monitoringCutover: monitoringCutover === true, managedPostgres: managedPostgresEnabled(), managedMysql84: managedMysql84Enabled() }));

  async function getBinding(request: MetricRequest, reply: FastifyReply): Promise<HertzBeatBinding | undefined> {
    const current = await platformManagedBindings(bindings);
    const binding = current.find(candidate => candidate.sourceId === connection?.sourceId && candidate.resourceKind === request.params.kind
      && String(candidate.resourceId) === request.params.id);
    if (!binding || !reader || !viewerOrigin) {
      reply.code(404).send({ error: 'HERTZBEAT_BINDING_UNAVAILABLE' });
      return;
    }
    return binding;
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
    const binding = await getBinding(request, reply);
    if (!binding || !await authorize(request, reply, binding)) return;
    if (Object.keys(request.query ?? {}).length > 0) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    const history = binding.historyFromMs !== undefined;
    const reauthorize = () => authorize(request, reply, binding);
    try {
      const native = await reader!.catalog(binding, reauthorize);
      return reply.send({
        source: 'hertzbeat', profileVersion: 1, viewerOrigin,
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
    const binding = await getBinding(request, reply);
    if (!binding || !await authorize(request, reply, binding)) return;
    const query = request.body;
    // Check the unmodified body. Fastify's default validator strips unknown keys.
    if (!Value.Check(HertzBeatMetricQuery, query) || Object.keys(request.query ?? {}).length > 0) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    let data;
    const reauthorize = () => authorize(request, reply, binding);
    try {
      data = await reader!.query(binding, query, reauthorize);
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
