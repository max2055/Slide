import { isNetworkApp, isServerApp } from './app-profiles.js';
import { databaseMonitoringApp } from './database-snapshots.js';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { InvestigationAuthorization } from '../../investigations/authorization.js';
import { investigationEvidenceRetentionMs } from '../../investigations/observation-contracts.js';
import { InvestigationSessionBridge } from '../../investigations/session-bridge.js';
import { InvestigationStoreError } from '../../investigations/store.js';
import { type TransactionConnection } from '../../workflows/outbox-service.js';
import type { HertzBeatBinding } from './bindings.js';
import { createHertzBeatMetricReader, HertzBeatAccessChanged } from './metrics.js';
import { canReadHertzBeatResource } from './resource-access.js';
import type { HertzBeatEventItem } from './events-contract.js';
import { canReadEvent, eventExecutor, eventInvestigationBlock, eventResource, eventRows, linkKeys, readLinkedInvestigation, type EventProfile, type ManagedEventResource } from './events-read.js';
import { assertAlertRule, digest } from './events-source.js';
import type { HertzBeatEventOptions } from './events-sync.js';

type MetricReader = ReturnType<typeof createHertzBeatMetricReader>;
type ExternalEvidence = NonNullable<Awaited<ReturnType<MetricReader['evidence']>>>;
type EvidenceGap = {
  status: 'unavailable' | 'unsupported';
  reason: 'HERTZBEAT_WINDOW_READ_FAILED' | 'HERTZBEAT_ALERT_DIMENSION_UNVERIFIED';
  metricId: string;
  startMs: number;
  endMs: number;
};
type EvidenceSeries = ExternalEvidence['series'];
type HistoricalEvidence = (Omit<ExternalEvidence, 'series'> | EvidenceGap) & {
  series?: EvidenceSeries;
  samplesOmitted?: boolean;
  samplesExpired?: boolean;
  samplesRetained?: boolean;
};
export interface HertzBeatInvestigationSource {
  schemaVersion: 1;
  sourceId: string;
  kind: 'alert' | 'group';
  eventId: number;
  returnTo: string;
  capturedAt: number;
  samplesExpireAt: number;
  members: {
    eventId: number;
    upstreamId: number;
    fingerprintHash: string;
    ruleId: number;
    monitorId: number;
    monitorRevision: string;
    bindingVerifiedFromMs: number;
    resource: ManagedEventResource;
    startedAt: number;
    activeAt: number | null;
    endedAt: number | null;
    sourceStatus: HertzBeatEventItem['sourceStatus'];
    sourceCheckedAt: number;
    historical: HistoricalEvidence;
  }[];
}
export function hertzBeatAnalysisSnapshot(source: HertzBeatInvestigationSource) {
  // The executor and conversation retain receipts for replay. Derive bounded
  // statistics here and keep the original series in the expiring source store.
  const members = source.members.map(({ historical, ...member }) => {
    const { series, ...metadata } = historical;
    if (!series) return { ...member, historical: metadata };
    let pointCount = 0;
    let valueCount = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    let firstObservedAt = Number.POSITIVE_INFINITY;
    let lastObservedAt = 0;
    for (const { points } of series) {
      for (const point of points) {
        pointCount++;
        firstObservedAt = Math.min(firstObservedAt, point.time);
        lastObservedAt = Math.max(lastObservedAt, point.time);
        if (point.value === null) continue;
        min = Math.min(min, point.value);
        max = Math.max(max, point.value);
        valueCount++;
      }
    }
    return { ...member, historical: { ...metadata, sampleStatistics: {
      pointCount, valueCount, min: valueCount ? min : null, max: valueCount ? max : null,
      firstObservedAt: pointCount ? firstObservedAt : null, lastObservedAt: pointCount ? lastObservedAt : null,
    } } };
  });
  return { ...source, members };
}

const hidden = () => new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
const authorization = new InvestigationAuthorization();
const sourceWindowMs = 15 * 60_000;
const maxRawSnapshotBytes = 512 * 1024;

function splitSnapshotSamples(source: HertzBeatInvestigationSource) {
  let bytes = 0;
  const samples: Record<number, EvidenceSeries> = {};
  const members = source.members.map(({ historical, ...member }) => {
    const { series, ...metadata } = historical;
    if (!series?.some(entry => entry.points.length)) return { ...member, historical: metadata };
    const size = Buffer.byteLength(JSON.stringify(series));
    if (bytes + size > maxRawSnapshotBytes) return { ...member, historical: { ...metadata, samplesOmitted: true } };
    bytes += size;
    samples[member.eventId] = series;
    return { ...member, historical: { ...metadata, samplesRetained: true } };
  });
  return { metadata: { ...source, members }, samples };
}

export async function purgeExpiredHertzBeatSnapshotSamples(pool: Pool | null, now = Date.now()): Promise<void> {
  if (!pool) return;
  await pool.execute(`DELETE FROM hertzbeat_investigation_samples WHERE expires_ms <= ?
    ORDER BY expires_ms, investigation_id LIMIT 200`, [now]);
}

export function hertzBeatSourceReturnTo(kind: 'alert' | 'group', id: number): string {
  return `/events?view=${kind === 'alert' ? 'active' : 'aggregate'}&hertzbeat=${kind}:${id}`;
}

export function selectHertzBeatInvestigationProfileVersion(input: {
  memberApps: ReadonlySet<string>;
  primaryApp?: string;
  hasManagedPgRule?: boolean;
}): number {
  const { memberApps, primaryApp, hasManagedPgRule = false } = input;
  if (
    memberApps.has('oracle')
    || memberApps.has('dm')
    || [...memberApps].some(app => isServerApp(app) || isNetworkApp(app))
  ) return 6;
  const hasMysqlMember = memberApps.has('mysql');
  const hasPgMember = memberApps.has('postgresql') && (primaryApp === 'postgresql' || hasManagedPgRule);
  if (hasMysqlMember || hasPgMember) return 5;
  return 1;
}

export function createHertzBeatEventInvestigation(options: HertzBeatEventOptions) {
  const bridge = new InvestigationSessionBridge(options.pool);
  const metrics = createHertzBeatMetricReader(options.reader, options.now);
  const now = options.now ?? Date.now;

  async function snapshot(actor: ActorContext, profile: EventProfile): Promise<HertzBeatInvestigationSource> {
    const capturedAt = now();
    const members = [];
    const monitorChecks = new Map<number, Promise<void>>();
    const ruleChecks = new Map<string, Promise<void>>();
    for (const { row, rule } of profile.members) {
      const { binding } = rule;
      if (binding.resourceKind === 'platform') throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
      const startedAt = Number(row.started_ms);
      if (startedAt > capturedAt) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
      const startMs = Math.max(1, startedAt - sourceWindowMs);
      const endMs = Math.min(capturedAt, startedAt + sourceWindowMs);
      const authorize = async (binding: HertzBeatBinding) => {
        const live = await actorContextService.revalidateActor(actor, actor.requestId);
        return canReadEvent(live) && canReadEvent(live, 'chat:view') && await canReadHertzBeatResource(live, binding);
      };
      if (!await authorize(binding)) throw hidden();
      let check = monitorChecks.get(binding.monitorId);
      if (!check) {
        check = Promise.all([
          metrics.assertBoundMonitor(binding), metrics.assertExclusiveHistoryKey(binding),
        ]).then(() => undefined);
        monitorChecks.set(binding.monitorId, check);
      }
      const ruleKey = rule.key.toString('hex');
      let ruleCheck = ruleChecks.get(ruleKey);
      if (!ruleCheck) {
        ruleCheck = assertAlertRule(options.reader, rule);
        ruleChecks.set(ruleKey, ruleCheck);
      }
      // Fail before admission if the selected upstream task or rule cannot be confirmed.
      await Promise.all([check, ruleCheck]);
      let historical: ExternalEvidence | EvidenceGap;
      const dimensionId = rule.dimension?.dimension?.id;
      try {
        const evidence = await metrics.evidence(binding, rule.metricId, startMs, endMs, () => authorize(binding));
        if (!evidence) throw new Error('HERTZBEAT_EVIDENCE_INVALID');
        const expectedDimension = row.dimension_key;
        if (!dimensionId || evidence.status === 'unsupported') historical = evidence;
        else {
          const series = expectedDimension ? evidence.series.filter(({ dimension }) =>
            dimension !== null && digest([dimensionId, dimension]).equals(expectedDimension)) : [];
          const hasValues = series.some(entry => entry.points.some(point => point.value !== null));
          historical = series.length === 1 ? { ...evidence, series, status: evidence.coverage === 'partial' ? 'partial' : hasValues ? 'available' : 'empty' }
            : { status: 'unsupported', reason: 'HERTZBEAT_ALERT_DIMENSION_UNVERIFIED', metricId: rule.metricId, startMs, endMs };
        }
      } catch (error) {
        if (error instanceof HertzBeatAccessChanged) throw hidden();
        if (!await authorize(binding)) throw hidden();
        historical = { status: 'unavailable', reason: 'HERTZBEAT_WINDOW_READ_FAILED', metricId: rule.metricId, startMs, endMs };
      }
      members.push({
        eventId: Number(row.id), upstreamId: Number(row.upstream_id), fingerprintHash: row.fingerprint_hash.toString('hex'),
        ruleId: rule.ruleId, monitorId: binding.monitorId, monitorRevision: binding.monitorRevision,
        bindingVerifiedFromMs: binding.verifiedFromMs, resource: eventResource(binding),
        startedAt, activeAt: row.active_ms === null ? null : Number(row.active_ms), endedAt: row.ended_ms === null ? null : Number(row.ended_ms),
        sourceStatus: row.source_status, sourceCheckedAt: Number(row.checked_ms), historical,
      });
    }
    return { schemaVersion: 1, sourceId: options.sourceId, kind: profile.item.kind, eventId: profile.item.id,
      returnTo: hertzBeatSourceReturnTo(profile.item.kind, profile.item.id), capturedAt,
      samplesExpireAt: capturedAt + investigationEvidenceRetentionMs, members };
  }

  return async function launch(actor: ActorContext, profile: EventProfile, reload: (connection: TransactionConnection) => Promise<EventProfile>) {
    if (profile.item.investigationBlock === 'tier2') throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    if (!profile.members.length || !canReadEvent(actor, 'chat:view')) throw hidden();
    if (eventInvestigationBlock(profile.members)) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
    const keys = linkKeys(options.sourceId, profile, actor);
    const existing = await bridge.storeFor(actor).transaction(connection => readLinkedInvestigation(connection, keys, actor));
    const frozen = existing ? undefined : await snapshot(actor, profile);

    return bridge.storeFor(actor).transaction(async (connection, append) => {
      const current = await reload(connection);
      if (current.item.investigationBlock === 'tier2' || !current.members.length) {
        throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
      }
      if (!current.snapshotKey.equals(profile.snapshotKey)) throw new InvestigationStoreError('VERSION_CONFLICT');
      await connection.execute(`INSERT INTO hertzbeat_alert_investigations
        (source_id, kind, event_id, member_snapshot_hash, owner_id) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE event_id = event_id`, keys);
      const link = await readLinkedInvestigation(connection, keys, actor);
      if (link) return link;
      if (!frozen) throw hidden();
      const [claimed] = await eventRows<RowDataPacket>(connection, `SELECT investigation_id FROM hertzbeat_alert_investigations
        WHERE source_id = ? AND kind = ? AND event_id = ? AND member_snapshot_hash = ? AND owner_id = ? FOR UPDATE`, keys);
      if (claimed.investigation_id) throw hidden();
      const unique = new Map(current.members.map(({ rule }) => {
        if (rule.binding.resourceKind === 'platform') throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
        const resource = eventResource(rule.binding);
        return [`${resource.type}:${resource.id}`, resource];
      }));
      const resources = [...unique.values()].map((resource, index) => ({ ...resource, role: index === 0 ? 'primary' as const : 'related' as const }));
      const primary = resources[0];
      const primaryApp = primary.type === 'instance' ? await databaseMonitoringApp(primary.id, connection, true) : undefined;
      const from = Math.min(...frozen.members.map(member => member.historical.startMs));
      const to = Math.max(...frozen.members.map(member => member.historical.endMs));
      const key = `hertzbeat:${options.sourceId}:${profile.item.kind}:${profile.item.id}:${current.snapshotKey.toString('hex')}`;
      const message = '从 HertzBeat 触发的只读调查。先用 get_resource_observations(hertzBeatSnapshot=true) 核对按资源冻结的告警发生记录与绝对时间窗口，再独立读取获准的现场证据。使用获准工具核对事实，清楚区分触发窗口与现在；保留不可用证据和原因未确认项。';
      const memberApps = new Set<string>();
      for (const { rule } of current.members) {
        if (rule.binding.app) memberApps.add(rule.binding.app);
      }
      if (primaryApp) memberApps.add(primaryApp);
      const hasManagedPgRule = current.members.some(({ rule }) =>
        rule.binding.app === 'postgresql' && 'managed' in rule.binding && rule.binding.managed === true);
      const selectedProfileVersion = selectHertzBeatInvestigationProfileVersion({
        memberApps,
        primaryApp,
        hasManagedPgRule,
      });
      const result = await bridge.createOnConnection(actor, connection, append, {
        title: `HertzBeat ${profile.item.kind === 'alert' ? '告警' : '聚合告警'}调查 #${profile.item.id}`,
        goal: message, profileId: 'ops',
        profileVersion: selectedProfileVersion,
        resources, idempotencyKey: key,
        context: { subject: { kind: 'resource', resource: { type: primary.type, id: primary.id } },
          from: new Date(from).toISOString(), to: new Date(to).toISOString(), externalSource: 'hertzbeat',
          hertzbeatEventIds: frozen.members.map(m => m.eventId) },
      }, { idempotencyKey: key, message });
      if (!result.acceptance) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
      const { metadata, samples } = splitSnapshotSamples(frozen);
      await connection.execute(`UPDATE hertzbeat_alert_investigations SET investigation_id = ?, request_id = ?, snapshot = ?
        WHERE source_id = ? AND kind = ? AND event_id = ? AND member_snapshot_hash = ? AND owner_id = ?`,
      [result.investigation.id, result.acceptance.requestId, JSON.stringify(metadata), ...keys]);
      if (Object.keys(samples).length) {
        await connection.execute(`INSERT INTO hertzbeat_investigation_samples
          (investigation_id, expires_ms, series_by_event) VALUES (?, ?, ?)`,
        [result.investigation.id, frozen.samplesExpireAt, JSON.stringify(samples)]);
      }
      return { id: result.investigation.id, investigationId: result.investigation.id, requestId: result.acceptance.requestId, status: 'queued' };
    });
  };
}

export async function readHertzBeatInvestigationSourceOnConnection(
  executor: ReturnType<typeof eventExecutor>,
  actor: ActorContext,
  investigationId: string,
  resource?: NonNullable<HertzBeatEventItem['resource']>,
  now = Date.now(),
): Promise<HertzBeatInvestigationSource | null> {
  if (!canReadEvent(actor)) return null;
  const [row] = await eventRows<RowDataPacket>(executor, `SELECT links.snapshot, raw.series_by_event
    FROM hertzbeat_alert_investigations links
    LEFT JOIN hertzbeat_investigation_samples raw ON raw.investigation_id = links.investigation_id AND raw.expires_ms > ?
    WHERE links.investigation_id = ?`, [now, investigationId]);
  if (!row?.snapshot) return null;
  const snapshot = (typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot) as HertzBeatInvestigationSource;
  const investigation = await authorization.load(executor, investigationId);
  await authorization.authorize(executor, actor, investigation, 'content', snapshot.members.map(member => member.resource));
  const live = await actorContextService.revalidateActorOn(executor, actor, actor.requestId, true);
  if (!canReadEvent(live)) throw hidden();
  const raw = (typeof row.series_by_event === 'string' ? JSON.parse(row.series_by_event) : row.series_by_event) as Record<number, EvidenceSeries> | null;
  const members = snapshot.members
    .filter(member => !resource || member.resource.type === resource.type && member.resource.id === resource.id)
    .map(({ historical, ...member }) => {
      const { samplesRetained, ...metadata } = historical;
      const series = raw?.[member.eventId];
      return { ...member, historical: { ...metadata, ...(series ? { series } : samplesRetained ? { samplesExpired: true } : {}) } };
    });
  return members.length ? { ...snapshot, members } : null;
}

export async function readHertzBeatInvestigationSource(pool: Pool, actor: ActorContext, investigationId: string,
  resource?: NonNullable<HertzBeatEventItem['resource']>, now = Date.now()): Promise<HertzBeatInvestigationSource | null> {
  if (!canReadEvent(actor)) return null;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await readHertzBeatInvestigationSourceOnConnection(eventExecutor(connection), actor, investigationId, resource, now);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}
