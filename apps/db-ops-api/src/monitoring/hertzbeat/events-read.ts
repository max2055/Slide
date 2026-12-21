import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { InvestigationAuthorization } from '../../investigations/authorization.js';
import { decode } from '../../investigations/observation-db.js';
import { InvestigationStoreError, maxInvestigationResources } from '../../investigations/store.js';
import type { TransactionConnection } from '../../workflows/outbox-service.js';
import type { HertzBeatBinding } from './bindings.js';
import type { ResourceMonitoringOverview } from './contract.js';
import type { HertzBeatAlertListStatus, HertzBeatEventItem, HertzBeatInvestigationLaunch } from './events-contract.js';
import { alertAssociationBlocked, digest, eventPollIntervalMs, type AlertRuleBinding, type EventKind, type SourceStatus } from './events-source.js';
import { sanitizeTier2DisplayText } from './tier2-redaction.js';

interface OccurrenceRow extends RowDataPacket {
  id: number;
  upstream_id: number;
  binding_key: Buffer | null;
  dimension_key: Buffer | null;
  started_ms: number;
  active_ms: number | null;
  ended_ms: number | null;
  checked_ms: number;
  verification_pending: number;
  source_status: SourceStatus;
  fingerprint_hash: Buffer;
  severity: HertzBeatEventItem['severity'];
  rule_id: number | null;
  monitor_id: number | null;
  app: string | null;
  alert_name: string | null;
  group_id?: number;
}

export interface Tier2AlertFilter {
  excludedApps: readonly string[];
  excludedMonitorIds: readonly number[];
  excludedRuleIds: readonly number[];
}
export type EventMember = { row: OccurrenceRow; rule: AlertRuleBinding };
export function eventInvestigationBlock(members: readonly EventMember[]): HertzBeatEventItem['investigationBlock'] {
  if (members.some(({ rule }) => rule.binding.resourceKind === 'platform')) return 'platform';
  const uniqueResources = new Set(members.map(({ rule }) => {
    const resource = eventResource(rule.binding);
    return `${resource.type}:${resource.id}`;
  }));
  if (uniqueResources.size > maxInvestigationResources) return 'resource_limit';
  if (members.length > 20) return 'snapshot_limit'; // Bound external historical reads per admission.
}
export type EventProfile = { item: HertzBeatEventItem; members: EventMember[]; snapshotKey: Buffer };
export type EventListKind = EventKind | 'unmapped';
type GroupMember = NonNullable<HertzBeatEventItem['members']>[number];
type QueryExecutor = Pick<TransactionConnection, 'execute'>;
export type EventWindow = { from: number; to: number };
export function eventExecutor(connection: Pick<PoolConnection, 'execute'>): QueryExecutor {
  return { execute: (sql, values) => connection.execute(sql, values as Parameters<PoolConnection['execute']>[1]) };
}
const authority = new InvestigationAuthorization();
const numberOrNull = (value: number | null) => value === null ? null : Number(value);
const placeholders = (values: readonly unknown[]) => values.map(() => '?').join(', ');
const alertSnapshotKey = (id: number) => digest([id]);
const groupJoins = `JOIN hertzbeat_alert_group_members gm ON gm.group_id = g.id
  JOIN hertzbeat_alert_occurrences a ON a.source_id = g.source_id
  AND a.upstream_id = gm.upstream_id AND a.started_ms = gm.started_ms AND a.fingerprint_hash = gm.fingerprint_hash`;
const ruleKey = (key: Buffer) => key.toString('hex');
type RuleLookup = Map<string, AlertRuleBinding>;
const bindingMatch = (keys: readonly Buffer[]) =>
  keys.length ? `(a.binding_key IN (${placeholders(keys)}) AND a.verification_pending <> ${alertAssociationBlocked})` : 'FALSE';
const windowFilter = 'AND a.started_ms < ? AND (a.ended_ms IS NULL OR a.ended_ms > ?)';

function tier2AlertPredicate(filter: Tier2AlertFilter): { sql: string; values: unknown[] } {
  const parts: string[] = [
    'a.binding_key IS NULL',
    `a.verification_pending <> ${alertAssociationBlocked}`,
    'a.monitor_id IS NOT NULL',
    'a.app IS NOT NULL',
  ];
  const values: unknown[] = [];
  if (filter.excludedApps.length > 0) {
    parts.push(`a.app NOT IN (${placeholders(filter.excludedApps)})`);
    values.push(...filter.excludedApps);
  }
  if (filter.excludedMonitorIds.length > 0) {
    parts.push(`a.monitor_id NOT IN (${placeholders(filter.excludedMonitorIds)})`);
    values.push(...filter.excludedMonitorIds);
  }
  if (filter.excludedRuleIds.length > 0) {
    parts.push(`(a.rule_id IS NULL OR a.rule_id NOT IN (${placeholders(filter.excludedRuleIds)}))`);
    values.push(...filter.excludedRuleIds);
  }
  return { sql: `(${parts.join(' AND ')})`, values };
}

export function canReadEvent(
  actor: ActorContext,
  code = 'alert:view',
  options?: { allowService?: boolean },
): boolean {
  return (options?.allowService === true || actor.principalKind !== 'service')
    && hasPermission(new Set(actor.permissions), code);
}

type EventResource = Exclude<NonNullable<HertzBeatEventItem['resource']>, { type: 'tier2_monitor' }>;
export type ManagedEventResource = { type: Exclude<EventResource['type'], 'platform'>; id: number };
export function eventResource(binding: HertzBeatBinding): ManagedEventResource;
export function eventResource(binding: AlertRuleBinding['binding']): EventResource;
export function eventResource(binding: AlertRuleBinding['binding']): EventResource {
  return { type: binding.resourceKind === 'network-device' ? 'network_device' : binding.resourceKind, id: binding.resourceId };
}

export function eventRuleLookup(rules: readonly AlertRuleBinding[]): RuleLookup {
  return new Map(rules.map(rule => [ruleKey(rule.key), rule]));
}

export async function eventRows<T extends RowDataPacket>(connection: QueryExecutor, query: string, values: unknown[]): Promise<T[]> {
  const [rows] = await connection.execute(query, values) as [T[], unknown];
  return rows;
}

export type OverviewAlertCount = Pick<ResourceMonitoringOverview, 'alertCount' | 'alertSeverity' | 'alertId' | 'alertsPartial'>;
interface AlertCountRow extends RowDataPacket {
  binding_key: Buffer;
  firing_count: number | string;
  open_count: number | string;
  firing_id: number | string | null;
  severity_rank: number | null;
}
const alertSeverities = ['emergency', 'critical', 'warning', 'info'] as const;

/** Aggregate verified single occurrences by the authorized binding keys. */
export async function countFiringResourceAlerts(
  connection: QueryExecutor, sourceId: string, allowed: readonly AlertRuleBinding[], now: number,
): Promise<Map<string, OverviewAlertCount>> {
  const lookup = eventRuleLookup(allowed);
  if (!lookup.size) return new Map();
  const keys = [...lookup.values()].map(rule => rule.key);
  const result = new Map<string, OverviewAlertCount>();
  const keyForRule = (rule: AlertRuleBinding) => {
    const ref = eventResource(rule.binding);
    return `${ref.type}:${ref.id}`;
  };
  for (const rule of lookup.values()) result.set(keyForRule(rule), { alertCount: 0, alertSeverity: null, alertId: null });
  const rows = await eventRows<AlertCountRow>(connection, `SELECT binding_key, COUNT(*) AS open_count,
      SUM(firing) AS firing_count, MAX(IF(firing, id, NULL)) AS firing_id,
      MIN(IF(firing, CASE severity WHEN 'emergency' THEN 0 WHEN 'critical' THEN 1 WHEN 'warning' THEN 2 WHEN 'info' THEN 3 END, NULL)) AS severity_rank
    FROM (SELECT a.binding_key, a.id, a.severity,
        (a.verification_pending = 0 AND a.source_status = 'firing' AND a.checked_ms BETWEEN ? AND ?) AS firing
      FROM hertzbeat_alert_occurrences a
      WHERE a.source_id = ? AND a.ended_ms IS NULL AND ${bindingMatch(keys)}) AS open_occurrences
    GROUP BY binding_key`, [now - eventPollIntervalMs * 4, now, sourceId, ...keys]);
  for (const row of rows) {
    const rule = lookup.get(ruleKey(row.binding_key));
    if (!rule) continue;
    const key = keyForRule(rule);
    const count = Number(row.firing_count);
    const current = result.get(key)!;
    const total = current.alertCount! + count;
    const severity = row.severity_rank === null ? null : alertSeverities[row.severity_rank] ?? null;
    const alertSeverity = !current.alertSeverity || severity && alertSeverities.indexOf(severity) < alertSeverities.indexOf(current.alertSeverity)
      ? severity : current.alertSeverity;
    const alertId = row.firing_id === null ? null : Number(row.firing_id);
    result.set(key, {
      alertCount: total, alertSeverity,
      alertId: total === 1 ? current.alertId ?? alertId : null,
      ...(current.alertsPartial || Number(row.open_count) > count ? { alertsPartial: true } : {}),
    });
  }
  return result;
}

function projectAlert(
  row: OccurrenceRow,
  rule: AlertRuleBinding | undefined,
  now: number,
  fresh: boolean,
  sourceUiOrigin?: string,
  tier2 = false,
): HertzBeatEventItem & { kind: 'alert' } {
  const endedAt = numberOrNull(row.ended_ms);
  const lastSeenAt = Number(row.checked_ms);
  const status = endedAt !== null ? 'resolved'
    : row.verification_pending || row.source_status === 'resolved' ? 'pending'
    : fresh && now - lastSeenAt <= eventPollIntervalMs * 4 ? row.source_status : 'unknown';
  if (!rule && tier2 && row.monitor_id != null) {
    const monitorId = Number(row.monitor_id);
    const title = (row.alert_name ? sanitizeTier2DisplayText(row.alert_name, 128) : '') || 'HertzBeat 通用监控告警';
    return {
      id: Number(row.id),
      kind: 'alert',
      ...(sourceUiOrigin ? { sourceHref: new URL(`/monitors/${monitorId}`, sourceUiOrigin).href } : {}),
      title,
      status,
      sourceStatus: row.source_status,
      severity: row.severity,
      startedAt: Number(row.started_ms),
      activeAt: numberOrNull(row.active_ms),
      endedAt,
      lastSeenAt,
      resource: {
        type: 'tier2_monitor',
        id: monitorId,
        ...(row.app ? { app: row.app } : {}),
      },
      investigationBlock: 'tier2',
    };
  }
  return {
    id: Number(row.id), kind: 'alert',
    ...(rule && sourceUiOrigin ? { sourceHref: new URL(`/monitors/${rule.binding.monitorId}`, sourceUiOrigin).href } : {}),
    title: rule ? rule.metricLabel : 'HertzBeat 待关联告警',
    status, sourceStatus: row.source_status, severity: row.severity, startedAt: Number(row.started_ms),
    activeAt: numberOrNull(row.active_ms), endedAt, lastSeenAt, resource: rule ? eventResource(rule.binding) : null,
  };
}

function projectGroup(id: number, children: ReturnType<typeof projectAlert>[], stale: boolean, detail: boolean): HertzBeatEventItem {
  const status = children.some(member => member.status === 'firing') ? 'firing'
    : children.every(member => member.status === 'resolved') ? 'resolved'
      : children.some(member => member.status === 'pending') ? 'pending' : 'unknown';
  // Group-wide source text, keys, status, timings and counts can all describe
  // a hidden resource. Derive the projection exclusively from authorized members.
  const sourceStatus = children.some(member => member.sourceStatus === 'firing') ? 'firing'
    : children.every(member => member.sourceStatus === 'resolved') ? 'resolved' : 'unknown';
  const active = children.flatMap(member => member.activeAt === null ? [] : [member.activeAt]);
  const ends = children.flatMap(member => member.endedAt === null ? [] : [member.endedAt]);
  return {
    id, kind: 'group', title: 'HertzBeat 聚合告警', resource: null, severity: null,
    status: stale && status !== 'resolved' ? 'pending' : status, sourceStatus,
    startedAt: Math.min(...children.map(member => member.startedAt)), activeAt: active.length ? Math.max(...active) : null,
    endedAt: status === 'resolved' && ends.length ? Math.max(...ends) : null,
    lastSeenAt: Math.max(...children.map(member => member.lastSeenAt)),
    memberCount: children.length, ...(detail ? { members: children } : {}),
  };
}

export async function readEventProfiles(connection: QueryExecutor, sourceId: string, kind: EventListKind, allowed: readonly AlertRuleBinding[],
  configured: readonly AlertRuleBinding[], now: number, fresh: boolean,
  paging: { id: number; tier2Filter?: Tier2AlertFilter } | { offset: number; limit: number; status?: HertzBeatAlertListStatus; window?: EventWindow; excludedRuleIds?: number[];
    tier2Filter?: Tier2AlertFilter; excludeTier2Filter?: Tier2AlertFilter;
    confirmedFiring?: boolean; startedSince?: number; severity?: typeof alertSeverities[number] },
  lock = false, sourceUiOrigin?: string): Promise<EventProfile[]> {
  const detail = 'id' in paging;
  const keys = (kind === 'unmapped' ? configured : allowed).map(rule => rule.key);
  const lookup = eventRuleLookup(allowed);
  const tier2Filter = kind === 'alert' ? paging.tier2Filter : undefined;
  const excludeTier2Filter = !detail && kind === 'unmapped' ? paging.excludeTier2Filter : undefined;
  if (!keys.length && kind !== 'unmapped' && !tier2Filter) return [];
  const match = bindingMatch(keys);
  const alertPaging = detail ? 'AND a.id = ?' : 'ORDER BY a.started_ms DESC, a.id DESC LIMIT ? OFFSET ?';
  const params = detail ? [paging.id] : [paging.limit, paging.offset];
  const lockSuffix = lock ? ' FOR SHARE' : '';
  if (kind !== 'group') {
    const tier2Predicate = tier2Filter ? tier2AlertPredicate(tier2Filter) : null;
    const excludeTier2Predicate = excludeTier2Filter ? tier2AlertPredicate(excludeTier2Filter) : null;
    const filter = kind === 'unmapped'
      ? `(a.binding_key IS NULL OR NOT (${match}))${excludeTier2Predicate ? ` AND NOT ${excludeTier2Predicate.sql}` : ''}`
      : tier2Predicate
        ? `(${match} OR ${tier2Predicate.sql})`
        : match;
    const filterValues = kind === 'unmapped'
      ? [...keys, ...(excludeTier2Predicate ? excludeTier2Predicate.values : [])]
      : [...keys, ...(tier2Predicate ? tier2Predicate.values : [])];
    const status = !detail && kind === 'alert' ? paging.status : undefined;
    // An occurrence stays open until the source explicitly confirms its recovery.
    const stateFilter = status === 'open' ? 'AND a.ended_ms IS NULL' : status === 'resolved' ? 'AND a.ended_ms IS NOT NULL' : '';
    const window = !detail && paging.window;
    const excludedRuleIds = kind === 'unmapped' && !detail ? paging.excludedRuleIds ?? [] : [];
    const ruleFilter = excludedRuleIds.length
      ? `AND (a.rule_id IS NULL OR a.rule_id NOT IN (${excludedRuleIds.map(() => '?').join(', ')}))` : '';
    const started = !detail && paging.startedSince;
    const severity = !detail && paging.severity;
    const firing = !detail && paging.confirmedFiring;
    const rows = await eventRows<OccurrenceRow>(connection, `SELECT a.* FROM hertzbeat_alert_occurrences a
      WHERE a.source_id = ? AND ${filter} ${stateFilter} ${ruleFilter} ${window ? windowFilter : ''}
      ${started ? 'AND a.started_ms >= ?' : ''} ${severity ? 'AND a.severity = ?' : ''}
      ${firing ? "AND a.source_status = 'firing' AND a.verification_pending = 0 AND a.checked_ms BETWEEN ? AND ?" : ''}
      ${alertPaging}${lockSuffix}`,
    [sourceId, ...filterValues, ...excludedRuleIds, ...(window ? [window.to, window.from] : []), ...(started ? [started] : []),
      ...(severity ? [severity] : []), ...(firing ? [now - eventPollIntervalMs * 4, now] : []), ...params]);
    return rows.map(row => {
      const rule = row.binding_key ? lookup.get(ruleKey(row.binding_key)) : undefined;
      const isTier2 = Boolean(tier2Filter && !rule && row.binding_key === null && row.monitor_id != null);
      const item = projectAlert(row, rule, now, fresh, sourceUiOrigin, isTier2);
      if (rule?.binding.resourceKind === 'platform') item.investigationBlock = 'platform';
      if (kind === 'unmapped') {
        item.upstreamId = Number(row.upstream_id);
        item.ruleId = numberOrNull(row.rule_id);
        item.mappingIssue = row.verification_pending === alertAssociationBlocked
          ? 'monitor_unverified' : row.binding_key ? 'binding_changed'
            : row.rule_id !== null && configured.some(rule => rule.ruleId === Number(row.rule_id)) ? 'monitor_unverified' : 'rule_unmapped';
      }
      return { item, members: rule ? [{ row, rule }] : [], snapshotKey: alertSnapshotKey(item.id) };
    });
  }
  const groupStatus = !detail && paging.status;
  const having = groupStatus === 'open' ? 'HAVING SUM(a.ended_ms IS NULL) > 0'
    : groupStatus === 'resolved' ? 'HAVING SUM(a.ended_ms IS NULL) = 0' : '';
  // Group ordering, status filtering and page size use only authorized members.
  const groupRows = detail
    ? await eventRows<RowDataPacket>(connection, `SELECT g.* FROM hertzbeat_alert_groups g
      WHERE g.source_id = ? AND g.id = ?${lockSuffix}`, [sourceId, paging.id])
    : await eventRows<RowDataPacket>(connection, `SELECT g.id, g.verification_pending FROM hertzbeat_alert_groups g ${groupJoins}
      WHERE g.source_id = ? AND ${match}
      GROUP BY g.id, g.verification_pending ${having}
      ORDER BY MIN(a.started_ms) DESC, g.id DESC LIMIT ? OFFSET ?`, [sourceId, ...keys, ...params]);
  if (!groupRows.length) return [];
  const groupIds = groupRows.map(row => Number(row.id));
  const rows = await eventRows<OccurrenceRow>(connection, `SELECT a.*, g.id AS group_id FROM hertzbeat_alert_groups g ${groupJoins}
    WHERE g.source_id = ? AND ${match} AND g.id IN (${placeholders(groupIds)})
    ORDER BY g.id, a.started_ms, a.id${lockSuffix}`, [sourceId, ...keys, ...groupIds]);
  const members = new Map<number, EventMember[]>();
  for (const row of rows) {
    const groupId = Number(row.group_id);
    const group = members.get(groupId) ?? [];
    group.push({ row, rule: lookup.get(ruleKey(row.binding_key!))! });
    members.set(groupId, group);
  }
  return groupRows.flatMap(row => {
    const id = Number(row.id);
    const group = members.get(id);
    if (!group?.length) return [];
    const children = group.map(({ row, rule }) => projectAlert(row, rule, now, fresh, sourceUiOrigin));
    const status = projectGroup(id, children, !!row.verification_pending, detail);
    const block = eventInvestigationBlock(group);
    return [{ item: block ? { ...status, investigationBlock: block } : status, members: group,
      snapshotKey: digest(children.map(child => child.id)) }];
  });
}

export async function countEventWindow(connection: QueryExecutor, sourceId: string, rules: readonly AlertRuleBinding[], window: EventWindow) {
  if (!rules.length) return 0;
  const keys = rules.map(rule => rule.key);
  const [row] = await eventRows<RowDataPacket>(connection, `SELECT COUNT(*) AS total FROM hertzbeat_alert_occurrences a
    WHERE a.source_id = ? AND ${bindingMatch(keys)} ${windowFilter}`, [sourceId, ...keys, window.to, window.from]);
  return Number(row.total);
}

export function linkKeys(sourceId: string, profile: EventProfile, actor: ActorContext) {
  return [sourceId, profile.item.kind, profile.item.id, profile.snapshotKey, actor.userId];
}

export async function readLinkedInvestigation(connection: QueryExecutor, keys: unknown[],
  actor: ActorContext): Promise<HertzBeatInvestigationLaunch | undefined> {
  if (!canReadEvent(actor, 'chat:view')) return;
  const [row] = await linkedInvestigationRows(connection,
    'l.source_id = ? AND l.kind = ? AND l.event_id = ? AND l.member_snapshot_hash = ? AND l.owner_id = ?', keys);
  if (row) return authorizedLink(connection, row, actor);
}

export async function linkGroupMemberInvestigations(connection: QueryExecutor, sourceId: string,
  members: GroupMember[], actor: ActorContext): Promise<GroupMember[]> {
  if (!members.length || !canReadEvent(actor, 'chat:view')) return members;
  const matches = members.map(() => '(?, ?)').join(', ');
  const rows = await linkedInvestigationRows(connection,
    `l.source_id = ? AND l.kind = 'alert' AND l.owner_id = ? AND (l.event_id, l.member_snapshot_hash) IN (${matches})`,
    [sourceId, actor.userId, ...members.flatMap(member => [member.id, alertSnapshotKey(member.id)])]);
  const links = new Map<number, HertzBeatInvestigationLaunch>();
  for (const row of rows) {
    const link = await authorizedLink(connection, row, actor);
    if (link) links.set(Number(row.event_id), link);
  }
  return members.map(member => {
    const link = links.get(member.id);
    return link ? { ...member, investigationId: link.investigationId, investigationStatus: link.status } : member;
  });
}

function linkedInvestigationRows(connection: QueryExecutor, filter: string, keys: unknown[]) {
  // Keep the event's original admission receipt. Progress follows the current request.
  return eventRows<RowDataPacket>(connection, `SELECT l.event_id, l.investigation_id, l.request_id, q.job_id,
      run.state AS run_state, JSON_EXTRACT(run.result_json, '$.resolution') AS resolution_json
    FROM hertzbeat_alert_investigations l
    JOIN investigation_requests origin ON origin.id = l.request_id AND origin.investigation_id = l.investigation_id
    JOIN investigations i ON i.id = l.investigation_id
    LEFT JOIN investigation_requests q ON q.investigation_id = i.id AND q.id = COALESCE(i.active_request_id, (
      SELECT latest.id FROM investigation_requests latest WHERE latest.investigation_id = i.id
      ORDER BY latest.accepted_version DESC, latest.id DESC LIMIT 1
    ))
    LEFT JOIN agent_runs run ON run.session_id = i.session_id AND CAST(run.idempotency_key AS BINARY) = CAST(CONCAT('investigation:', q.id) AS BINARY)
      AND run.actor_id = q.actor_id AND run.message_id = q.message_id
    WHERE ${filter} FOR SHARE`, keys);
}

async function authorizedLink(connection: QueryExecutor, row: RowDataPacket, actor: ActorContext): Promise<HertzBeatInvestigationLaunch | undefined> {
  try {
    const investigation = await authority.load(connection, row.investigation_id);
    await authority.authorize(connection, actor, investigation, 'content');
    const [job] = row.run_state || !row.job_id ? [] : await eventRows<RowDataPacket>(connection,
      'SELECT state FROM workflow_jobs WHERE id = ? FOR SHARE', [row.job_id]);
    const resolution = row.run_state === 'partial' ? decode(row.resolution_json) : undefined;
    const status = resolution?.kind === 'outcome_unknown' || /UNKNOWN/.test(resolution?.reasonCode ?? '')
      ? 'outcome_unknown' : row.run_state ?? job?.state ?? 'unknown';
    return { id: row.investigation_id, investigationId: row.investigation_id, requestId: row.request_id, status };
  } catch (error) {
    if (error instanceof InvestigationStoreError && [403, 404].includes(error.statusCode)) return;
    throw error;
  }
}
