import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { readInvestigationMetrics } from '../monitoring/hertzbeat/investigation-monitoring.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import { boundMetricSource } from '../monitoring/hertzbeat/bound-metrics.js';
import { configuredRules } from '../monitoring/hertzbeat/events-sync.js';
import { alertAssociationBlocked } from '../monitoring/hertzbeat/events-source.js';
import { eventResource } from '../monitoring/hertzbeat/events-read.js';
import type { TransactionConnection } from '../workflows/outbox-service.js';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { dbConnection } from '../db-connection.js';
import { canReadResource } from '../resources/resource-service.js';
import { PolicyError } from '../resources/policy-primitives.js';
import { InvestigationAuthorization } from './authorization.js';
import { parseEntryContext, type InvestigationEntryContext } from './entry-contracts.js';
import { InvestigationStoreError } from './store.js';
import type { InvestigationSessionBridge } from './session-bridge.js';

export interface EntryMetricReader {
  observations(actor: ActorContext, query: Record<string, unknown>): Promise<unknown>;
  query(actor: ActorContext, query: Record<string, unknown>): Promise<unknown>;
}

type EntryResourceType = 'instance' | 'server' | 'network_device';
const VALID_TYPES = new Set<string>(['instance', 'server', 'network_device']);
const hasAlertView = (a: ActorContext, b: ActorContext) =>
  hasPermission(new Set(a.permissions), 'alert:view') && hasPermission(new Set(b.permissions), 'alert:view');

async function resolveHertzBeatEventResource(pool: NonNullable<ReturnType<typeof dbConnection.getPool>>, id: number) {
  let occ: any;
  try {
    const [found] = await pool.execute<any[]>('SELECT id, source_id, binding_key, verification_pending FROM hertzbeat_alert_occurrences WHERE id = ? LIMIT 1', [id]);
    occ = found[0];
  } catch { return null; }
  if (!occ?.binding_key || Number(occ.verification_pending) === alertAssociationBlocked) return null;
  const keyBuf = Buffer.isBuffer(occ.binding_key) ? occ.binding_key : Buffer.from(occ.binding_key);
  try {
    const config = await boundMetricSource();
    if (config.sourceId !== String(occ.source_id)) return null;
    const matched = (await configuredRules({ ...config, pool: () => pool })).find(r => r.binding.resourceKind !== 'platform' && r.key.equals(keyBuf));
    return matched && matched.binding.resourceKind !== 'platform' ? eventResource(matched.binding) : null;
  } catch { return null; }
}

function parseLegacyResourceRef(payload: unknown, fallbackInstanceId: unknown): { type: EntryResourceType; id: number } | null {
  let candidate: { type?: unknown; id?: unknown } | null = null;
  if (payload) {
    try {
      const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
      candidate = parsed && typeof parsed === 'object' ? (parsed as { resource?: { type?: unknown; id?: unknown } }).resource ?? null : null;
    } catch { return null; }
  } else candidate = { type: 'instance', id: fallbackInstanceId };
  const id = Number(candidate?.id);
  return typeof candidate?.type === 'string' && VALID_TYPES.has(candidate.type) && Number.isSafeInteger(id) && id > 0
    ? { type: candidate.type as EntryResourceType, id } : null;
}

export async function checkEntryEvents(actor: ActorContext, context: InvestigationEntryContext) {
  if (!context.sourceEventIds.length) return;
  const live = await actorContextService.revalidateActor(actor, actor.requestId);
  if (!hasAlertView(actor, live)) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
  const pool = dbConnection.getPool();
  if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
  const matches = (ref: { type: EntryResourceType; id: number }) => context.resourceRefs.some(r => r.type === ref.type && r.id === ref.id);
  for (const id of context.sourceEventIds) {
    let legacyReadable = false;
    const [[event]] = await pool.execute<any[]>('SELECT id, instance_id FROM alert_events WHERE id = ? LIMIT 1', [id]);
    if (event) {
      const [rows] = await pool.execute<any[]>('SELECT payload FROM metric_trigger_episodes WHERE event_id=?', [id]);
      const legacyRef = parseLegacyResourceRef(rows[0]?.payload, event.instance_id);
      if (legacyRef && canReadResource(live, legacyRef)) { legacyReadable = true; if (matches(legacyRef)) continue; }
    }
    const hbRef = await resolveHertzBeatEventResource(pool, id);
    const hbReadable = Boolean(hbRef && canReadResource(live, hbRef));
    if (hbRef && hbReadable && matches(hbRef)) continue;
    throw new InvestigationStoreError(legacyReadable || hbReadable ? 'INVESTIGATION_INPUT_INVALID' : 'INVESTIGATION_NOT_FOUND');
  }
  if (!hasAlertView(actor, await actorContextService.revalidateActor(actor, actor.requestId)))
    throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
}

function entryQueryBucketMs(from: string, to: string): number {
  const spanMs = Date.parse(to) - Date.parse(from);
  return !Number.isFinite(spanMs) || spanMs <= 0 ? 60_000 : Math.min(86_400_000, Math.max(60_000, Math.ceil(spanMs / 200 / 60_000) * 60_000));
}

export async function registerInvestigationEntryRoutes(app: FastifyInstance, verify: preHandlerHookHandler,
  bridge: InvestigationSessionBridge, metrics?: EntryMetricReader, events = checkEntryEvents) {
  const actorKey = (a: ActorContext) => ({ kind: a.principalKind ?? 'user', id: a.userId });
  async function scopeOn(c: TransactionConnection, actor: ActorContext, context: InvestigationEntryContext) {
    await new InvestigationAuthorization().authorize(c, actor, {
      id: 'entry-preview', sessionId: 'entry-preview', profileId: 'ops', profileVersion: 1,
      scopeVersion: 'entry-preview', lifecycle: 'open', version: 1, owner: actorKey(actor), resources: context.resourceRefs,
    }, 'read');
    if (context.sourceEventIds.length && !hasAlertView(actor, await actorContextService.revalidateActorOn(c, actor, actor.requestId, true)))
      throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
  }
  const scope = (actor: ActorContext, context: InvestigationEntryContext) => bridge.storeFor(actor).transaction(c => scopeOn(c, actor, context));
  async function read(actor: ActorContext, context: InvestigationEntryContext) {
    await scope(actor, context); await events(actor, context);
    const facts = [];
    for (const ref of context.resourceRefs) {
      const resource = { type: ref.type, id: ref.id };
      if (metrics) {
        facts.push(context.metric
          ? await metrics.observations(actor, { resource, metric: context.metric, dimensions: context.dimensions ?? {}, from: context.from, to: context.to, limit: 200 })
          : await metrics.query(actor, { resource, from: context.from, to: context.to, bucket_ms: entryQueryBucketMs(context.from, context.to), history: true, view: 'core' }));
        continue;
      }
      const appName = ref.type === 'instance' ? await databaseMonitoringApp(ref.id) : undefined;
      const ids = context.metric ? [context.metric.id]
        : appName === 'mysql' ? ['mysql.threads.connected', 'mysql.threads.running']
        : appName === 'postgresql' ? ['postgresql.connections.total', 'postgresql.connections.by-state'] : undefined;
      try {
        facts.push({ ...(await readInvestigationMetrics(actor, resource, { ...(ids ? { ids } : {}), limit: 100, window: { from: Date.parse(context.from), to: Date.parse(context.to) } })), source: 'hertzbeat' });
      } catch { facts.push({ source: 'hertzbeat', resource, status: 'unavailable', metrics: [] }); }
    }
    await events(actor, context); await scope(actor, context);
    return facts;
  }
  const route = (method: 'GET' | 'POST', url: string, handler: (r: any, a: ActorContext) => Promise<unknown>) => app.route({
    method, url, preHandler: verify, bodyLimit: 65536,
    onRequest: async (_r, reply) => { reply.header('Cache-Control', 'private, no-store'); },
    handler: async (r, reply) => {
      try {
        if (Object.keys(r.query as object).length) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
        return await handler(r, (r as any).user);
      } catch (e) {
        if (e instanceof InvestigationStoreError) return reply.code(e.statusCode).send({ error: e.code });
        if (e instanceof PolicyError) return reply.code(e.status).send({ error: e.code });
        if (e instanceof Error && e.message === 'QUERY_FORBIDDEN') return reply.code(403).send({ error: e.message });
        if (e instanceof Error && ['QUERY_LIMIT_EXCEEDED', 'QUERY_WINDOW', 'QUERY_SERIES_COUNT'].includes(e.message)) return reply.code(400).send({ error: e.message });
        r.log.error({ code: 'INVESTIGATION_ENTRY_UNAVAILABLE', requestId: r.id }, 'Investigation entry failed');
        return reply.code(503).send({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE' });
      }
    },
  });
  route('POST', '/api/investigations/drafts', async (r, actor) => {
    const context = parseEntryContext(r.body), key = r.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    await read(actor, context);
    const primary = context.resourceRefs.find(ref => ref.role === 'primary')!;
    const apps = await Promise.all(context.resourceRefs.filter(ref => ref.type === 'instance').map(ref => databaseMonitoringApp(ref.id, undefined, true)));
    const bridgeVersion = typeof bridge.defaultOpsProfileVersion === 'function' ? await bridge.defaultOpsProfileVersion(context.resourceRefs) : 1;
    const profileVersion = bridgeVersion >= 6 ? bridgeVersion : (apps.includes('mysql') || apps.includes('postgresql') || bridgeVersion === 5 ? 5 : bridgeVersion);
    const title = context.sourceEventIds.length ? '事件只读调查' : context.metric ? '指标历史调查' : '资源只读调查';
    const result = await bridge.storeFor(actor).transaction(async (c, append) => {
      const created = await bridge.createOnConnection(actor, c, append, {
        title, goal: '核对所选资源与时间窗口内的授权事实，保留证据与缺口。', profileId: 'ops', profileVersion,
        resources: context.resourceRefs, idempotencyKey: key,
        context: { subject: { kind: 'resource', resource: { type: primary.type, id: primary.id } }, from: context.from, to: context.to, entry: context },
      });
      await scopeOn(c, actor, context);
      return created;
    });
    return { id: result.investigation.id, context, modelInvoked: false };
  });
  route('POST', '/api/investigations/entry-facts', async (r, actor) => {
    const context = parseEntryContext(r.body);
    return { context, facts: await read(actor, context), modelInvoked: false };
  });
  route('GET', '/api/investigations/:id/context-facts', async (r, actor) => {
    if (!/^[a-f0-9-]{36}$/.test(r.params.id)) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    const record = await bridge.storeFor(actor).detail(actorKey(actor), r.params.id);
    if (!record.context?.entry) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    const context = parseEntryContext(record.context.entry), facts = await read(actor, context);
    await bridge.storeFor(actor).detail(actorKey(actor), r.params.id);
    await scope(actor, context);
    return { context, facts, modelInvoked: false };
  });
}
