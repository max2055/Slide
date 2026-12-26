import type { ResourceMonitoringOverview } from '../../../api/generated/public-api.js';

export type ResourceType = 'instance' | 'server' | 'network_device';
export type Scope = 'all' | ResourceType;
export type RunState = 'normal' | 'warning' | 'critical' | 'unknown';
export type DashboardRunState = RunState | NativeMonitoringState;
export const legacyDashboardStates: RunState[] = ['normal', 'warning', 'critical', 'unknown'];
export const nativeMonitoringStates = {
  normal: { label: '采集正常', variant: 'ok' }, warning: { label: '有告警', variant: 'warn' },
  unknown: { label: '待检查', variant: 'muted' }, unbound: { label: '未监控', variant: 'muted' },
} as const;
export type NativeMonitoringState = keyof typeof nativeMonitoringStates;
export const nativeDashboardStates = Object.keys(nativeMonitoringStates) as NativeMonitoringState[];
export const dashboardStates = [...new Set<DashboardRunState>([...legacyDashboardStates, ...nativeDashboardStates])];
const oldMonitoringFilters: Readonly<Record<string, NativeMonitoringState>> = {
  sampled: 'normal', critical: 'warning', paused: 'unbound', down: 'unknown',
  expired: 'unknown', stale: 'unknown', noSample: 'unknown', empty: 'unknown', task_only: 'unknown',
};
export const normalizeMonitoringStateFilter = (v: string) => (Object.hasOwn(oldMonitoringFilters, v) ? oldMonitoringFilters[v] : v);

export const monitoringTaskText = { up: '任务运行中', down: '任务异常', paused: '任务已暂停', unknown: '任务状态未知', unbound: '未关联监控任务' };
export const monitoringSampleText = { fresh: '样本在有效期内', stale: '样本已过期', empty: '暂无样本', unknown: '样本状态未知' };
export const monitoringAlertText = { firing: '有活动告警', clear: '暂无活动告警', unknown: '告警状态未知' };
export const unknownMonitoring: ResourceMonitoringOverview = { task: 'unknown', sample: 'unknown', sampleAt: null, alertCount: null, alertSeverity: null, alertId: null };

export interface HealthBadgeInfo { state: RunState; label: string; variant: 'ok' | 'warn' | 'danger' | 'muted'; reason: string; }
export interface Ref { type: ResourceType; id: number }
export interface Metric { metricId: string; value: number | null; quality: string; observedAt: string | null; validUntil: string | null; reason?: string; dimensions?: Record<string, string>; }
export interface OverviewItem {
  resource: Ref; label: string; status: string; quality: string; freshness: 'fresh' | 'stale' | 'missing';
  observedAt: string | null; unresolvedAlerts: number; alertIds?: string[]; alertSeverity?: string;
  alertsTruncated?: boolean; relationCount: number; impactScope: Ref[]; gaps: string[];
  attributes?: Record<string, unknown>; observations?: Metric[]; alertsObservedAt?: string; monitoring?: ResourceMonitoringOverview;
}
export interface Overview { unavailableTypes?: ResourceType[]; collectedAt: string; dataQuality: string; truncated?: boolean; limit?: number; items: OverviewItem[] }

export const resourceKey = (ref: Ref) => `${ref.type}:${ref.id}`;
export const resourceTypes: ResourceType[] = ['instance', 'server', 'network_device'];
export const metricConfig: Record<ResourceType, string[]> = {
  instance: ['cpu_usage', 'memory_usage', 'disk_usage', 'connections', 'qps'],
  server: ['cpu_usage', 'memory_usage', 'disk_usage'],
  network_device: ['device_uptime_seconds', 'device_cpu_percent', 'device_memory_percent', 'device_temperature_celsius'],
};

export const latestMetric = (item: OverviewItem, id: string): Metric | undefined =>
  item.observations?.filter((m) => m.metricId === id).sort((a, b) => (Date.parse(b.observedAt ?? '') || 0) - (Date.parse(a.observedAt ?? '') || 0))[0];

export function usableMetric(metric: Metric | undefined, now = Date.now()): boolean {
  if (!metric || metric.value === null || !Number.isFinite(metric.value) || !['good', 'degraded'].includes(metric.quality)) return false;
  const observed = Date.parse(metric.observedAt ?? ''), expiry = Date.parse(metric.validUntil ?? '');
  return Number.isFinite(observed) && observed <= now && now - observed <= 300_000 && Number.isFinite(expiry) && expiry > now;
}

export function dashboardObservedAt(item: OverviewItem): string | null {
  if (!item.monitoring) return item.observedAt;
  const time = new Date(item.monitoring.sampleAt ?? NaN);
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}

const gapsOf = (item: OverviewItem | null | undefined) => (Array.isArray(item?.gaps) ? item.gaps : []);
const isUnboundTemplate = (item: OverviewItem) => item.attributes?.bindingState === 'unbound' || item.attributes?.templateBound === false;
const isStoppedOrDisabled = (item: OverviewItem) =>
  item.attributes?.bindingState === 'stopped' || item.attributes?.collectionEnabled === false || ['inactive', 'paused', 'disabled', 'pending_credentials'].includes(item.status.toLowerCase());
const isBindingUnknown = (item: OverviewItem) => item.attributes?.bindingState === 'unknown' || gapsOf(item).includes('BINDING_STATE_UNAVAILABLE');

export function freshness(item: OverviewItem, now = Date.now()): 'fresh' | 'stale' | 'missing' | 'failed' {
  if (item.monitoring) {
    const sample = item.monitoring.sample;
    if (item.monitoring.task === 'unbound' || sample === 'empty') return 'missing';
    const observed = Date.parse(dashboardObservedAt(item) ?? '');
    return (sample === 'fresh' || sample === 'stale') && Number.isFinite(observed) && observed <= now ? sample : 'failed';
  }
  if (gapsOf(item).includes('OBSERVATIONS_UNAVAILABLE')) return 'failed';
  const observed = Date.parse(item.observedAt ?? '');
  if (!Number.isFinite(observed) || observed > now || item.freshness === 'missing') return 'missing';
  return item.freshness === 'stale' || now - observed > 300_000 ? 'stale' : 'fresh';
}

export function runState(item: OverviewItem, now = Date.now()): RunState {
  const gaps = gapsOf(item);
  if (isUnboundTemplate(item) || isStoppedOrDisabled(item) || isBindingUnknown(item)) return 'unknown';
  const alertsUnavailable = gaps.includes('ALERTS_UNAVAILABLE') || gaps.includes('ALERTS_FORBIDDEN');
  const alertsTruncated = Boolean(item.alertsTruncated || gaps.includes('ALERTS_TRUNCATED'));
  const sev = (item.alertSeverity ?? '').toLowerCase(), status = (item.status ?? '').toLowerCase();
  if (!alertsUnavailable && item.unresolvedAlerts > 0) {
    if (sev === 'p0' || sev === 'critical' || sev === 'error' || status === 'critical' || status === 'error') return 'critical';
    if (sev !== 'info') return 'warning';
  }
  if (alertsUnavailable || alertsTruncated || gaps.includes('OBSERVATIONS_FUTURE') || status === 'unknown') return 'unknown';
  if (freshness(item, now) === 'fresh' && item.quality === 'good') {
    if (status === 'critical' || status === 'error') return 'critical';
    if (status === 'warning' || status === 'warn') return 'warning';
    return 'normal';
  }
  return 'unknown';
}

export function stateReason(item: OverviewItem | null | undefined, now = Date.now()): string {
  if (!item) return '尚未取得该资源的观测快照';
  const gaps = gapsOf(item), state = runState(item, now), age = freshness(item, now);
  const ageHint = age === 'stale' ? '（最近正式观测已过期）' : age === 'missing' ? '（暂无最新正式观测）' : age === 'failed' ? '（正式观测读取失败）' : '';
  const alertsUnreadable = gaps.includes('ALERTS_UNAVAILABLE') || gaps.includes('ALERTS_FORBIDDEN');
  const historicalAlertHint = !alertsUnreadable && item.unresolvedAlerts > 0 ? `（另有 ${item.alertsTruncated ? '至少 ' : ''}${item.unresolvedAlerts} 项历史未解决告警）` : '';
  if (state === 'critical') return item.unresolvedAlerts > 0 && !alertsUnreadable ? `存在 ${item.alertsTruncated ? '至少 ' : ''}${item.unresolvedAlerts} 项未解决告警（含严重告警）${ageHint}` : `当前观测存在严重告警${ageHint}`;
  if (state === 'warning') return item.unresolvedAlerts > 0 && !alertsUnreadable ? `存在 ${item.alertsTruncated ? '至少 ' : ''}${item.unresolvedAlerts} 项未解决告警（最高为警告级）${ageHint}` : `当前观测存在警告级告警${ageHint}`;
  if (state === 'normal') return '核心正式观测新鲜有效，且无警告及以上未解决告警';
  if (isUnboundTemplate(item)) return `未绑定监控模板，暂无观测依据${historicalAlertHint}`;
  if (isStoppedOrDisabled(item)) return `监控采集已停用或凭据未就绪，观测证据不足${historicalAlertHint}`;
  if (isBindingUnknown(item)) return '监控绑定状态读取失败，无法确认健康';
  if (gaps.includes('ALERTS_FORBIDDEN')) return '缺少告警查看权限，无法确认是否存在未解决告警';
  if (gaps.includes('ALERTS_UNAVAILABLE')) return '告警证据读取失败，无法确认健康';
  if (item.alertsTruncated || gaps.includes('ALERTS_TRUNCATED')) return '告警列表已截断，无法确认是否存在未解决告警';
  if (gaps.includes('OBSERVATIONS_FUTURE')) return '存在未来时间戳的异常观测样本，无法确认健康';
  if (age === 'failed') return '正式观测读取失败，请检查采集通道与权限';
  if (age === 'stale') return '正式观测已过期，请核对监控模板与采集状态';
  if (age === 'fresh' && item.quality !== 'good') return '已有新鲜正式观测，但核心健康覆盖不完整或质量降级';
  if ((item.status ?? '').toLowerCase() === 'unknown') return '服务端健康证据尚不完整，状态待确认';
  return '缺少新鲜正式观测，请确认已绑定监控模板并正常采集';
}

export function healthBadgeInfo(item: OverviewItem | null | undefined, now = Date.now(), includeStaleSuffix = true): HealthBadgeInfo {
  const reason = stateReason(item, now);
  if (!item) return { state: 'unknown', label: '待确认', variant: 'muted', reason };
  const gaps = gapsOf(item), state = runState(item, now);
  const count = !gaps.includes('ALERTS_UNAVAILABLE') && !gaps.includes('ALERTS_FORBIDDEN') && item.unresolvedAlerts > 0 ? `${item.alertsTruncated ? '≥' : ''}${item.unresolvedAlerts}` : '';
  const staleSuffix = includeStaleSuffix && freshness(item, now) === 'stale' ? ' · 已过期' : '';
  if (state === 'critical') return { state, label: count ? `严重告警 (${count})` : '严重告警', variant: 'danger', reason };
  if (state === 'warning') return { state, label: count ? `警告 (${count})` : '警告', variant: 'warn', reason };
  if (state === 'normal') return { state, label: '正常', variant: 'ok', reason };
  return { state: 'unknown', label: `待确认${staleSuffix}`, variant: 'muted', reason };
}

export const dashboardAlertCount = (item: OverviewItem) =>
  item.monitoring ? item.monitoring.alertCount : item.gaps.includes('ALERTS_UNAVAILABLE') || item.gaps.includes('ALERTS_FORBIDDEN') ? null : item.unresolvedAlerts;

export const nativeMonitoringState = (task: ResourceMonitoringOverview['task'], sample: ResourceMonitoringOverview['sample'], hasActiveAlert: boolean): NativeMonitoringState =>
  task === 'unbound' ? 'unbound' : hasActiveAlert ? 'warning' : task === 'paused' ? 'unbound' : task === 'up' && sample === 'fresh' ? 'normal' : 'unknown';

export const monitoringReason = (task: ResourceMonitoringOverview['task'], sample: ResourceMonitoringOverview['sample'], alert: keyof typeof monitoringAlertText): string =>
  task === 'unbound' || (task === 'paused' && alert !== 'firing') ? monitoringTaskText[task] : [monitoringTaskText[task], monitoringSampleText[sample], monitoringAlertText[alert]].join(' · ');

export const dashboardRunState = (item: OverviewItem): DashboardRunState =>
  item.monitoring ? nativeMonitoringState(item.monitoring.task, item.monitoring.sample, (item.monitoring.alertCount ?? 0) > 0) : runState(item);

const hasCriticalAlert = (item: OverviewItem) =>
  item.monitoring ? (item.monitoring.alertCount ?? 0) > 0 && ['emergency', 'critical'].includes(item.monitoring.alertSeverity ?? '') : runState(item) === 'critical';

export const collectionRisk = (item: OverviewItem) =>
  item.monitoring ? item.monitoring.task === 'down' || (item.monitoring.task !== 'paused' && freshness(item) === 'stale')
    : freshness(item) !== 'fresh' || item.quality !== 'good' || isUnboundTemplate(item) || isStoppedOrDisabled(item);

export const isRisk = (item: OverviewItem) =>
  item.monitoring ? (dashboardAlertCount(item) ?? 0) > 0 || collectionRisk(item)
    : ['critical', 'warning'].includes(runState(item)) || collectionRisk(item) || item.gaps.includes('ALERTS_UNAVAILABLE');

export function compareRisk(a: OverviewItem, b: OverviewItem): number {
  const tier = (i: OverviewItem) => (hasCriticalAlert(i) ? 0 : dashboardRunState(i) === 'warning' ? 1 : isRisk(i) ? 2 : 3);
  const sev = (i: OverviewItem) => ({ emergency: 0, p0: 0, critical: 1, error: 2, warning: 3, warn: 3, info: 4 }[(i.monitoring ? i.monitoring.alertSeverity : i.alertSeverity) ?? ''] ?? 5);
  return tier(a) - tier(b) || sev(a) - sev(b) || b.impactScope.length - a.impactScope.length || (dashboardAlertCount(b) ?? 0) - (dashboardAlertCount(a) ?? 0) || resourceKey(a.resource).localeCompare(resourceKey(b.resource));
}

export function scopedItems(overview: Overview | null, scope: Scope, search = '', engine = ''): OverviewItem[] {
  return [...new Map((overview?.items ?? []).map((i) => [resourceKey(i.resource), i])).values()].filter((i) =>
    (scope === 'all' || i.resource.type === scope) && (!engine || String(i.attributes?.dbType ?? 'unknown') === engine)
    && `${i.label} ${i.attributes?.host ?? ''} ${resourceKey(i.resource)}`.toLowerCase().includes(search.trim().toLowerCase()));
}

export function summarize(items: OverviewItem[]) {
  if (items.some((i) => i.monitoring)) {
    const covered = items.filter((i) => i.monitoring?.task !== 'unbound');
    const critical = items.filter(hasCriticalAlert).length;
    const warning = items.filter((i) => dashboardRunState(i) === 'warning' && !hasCriticalAlert(i)).length;
    const pending = items.filter((i) => dashboardRunState(i) === 'unknown').length;
    return {
      total: items.length, critical, warning, abnormal: covered.filter((i) => (dashboardAlertCount(i) ?? 0) > 0).length,
      unknown: pending, fresh: items.filter((i) => freshness(i) === 'fresh').length, collection: pending,
      alerts: covered.reduce((sum, i) => sum + (dashboardAlertCount(i) ?? 0), 0),
      alertsIncomplete: covered.some((i) => dashboardAlertCount(i) === null || i.monitoring?.alertsPartial),
      alertsUnavailable: (covered.length ? covered : items).every((i) => dashboardAlertCount(i) === null),
    };
  }
  const available = items.filter((i) => !i.gaps.includes('ALERTS_UNAVAILABLE'));
  const ids = new Set(available.flatMap((i) => i.alertIds ?? []));
  const fallback = available.filter((i) => !i.alertIds).reduce((sum, i) => sum + i.unresolvedAlerts, 0);
  const critical = items.filter((i) => runState(i) === 'critical').length, warning = items.filter((i) => runState(i) === 'warning').length;
  return {
    total: items.length, critical, warning, abnormal: critical + warning, unknown: items.filter((i) => runState(i) === 'unknown').length,
    fresh: items.filter((i) => freshness(i) === 'fresh').length, collection: items.filter(collectionRisk).length, alerts: ids.size + fallback,
    alertsIncomplete: items.some((i) => i.alertsTruncated || i.gaps.includes('ALERTS_TRUNCATED') || !i.alertIds),
    alertsUnavailable: items.some((i) => i.gaps.includes('ALERTS_UNAVAILABLE')),
  };
}

export function safeDashboardReturn(raw: string | null): string | null {
  if (!raw) return null;
  try { const url = new URL(raw, location.origin); return url.origin === location.origin && url.pathname === '/dashboard' ? url.pathname + url.search + url.hash : null; } catch { return null; }
}

export function returnToDashboard(): boolean {
  const target = safeDashboardReturn(new URL(location.href).searchParams.get('returnTo'));
  if (!target) return false;
  location.assign(target);
  return true;
}
