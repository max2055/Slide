import { authFetch } from '../../../api/index.js';
import { alertLevelLabel } from '../alert-levels.js';
import { workspaceReturnTo } from '../workbench-routing.ts';

export const readEventId = (value: string | number | null): number =>
  /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;

export const hertzBeatEventsPath = '/api/monitoring/hertzbeat/events';
export const hertzBeatIntegrationIncidentsPath = '/api/monitoring/hertzbeat/integration-incidents';
export type EventKind = 'alert' | 'group';
export type IntegrationIncidentKind = 'upstream_unavailable' | 'auth_failed' | 'sync_stale' | 'sync_incomplete' | 'warehouse_unavailable';
export type IntegrationIncidentStatus = 'active' | 'resolved';
export type IntegrationIncidentStatusFilter = 'active' | 'resolved' | 'all';
export type IntegrationIncidentSeverity = 'critical' | 'warning';
export type IntegrationResolutionCode = 'RECOVERED' | 'INTEGRATION_DISABLED' | 'SOURCE_CHANGED';
export type AlertListStatus = 'open' | 'resolved';
export type EventListStatus = AlertListStatus;

export interface HertzBeatIntegrationIncident {
  id: number; sourceId: string; incidentKind: IntegrationIncidentKind; status: IntegrationIncidentStatus; severity: IntegrationIncidentSeverity;
  reasonCode: string; summary: string; firstSeenAt: number; lastSeenAt: number; resolvedAt: number | null;
  resolutionCode: IntegrationResolutionCode | null; occurrenceCount: number; consecutiveFailures: number;
}
export interface HertzBeatIntegrationIncidentPage { enabled: boolean; sourceId: string | null; activeCount: number; resolvedCount: number; total: number; items: HertzBeatIntegrationIncident[]; nextOffset: number | null; }
export const integrationIncidentKindLabels: Record<IntegrationIncidentKind, string> = { auth_failed: '认证失效', upstream_unavailable: '读取入口不可用', sync_stale: '告警同步滞后', sync_incomplete: '分页扫描未完整', warehouse_unavailable: '时序仓库不可用' };
export const integrationResolutionLabels: Record<IntegrationResolutionCode, string> = { RECOVERED: '自动恢复', INTEGRATION_DISABLED: '集成已停用', SOURCE_CHANGED: '数据源已切换' };

export class IntegrationIncidentReadError extends Error {
  constructor(readonly status: number, message: string, readonly accessDenied: boolean) { super(message); this.name = 'IntegrationIncidentReadError'; }
}

type ResourceType = 'instance' | 'server' | 'network_device';
export interface EventWindow { resource: { type: ResourceType; id: number }; from: string; to: string; }
export interface HertzBeatEvent {
  kind: EventKind; id: number; title: string; status: 'firing' | 'resolved' | 'unknown' | 'pending';
  startedAt: number; endedAt: number | null; lastSeenAt: number;
  resource: { type: ResourceType | 'platform'; id: number } | { type: 'tier2_monitor'; id: number; app?: string } | null;
  resourceName?: string;
  severity: 'emergency' | 'critical' | 'warning' | 'info' | null;
  members?: HertzBeatEvent[]; memberCount?: number; sourceHref?: string; investigationId?: string; investigationStatus?: string;
  investigationBlock?: 'resource_limit' | 'snapshot_limit' | 'platform' | 'tier2';
  mappingIssue?: 'monitor_unverified' | 'binding_changed' | 'rule_unmapped'; upstreamId?: number; ruleId?: number | null;
}
export interface AlertPulse12h {
  buckets: number[];
  peak: number;
  trend: 'rising' | 'steady' | 'falling' | 'quiet';
  criticalCount: number;
  warningCount: number;
  openTotal: number;
}
export interface HertzBeatEventPage {
  enabled: boolean; upstreamStatus: 'fresh' | 'stale' | 'unavailable' | 'disabled'; lastSuccessAt: number | null;
  lastCompleteAt?: number | null; scanStatus?: 'complete' | 'incomplete' | 'unavailable'; items: HertzBeatEvent[]; nextOffset: number | null; total?: number;
  pulse12h?: AlertPulse12h;
}

export function hertzBeatSyncNotice(page: Pick<HertzBeatEventPage, 'enabled' | 'upstreamStatus' | 'scanStatus'> | undefined | null): string | null {
  if (!page?.enabled || page.upstreamStatus === 'fresh') return null;
  if (page.upstreamStatus === 'unavailable' || page.scanStatus === 'unavailable') return '监控上游暂不可用，当前告警状态待核对。';
  if (page.scanStatus === 'incomplete') return '监控告警正在补扫历史分页，当前覆盖范围尚未完整，部分告警状态待核对。';
  return '监控告警同步存在延迟（局部过期），当前状态待核对。';
}

const targets = { instance: '数据库', server: '服务器', network_device: '网络设备', platform: 'Slide 平台' };
export const hertzBeatResourceLabel = (r: HertzBeatEvent['resource'], resourceName?: string) => {
  if (resourceName && resourceName.trim()) return resourceName.trim();
  return !r ? '—' : r.type === 'platform' ? targets.platform : r.type === 'tier2_monitor' ? `${r.app ?? '通用监控'} #${r.id}` : `${targets[r.type]} #${r.id}`;
};
export const hertzBeatStatuses: Record<HertzBeatEvent['status'], string> = { firing: '告警中', resolved: '已恢复', unknown: '待核对', pending: '待核对' };

export const initialEventCursor = { hertzbeat: 0 };
type EventCursor = typeof initialEventCursor;
type FeedOptions = { kind: EventKind; status?: EventListStatus; window?: EventWindow };
class EventFeedReadError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export type EventFeedRow = {
  key: string; source: 'hertzbeat'; id: number; title: string; startedAt: number; endedAt: number | null;
  description?: string; href: string; status: string; target: string; severity: string; memberCount?: number; hertzbeat: HertzBeatEvent;
};

export function hertzBeatEventUrl(item: HertzBeatEvent, status?: EventListStatus, origin?: string) {
  const view = item.kind === 'group' ? 'aggregate' : status === 'resolved' || item.status === 'resolved' ? 'history' : 'active';
  const query = new URLSearchParams({ view, hertzbeat: `${item.kind}:${item.id}` });
  if (status === 'resolved' && item.kind === 'group') query.set('eventList', 'resolved');
  const returnTo = origin && workspaceReturnTo(origin);
  if (returnTo) query.set('returnTo', returnTo);
  return '/events?' + query;
}

export const monitoringEventTitle = (t: string) =>
  t === 'HertzBeat 聚合告警' ? '聚合事件' : t === 'HertzBeat 待关联告警' ? '待关联告警' : t;

const hertzBeatFeedRow = (item: HertzBeatEvent, status?: EventListStatus): EventFeedRow => ({
  key: `hertzbeat:${item.kind}:${item.id}`, source: 'hertzbeat', id: item.id, title: monitoringEventTitle(item.title),
  startedAt: item.startedAt, endedAt: item.endedAt, href: hertzBeatEventUrl(item, status), status: hertzBeatStatuses[item.status],
  target: hertzBeatResourceLabel(item.resource), severity: item.severity === 'emergency' ? '紧急' : item.severity ? alertLevelLabel(item.severity) : '—',
  memberCount: item.memberCount, hertzbeat: item,
});

const validInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;

export async function readHertzBeatEventPage(options: Omit<FeedOptions, 'kind'> & { kind: EventKind | 'unmapped' }, limit: number, offset: number, signal: AbortSignal) {
  const { kind, status, window } = options;
  const query = new URLSearchParams({ kind, limit: String(limit), offset: String(offset) });
  if (status) query.set(kind === 'group' ? 'groupStatus' : 'status', status);
  if (window) { query.set('resource', `${window.resource.type}:${window.resource.id}`); query.set('from', window.from); query.set('to', window.to); }
  const res = await authFetch(`${hertzBeatEventsPath}?${query}`, { signal, cache: 'no-store' });
  if (!res.ok) throw new EventFeedReadError(res.status, `监控告警读取失败（${res.status}）。`);
  const page = await res.json() as HertzBeatEventPage;
  if (!Array.isArray(page?.items) || typeof page.enabled !== 'boolean' || (window && !validInt(page.total))) throw Error('监控告警响应无效。');
  if (page.items.some((i) => !i || !readEventId(i.id) || !Number.isFinite(i.startedAt) || typeof i.title !== 'string' || !Object.hasOwn(hertzBeatStatuses, i.status) || i.kind !== (kind === 'unmapped' ? 'alert' : kind))) {
    throw Error('监控告警记录无效。');
  }
  return page;
}

function validIntegrationIncident(raw: unknown): raw is HertzBeatIntegrationIncident {
  if (!raw || typeof raw !== 'object') return false;
  const i = raw as HertzBeatIntegrationIncident;
  return Boolean(readEventId(i.id)) && typeof i.sourceId === 'string' && i.sourceId.length > 0
    && Object.hasOwn(integrationIncidentKindLabels, i.incidentKind) && (i.status === 'active' || i.status === 'resolved')
    && (i.severity === 'critical' || i.severity === 'warning') && typeof i.reasonCode === 'string' && i.reasonCode.length > 0
    && typeof i.summary === 'string' && i.summary.length > 0 && validInt(i.firstSeenAt, 1) && validInt(i.lastSeenAt, 1)
    && (i.resolvedAt === null || validInt(i.resolvedAt, 1)) && (i.resolutionCode === null || Object.hasOwn(integrationResolutionLabels, i.resolutionCode))
    && validInt(i.occurrenceCount, 1) && validInt(i.consecutiveFailures, 1);
}

export async function readHertzBeatIntegrationIncidents(status: IntegrationIncidentStatusFilter, limit: number, offset: number, signal: AbortSignal): Promise<HertzBeatIntegrationIncidentPage> {
  const res = await authFetch(`${hertzBeatIntegrationIncidentsPath}?${new URLSearchParams({ status, limit: String(limit), offset: String(offset) })}`, { signal, cache: 'no-store' });
  if (res.status === 401 || res.status === 403) throw new IntegrationIncidentReadError(res.status, '无权读取平台集成异常或访问权限已变更。', true);
  if (!res.ok) throw new IntegrationIncidentReadError(res.status, `平台集成异常读取失败（${res.status}）。`, false);
  let page: HertzBeatIntegrationIncidentPage;
  try { page = await res.json() as HertzBeatIntegrationIncidentPage; } catch { throw new IntegrationIncidentReadError(res.status, '平台集成异常响应格式无效。', false); }
  if (!page || typeof page.enabled !== 'boolean' || (page.sourceId !== null && typeof page.sourceId !== 'string')
    || !validInt(page.activeCount) || !validInt(page.resolvedCount) || !validInt(page.total)
    || !Array.isArray(page.items) || (page.nextOffset !== null && !validInt(page.nextOffset)) || !page.items.every(validIntegrationIncident)) {
    throw new IntegrationIncidentReadError(res.status, '平台集成异常响应格式无效。', false);
  }
  return page;
}

export async function readEventFeed(options: FeedOptions, limit: number, cursor: EventCursor, signal: AbortSignal) {
  const [source] = await Promise.allSettled([cursor.hertzbeat <= 100_000 ? readHertzBeatEventPage(options, limit, cursor.hertzbeat, signal) : undefined]);
  const hertzbeat = source.status === 'fulfilled' ? source.value : undefined;
  const accessDenied = (source.status === 'rejected' && source.reason instanceof EventFeedReadError && [401, 403].includes(source.reason.status))
    || Boolean(options.window && source.status === 'rejected' && source.reason instanceof EventFeedReadError && source.reason.status === 404);
  if (accessDenied) return { rows: [], more: null, errors: ['无权读取事件或访问权限已变更。'], accessDenied };
  const rows = (hertzbeat?.items.map((item) => hertzBeatFeedRow(item, options.status)) ?? []).sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  const errors = source.status === 'rejected' ? [source.reason instanceof Error && source.reason.message ? source.reason.message : '事件读取失败。'] : [];
  return { rows, more: hertzbeat?.nextOffset != null ? { hertzbeat: hertzbeat.nextOffset } : null, errors, hertzbeat, total: hertzbeat?.total, accessDenied };
}
