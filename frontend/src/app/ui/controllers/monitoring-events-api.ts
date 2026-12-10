import { authFetch } from '../../../api/index.js';
import { alertLevelLabel } from '../alert-levels.js';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { eventDetailUrl, eventDisplayTitle, eventStatusLabels, readEventId, type QueueEvent } from './event-investigation-api.js';

export const hertzBeatEventsPath = '/api/monitoring/hertzbeat/events';
export type EventKind = 'alert' | 'group';
export type AlertListStatus = 'open' | 'resolved';
export type EventListStatus = AlertListStatus | 'other';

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
  resource: { type: ResourceType | 'platform'; id: number } | null;
  severity: 'emergency' | 'critical' | 'warning' | 'info' | null;
  members?: HertzBeatEvent[];
  memberCount?: number;
  sourceHref?: string;
  investigationId?: string;
  investigationStatus?: string;
  investigationBlock?: 'resource_limit' | 'snapshot_limit' | 'platform';
  mappingIssue?: 'monitor_unverified' | 'binding_changed' | 'rule_unmapped';
  upstreamId?: number;
  ruleId?: number | null;
}

export interface HertzBeatEventPage {
  enabled: boolean;
  upstreamStatus: 'fresh' | 'stale' | 'unavailable' | 'disabled';
  lastSuccessAt: number | null;
  items: HertzBeatEvent[];
  nextOffset: number | null;
  total?: number;
}

const targets = { instance: '数据库', server: '服务器', network_device: '网络设备', platform: 'Slide 平台' };
export const hertzBeatResourceLabel = (resource: HertzBeatEvent['resource']) =>
  resource ? resource.type === 'platform' ? targets.platform : `${targets[resource.type]} #${resource.id}` : '—';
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
type FeedOptions = { kind: EventKind; status?: EventListStatus; window?: EventWindow };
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

function slideFeedRow(item: SlideEvent, kind: EventKind, status?: EventListStatus): EventFeedRow {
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
  const list = status === 'resolved' || status === 'other' ? `/events?view=aggregate&eventList=${status}` : undefined;
  const alertDetail = new URLSearchParams({ view: status === 'resolved' || state === 'resolved' ? 'history' : 'active', alertId: String(id) });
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

async function readSlidePage({ kind, status, window }: FeedOptions, limit: number, offset: number, signal: AbortSignal) {
  const path = kind === 'group' || window ? '/api/alerts/events' : '/api/alerts';
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (status) query.set('status', statusFilters[kind][status]);
  if (window) setWindow(query, window);
  const response = await authFetch(path + '?' + query, { signal, cache: 'no-store' });
  if (!response.ok) throw new EventFeedReadError(response.status, `Slide 历史事件读取失败（${response.status}）。`);
  const page = await response.json() as { items: SlideEvent[]; total: number };
  if (!Array.isArray(page?.items) || !validTotal(page.total)) throw Error('Slide 历史事件响应无效。');
  return { items: page.items.map(item => slideFeedRow(item, window ? 'group' : kind, status)), total: page.total };
}

export async function readEventFeed(options: FeedOptions & { monitoringCutover: boolean }, limit: number, cursor: EventCursor, signal: AbortSignal) {
  const { monitoringCutover } = options;
  const sourceOptions = monitoringCutover && options.status === 'other' ? { ...options, status: 'open' as const } : options;
  const [source, legacy] = await Promise.allSettled([
    sourceOptions.status !== 'other' && cursor.hertzbeat <= 100_000
      ? readHertzBeatEventPage(sourceOptions, limit, cursor.hertzbeat, signal) : undefined,
    monitoringCutover ? undefined : readSlidePage(options, limit, cursor.slide, signal),
  ]);
  const hertzbeat = source.status === 'fulfilled' ? source.value : undefined;
  const slide = legacy.status === 'fulfilled' ? legacy.value : undefined;
  const accessDenied = [source, legacy].some(result => result.status === 'rejected'
    && result.reason instanceof EventFeedReadError && [401, 403].includes(result.reason.status))
    || Boolean(options.window && source.status === 'rejected'
      && source.reason instanceof EventFeedReadError && source.reason.status === 404);
  if (accessDenied) return { rows: [], more: null, errors: ['无权读取事件或访问权限已变更。'], accessDenied };
  const rows = [
    ...(hertzbeat?.items.map(item => hertzBeatFeedRow(item, sourceOptions.status)) ?? []),
    ...(slide?.items ?? []),
  ].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  const sourceCount = rows.filter(row => row.source === 'hertzbeat').length;
  const next = { hertzbeat: cursor.hertzbeat + sourceCount, slide: cursor.slide + rows.length - sourceCount };
  const errors = [source, legacy].flatMap(result => result.status === 'rejected'
    ? [result.reason instanceof Error && result.reason.message ? result.reason.message : '事件读取失败。'] : []);
  const moreHertzBeat = hertzbeat &&
    (hertzbeat.items.length > sourceCount || hertzbeat.nextOffset !== null && next.hertzbeat <= 100_000);
  const moreSlide = slide && slide.total > next.slide && slide.items.length > 0;
  const more = monitoringCutover
    ? hertzbeat?.nextOffset != null ? { hertzbeat: hertzbeat.nextOffset, slide: 0 } : null
    : !errors.length && (moreHertzBeat || moreSlide) ? next : null;
  const total = monitoringCutover ? hertzbeat?.total
    : hertzbeat?.total !== undefined && slide ? hertzbeat.total + slide.total : undefined;
  return { rows, more, errors, hertzbeat, total, accessDenied };
}
