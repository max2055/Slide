import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import type { ActorContext } from '../../auth/actor-context.js';
import type { ResourceRef } from '../../resources/types.js';
import { instanceAccessLifecycle } from '../../resources/instance-access-lifecycle.js';
import { platformManagedBindings } from './managed-bindings.js';
import type { HertzBeatBinding, HertzBeatResourceKind } from './bindings.js';
import {
  HertzBeatMonitoringSummary, HertzBeatMonitoringSummaryQuery, type HertzBeatMonitoringSummaryItem, type ResourceMonitoringOverview,
} from './contract.js';
import { canReadEvent, countFiringResourceAlerts, eventExecutor, readEventProfiles, type OverviewAlertCount } from './events-read.js';
import { configuredRules, readHertzBeatEventStatus, type HertzBeatEventOptions } from './events-sync.js';
import type { createHertzBeatMetricReader } from './metrics.js';
import { hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant } from './resource-access.js';

type VerifyToken = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
type MetricReader = ReturnType<typeof createHertzBeatMetricReader>;
type Snapshot = Awaited<ReturnType<MetricReader['monitoringSummary']>>;
type Item = HertzBeatMonitoringSummaryItem | { source: 'slide' | 'none'; id: number };
const kindGuard = (kind: string): kind is HertzBeatResourceKind => ['instance', 'server', 'network-device'].includes(kind);
const unknownSnapshot: Snapshot = { task: 'unknown', sample: 'unknown', sampleAt: null };
const unknownAlert = 'unknown' as const;
const unknownAlertCount: OverviewAlertCount = { alertCount: null, alertSeverity: null, alertId: null };
const zeroAlertCount: OverviewAlertCount = { ...unknownAlertCount, alertCount: 0 };
const concurrency = 4;
export type ResourceOverviewMonitoringReader = (actor: ActorContext, refs: readonly ResourceRef[]) => Promise<Map<string, ResourceMonitoringOverview>>;

function resourceKey(ref: ResourceRef): string {
  return `${ref.type}:${ref.id}`;
}

function grantedResource(actor: ActorContext | undefined, resourceKind: HertzBeatResourceKind, resourceId: number) {
  return hasHertzBeatResourceGrant(actor, { resourceKind, resourceId })
    && (resourceKind !== 'instance' || !instanceAccessLifecycle.isRevoked(resourceId));
}

async function mapSnapshot<T, R>(items: readonly T[], consume: (value: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      result[index] = await consume(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return result;
}

function beforeTimeout<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

interface MonitoringSummaryOptions {
  bindings: readonly HertzBeatBinding[];
  available: typeof hasHertzBeatResourceEndpoint;
  now: () => number;
  readSnapshot?: MetricReader['monitoringSummary'];
  sourceId?: string;
  eventOptions?: HertzBeatEventOptions;
  monitoringCutover?: boolean;
}

export function registerHertzBeatMonitoringSummary(app: FastifyInstance, verifyToken: VerifyToken, {
  bindings, available, now, readSnapshot, sourceId, eventOptions, monitoringCutover = false,
}: MonitoringSummaryOptions): ResourceOverviewMonitoringReader {
  const inFlight = new Map<HertzBeatBinding, Promise<Snapshot>>();
  const cache = new Map<HertzBeatBinding, { until: number; result: Snapshot }>();
  async function snapshot(binding: HertzBeatBinding, budget?: AbortSignal): Promise<Snapshot> {
    if (!readSnapshot || binding.sourceId !== sourceId || budget?.aborted) return unknownSnapshot;
    const cached = binding.managed ? undefined : cache.get(binding);
    if (cached && now() < cached.until) return cached.result;
    const existing = inFlight.get(binding);
    if (existing) return budget ? await beforeTimeout(existing, budget) ?? unknownSnapshot : existing;
    if (inFlight.size >= concurrency) {
      if (!budget || await beforeTimeout(Promise.race(inFlight.values()), budget) === undefined) return unknownSnapshot;
      return snapshot(binding, budget);
    }
    const pending = readSnapshot(binding).catch(() => unknownSnapshot).then(result => {
      if (!binding.managed) cache.set(binding, { result, until: now() + (result.task === 'unknown' ? 2_000 : 10_000) });
      return result;
    }).finally(() => { inFlight.delete(binding); });
    inFlight.set(binding, pending);
    return budget ? await beforeTimeout(pending, budget) ?? unknownSnapshot : pending;
  }

  const endpointMatches = (binding: HertzBeatBinding) => available(binding).catch(() => false);

  const overview: ResourceOverviewMonitoringReader = async (actor, refs) => {
    const current = await platformManagedBindings(bindings);
    const configured = new Map(current.map(binding => [`${binding.resourceKind}:${binding.resourceId}`, binding]));
    const rules = eventOptions && eventOptions.sourceId === sourceId ? await configuredRules(eventOptions) : [];
    const budget = AbortSignal.timeout(10_000);
    const result = new Map<string, ResourceMonitoringOverview>();
    const candidates = refs.flatMap(ref => {
      const kind = ref.type === 'network_device' ? 'network-device' : ref.type;
      if (!grantedResource(actor, kind, ref.id)) return [];
      const binding = configured.get(`${kind}:${ref.id}`);
      const key = resourceKey(ref);
      result.set(key, { ...unknownSnapshot, ...unknownAlertCount,
        ...(!binding ? { task: 'unbound' as const, sample: 'empty' as const } : {}) });
      return binding && binding.sourceId === sourceId ? [{ key, binding }] : [];
    });
    if (!result.size) return result;
    const verified = (await mapSnapshot(candidates, async item =>
      await endpointMatches(item.binding) ? item : null)).filter(item => item !== null);
    const scopes = new Map(verified.map(item => [item.binding.monitorId, item.binding]));
    const selected = rules.filter(({ binding }) => {
      const candidate = scopes.get(binding.monitorId);
      return candidate && candidate.sourceId === binding.sourceId
        && candidate.resourceKind === binding.resourceKind && candidate.resourceId === binding.resourceId;
    });
    const readCounts = async () => {
      if (!canReadEvent(actor) || !eventOptions || eventOptions.sourceId !== sourceId) return null;
      const pool = eventOptions.pool();
      if (!pool) return null;
      const checkedAt = now();
      const status = await readHertzBeatEventStatus(pool, eventOptions.sourceId, checkedAt);
      if (status.upstreamStatus !== 'fresh') return null;
      return countFiringResourceAlerts(eventExecutor(pool), eventOptions.sourceId, selected, checkedAt);
    };
    const [snapshots, counts] = await Promise.all([
      mapSnapshot(verified, item => snapshot(item.binding, budget)),
      readCounts().catch(() => null),
    ]);
    // Only verified bindings and known unbound resources can be known empty.
    // A failed binding check or unavailable alert source leaves the count unknown.
    if (counts) {
      for (const [key, item] of result) {
        if (item.task === 'unbound') result.set(key, { ...item, ...zeroAlertCount });
      }
    }
    await mapSnapshot(verified.map((item, index) => ({ ...item, snapshot: snapshots[index] })), async ({ key, binding, snapshot }) => {
      if (grantedResource(actor, binding.resourceKind, binding.resourceId) && await endpointMatches(binding)) {
        const alertCount = counts ? counts.get(key) ?? zeroAlertCount : unknownAlertCount;
        result.set(key, { ...snapshot, ...alertCount });
      }
    });
    return result;
  };

  app.post<{ Params: { kind: string } }>('/api/resources/:kind/hertzbeat/monitoring-summary', {
    onRequest: async (_request, reply) => { reply.header('Cache-Control', 'private, no-store'); },
    preHandler: verifyToken,
    bodyLimit: 1024,
    schema: { response: { 200: HertzBeatMonitoringSummary } },
  }, async (request, reply) => {
    const { kind } = request.params;
    if (!kindGuard(kind) || !Value.Check(HertzBeatMonitoringSummaryQuery, request.body) || Object.keys(request.query ?? {}).length) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    const actor = () => (request as FastifyRequest & { user?: ActorContext }).user;
    const granted = (id: number) => grantedResource(actor(), kind, id);
    const ids = request.body.ids.filter(granted);
    const canSeeAlerts = () => {
      const live = actor();
      return Boolean(live && canReadEvent(live));
    };
    if (monitoringCutover) {
      const live = actor();
      const type = kind === 'network-device' ? 'network_device' : kind;
      const summaries = live && await overview(live, ids.map(id => ({ type, id })));
      await verifyToken(request, reply);
      if (reply.sent) return;
      const includeAlerts = canSeeAlerts();
      return reply.send({ items: ids.filter(granted).map((id): Item => {
        const row = summaries ? summaries.get(`${type}:${id}`) : undefined;
        if (row?.task === 'unbound') return { id, source: 'none' };
        const alert = !includeAlerts || !row || row.alertCount === null ? unknownAlert
          : row.alertCount > 0 ? 'firing' : row.alertsPartial ? unknownAlert : 'clear';
        return { id, source: 'hertzbeat', task: row?.task ?? 'unknown', sample: row?.sample ?? 'unknown',
          sampleAt: row?.sampleAt ?? null, alert };
      }) });
    }
    const current = await platformManagedBindings(bindings);
    const configured = new Map(current.map(binding => [`${binding.resourceKind}:${binding.resourceId}`, binding]));
    const rules = eventOptions && eventOptions.sourceId === sourceId ? await configuredRules(eventOptions) : [];
    const monitored = ids.some(id => configured.has(`${kind}:${id}`));
    const pool = canSeeAlerts() && monitored && rules.length ? eventOptions?.pool() : null;
    const alertsFresh = pool && eventOptions
      ? readHertzBeatEventStatus(pool, eventOptions.sourceId, now()).then(value => value.upstreamStatus === 'fresh').catch(() => false)
      : Promise.resolve(false);
    async function readItem(binding: HertzBeatBinding): Promise<HertzBeatMonitoringSummaryItem> {
      const base = { id: binding.resourceId, source: 'hertzbeat', alert: unknownAlert } as const;
      if (!await endpointMatches(binding)) return { ...base, ...unknownSnapshot };
      const selected = rules.filter(rule => rule.binding.resourceKind === binding.resourceKind
        && rule.binding.resourceId === binding.resourceId && rule.binding.monitorId === binding.monitorId
        && rule.binding.sourceId === binding.sourceId);
      const readAlerts = async (): Promise<HertzBeatMonitoringSummaryItem['alert']> => {
        if (!pool || !selected.length || !await alertsFresh) return unknownAlert;
        const profiles = await readEventProfiles(eventExecutor(pool), binding.sourceId, 'alert', selected, rules, now(), true,
          { limit: 10, offset: 0, status: 'open' });
        if (profiles.some(profile => profile.item.status === 'firing')) return 'firing';
        return profiles.length ? unknownAlert : 'clear';
      };
      const [value, alert] = await Promise.all([snapshot(binding), readAlerts().catch(() => unknownAlert)]);
      return await endpointMatches(binding) ? { ...base, ...value, alert } : { ...base, ...unknownSnapshot };
    }

    const rows = await mapSnapshot(ids, async (id): Promise<Item> => {
      const binding = configured.get(`${kind}:${id}`);
      return binding ? readItem(binding) : { id, source: 'slide' };
    });
    await verifyToken(request, reply);
    if (reply.sent) return;
    const includeAlerts = canSeeAlerts();
    return reply.send({ items: rows.filter(row => granted(row.id)).map(row =>
      row.source === 'hertzbeat' && !includeAlerts ? { ...row, alert: unknownAlert } : row) });
  });
  return overview;
}
