export type ResourceType = 'instance' | 'server' | 'network_device';
export type Scope = 'all' | ResourceType;
export type RunState = 'normal' | 'warning' | 'critical' | 'unknown';
export interface HealthBadgeInfo {
  state: RunState;
  label: string;
  variant: 'ok' | 'warn' | 'danger' | 'muted';
  reason: string;
}
export interface Ref { type: ResourceType; id: number }
export interface Metric {
  metricId: string; value: number | null; quality: string; observedAt: string | null;
  validUntil: string | null; reason?: string; dimensions?: Record<string, string>;
}
export interface OverviewItem {
  resource: Ref; label: string; status: string; quality: string; freshness: 'fresh' | 'stale' | 'missing';
  observedAt: string | null; unresolvedAlerts: number; alertIds?: string[]; alertSeverity?: string;
  alertsTruncated?: boolean; relationCount: number; impactScope: Ref[]; gaps: string[];
  attributes?: Record<string, unknown>; observations?: Metric[]; alertsObservedAt?: string;
}
export interface Overview { unavailableTypes?: ResourceType[]; collectedAt: string; dataQuality: string; truncated?: boolean; limit?: number; items: OverviewItem[] }
export const resourceKey = (ref: Ref) => `${ref.type}:${ref.id}`;
export const resourceTypes: ResourceType[] = ['instance', 'server', 'network_device'];
export const metricConfig: Record<ResourceType, string[]> = {
  instance: ['cpu_usage', 'memory_usage', 'disk_usage', 'connections', 'qps'],
  server: ['cpu_usage', 'memory_usage', 'disk_usage'],
  network_device: ['device_uptime_seconds', 'device_cpu_percent', 'device_memory_percent', 'device_temperature_celsius'],
};
export function latestMetric(item: OverviewItem, id: string): Metric | undefined {
  return item.observations?.filter(metric => metric.metricId === id)
    .sort((a, b) => (Date.parse(b.observedAt ?? '') || 0) - (Date.parse(a.observedAt ?? '') || 0))[0];
}
export function usableMetric(metric: Metric | undefined, now = Date.now()): boolean {
  if (!metric || metric.value === null || !Number.isFinite(metric.value) || !['good', 'degraded'].includes(metric.quality)) return false;
  const observed = Date.parse(metric.observedAt ?? '');
  const expiry = Date.parse(metric.validUntil ?? '');
  return Number.isFinite(observed) && observed <= now && now - observed <= 300_000
    && Number.isFinite(expiry) && expiry > now;
}
export function freshness(item: OverviewItem, now = Date.now()): 'fresh' | 'stale' | 'missing' | 'failed' {
  if (gapsOf(item).includes('OBSERVATIONS_UNAVAILABLE')) return 'failed';
  const observed = Date.parse(item.observedAt ?? '');
  if (!Number.isFinite(observed) || observed > now || item.freshness === 'missing') return 'missing';
  return item.freshness === 'stale' || now - observed > 300_000 ? 'stale' : 'fresh';
}
function isUnboundTemplate(item: OverviewItem): boolean {
  return item.attributes?.bindingState === 'unbound' || item.attributes?.templateBound === false;
}
function isStoppedOrDisabled(item: OverviewItem): boolean {
  const status = item.status.toLowerCase();
  return item.attributes?.bindingState === 'stopped'
    || item.attributes?.collectionEnabled === false
    || ['inactive', 'paused', 'disabled', 'pending_credentials'].includes(status);
}
function gapsOf(item: OverviewItem | null | undefined): string[] {
  return Array.isArray(item?.gaps) ? item.gaps : [];
}
function isBindingUnknown(item: OverviewItem): boolean {
  return item.attributes?.bindingState === 'unknown' || gapsOf(item).includes('BINDING_STATE_UNAVAILABLE');
}
export function runState(item: OverviewItem, now = Date.now()): RunState {
  const gaps = gapsOf(item);
  // 1. Precondition gate: unbound template, stopped/paused collection, or unreadable
  //    binding state must stay unconfirmed ("待确认"), even if legacy unresolved alerts exist.
  if (isUnboundTemplate(item) || isStoppedOrDisabled(item) || isBindingUnknown(item)) return 'unknown';

  const alertsUnavailable = gaps.includes('ALERTS_UNAVAILABLE') || gaps.includes('ALERTS_FORBIDDEN');
  const alertsTruncated = Boolean(item.alertsTruncated || gaps.includes('ALERTS_TRUNCATED'));
  const sev = (item.alertSeverity ?? '').toLowerCase();
  const status = (item.status ?? '').toLowerCase();

  // 2. For actively monitored resources, unresolved warning+ alerts take precedence
  //    over stale/missing observations so an active incident is never masked.
  if (!alertsUnavailable && item.unresolvedAlerts > 0) {
    if (sev === 'p0' || sev === 'critical' || sev === 'error' || status === 'critical' || status === 'error') return 'critical';
    if (sev !== 'info') return 'warning';
  }

  // 3. Alerts unreadable/forbidden or truncated, or future observation gap -> cannot confirm healthy.
  if (alertsUnavailable || alertsTruncated || gaps.includes('OBSERVATIONS_FUTURE')) return 'unknown';

  // 4. Fresh, good formal observations with no warning+ unresolved alerts.
  //    Never override an explicit server-side status='unknown' to 'normal'.
  if (status === 'unknown') return 'unknown';
  if (freshness(item, now) === 'fresh' && item.quality === 'good') {
    if (status === 'critical' || status === 'error') return 'critical';
    if (status === 'warning' || status === 'warn') return 'warning';
    return 'normal';
  }

  // 5. Insufficient observation evidence (stale, missing, partial, degraded, failed).
  return 'unknown';
}
export function stateReason(item: OverviewItem | null | undefined, now = Date.now()): string {
  if (!item) return '尚未取得该资源的观测快照';
  const gaps = gapsOf(item);
  const state = runState(item, now);
  const age = freshness(item, now);
  const ageHint = age === 'stale' ? '（最近正式观测已过期）' : age === 'missing' ? '（暂无最新正式观测）' : age === 'failed' ? '（正式观测读取失败）' : '';
  const alertsUnreadable = gaps.includes('ALERTS_UNAVAILABLE') || gaps.includes('ALERTS_FORBIDDEN');
  const historicalAlertHint = !alertsUnreadable && item.unresolvedAlerts > 0
    ? `（另有 ${item.alertsTruncated ? '至少 ' : ''}${item.unresolvedAlerts} 项历史未解决告警）`
    : '';
  if (state === 'critical') {
    if (item.unresolvedAlerts > 0 && !alertsUnreadable) {
      return `存在 ${item.alertsTruncated ? '至少 ' : ''}${item.unresolvedAlerts} 项未解决告警（含严重告警）${ageHint}`;
    }
    return `当前观测存在严重告警${ageHint}`;
  }
  if (state === 'warning') {
    if (item.unresolvedAlerts > 0 && !alertsUnreadable) {
      return `存在 ${item.alertsTruncated ? '至少 ' : ''}${item.unresolvedAlerts} 项未解决告警（最高为警告级）${ageHint}`;
    }
    return `当前观测存在警告级告警${ageHint}`;
  }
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
  const gaps = gapsOf(item);
  const state = runState(item, now);
  const count = !gaps.includes('ALERTS_UNAVAILABLE') && !gaps.includes('ALERTS_FORBIDDEN') && item.unresolvedAlerts > 0
    ? `${item.alertsTruncated ? '≥' : ''}${item.unresolvedAlerts}`
    : '';
  const staleSuffix = includeStaleSuffix && freshness(item, now) === 'stale' ? ' · 已过期' : '';
  if (state === 'critical') return { state, label: count ? `严重告警 (${count})` : '严重告警', variant: 'danger', reason };
  if (state === 'warning') return { state, label: count ? `警告 (${count})` : '警告', variant: 'warn', reason };
  if (state === 'normal') return { state, label: '正常', variant: 'ok', reason };
  return { state: 'unknown', label: `待确认${staleSuffix}`, variant: 'muted', reason };
}
export const collectionRisk = (item: OverviewItem) => freshness(item) !== 'fresh' || item.quality !== 'good' || isUnboundTemplate(item) || isStoppedOrDisabled(item);
export const isRisk = (item: OverviewItem) => ['critical', 'warning'].includes(runState(item)) || collectionRisk(item) || item.gaps.includes('ALERTS_UNAVAILABLE');
export function compareRisk(a: OverviewItem, b: OverviewItem): number {
  const tier = (item: OverviewItem) => {
    const state = runState(item);
    return state === 'critical' ? 0 : state === 'warning' ? 1 : isRisk(item) ? 2 : 3;
  };
  const severity = (item: OverviewItem) => ({ p0: 0, critical: 1, error: 2, warning: 3, warn: 3, info: 4 }[item.alertSeverity ?? ''] ?? 5);
  return tier(a) - tier(b) || severity(a) - severity(b) || b.impactScope.length - a.impactScope.length || b.unresolvedAlerts - a.unresolvedAlerts || resourceKey(a.resource).localeCompare(resourceKey(b.resource));
}
export function scopedItems(overview: Overview | null, scope: Scope, search = '', engine = ''): OverviewItem[] {
  return [...new Map((overview?.items ?? []).map(item => [resourceKey(item.resource), item])).values()]
    .filter(item => (scope === 'all' || item.resource.type === scope)
      && (!engine || String(item.attributes?.dbType ?? 'unknown') === engine)
      && `${item.label} ${item.attributes?.host ?? ''} ${resourceKey(item.resource)}`.toLowerCase().includes(search.trim().toLowerCase()));
}
export function summarize(items: OverviewItem[]) {
  const available = items.filter(item => !item.gaps.includes('ALERTS_UNAVAILABLE'));
  const ids = new Set(available.flatMap(item => item.alertIds ?? []));
  const fallback = available.filter(item => !item.alertIds).reduce((sum, item) => sum + item.unresolvedAlerts, 0);
  const critical = items.filter(item => runState(item) === 'critical').length;
  const warning = items.filter(item => runState(item) === 'warning').length;
  return {
    total: items.length,
    critical,
    warning,
    abnormal: critical + warning,
    unknown: items.filter(item => runState(item) === 'unknown').length,
    fresh: items.filter(item => freshness(item) === 'fresh').length,
    collection: items.filter(collectionRisk).length,
    alerts: ids.size + fallback,
    alertsIncomplete: items.some(item => item.alertsTruncated || item.gaps.includes('ALERTS_TRUNCATED') || !item.alertIds),
    alertsUnavailable: items.some(item => item.gaps.includes('ALERTS_UNAVAILABLE')),
  };
}
export function safeDashboardReturn(raw: string | null): string | null {
  if (!raw) return null;
  try { const url = new URL(raw, location.origin); return url.origin === location.origin && url.pathname === '/dashboard' ? url.pathname + url.search + url.hash : null; } catch { return null; }
}
export function returnToDashboard(): boolean {
  const target = safeDashboardReturn(new URL(location.href).searchParams.get('returnTo'));
  if (!target) return false;
  location.assign(target); return true;
}
