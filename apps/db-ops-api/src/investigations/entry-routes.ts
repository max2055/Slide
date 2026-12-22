import { readInvestigationMetrics } from '../monitoring/hertzbeat/investigation-monitoring.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import { boundMetricSource } from '../monitoring/hertzbeat/bound-metrics.js';
import { configuredRules } from '../monitoring/hertzbeat/events-sync.js';
import { alertAssociationBlocked } from '../monitoring/hertzbeat/events-source.js';
import { eventResource } from '../monitoring/hertzbeat/events-read.js';
import type { TransactionConnection } from '../workflows/outbox-service.js';
import { InvestigationAuthorization } from './authorization.js';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { dbConnection } from '../db-connection.js';
import { canReadResource } from '../resources/resource-service.js';
import { PolicyError } from '../resources/policy-primitives.js';
import { parseEntryContext, type InvestigationEntryContext } from './entry-contracts.js';
import { InvestigationStoreError } from './store.js';
import type { InvestigationSessionBridge } from './session-bridge.js';

export interface EntryMetricReader {
  observations(actor: ActorContext, query: Record<string, unknown>): Promise<unknown>;
  query(actor: ActorContext, query: Record<string, unknown>): Promise<unknown>;
}

async function resolveHertzBeatEventResource(pool: NonNullable<ReturnType<typeof dbConnection.getPool>>, id: number) {
  let rows: any[];
  try {
    const [found] = await pool.execute<any[]>(
      'SELECT id, source_id, binding_key, verification_pending FROM hertzbeat_alert_occurrences WHERE id = ? LIMIT 1',
      [id],
    );
    rows = found;
  } catch {
    return null;
  }
  const occ = rows[0];
  if (!occ || !occ.binding_key || Number(occ.verification_pending) === alertAssociationBlocked) return null;
  const keyBuf = Buffer.isBuffer(occ.binding_key) ? occ.binding_key : Buffer.from(occ.binding_key);
  try {
    const config = await boundMetricSource();
    if (config.sourceId !== String(occ.source_id)) return null;
    const rules = await configuredRules({ ...config, pool: () => pool });
    const matched = rules.find(rule => rule.binding.resourceKind !== 'platform' && rule.key.equals(keyBuf));
    if (!matched || matched.binding.resourceKind === 'platform') return null;
    return eventResource(matched.binding);
  } catch {
    return null;
  }
}

const VALID_ENTRY_RESOURCE_TYPES = new Set(['instance', 'server', 'network_device'] as const);
type EntryResourceType = 'instance' | 'server' | 'network_device';

function parseLegacyResourceRef(
  payload: unknown,
  fallbackInstanceId: unknown,
): { type: EntryResourceType; id: number } | null {
  let candidate: { type?: unknown; id?: unknown } | null = null;
  if (payload) {
    try {
      const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
      candidate = parsed && typeof parsed === 'object'
        ? (parsed as { resource?: { type?: unknown; id?: unknown } }).resource ?? null
        : null;
    } catch {
      return null;
    }
  } else {
    candidate = { type: 'instance', id: fallbackInstanceId };
  }
  if (!candidate) return null;
  const type = candidate.type;
  const id = Number(candidate.id);
  if (typeof type !== 'string' || !VALID_ENTRY_RESOURCE_TYPES.has(type as EntryResourceType)) return null;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { type: type as EntryResourceType, id };
}

export async function checkEntryEvents(actor: ActorContext, context: InvestigationEntryContext) {
  if (!context.sourceEventIds.length) return;
  const live = await actorContextService.revalidateActor(actor, actor.requestId);
  if (!hasPermission(new Set(actor.permissions), 'alert:view') || !hasPermission(new Set(live.permissions), 'alert:view')) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
  const pool = dbConnection.getPool();
  if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
  const matchesContext = (ref: { type: EntryResourceType; id: number }) =>
    context.resourceRefs.some(r => r.type === ref.type && r.id === ref.id);
  for (const id of context.sourceEventIds) {
    let legacyReadable = false;
    const [eventRows] = await pool.execute<any[]>('SELECT id, instance_id FROM alert_events WHERE id = ? LIMIT 1', [id]);
    const event = eventRows[0];
    if (event) {
      const [rows] = await pool.execute<any[]>('SELECT payload FROM metric_trigger_episodes WHERE event_id=?', [id]);
      const legacyRef = parseLegacyResourceRef(rows[0]?.payload, event.instance_id);
      if (legacyRef && canReadResource(live, legacyRef)) {
        legacyReadable = true;
        if (matchesContext(legacyRef)) continue;
      }
    }
    const hertzBeatRef = await resolveHertzBeatEventResource(pool, id);
    const hertzBeatReadable = Boolean(hertzBeatRef && canReadResource(live, hertzBeatRef));
    if (hertzBeatRef && hertzBeatReadable && matchesContext(hertzBeatRef)) continue;
    if (legacyReadable || hertzBeatReadable) {
      throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    }
    throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
  }
  const final = await actorContextService.revalidateActor(actor, actor.requestId);
  if (!hasPermission(new Set(actor.permissions), 'alert:view') || !hasPermission(new Set(final.permissions), 'alert:view'))
    throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
}
const ENTRY_MIN_BUCKET_MS = 60_000;
const ENTRY_MAX_BUCKET_MS = 86_400_000;
const ENTRY_TARGET_BUCKETS = 200;

function entryQueryBucketMs(from: string, to: string): number {
  const spanMs = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(spanMs) || spanMs <= 0) return ENTRY_MIN_BUCKET_MS;
  return Math.min(
    ENTRY_MAX_BUCKET_MS,
    Math.max(
      ENTRY_MIN_BUCKET_MS,
      Math.ceil(spanMs / ENTRY_TARGET_BUCKETS / ENTRY_MIN_BUCKET_MS) * ENTRY_MIN_BUCKET_MS,
    ),
  );
}

/** Existing Investigation persistence, no admission, queue, Run or provider. */
export async function registerInvestigationEntryRoutes(app: FastifyInstance, verify: preHandlerHookHandler,
  bridge: InvestigationSessionBridge, metrics?: EntryMetricReader, events = checkEntryEvents) {
  const actorKey = (a: ActorContext) => ({ kind: a.principalKind ?? 'user', id: a.userId });
  async function scopeOn(connection: TransactionConnection, actor: ActorContext, context: InvestigationEntryContext) {
    await new InvestigationAuthorization().authorize(connection, actor, {
      id: 'entry-preview', sessionId: 'entry-preview', profileId: 'ops', profileVersion: 1,
      scopeVersion: 'entry-preview', lifecycle: 'open', version: 1, owner: actorKey(actor), resources: context.resourceRefs,
    }, 'read');
    if (context.sourceEventIds.length) {
      // Current locking read on the SAME transaction: a committed revocation is
      // seen, and grants remain stable through draft commit / read completion.
      const live = await actorContextService.revalidateActorOn(connection, actor, actor.requestId, true);
      if (!hasPermission(new Set(actor.permissions), 'alert:view') || !hasPermission(new Set(live.permissions), 'alert:view'))
        throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
    }
  }
  async function scope(actor: ActorContext, context: InvestigationEntryContext) {
    await bridge.storeFor(actor).transaction(connection => scopeOn(connection, actor, context));
  }
  async function read(actor: ActorContext, context: InvestigationEntryContext) {
    await scope(actor, context);
    await events(actor, context);
    const facts = [];
    for (const ref of context.resourceRefs) {
      const resource = { type: ref.type, id: ref.id };
      if (metrics) {
        facts.push(context.metric
          ? await metrics.observations(actor, { resource, metric: context.metric, dimensions: context.dimensions ?? {}, from: context.from, to: context.to, limit: 200 })
          : await metrics.query(actor, { resource, from: context.from, to: context.to, bucket_ms: entryQueryBucketMs(context.from, context.to), history: true, view: 'core' }));
        continue;
      }
      const app = ref.type === 'instance' ? await databaseMonitoringApp(ref.id) : undefined;
      const ids = context.metric
        ? [context.metric.id]
        : app === 'mysql'
          ? ['mysql.threads.connected', 'mysql.threads.running']
          : app === 'postgresql'
            ? ['postgresql.connections.total', 'postgresql.connections.by-state']
            : undefined;
      try {
        const result = await readInvestigationMetrics(actor, resource, {
          ...(ids ? { ids } : {}),
          limit: 100,
          window: { from: Date.parse(context.from), to: Date.parse(context.to) },
        });
        facts.push({ ...result, source: 'hertzbeat' });
      } catch {
        facts.push({ source: 'hertzbeat', resource, status: 'unavailable', metrics: [] });
      }
    }
    await events(actor, context);
    await scope(actor, context);
    return facts;
  }
  function route(method: 'GET' | 'POST', url: string, handler: (r: any, a: ActorContext) => Promise<unknown>) {
    app.route({ method, url, preHandler: verify, bodyLimit: 65536,
      onRequest: async (_r, reply) => { reply.header('Cache-Control', 'private, no-store'); },
      handler: async (r, reply) => {
        try {
          if (Object.keys(r.query as object).length) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
          return await handler(r, (r as any).user);
        }
        catch (e) {
          if (e instanceof InvestigationStoreError) return reply.code(e.statusCode).send({ error: e.code });
          if (e instanceof PolicyError) return reply.code(e.status).send({ error: e.code });
          if (e instanceof Error && e.message === 'QUERY_FORBIDDEN') return reply.code(403).send({ error: e.message });
          if (e instanceof Error && ['QUERY_LIMIT_EXCEEDED', 'QUERY_WINDOW', 'QUERY_SERIES_COUNT'].includes(e.message)) return reply.code(400).send({ error: e.message });
          r.log.error({ code: 'INVESTIGATION_ENTRY_UNAVAILABLE', requestId: r.id }, 'Investigation entry failed');
          return reply.code(503).send({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE' });
        }
      } });
  }
  route('POST', '/api/investigations/drafts', async (r, actor) => {
    const context = parseEntryContext(r.body), key = r.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    // Validate the exact requested facts before creating anything. No model dependency.
    await read(actor, context);
    const primary = context.resourceRefs.find(r => r.role === 'primary')!;
    const instanceRefs = context.resourceRefs.filter(r => r.type === 'instance');
    const apps = await Promise.all(instanceRefs.map(r => databaseMonitoringApp(r.id, undefined, true)));
    const hasMysql = apps.includes('mysql');
    const hasPg = apps.includes('postgresql');
    // New MySQL and PostgreSQL investigations (single-engine or mixed in any order)
    // select v5 so extended lock-wait/blocking-chain diagnostics are reachable,
    // while pre-existing historical v3/v4 investigations keep their frozen scope.
    const bridgeVersion = typeof bridge.defaultOpsProfileVersion === 'function'
      ? await bridge.defaultOpsProfileVersion(context.resourceRefs)
      : 1;
    const profileVersion = bridgeVersion >= 6
      ? bridgeVersion
      : (hasMysql || hasPg || bridgeVersion === 5 ? 5 : bridgeVersion);
    const title = context.sourceEventIds.length ? '事件只读调查' : context.metric ? '指标历史调查' : '资源只读调查';
    const result = await bridge.storeFor(actor).transaction(async (connection, append) => {
      const created = await bridge.createOnConnection(actor, connection, append, { title, goal: '核对所选资源与时间窗口内的授权事实，保留证据与缺口。',
        profileId: 'ops', profileVersion, resources: context.resourceRefs, idempotencyKey: key,
        context: { subject: { kind: 'resource', resource: { type: primary.type, id: primary.id } }, from: context.from, to: context.to, entry: context } });
      // Rejecting here rolls back Session, create-key and investigation together.
      await scopeOn(connection, actor, context);
      return created;
    });
    return { id: result.investigation.id, context, modelInvoked: false };
  });
  route('POST', '/api/investigations/entry-facts', async (r, actor) => {
    const context = parseEntryContext(r.body);
    const facts = await read(actor, context);
    return { context, facts, modelInvoked: false };
  });
  route('GET', '/api/investigations/:id/context-facts', async (r, actor) => {
    if (!/^[a-f0-9-]{36}$/.test(r.params.id) || Object.keys(r.query).length) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    const record = await bridge.storeFor(actor).detail(actorKey(actor), r.params.id);
    if (!record.context?.entry) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    // Historical absolute window is immutable, even after it leaves retention.
    const context = parseEntryContext(record.context.entry), facts = await read(actor, context);
    await bridge.storeFor(actor).detail(actorKey(actor), r.params.id);
    await scope(actor, context);
    return { context, facts, modelInvoked: false };
  });
}
