import { isNetworkApp, isServerApp } from './app-profiles.js';
import { databaseMonitoringApp } from './database-snapshots.js';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { InvestigationAuthorization } from '../../investigations/authorization.js';
import { investigationEvidenceRetentionMs } from '../../investigations/observation-contracts.js';
import { InvestigationSessionBridge } from '../../investigations/session-bridge.js';
import { InvestigationStoreError } from '../../investigations/store.js';
import type { TransactionConnection } from '../../workflows/outbox-service.js';
import type { HertzBeatBinding } from './bindings.js';
import { createHertzBeatMetricReader, HertzBeatAccessChanged } from './metrics.js';
import { canReadHertzBeatResource } from './resource-access.js';
import type { HertzBeatEventItem } from './events-contract.js';
import { canReadEvent, eventExecutor, eventInvestigationBlock, eventResource, eventRows, linkKeys, readLinkedInvestigation, type EventProfile, type ManagedEventResource } from './events-read.js';
import { digest, readVerifiedAlertRule, type VerifiedNativeAlertRule } from './events-source.js';
import type { HertzBeatEventOptions } from './events-sync.js';
import { findHertzBeatAlertMetric } from './metric-catalog.js';

type MetricReader = ReturnType<typeof createHertzBeatMetricReader>;
type ExternalEvidence = NonNullable<Awaited<ReturnType<MetricReader['evidence']>>>;
type EvidenceGap = { status: 'unavailable' | 'unsupported'; reason: 'HERTZBEAT_WINDOW_READ_FAILED' | 'HERTZBEAT_ALERT_DIMENSION_UNVERIFIED' | 'HERTZBEAT_ALERT_METRIC_UNMAPPED'; metricId: string; startMs: number; endMs: number };
type EvidenceSeries = ExternalEvidence['series'];
type HistoricalEvidence = (Omit<ExternalEvidence, 'series'> | EvidenceGap) & { series?: EvidenceSeries; samplesOmitted?: boolean; samplesExpired?: boolean; samplesRetained?: boolean };

export interface HertzBeatInvestigationSource {
  schemaVersion: 1; sourceId: string; kind: 'alert' | 'group'; eventId: number; returnTo: string; capturedAt: number; samplesExpireAt: number;
  members: {
    eventId: number; upstreamId: number; fingerprintHash: string; ruleId: number; monitorId: number; monitorRevision: string;
    bindingVerifiedFromMs: number; resource: ManagedEventResource; startedAt: number; activeAt: number | null; endedAt: number | null;
    sourceStatus: HertzBeatEventItem['sourceStatus']; sourceCheckedAt: number; historical: HistoricalEvidence;
  }[];
}

const hidden = () => new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
const authorization = new InvestigationAuthorization();
const sourceWindowMs = 15 * 60_000, maxRawSnapshotBytes = 512 * 1024;

export function hertzBeatAnalysisSnapshot(source: HertzBeatInvestigationSource) {
  return {
    ...source,
    members: source.members.map(({ historical, ...member }) => {
      const { series, ...metadata } = historical;
      if (!series) return { ...member, historical: metadata };
      let pointCount = 0, valueCount = 0, min = Number.POSITIVE_INFINITY, max = Number.NEGATIVE_INFINITY, firstObservedAt = Number.POSITIVE_INFINITY, lastObservedAt = 0;
      for (const { points } of series) for (const pt of points) {
        pointCount++; firstObservedAt = Math.min(firstObservedAt, pt.time); lastObservedAt = Math.max(lastObservedAt, pt.time);
        if (pt.value !== null) { min = Math.min(min, pt.value); max = Math.max(max, pt.value); valueCount++; }
      }
      return { ...member, historical: { ...metadata, sampleStatistics: { pointCount, valueCount, min: valueCount ? min : null, max: valueCount ? max : null, firstObservedAt: pointCount ? firstObservedAt : null, lastObservedAt: pointCount ? lastObservedAt : null } } };
    }),
  };
}

function splitSnapshotSamples(source: HertzBeatInvestigationSource) {
  let bytes = 0;
  const samples: Record<number, EvidenceSeries> = {};
  const members = source.members.map(({ historical, ...member }) => {
    const { series, ...metadata } = historical;
    if (!series?.some((e) => e.points.length)) return { ...member, historical: metadata };
    const size = Buffer.byteLength(JSON.stringify(series));
    if (bytes + size > maxRawSnapshotBytes) return { ...member, historical: { ...metadata, samplesOmitted: true } };
    bytes += size; samples[member.eventId] = series;
    return { ...member, historical: { ...metadata, samplesRetained: true } };
  });
  return { metadata: { ...source, members }, samples };
}

export async function purgeExpiredHertzBeatSnapshotSamples(pool: Pool | null, now = Date.now()): Promise<void> {
  if (pool) await pool.execute(`DELETE FROM hertzbeat_investigation_samples WHERE expires_ms <= ? ORDER BY expires_ms, investigation_id LIMIT 200`, [now]);
}

export const hertzBeatSourceReturnTo = (kind: 'alert' | 'group', id: number): string => `/events?view=${kind === 'alert' ? 'active' : 'aggregate'}&hertzbeat=${kind}:${id}`;

export function selectHertzBeatInvestigationProfileVersion({ memberApps, primaryApp, hasManagedPgRule = false }: { memberApps: ReadonlySet<string>; primaryApp?: string; hasManagedPgRule?: boolean }): number {
  if (memberApps.has('oracle') || memberApps.has('dm') || [...memberApps].some((a) => isServerApp(a) || isNetworkApp(a))) return 6;
  return memberApps.has('mysql') || (memberApps.has('postgresql') && (primaryApp === 'postgresql' || hasManagedPgRule)) ? 5 : 1;
}

export function createHertzBeatEventInvestigation(options: HertzBeatEventOptions) {
  const bridge = new InvestigationSessionBridge(options.pool), metrics = createHertzBeatMetricReader(options.reader, options.now), now = options.now ?? Date.now;

  async function snapshot(actor: ActorContext, profile: EventProfile): Promise<HertzBeatInvestigationSource> {
    const capturedAt = now(), members = [], monitorChecks = new Map<number, Promise<void>>(), ruleChecks = new Map<number, Promise<VerifiedNativeAlertRule | null>>();
    const authorize = async (binding: HertzBeatBinding) => {
      const live = await actorContextService.revalidateActor(actor, actor.requestId);
      return canReadEvent(live) && canReadEvent(live, 'chat:view') && await canReadHertzBeatResource(live, binding);
    };
    for (const { row, association } of profile.members) {
      if (association.kind === 'platform') throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
      const { binding } = association, startedAt = Number(row.started_ms);
      if (startedAt > capturedAt) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
      const startMs = Math.max(1, startedAt - sourceWindowMs), endMs = Math.min(capturedAt, startedAt + sourceWindowMs);
      if (!await authorize(binding)) throw hidden();
      let check = monitorChecks.get(binding.monitorId);
      if (!check) { check = Promise.all([metrics.assertBoundMonitor(binding), metrics.assertExclusiveHistoryKey(binding)]).then(() => undefined); monitorChecks.set(binding.monitorId, check); }
      const ruleId = row.rule_id === null ? null : Number(row.rule_id);
      if (ruleId === null) throw new Error('HERTZBEAT_ALERT_RULE_UNVERIFIED');
      let ruleCheck = ruleChecks.get(ruleId);
      if (!ruleCheck) { ruleCheck = readVerifiedAlertRule(options.reader, ruleId); ruleChecks.set(ruleId, ruleCheck); }
      const [, verifiedRule] = await Promise.all([check, ruleCheck]);
      if (!verifiedRule || verifiedRule.ruleType === 'platform'
        || (verifiedRule.app !== null && verifiedRule.app !== binding.app)
        || (verifiedRule.monitorId !== null && verifiedRule.monitorId !== binding.monitorId)) {
        throw new Error('HERTZBEAT_ALERT_RULE_UNVERIFIED');
      }

      const metricId = row.metric_id ?? verifiedRule.metricId;
      const metric = metricId ? findHertzBeatAlertMetric(binding.app, metricId) : undefined;
      let historical: ExternalEvidence | EvidenceGap;
      if (!metric) {
        historical = { status: 'unsupported', reason: 'HERTZBEAT_ALERT_METRIC_UNMAPPED', metricId: metricId ?? 'unmapped', startMs, endMs };
      } else {
        const dimensionId = metric.dimension?.id;
        try {
          const evidence = await metrics.evidence(binding, metric.id, startMs, endMs, () => authorize(binding));
          if (!evidence) throw new Error('HERTZBEAT_EVIDENCE_INVALID');
          if (!dimensionId || evidence.status === 'unsupported') historical = evidence;
          else {
            const series = row.dimension_key ? evidence.series.filter(({ dimension }) => dimension !== null && digest([dimensionId, dimension]).equals(row.dimension_key!)) : [];
            const hasValues = series.some((e) => e.points.some((p) => p.value !== null));
            historical = series.length === 1 ? { ...evidence, series, status: evidence.coverage === 'partial' ? 'partial' : hasValues ? 'available' : 'empty' }
              : { status: 'unsupported', reason: 'HERTZBEAT_ALERT_DIMENSION_UNVERIFIED', metricId: metric.id, startMs, endMs };
          }
        } catch (error) {
          if (error instanceof HertzBeatAccessChanged || !await authorize(binding)) throw hidden();
          historical = { status: 'unavailable', reason: 'HERTZBEAT_WINDOW_READ_FAILED', metricId: metric.id, startMs, endMs };
        }
      }
      members.push({
        eventId: Number(row.id), upstreamId: Number(row.upstream_id), fingerprintHash: row.fingerprint_hash.toString('hex'),
        ruleId, monitorId: binding.monitorId, monitorRevision: binding.monitorRevision, bindingVerifiedFromMs: binding.verifiedFromMs,
        resource: eventResource(binding), startedAt, activeAt: row.active_ms === null ? null : Number(row.active_ms),
        endedAt: row.ended_ms === null ? null : Number(row.ended_ms), sourceStatus: row.source_status, sourceCheckedAt: Number(row.checked_ms), historical,
      });
    }
    return { schemaVersion: 1, sourceId: options.sourceId, kind: profile.item.kind, eventId: profile.item.id, returnTo: hertzBeatSourceReturnTo(profile.item.kind, profile.item.id), capturedAt, samplesExpireAt: capturedAt + investigationEvidenceRetentionMs, members };
  }

  return async function launch(actor: ActorContext, profile: EventProfile, reload: (conn: TransactionConnection) => Promise<EventProfile>) {
    if (profile.item.investigationBlock === 'tier2' || eventInvestigationBlock(profile.members)) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    if (!profile.members.length || !canReadEvent(actor, 'chat:view')) throw hidden();
    const keys = linkKeys(options.sourceId, profile, actor);
    const existing = await bridge.storeFor(actor).transaction((conn) => readLinkedInvestigation(conn, keys, actor));
    const frozen = existing ? undefined : await snapshot(actor, profile);

    return bridge.storeFor(actor).transaction(async (conn, append) => {
      const current = await reload(conn);
      if (current.item.investigationBlock === 'tier2' || !current.members.length) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
      if (!current.snapshotKey.equals(profile.snapshotKey)) throw new InvestigationStoreError('VERSION_CONFLICT');
      await conn.execute(`INSERT INTO hertzbeat_alert_investigations (source_id, kind, event_id, member_snapshot_hash, owner_id) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE event_id = event_id`, keys);
      const link = await readLinkedInvestigation(conn, keys, actor);
      if (link) return link;
      if (!frozen) throw hidden();
      const [claimed] = await eventRows<RowDataPacket>(conn, `SELECT investigation_id FROM hertzbeat_alert_investigations WHERE source_id = ? AND kind = ? AND event_id = ? AND member_snapshot_hash = ? AND owner_id = ? FOR UPDATE`, keys);
      if (claimed.investigation_id) throw hidden();
      const unique = new Map(current.members.map(({ association }) => {
        if (association.kind === 'platform') throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
        const r = eventResource(association.binding);
        return [`${r.type}:${r.id}`, r];
      }));
      const resources = [...unique.values()].map((r, i) => ({ ...r, role: i === 0 ? 'primary' as const : 'related' as const })), primary = resources[0];
      const primaryApp = primary.type === 'instance' ? await databaseMonitoringApp(primary.id, conn, true) : undefined;
      const from = Math.min(...frozen.members.map((m) => m.historical.startMs)), to = Math.max(...frozen.members.map((m) => m.historical.endMs));
      const key = `hertzbeat:${options.sourceId}:${profile.item.kind}:${profile.item.id}:${current.snapshotKey.toString('hex')}`;
      const message = '从 HertzBeat 触发的只读调查。先用 get_resource_observations(hertzBeatSnapshot=true) 核对按资源冻结的告警发生记录与绝对时间窗口，再独立读取获准的现场证据。使用获准工具核对事实，清楚区分触发窗口与现在；保留不可用证据和原因未确认项。';
      const memberApps = new Set<string>([...current.members.map(({ association }) => association.binding.app).filter(Boolean), ...(primaryApp ? [primaryApp] : [])]);
      const hasManagedPgRule = current.members.some(({ association }) => association.binding.app === 'postgresql' && 'managed' in association.binding && association.binding.managed === true);
      const result = await bridge.createOnConnection(actor, conn, append, {
        title: `HertzBeat ${profile.item.kind === 'alert' ? '告警' : '聚合告警'}调查 #${profile.item.id}`,
        goal: message, profileId: 'ops', profileVersion: selectHertzBeatInvestigationProfileVersion({ memberApps, primaryApp, hasManagedPgRule }),
        resources, idempotencyKey: key,
        context: { subject: { kind: 'resource', resource: { type: primary.type, id: primary.id } }, from: new Date(from).toISOString(), to: new Date(to).toISOString(), externalSource: 'hertzbeat', hertzbeatEventIds: frozen.members.map((m) => m.eventId) },
      }, { idempotencyKey: key, message });
      if (!result.acceptance) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
      const { metadata, samples } = splitSnapshotSamples(frozen);
      await conn.execute(`UPDATE hertzbeat_alert_investigations SET investigation_id = ?, request_id = ?, snapshot = ? WHERE source_id = ? AND kind = ? AND event_id = ? AND member_snapshot_hash = ? AND owner_id = ?`,
        [result.investigation.id, result.acceptance.requestId, JSON.stringify(metadata), ...keys]);
      if (Object.keys(samples).length) {
        await conn.execute(`INSERT INTO hertzbeat_investigation_samples (investigation_id, expires_ms, series_by_event) VALUES (?, ?, ?)`, [result.investigation.id, frozen.samplesExpireAt, JSON.stringify(samples)]);
      }
      return { id: result.investigation.id, investigationId: result.investigation.id, requestId: result.acceptance.requestId, status: 'queued' };
    });
  };
}

export async function readHertzBeatInvestigationSourceOnConnection(
  executor: ReturnType<typeof eventExecutor>, actor: ActorContext, investigationId: string, resource?: NonNullable<HertzBeatEventItem['resource']>, now = Date.now(),
): Promise<HertzBeatInvestigationSource | null> {
  if (!canReadEvent(actor)) return null;
  const [row] = await eventRows<RowDataPacket>(executor, `SELECT links.snapshot, raw.series_by_event FROM hertzbeat_alert_investigations links LEFT JOIN hertzbeat_investigation_samples raw ON raw.investigation_id = links.investigation_id AND raw.expires_ms > ? WHERE links.investigation_id = ?`, [now, investigationId]);
  if (!row?.snapshot) return null;
  const snapshot = (typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot) as HertzBeatInvestigationSource;
  const investigation = await authorization.load(executor, investigationId);
  await authorization.authorize(executor, actor, investigation, 'content', snapshot.members.map((m) => m.resource));
  if (!canReadEvent(await actorContextService.revalidateActorOn(executor, actor, actor.requestId, true))) throw hidden();
  const raw = (typeof row.series_by_event === 'string' ? JSON.parse(row.series_by_event) : row.series_by_event) as Record<number, EvidenceSeries> | null;
  const members = snapshot.members
    .filter((m) => !resource || (m.resource.type === resource.type && m.resource.id === resource.id))
    .map(({ historical, ...member }) => {
      const { samplesRetained, ...metadata } = historical, series = raw?.[member.eventId];
      return { ...member, historical: { ...metadata, ...(series ? { series } : samplesRetained ? { samplesExpired: true } : {}) } };
    });
  return members.length ? { ...snapshot, members } : null;
}

export async function readHertzBeatInvestigationSource(pool: Pool, actor: ActorContext, investigationId: string, resource?: NonNullable<HertzBeatEventItem['resource']>, now = Date.now()): Promise<HertzBeatInvestigationSource | null> {
  if (!canReadEvent(actor)) return null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await readHertzBeatInvestigationSourceOnConnection(eventExecutor(conn), actor, investigationId, resource, now);
    await conn.commit();
    return result;
  } catch (error) { await conn.rollback().catch(() => undefined); throw error; } finally { conn.release(); }
}
