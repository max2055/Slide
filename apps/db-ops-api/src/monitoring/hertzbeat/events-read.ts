import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { InvestigationAuthorization } from '../../investigations/authorization.js';
import { decode } from '../../investigations/observation-db.js';
import { InvestigationStoreError, maxInvestigationResources } from '../../investigations/store.js';
import type { TransactionConnection } from '../../workflows/outbox-service.js';
import type { HertzBeatBinding } from './bindings.js';
import type { ResourceMonitoringOverview } from './contract.js';
import type { AlertPulse12hSummary, HertzBeatAlertListStatus, HertzBeatEventItem, HertzBeatInvestigationLaunch } from './events-contract.js';
import { alertAssociationBlocked, digest, eventPollIntervalMs, type AlertAssociationBinding, type EventKind, type SourceStatus } from './events-source.js';
import { findHertzBeatAlertMetric } from './metric-catalog.js';
import { sanitizeTier2DisplayText } from './tier2-redaction.js';

interface OccurrenceRow extends RowDataPacket {
  id: number; upstream_id: number; binding_key: Buffer | null; dimension_key: Buffer | null;
  started_ms: number; active_ms: number | null; ended_ms: number | null; checked_ms: number;
  verification_pending: number; source_status: SourceStatus; fingerprint_hash: Buffer;
  severity: HertzBeatEventItem['severity']; rule_id: number | null; monitor_id: number | null;
  app: string | null; alert_name: string | null; metric_id: string | null; group_id?: number;
}
export interface Tier2AlertFilter { excludedApps: readonly string[]; excludedMonitorIds: readonly number[]; excludedRuleIds: readonly number[]; }
export type EventMember = { row: OccurrenceRow; association: AlertAssociationBinding };
export type EventProfile = { item: HertzBeatEventItem; members: EventMember[]; snapshotKey: Buffer };
export type EventListKind = EventKind | 'unmapped';
export type EventWindow = { from: number; to: number };
export type OverviewAlertCount = Pick<ResourceMonitoringOverview, 'alertCount' | 'alertSeverity' | 'alertId' | 'alertsPartial'>;
type EventResource = Exclude<NonNullable<HertzBeatEventItem['resource']>, { type: 'tier2_monitor' }>;
export type ManagedEventResource = { type: Exclude<EventResource['type'], 'platform'>; id: number };
type GroupMember = NonNullable<HertzBeatEventItem['members']>[number];
type QueryExecutor = Pick<TransactionConnection, 'execute'>;
interface AlertCountRow extends RowDataPacket { binding_key: Buffer; firing_count: number | string; open_count: number | string; firing_id: number | string | null; severity_rank: number | null; }

const authority = new InvestigationAuthorization();
const alertSeverities = ['emergency', 'critical', 'warning', 'info'] as const;
const numberOrNull = (v: number | null) => v === null ? null : Number(v);
const placeholders = (values: readonly unknown[]) => values.map(() => '?').join(', ');
const alertSnapshotKey = (id: number) => digest([id]);
const bindingHex = (key: Buffer) => key.toString('hex');
const bindingMatch = (keys: readonly Buffer[]) => keys.length ? `(a.binding_key IN (${placeholders(keys)}) AND a.verification_pending <> ${alertAssociationBlocked})` : 'FALSE';
const windowFilter = 'AND a.started_ms < ? AND (a.ended_ms IS NULL OR a.ended_ms > ?)';
const groupJoins = `JOIN hertzbeat_alert_group_members gm ON gm.group_id = g.id JOIN hertzbeat_alert_occurrences a ON a.source_id = g.source_id AND a.upstream_id = gm.upstream_id AND a.started_ms = gm.started_ms AND a.fingerprint_hash = gm.fingerprint_hash`;

export const eventExecutor = (conn: Pick<PoolConnection, 'execute'>): QueryExecutor =>
  ({ execute: (sql, values) => conn.execute(sql, values as Parameters<PoolConnection['execute']>[1]) });

export const canReadEvent = (actor: ActorContext, code = 'alert:view', options?: { allowService?: boolean }): boolean =>
  (options?.allowService === true || actor.principalKind !== 'service') && hasPermission(new Set(actor.permissions), code);

export function eventResource(binding: HertzBeatBinding): ManagedEventResource;
export function eventResource(binding: AlertAssociationBinding['binding']): EventResource;
export function eventResource(binding: AlertAssociationBinding['binding']): EventResource {
  return { type: binding.resourceKind === 'network-device' ? 'network_device' : binding.resourceKind, id: binding.resourceId };
}

export const eventBindingLookup = (bindings: readonly AlertAssociationBinding[]) => new Map(bindings.map((b) => [bindingHex(b.key), b]));
export const eventRows = async <T extends RowDataPacket>(conn: QueryExecutor, query: string, values: unknown[]): Promise<T[]> => (await conn.execute(query, values) as [T[], unknown])[0];

export function eventAlertTitle(association: AlertAssociationBinding, alertName: string | null, metricId: string | null): string {
  if (association.kind === 'platform') return association.metricLabel;
  const sanitized = alertName ? sanitizeTier2DisplayText(alertName, 128) : '';
  const ownerKey = association.binding.ownerKey;
  const leaksOwner = Boolean(sanitized && ownerKey && (
    sanitized.toLowerCase().includes(ownerKey.toLowerCase())
    || (ownerKey.length >= 12 && sanitized.toLowerCase().includes(ownerKey.slice(0, 12).toLowerCase()))
  ));
  if (sanitized && !leaksOwner) return sanitized;
  const metricLabel = metricId ? findHertzBeatAlertMetric(association.binding.app, metricId)?.label : undefined;
  return metricLabel || 'HertzBeat 告警';
}

export function eventInvestigationBlock(members: readonly EventMember[]): HertzBeatEventItem['investigationBlock'] {
  if (members.some(({ association }) => association.kind === 'platform')) return 'platform';
  if (new Set(members.map(({ association }) => { const r = eventResource(association.binding); return `${r.type}:${r.id}`; })).size > maxInvestigationResources) return 'resource_limit';
  if (members.length > 20) return 'snapshot_limit';
}

function tier2AlertPredicate(filter: Tier2AlertFilter): { sql: string; values: unknown[] } {
  const parts = ['a.binding_key IS NULL', `a.verification_pending <> ${alertAssociationBlocked}`, 'a.monitor_id IS NOT NULL', 'a.app IS NOT NULL'];
  const values: unknown[] = [];
  if (filter.excludedApps.length) { parts.push(`a.app NOT IN (${placeholders(filter.excludedApps)})`); values.push(...filter.excludedApps); }
  if (filter.excludedMonitorIds.length) { parts.push(`a.monitor_id NOT IN (${placeholders(filter.excludedMonitorIds)})`); values.push(...filter.excludedMonitorIds); }
  if (filter.excludedRuleIds.length) { parts.push(`(a.rule_id IS NULL OR a.rule_id NOT IN (${placeholders(filter.excludedRuleIds)}))`); values.push(...filter.excludedRuleIds); }
  return { sql: `(${parts.join(' AND ')})`, values };
}

export async function countFiringResourceAlerts(conn: QueryExecutor, sourceId: string, allowed: readonly AlertAssociationBinding[], now: number): Promise<Map<string, OverviewAlertCount>> {
  const lookup = eventBindingLookup(allowed);
  if (!lookup.size) return new Map();
  const keys = [...lookup.values()].map((b) => b.key), result = new Map<string, OverviewAlertCount>();
  const keyForBinding = (b: AlertAssociationBinding) => { const ref = eventResource(b.binding); return `${ref.type}:${ref.id}`; };
  for (const entry of lookup.values()) result.set(keyForBinding(entry), { alertCount: 0, alertSeverity: null, alertId: null });
  const rows = await eventRows<AlertCountRow>(conn, `SELECT binding_key, COUNT(*) AS open_count, SUM(firing) AS firing_count, MAX(IF(firing, id, NULL)) AS firing_id,
      MIN(IF(firing, CASE severity WHEN 'emergency' THEN 0 WHEN 'critical' THEN 1 WHEN 'warning' THEN 2 WHEN 'info' THEN 3 END, NULL)) AS severity_rank
    FROM (SELECT a.binding_key, a.id, a.severity, (a.verification_pending = 0 AND a.source_status = 'firing' AND a.checked_ms BETWEEN ? AND ?) AS firing
      FROM hertzbeat_alert_occurrences a WHERE a.source_id = ? AND a.ended_ms IS NULL AND ${bindingMatch(keys)}) AS open_occurrences
    GROUP BY binding_key`, [now - eventPollIntervalMs * 4, now, sourceId, ...keys]);
  for (const row of rows) {
    const entry = lookup.get(bindingHex(row.binding_key));
    if (!entry) continue;
    const key = keyForBinding(entry), count = Number(row.firing_count), current = result.get(key)!, total = current.alertCount! + count;
    const sev = row.severity_rank === null ? null : alertSeverities[row.severity_rank] ?? null;
    const alertSeverity = !current.alertSeverity || (sev && alertSeverities.indexOf(sev) < alertSeverities.indexOf(current.alertSeverity)) ? sev : current.alertSeverity;
    result.set(key, {
      alertCount: total, alertSeverity, alertId: total === 1 ? current.alertId ?? (row.firing_id === null ? null : Number(row.firing_id)) : null,
      ...(current.alertsPartial || Number(row.open_count) > count ? { alertsPartial: true } : {}),
    });
  }
  return result;
}

function projectAlert(row: OccurrenceRow, association: AlertAssociationBinding | undefined, now: number, fresh: boolean, sourceUiOrigin?: string, tier2 = false): HertzBeatEventItem & { kind: 'alert' } {
  const endedAt = numberOrNull(row.ended_ms), lastSeenAt = Number(row.checked_ms);
  const status: HertzBeatEventItem['status'] = endedAt !== null ? 'resolved' : row.verification_pending || row.source_status === 'resolved' ? 'pending' : fresh && now - lastSeenAt <= eventPollIntervalMs * 4 ? row.source_status : 'unknown';
  const base = { id: Number(row.id), kind: 'alert' as const, status, sourceStatus: row.source_status, severity: row.severity, startedAt: Number(row.started_ms), activeAt: numberOrNull(row.active_ms), endedAt, lastSeenAt };
  if (!association && tier2 && row.monitor_id != null) {
    const monitorId = Number(row.monitor_id);
    return {
      ...base, ...(sourceUiOrigin ? { sourceHref: new URL(`/monitors/${monitorId}`, sourceUiOrigin).href } : {}),
      title: (row.alert_name ? sanitizeTier2DisplayText(row.alert_name, 128) : '') || 'HertzBeat 通用监控告警',
      resource: { type: 'tier2_monitor', id: monitorId, ...(row.app ? { app: row.app } : {}) }, investigationBlock: 'tier2',
    };
  }
  return {
    ...base, ...(association && sourceUiOrigin ? { sourceHref: new URL(`/monitors/${association.binding.monitorId}`, sourceUiOrigin).href } : {}),
    title: association ? eventAlertTitle(association, row.alert_name, row.metric_id) : 'HertzBeat 待关联告警',
    resource: association ? eventResource(association.binding) : null,
  };
}

function projectGroup(id: number, children: ReturnType<typeof projectAlert>[], stale: boolean, detail: boolean): HertzBeatEventItem {
  const status = children.some((m) => m.status === 'firing') ? 'firing' : children.every((m) => m.status === 'resolved') ? 'resolved' : children.some((m) => m.status === 'pending') ? 'pending' : 'unknown';
  const sourceStatus = children.some((m) => m.sourceStatus === 'firing') ? 'firing' : children.every((m) => m.sourceStatus === 'resolved') ? 'resolved' : 'unknown';
  const active = children.flatMap((m) => m.activeAt === null ? [] : [m.activeAt]), ends = children.flatMap((m) => m.endedAt === null ? [] : [m.endedAt]);
  return {
    id, kind: 'group', title: 'HertzBeat 聚合告警', resource: null, severity: null,
    status: stale && status !== 'resolved' ? 'pending' : status, sourceStatus,
    startedAt: Math.min(...children.map((m) => m.startedAt)), activeAt: active.length ? Math.max(...active) : null,
    endedAt: status === 'resolved' && ends.length ? Math.max(...ends) : null, lastSeenAt: Math.max(...children.map((m) => m.lastSeenAt)),
    memberCount: children.length, ...(detail ? { members: children } : {}),
  };
}

export async function readEventProfiles(
  conn: QueryExecutor, sourceId: string, kind: EventListKind, allowed: readonly AlertAssociationBinding[], configured: readonly AlertAssociationBinding[],
  now: number, fresh: boolean,
  paging: { id: number; tier2Filter?: Tier2AlertFilter } | { offset: number; limit: number; status?: HertzBeatAlertListStatus; window?: EventWindow; excludedRuleIds?: number[]; tier2Filter?: Tier2AlertFilter; excludeTier2Filter?: Tier2AlertFilter; confirmedFiring?: boolean; startedSince?: number; severity?: typeof alertSeverities[number] },
  lock = false, sourceUiOrigin?: string,
): Promise<EventProfile[]> {
  const detail = 'id' in paging, keys = (kind === 'unmapped' ? configured : allowed).map((b) => b.key), lookup = eventBindingLookup(allowed);
  const tier2Filter = kind === 'alert' ? paging.tier2Filter : undefined;
  const excludeTier2Filter = !detail && kind === 'unmapped' ? paging.excludeTier2Filter : undefined;
  if (!keys.length && kind !== 'unmapped' && !tier2Filter) return [];
  const match = bindingMatch(keys), params = detail ? [paging.id] : [paging.limit, paging.offset], lockSuffix = lock ? ' FOR SHARE' : '';

  if (kind !== 'group') {
    const t2 = tier2Filter ? tier2AlertPredicate(tier2Filter) : null, exT2 = excludeTier2Filter ? tier2AlertPredicate(excludeTier2Filter) : null;
    const filter = kind === 'unmapped' ? `(a.binding_key IS NULL OR NOT (${match}))${exT2 ? ` AND NOT ${exT2.sql}` : ''}` : t2 ? `(${match} OR ${t2.sql})` : match;
    const filterValues = kind === 'unmapped' ? [...keys, ...(exT2 ? exT2.values : [])] : [...keys, ...(t2 ? t2.values : [])];
    const status = !detail && kind === 'alert' ? paging.status : undefined;
    const stateFilter = status === 'open' ? 'AND a.ended_ms IS NULL' : status === 'resolved' ? 'AND a.ended_ms IS NOT NULL' : '';
    const excludedRuleIds = kind === 'unmapped' && !detail ? paging.excludedRuleIds ?? [] : [];
    const ruleFilter = excludedRuleIds.length ? `AND (a.rule_id IS NULL OR a.rule_id NOT IN (${placeholders(excludedRuleIds)}))` : '';
    const window = !detail && paging.window, started = !detail && paging.startedSince, severity = !detail && paging.severity, firing = !detail && paging.confirmedFiring;
    const rows = await eventRows<OccurrenceRow>(conn, `SELECT a.* FROM hertzbeat_alert_occurrences a WHERE a.source_id = ? AND ${filter} ${stateFilter} ${ruleFilter} ${window ? windowFilter : ''}
      ${started ? 'AND a.started_ms >= ?' : ''} ${severity ? 'AND a.severity = ?' : ''} ${firing ? "AND a.source_status = 'firing' AND a.verification_pending = 0 AND a.checked_ms BETWEEN ? AND ?" : ''}
      ${detail ? 'AND a.id = ?' : 'ORDER BY a.started_ms DESC, a.id DESC LIMIT ? OFFSET ?'}${lockSuffix}`,
    [sourceId, ...filterValues, ...excludedRuleIds, ...(window ? [window.to, window.from] : []), ...(started ? [started] : []), ...(severity ? [severity] : []), ...(firing ? [now - eventPollIntervalMs * 4, now] : []), ...params]);
    return rows.map((row) => {
      const association = row.binding_key ? lookup.get(bindingHex(row.binding_key)) : undefined;
      const item = projectAlert(row, association, now, fresh, sourceUiOrigin, Boolean(tier2Filter && !association && row.binding_key === null && row.monitor_id != null));
      if (association?.kind === 'platform') item.investigationBlock = 'platform';
      if (kind === 'unmapped') {
        item.upstreamId = Number(row.upstream_id); item.ruleId = numberOrNull(row.rule_id);
        item.mappingIssue = row.verification_pending === alertAssociationBlocked ? 'monitor_unverified' : row.binding_key ? 'binding_changed'
          : (row.monitor_id !== null && configured.some((c) => c.binding.monitorId === Number(row.monitor_id)))
            || (row.rule_id !== null && configured.some((c) => c.kind === 'platform' && c.ruleId === Number(row.rule_id)))
            ? 'monitor_unverified' : 'rule_unmapped';
      }
      return { item, members: association ? [{ row, association }] : [], snapshotKey: alertSnapshotKey(item.id) };
    });
  }

  const groupStatus = !detail && paging.status;
  const having = groupStatus === 'open' ? 'HAVING SUM(a.ended_ms IS NULL) > 0' : groupStatus === 'resolved' ? 'HAVING SUM(a.ended_ms IS NULL) = 0' : '';
  const groupRows = detail
    ? await eventRows<RowDataPacket>(conn, `SELECT g.* FROM hertzbeat_alert_groups g WHERE g.source_id = ? AND g.id = ?${lockSuffix}`, [sourceId, paging.id])
    : await eventRows<RowDataPacket>(conn, `SELECT g.id, g.verification_pending FROM hertzbeat_alert_groups g ${groupJoins} WHERE g.source_id = ? AND ${match} GROUP BY g.id, g.verification_pending ${having} ORDER BY MIN(a.started_ms) DESC, g.id DESC LIMIT ? OFFSET ?`, [sourceId, ...keys, ...params]);
  if (!groupRows.length) return [];
  const groupIds = groupRows.map((r) => Number(r.id));
  const rows = await eventRows<OccurrenceRow>(conn, `SELECT a.*, g.id AS group_id FROM hertzbeat_alert_groups g ${groupJoins} WHERE g.source_id = ? AND ${match} AND g.id IN (${placeholders(groupIds)}) ORDER BY g.id, a.started_ms, a.id${lockSuffix}`, [sourceId, ...keys, ...groupIds]);
  const members = new Map<number, EventMember[]>();
  for (const row of rows) {
    const gid = Number(row.group_id), list = members.get(gid) ?? [];
    list.push({ row, association: lookup.get(bindingHex(row.binding_key!))! });
    members.set(gid, list);
  }
  return groupRows.flatMap((row) => {
    const id = Number(row.id), group = members.get(id);
    if (!group?.length) return [];
    const children = group.map(({ row: r, association }) => projectAlert(r, association, now, fresh, sourceUiOrigin));
    const status = projectGroup(id, children, Boolean(row.verification_pending), detail), block = eventInvestigationBlock(group);
    return [{ item: block ? { ...status, investigationBlock: block } : status, members: group, snapshotKey: digest(children.map((c) => c.id)) }];
  });
}

export async function countEventWindow(conn: QueryExecutor, sourceId: string, bindings: readonly AlertAssociationBinding[], window: EventWindow) {
  if (!bindings.length) return 0;
  const keys = bindings.map((b) => b.key);
  const [row] = await eventRows<RowDataPacket>(conn, `SELECT COUNT(*) AS total FROM hertzbeat_alert_occurrences a WHERE a.source_id = ? AND ${bindingMatch(keys)} ${windowFilter}`, [sourceId, ...keys, window.to, window.from]);
  return Number(row.total);
}

const HOUR_MS = 3_600_000;
export interface PulseOccurrenceInput { started_ms: number; ended_ms: number | null; severity: HertzBeatEventItem['severity']; }

/** Pure 12-hour hourly active-alert pulse calculation for the workbench telemetry strip. */
export function computeAlertPulse12h(rows: readonly PulseOccurrenceInput[], now: number): AlertPulse12hSummary {
  const windowStart = now - 12 * HOUR_MS;
  const buckets = Array<number>(12).fill(0);
  let openTotal = 0, criticalCount = 0, warningCount = 0;
  for (const row of rows) {
    const start = Number(row.started_ms);
    const end = row.ended_ms === null ? null : Number(row.ended_ms);
    if (end === null) {
      openTotal++;
      if (row.severity === 'emergency' || row.severity === 'critical') criticalCount++;
      else if (row.severity === 'warning') warningCount++;
    }
    if (!Number.isFinite(start) || start >= now || (end !== null && end <= windowStart)) continue;
    for (let i = 0; i < 12; i++) {
      const bStart = windowStart + i * HOUR_MS;
      const bEnd = bStart + HOUR_MS;
      if (start < bEnd && (end === null || end > bStart)) buckets[i]++;
    }
  }
  const peak = Math.max(...buckets);
  let trend: AlertPulse12hSummary['trend'] = 'quiet';
  if (peak > 0) {
    const recentAvg = (buckets[10] + buckets[11]) / 2;
    const priorAvg = buckets.slice(0, 10).reduce((s, n) => s + n, 0) / 10;
    if ((priorAvg === 0 && recentAvg > 0) || recentAvg >= priorAvg + 1) trend = 'rising';
    else if (recentAvg <= priorAvg - 1) trend = 'falling';
    else trend = 'steady';
  }
  return { buckets, peak, trend, criticalCount, warningCount, openTotal };
}

export async function readOpenAlertPulse12h(
  conn: QueryExecutor,
  sourceId: string,
  allowed: readonly AlertAssociationBinding[],
  now: number,
  tier2Filter?: Tier2AlertFilter,
): Promise<AlertPulse12hSummary> {
  const keys = allowed.map((b) => b.key);
  if (!keys.length && !tier2Filter) return computeAlertPulse12h([], now);
  const match = bindingMatch(keys);
  const t2 = tier2Filter ? tier2AlertPredicate(tier2Filter) : null;
  const filter = t2 ? `(${match} OR ${t2.sql})` : match;
  const values = [...keys, ...(t2 ? t2.values : [])];
  const windowStart = now - 12 * HOUR_MS;
  const rows = await eventRows<RowDataPacket>(
    conn,
    `SELECT a.started_ms, a.ended_ms, a.severity
     FROM hertzbeat_alert_occurrences a
     WHERE a.source_id = ? AND ${filter} AND (a.ended_ms IS NULL OR (a.started_ms < ? AND a.ended_ms > ?))`,
    [sourceId, ...values, now, windowStart],
  );
  return computeAlertPulse12h(
    rows.map((r) => ({ started_ms: Number(r.started_ms), ended_ms: numberOrNull(r.ended_ms), severity: r.severity as HertzBeatEventItem['severity'] })),
    now,
  );
}

export async function resolveAlertResourceNames<T extends Pick<HertzBeatEventItem, 'resource' | 'resourceName'>>(
  conn: QueryExecutor,
  items: readonly T[],
): Promise<void> {
  const instIds = new Set<number>(), srvIds = new Set<number>(), netIds = new Set<number>();
  for (const item of items) {
    const r = item.resource;
    if (!r) continue;
    if (r.type === 'instance') instIds.add(r.id);
    else if (r.type === 'server') srvIds.add(r.id);
    else if (r.type === 'network_device') netIds.add(r.id);
  }
  const names = new Map<string, string>();
  const cleanName = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const t = v.trim().slice(0, 128);
    return t || null;
  };
  if (instIds.size) {
    const ids = [...instIds];
    const rows = await eventRows<RowDataPacket>(conn, `SELECT id, name FROM database_instances WHERE id IN (${placeholders(ids)})`, ids);
    for (const r of rows) { const n = cleanName(r.name); if (n) names.set(`instance:${Number(r.id)}`, n); }
  }
  if (srvIds.size) {
    const ids = [...srvIds];
    const rows = await eventRows<RowDataPacket>(conn, `SELECT id, label, host FROM servers WHERE id IN (${placeholders(ids)})`, ids);
    for (const r of rows) { const n = cleanName(r.label) ?? cleanName(r.host); if (n) names.set(`server:${Number(r.id)}`, n); }
  }
  if (netIds.size) {
    const ids = [...netIds];
    const rows = await eventRows<RowDataPacket>(conn, `SELECT id, label, name, host FROM network_devices WHERE id IN (${placeholders(ids)})`, ids);
    for (const r of rows) { const n = cleanName(r.label) ?? cleanName(r.name) ?? cleanName(r.host); if (n) names.set(`network_device:${Number(r.id)}`, n); }
  }
  for (const item of items) {
    const r = item.resource;
    if (!r || r.type === 'platform' || r.type === 'tier2_monitor') continue;
    const found = names.get(`${r.type}:${r.id}`);
    if (found) item.resourceName = found;
  }
}

export const linkKeys = (sourceId: string, profile: EventProfile, actor: ActorContext) => [sourceId, profile.item.kind, profile.item.id, profile.snapshotKey, actor.userId];

export async function readLinkedInvestigation(conn: QueryExecutor, keys: unknown[], actor: ActorContext): Promise<HertzBeatInvestigationLaunch | undefined> {
  if (!canReadEvent(actor, 'chat:view')) return;
  const [row] = await linkedInvestigationRows(conn, 'l.source_id = ? AND l.kind = ? AND l.event_id = ? AND l.member_snapshot_hash = ? AND l.owner_id = ?', keys);
  if (row) return authorizedLink(conn, row, actor);
}

export async function linkGroupMemberInvestigations(conn: QueryExecutor, sourceId: string, members: GroupMember[], actor: ActorContext): Promise<GroupMember[]> {
  if (!members.length || !canReadEvent(actor, 'chat:view')) return members;
  const rows = await linkedInvestigationRows(conn, `l.source_id = ? AND l.kind = 'alert' AND l.owner_id = ? AND (l.event_id, l.member_snapshot_hash) IN (${members.map(() => '(?, ?)').join(', ')})`,
    [sourceId, actor.userId, ...members.flatMap((m) => [m.id, alertSnapshotKey(m.id)])]);
  const links = new Map<number, HertzBeatInvestigationLaunch>();
  for (const row of rows) { const link = await authorizedLink(conn, row, actor); if (link) links.set(Number(row.event_id), link); }
  return members.map((m) => { const link = links.get(m.id); return link ? { ...m, investigationId: link.investigationId, investigationStatus: link.status } : m; });
}

function linkedInvestigationRows(conn: QueryExecutor, filter: string, keys: unknown[]) {
  return eventRows<RowDataPacket>(conn, `SELECT l.event_id, l.investigation_id, l.request_id, q.job_id, run.state AS run_state, JSON_EXTRACT(run.result_json, '$.resolution') AS resolution_json
    FROM hertzbeat_alert_investigations l
    JOIN investigation_requests origin ON origin.id = l.request_id AND origin.investigation_id = l.investigation_id
    JOIN investigations i ON i.id = l.investigation_id
    LEFT JOIN investigation_requests q ON q.investigation_id = i.id AND q.id = COALESCE(i.active_request_id, (SELECT latest.id FROM investigation_requests latest WHERE latest.investigation_id = i.id ORDER BY latest.accepted_version DESC, latest.id DESC LIMIT 1))
    LEFT JOIN agent_runs run ON run.session_id = i.session_id AND CAST(run.idempotency_key AS BINARY) = CAST(CONCAT('investigation:', q.id) AS BINARY) AND run.actor_id = q.actor_id AND run.message_id = q.message_id
    WHERE ${filter} FOR SHARE`, keys);
}

async function authorizedLink(conn: QueryExecutor, row: RowDataPacket, actor: ActorContext): Promise<HertzBeatInvestigationLaunch | undefined> {
  try {
    const inv = await authority.load(conn, row.investigation_id);
    await authority.authorize(conn, actor, inv, 'content');
    const [job] = row.run_state || !row.job_id ? [] : await eventRows<RowDataPacket>(conn, 'SELECT state FROM workflow_jobs WHERE id = ? FOR SHARE', [row.job_id]);
    const resolution = row.run_state === 'partial' ? decode(row.resolution_json) : undefined;
    const status = resolution?.kind === 'outcome_unknown' || /UNKNOWN/.test(resolution?.reasonCode ?? '') ? 'outcome_unknown' : row.run_state ?? job?.state ?? 'unknown';
    return { id: row.investigation_id, investigationId: row.investigation_id, requestId: row.request_id, status };
  } catch (error) {
    if (error instanceof InvestigationStoreError && [403, 404].includes(error.statusCode)) return;
    throw error;
  }
}
