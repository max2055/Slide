import { authFetch } from '../../../api/index.js';
import { alertLevelLabel } from '../alert-levels.js';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { eventDetailUrl, eventDisplayTitle, eventStatusLabels, readEventId, type QueueEvent } from './event-investigation-api.js';

export const hertzBeatEventsPath = '/api/monitoring/hertzbeat/events';
export const hertzBeatIntegrationIncidentsPath = '/api/monitoring/hertzbeat/integration-incidents';
export type EventKind = 'alert' | 'group';
export type IntegrationIncidentKind =
  | 'upstream_unavailable'
  | 'auth_failed'
  | 'sync_stale'
  | 'sync_incomplete'
  | 'warehouse_unavailable';
export type IntegrationIncidentStatus = 'active' | 'resolved';
export type IntegrationIncidentStatusFilter = 'active' | 'resolved' | 'all';
export type IntegrationIncidentSeverity = 'critical' | 'warning';
export type IntegrationResolutionCode = 'RECOVERED' | 'INTEGRATION_DISABLED' | 'SOURCE_CHANGED';

export interface HertzBeatIntegrationIncident {
  id: number;
  sourceId: string;
  incidentKind: IntegrationIncidentKind;
  status: IntegrationIncidentStatus;
  severity: IntegrationIncidentSeverity;
  reasonCode: string;
  summary: string;
  firstSeenAt: number;
  lastSeenAt: number;
  resolvedAt: number | null;
  resolutionCode: IntegrationResolutionCode | null;
  occurrenceCount: number;
  consecutiveFailures: number;
}

export interface HertzBeatIntegrationIncidentPage {
  enabled: boolean;
  sourceId: string | null;
  activeCount: number;
  resolvedCount: number;
  total: number;
  items: HertzBeatIntegrationIncident[];
  nextOffset: number | null;
}

export const integrationIncidentKindLabels: Record<IntegrationIncidentKind, string> = {
  auth_failed: '认证失效',
  upstream_unavailable: '读取入口不可用',
  sync_stale: '告警同步滞后',
  sync_incomplete: '分页扫描未完整',
  warehouse_unavailable: '时序仓库不可用',
};

export const integrationResolutionLabels: Record<IntegrationResolutionCode, string> = {
  RECOVERED: '自动恢复',
  INTEGRATION_DISABLED: '集成已停用',
  SOURCE_CHANGED: '数据源已切换',
};

export class IntegrationIncidentReadError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly accessDenied: boolean,
  ) {
    super(message);
    this.name = 'IntegrationIncidentReadError';
  }
}
export type AlertListStatus = 'open' | 'resolved';
export type EventListStatus = AlertListStatus | 'other';
export type EventSourceMode = 'hertzbeat' | 'archive';

type ResourceType = 'instance' | 'server' | 'network_device';
export interface EventWindow {
  resource: { type: ResourceType; id: number };
  from: string;
  to: string;
}

export interface HertzBeatEvent {
  kind: EventKind;
  id: number;
  title: string;
  status: 'firing' | 'resolved' | 'unknown' | 'pending';
  startedAt: number;
  endedAt: number | null;
  lastSeenAt: number;
  resource: { type: ResourceType | 'platform'; id: number } | { type: 'tier2_monitor'; id: number; app?: string } | null;
  severity: 'emergency' | 'critical' | 'warning' | 'info' | null;
  members?: HertzBeatEvent[];
  memberCount?: number;
  sourceHref?: string;
  investigationId?: string;
  investigationStatus?: string;
  investigationBlock?: 'resource_limit' | 'snapshot_limit' | 'platform' | 'tier2';
  mappingIssue?: 'monitor_unverified' | 'binding_changed' | 'rule_unmapped';
  upstreamId?: number;
  ruleId?: number | null;
}

export interface HertzBeatEventPage {
  enabled: boolean;
  upstreamStatus: 'fresh' | 'stale' | 'unavailable' | 'disabled';
  lastSuccessAt: number | null;
  lastCompleteAt?: number | null;
  scanStatus?: 'complete' | 'incomplete' | 'unavailable';
  items: HertzBeatEvent[];
  nextOffset: number | null;
  total?: number;
}

export function hertzBeatSyncNotice(
  page: Pick<HertzBeatEventPage, 'enabled' | 'upstreamStatus' | 'scanStatus'> | undefined | null,
): string | null {
  if (!page?.enabled || page.upstreamStatus === 'fresh') return null;
  if (page.upstreamStatus === 'unavailable' || page.scanStatus === 'unavailable') {
    return '监控上游暂不可用，当前告警状态待核对。';
  }
  if (page.scanStatus === 'incomplete') {
    return '监控告警正在补扫历史分页，当前覆盖范围尚未完整，部分告警状态待核对。';
  }
  return '监控告警同步存在延迟（局部过期），当前状态待核对。';
}

const targets = { instance: '数据库', server: '服务器', network_device: '网络设备', platform: 'Slide 平台' };
export const hertzBeatResourceLabel = (resource: HertzBeatEvent['resource']) => {
  if (!resource) return '—';
  if (resource.type === 'platform') return targets.platform;
  if (resource.type === 'tier2_monitor') return `${resource.app ?? '通用监控'} #${resource.id}`;
  return `${targets[resource.type]} #${resource.id}`;
};
export const hertzBeatStatuses: Record<HertzBeatEvent['status'], string> = {
  firing: '告警中', resolved: '已恢复', unknown: '待核对', pending: '待核对',
};

interface SlideEvent extends Omit<QueueEvent, 'status'> {
  status: string | null;
  description?: string;
  message?: string;
  level?: string;
  resolved_at?: string | null;
  alert_count?: number;
  instance_id?: number | null;
  server_id?: number | null;
  server_name?: string | null;
  network_device_id?: number | null;
  network_device_name?: string | null;
}

const alertStatusLabels: Record<string, string> = {
  unread: '未读', read: '已读', acknowledged: '已确认', resolved: '已恢复', closed: '已关闭',
};
const statusFilters = {
  alert: { open: 'unread,read,acknowledged', resolved: 'resolved', other: '' },
  group: { open: 'open,investigating,handled', resolved: 'resolved,closed', other: 'other' },
};
export const initialEventCursor = { hertzbeat: 0, slide: 0 };
type EventCursor = typeof initialEventCursor;
type FeedOptions = { kind: EventKind; status?: EventListStatus; window?: EventWindow; source?: EventSourceMode };
class EventFeedReadError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type EventFeedRow = {
  key: string;
  source: 'hertzbeat' | 'slide';
  id: number;
  title: string;
  startedAt: number;
  endedAt: number | null;
  description?: string;
  href: string;
  status: string;
  target: string;
  severity: string;
  memberCount?: number;
  hertzbeat?: HertzBeatEvent;
};

export function hertzBeatEventUrl(item: HertzBeatEvent, status?: EventListStatus, origin?: string) {
  const view = item.kind === 'group' ? 'aggregate' : status === 'resolved' || item.status === 'resolved' ? 'history' : 'active';
  const query = new URLSearchParams({ view, hertzbeat: `${item.kind}:${item.id}` });
  if (status === 'resolved' && item.kind === 'group') query.set('eventList', 'resolved');
  const returnTo = origin && workspaceReturnTo(origin);
  if (returnTo) query.set('returnTo', returnTo);
  return '/events?' + query;
}

export function monitoringEventTitle(title: string) {
  return title === 'HertzBeat 聚合告警' ? '聚合事件' : title === 'HertzBeat 待关联告警' ? '待关联告警' : title;
}

function hertzBeatFeedRow(item: HertzBeatEvent, status?: EventListStatus): EventFeedRow {
  return {
    key: `hertzbeat:${item.kind}:${item.id}`, source: 'hertzbeat', id: item.id, title: monitoringEventTitle(item.title), startedAt: item.startedAt,
    endedAt: item.endedAt, href: hertzBeatEventUrl(item, status), status: hertzBeatStatuses[item.status],
    target: hertzBeatResourceLabel(item.resource), severity: item.severity === 'emergency' ? '紧急' : item.severity ? alertLevelLabel(item.severity) : '—',
    memberCount: item.memberCount, hertzbeat: item,
  };
}

function slideFeedRow(item: SlideEvent, kind: EventKind, status?: EventListStatus, archive = false): EventFeedRow {
  const id = readEventId(item.id);
  const startedAt = Date.parse(item.created_at);
  const state = item.status === null ? '' : item.status;
  if (!id || !Number.isFinite(startedAt) || typeof item.title !== 'string' || typeof state !== 'string') {
    throw Error('Slide 历史事件记录无效。');
  }
  const target = item.server_name || item.network_device_name || item.instance_name
    || (item.server_id ? `服务器 #${item.server_id}` : item.network_device_id ? `网络设备 #${item.network_device_id}`
      : item.instance_id ? `数据库 #${item.instance_id}` : '—');
  const level = item.level || item.severity;
  const listQuery = new URLSearchParams({ view: 'aggregate' });
  if (archive) listQuery.set('eventSource', 'archive');
  if (status === 'resolved' || status === 'other') listQuery.set('eventList', status);
  const list = listQuery.toString() !== 'view=aggregate' ? `/events?${listQuery}` : undefined;
  const alertDetail = new URLSearchParams({
    view: archive ? 'history' : status === 'resolved' || state === 'resolved' ? 'history' : 'active',
    alertId: String(id),
  });
  if (archive) alertDetail.set('eventSource', 'archive');
  const labels = kind === 'group' ? eventStatusLabels : alertStatusLabels;
  return {
    key: `slide:${kind}:${id}`, source: 'slide', id, title: eventDisplayTitle({ ...item, status: state }), startedAt,
    endedAt: item.resolved_at && Number.isFinite(Date.parse(item.resolved_at)) ? Date.parse(item.resolved_at) : null,
    description: item.description || item.message,
    href: kind === 'group' ? eventDetailUrl(id, list) : '/events?' + alertDetail,
    status: kind === 'group' && state === 'reviewed' ? '已审阅（历史）'
      : Object.hasOwn(labels, state) ? labels[state] : `未归类（${state || '空状态'}）`,
    target, severity: level ? alertLevelLabel(level) : '—', memberCount: item.alert_count,
  };
}

function setWindow(query: URLSearchParams, window: EventWindow) {
  query.set('resource', `${window.resource.type}:${window.resource.id}`);
  query.set('from', window.from);
  query.set('to', window.to);
}

export async function readHertzBeatEventPage(options: Omit<FeedOptions, 'kind'> & { kind: EventKind | 'unmapped' }, limit: number, offset: number, signal: AbortSignal) {
  const { kind, status, window } = options;
  const query = new URLSearchParams({ kind, limit: String(limit), offset: String(offset) });
  if (status && status !== 'other') query.set(kind === 'group' ? 'groupStatus' : 'status', status);
  if (window) setWindow(query, window);
  const response = await authFetch(`${hertzBeatEventsPath}?${query}`, { signal, cache: 'no-store' });
  if (!response.ok) throw new EventFeedReadError(response.status, `监控告警读取失败（${response.status}）。`);
  const page = await response.json() as HertzBeatEventPage;
  if (!Array.isArray(page?.items) || typeof page.enabled !== 'boolean' || (window && !validTotal(page.total))) {
    throw Error('监控告警响应无效。');
  }
  if (page.items.some(item => !item || !readEventId(item.id) || !Number.isFinite(item.startedAt)
    || typeof item.title !== 'string' || !Object.hasOwn(hertzBeatStatuses, item.status)
    || item.kind !== (kind === 'unmapped' ? 'alert' : kind))) throw Error('监控告警记录无效。');
  return page;
}

function validTotal(total: unknown): total is number {
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0;
}

function validPositiveCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function validIntegrationIncident(raw: unknown): raw is HertzBeatIntegrationIncident {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as HertzBeatIntegrationIncident;
  return Boolean(readEventId(item.id))
    && typeof item.sourceId === 'string' && item.sourceId.length > 0
    && Object.hasOwn(integrationIncidentKindLabels, item.incidentKind)
    && (item.status === 'active' || item.status === 'resolved')
    && (item.severity === 'critical' || item.severity === 'warning')
    && typeof item.reasonCode === 'string' && item.reasonCode.length > 0
    && typeof item.summary === 'string' && item.summary.length > 0
    && validPositiveCount(item.firstSeenAt)
    && validPositiveCount(item.lastSeenAt)
    && (item.resolvedAt === null || validPositiveCount(item.resolvedAt))
    && (item.resolutionCode === null || Object.hasOwn(integrationResolutionLabels, item.resolutionCode))
    && validPositiveCount(item.occurrenceCount)
    && validPositiveCount(item.consecutiveFailures);
}

export async function readHertzBeatIntegrationIncidents(
  status: IntegrationIncidentStatusFilter,
  limit: number,
  offset: number,
  signal: AbortSignal,
): Promise<HertzBeatIntegrationIncidentPage> {
  const query = new URLSearchParams({
    status,
    limit: String(limit),
    offset: String(offset),
  });
  const response = await authFetch(`${hertzBeatIntegrationIncidentsPath}?${query}`, { signal, cache: 'no-store' });
  if (response.status === 401 || response.status === 403) {
    throw new IntegrationIncidentReadError(response.status, '无权读取平台集成异常或访问权限已变更。', true);
  }
  if (!response.ok) {
    throw new IntegrationIncidentReadError(response.status, `平台集成异常读取失败（${response.status}）。`, false);
  }
  let page: HertzBeatIntegrationIncidentPage;
  try {
    page = await response.json() as HertzBeatIntegrationIncidentPage;
  } catch {
    throw new IntegrationIncidentReadError(response.status, '平台集成异常响应格式无效。', false);
  }
  if (
    !page
    || typeof page.enabled !== 'boolean'
    || (page.sourceId !== null && typeof page.sourceId !== 'string')
    || !validTotal(page.activeCount)
    || !validTotal(page.resolvedCount)
    || !validTotal(page.total)
    || !Array.isArray(page.items)
    || (page.nextOffset !== null && !validTotal(page.nextOffset))
    || !page.items.every(validIntegrationIncident)
  ) {
    throw new IntegrationIncidentReadError(response.status, '平台集成异常响应格式无效。', false);
  }
  return page;
}

async function readSlidePage({ kind, status, window, source }: FeedOptions, limit: number, offset: number, signal: AbortSignal) {
  const archive = source === 'archive';
  const path = kind === 'group' || window ? '/api/alerts/events' : '/api/alerts';
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (status && !(archive && kind === 'alert')) {
    const filter = statusFilters[kind][status];
    if (filter) query.set('status', filter);
  }
  if (window) setWindow(query, window);
  const response = await authFetch(path + '?' + query, { signal, cache: 'no-store' });
  if (!response.ok) throw new EventFeedReadError(response.status, `Slide 历史归档读取失败（${response.status}）。`);
  const page = await response.json() as { items: SlideEvent[]; total: number };
  if (!Array.isArray(page?.items) || !validTotal(page.total)) throw Error('Slide 历史事件响应无效。');
  return { items: page.items.map(item => slideFeedRow(item, window ? 'group' : kind, status, archive)), total: page.total };
}

export async function readEventFeed(options: FeedOptions, limit: number, cursor: EventCursor, signal: AbortSignal) {
  if (options.source === 'archive') {
    const [source] = await Promise.allSettled([
      cursor.slide <= 100_000 ? readSlidePage(options, limit, cursor.slide, signal) : undefined,
    ]);
    const accessDenied = (source.status === 'rejected'
      && source.reason instanceof EventFeedReadError && [401, 403].includes(source.reason.status))
      || Boolean(options.window && source.status === 'rejected'
        && source.reason instanceof EventFeedReadError && source.reason.status === 404);
    if (accessDenied) return { rows: [], more: null, errors: ['无权读取历史归档或访问权限已变更。'], hertzbeat: undefined, total: undefined, accessDenied };
    if (source.status === 'rejected') {
      const message = source.reason instanceof Error && source.reason.message ? source.reason.message : '历史归档读取失败。';
      return { rows: [], more: null, errors: [message], hertzbeat: undefined, total: undefined, accessDenied: false };
    }
    const page = source.value;
    const rows = page?.items ?? [];
    const nextOffset = page && cursor.slide + rows.length < page.total ? cursor.slide + rows.length : null;
    const more = nextOffset !== null && rows.length > 0 ? { hertzbeat: 0, slide: nextOffset } : null;
    return { rows, more, errors: [], hertzbeat: undefined, total: page?.total, accessDenied: false };
  }
  const sourceOptions = options.status === 'other' ? { ...options, status: 'open' as const } : options;
  const [source] = await Promise.allSettled([
    cursor.hertzbeat <= 100_000
      ? readHertzBeatEventPage(sourceOptions, limit, cursor.hertzbeat, signal) : undefined,
  ]);
  const hertzbeat = source.status === 'fulfilled' ? source.value : undefined;
  const accessDenied = (source.status === 'rejected'
    && source.reason instanceof EventFeedReadError && [401, 403].includes(source.reason.status))
    || Boolean(options.window && source.status === 'rejected'
      && source.reason instanceof EventFeedReadError && source.reason.status === 404);
  if (accessDenied) return { rows: [], more: null, errors: ['无权读取事件或访问权限已变更。'], accessDenied };
  const rows = (hertzbeat?.items.map(item => hertzBeatFeedRow(item, sourceOptions.status)) ?? [])
    .sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  const errors = source.status === 'rejected'
    ? [source.reason instanceof Error && source.reason.message ? source.reason.message : '事件读取失败。'] : [];
  const more = hertzbeat?.nextOffset != null ? { hertzbeat: hertzbeat.nextOffset, slide: 0 } : null;
  const total = hertzbeat?.total;
  return { rows, more, errors, hertzbeat, total, accessDenied };
}
