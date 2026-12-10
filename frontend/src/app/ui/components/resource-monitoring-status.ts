import { authFetch } from '../../../api/index.js';
import { freshness, healthBadgeInfo, monitoringAlertText, monitoringReason, monitoringSampleText, monitoringTaskText,
  nativeMonitoringState, nativeMonitoringStates, normalizeMonitoringStateFilter,
  type HealthBadgeInfo, type OverviewItem, type ResourceType } from '../views/dashboard-model.js';

export type MonitoringSummary = { id: number; source: 'slide' | 'none' } | {
  id: number; source: 'hertzbeat';
  task: 'up' | 'down' | 'paused' | 'unknown';
  sample: 'fresh' | 'stale' | 'empty' | 'unknown';
  sampleAt: number | null;
  alert: 'firing' | 'clear' | 'unknown';
};
export const monitoringBatchSize = 20;
export const monitoringFilterOptions = {
  all: '全部监控状态', normal: '监控正常 / 样本新鲜', warning: '警告 / 活动告警', critical: '严重告警',
  task_only: '任务正常', paused: '已暂停', down: '任务异常', empty: '暂无样本',
  stale: '样本已过期', unbound: '未绑定 / 未关联监控', unknown: '监控状态未知',
} as const;
export type MonitoringFilter = keyof typeof monitoringFilterOptions;
export function monitoringOptions(slideMonitoring: boolean): [string, string][] {
  if (slideMonitoring) return Object.entries(monitoringFilterOptions);
  return [['all', monitoringFilterOptions.all], ...Object.entries(nativeMonitoringStates).map(([key, value]): [string, string] =>
    [key, value.label])];
}
export function monitoringFilter(value: string | undefined, slideMonitoring = true): MonitoringFilter {
  const saved = value === 'healthy' ? 'normal' : value ?? '';
  const key = slideMonitoring ? saved : normalizeMonitoringStateFilter(saved);
  const options = slideMonitoring ? monitoringFilterOptions : nativeMonitoringStates;
  return Object.hasOwn(options, key) ? key as MonitoringFilter : 'all';
}

function isMonitoringSummary(value: unknown): value is MonitoringSummary {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (!Number.isSafeInteger(row.id) || Number(row.id) <= 0) return false;
  if (row.source === 'slide' || row.source === 'none') return true;
  return row.source === 'hertzbeat'
    && typeof row.task === 'string' && row.task !== 'unbound' && Object.hasOwn(monitoringTaskText, row.task)
    && typeof row.sample === 'string' && Object.hasOwn(monitoringSampleText, row.sample)
    && typeof row.alert === 'string' && Object.hasOwn(monitoringAlertText, row.alert)
    && (row.sampleAt === null || Number.isSafeInteger(row.sampleAt) && Number(row.sampleAt) > 0
      && Number.isFinite(new Date(Number(row.sampleAt)).getTime()));
}

export async function readMonitoringSummaries(resourceType: ResourceType, ids: number[], refreshAccess = true) {
  const kind = resourceType === 'network_device' ? 'network-device' : resourceType;
  const response = await authFetch(`/api/resources/${kind}/hertzbeat/monitoring-summary`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, refreshAccess,
    body: JSON.stringify({ ids }), signal: AbortSignal.timeout(28_000),
  });
  if (!response.ok) throw new Error('监控状态读取失败');
  const body = await response.json();
  if (!Array.isArray(body?.items)) throw new Error('监控状态响应无效');
  const requested = new Set(ids);
  return new Map<number, MonitoringSummary>(body.items.filter(isMonitoringSummary)
    .filter((row: MonitoringSummary) => requested.has(row.id)).map((row: MonitoringSummary) => [row.id, row]));
}

type Presentation = {
  label: string; variant: HealthBadgeInfo['variant']; reason: string; sampleAt: string | null;
  group: Exclude<MonitoringFilter, 'all'> | 'loading'; sampleState: 'fresh' | 'stale' | 'empty' | 'unknown';
};

export function monitoringPresentation(row: MonitoringSummary | null | undefined, slide?: OverviewItem | null): Presentation {
  const unknown = { ...nativeMonitoringStates.unknown, reason: '当前无法确认监控状态',
    sampleAt: null, group: 'unknown', sampleState: 'unknown' } as const;
  if (row === undefined) return { ...unknown, label: '正在读取', reason: '正在读取监控状态', group: 'loading' };
  if (!row) return unknown;
  if (row.source === 'none') return { ...unknown, ...nativeMonitoringStates.unbound, reason: monitoringTaskText.unbound,
    group: 'unbound', sampleState: 'empty' };

  if (row.source === 'hertzbeat') {
    const { task, sample, alert } = row;
    const state = nativeMonitoringState(task, sample, alert === 'firing');
    return { ...nativeMonitoringStates[state], group: state,
      sampleAt: row.sampleAt === null ? null : new Date(row.sampleAt).toISOString(),
      sampleState: sample, reason: monitoringReason(task, sample, alert) };
  }

  if (slide === undefined) return { ...unknown, label: '正在读取', reason: '正在读取监控状态', group: 'loading' };
  const legacyUnknown = { ...unknown, label: '监控状态未知' };
  if (!slide) return { ...legacyUnknown, reason: '当前无法读取监控数据' };
  const now = Date.now();
  const observations = Array.isArray(slide.observations) ? slide.observations : [];
  const latest = observations.filter(metric => metric && metric.value !== null && Number.isFinite(metric.value)
    && ['good', 'degraded'].includes(metric.quality)).map(metric => Date.parse(metric.observedAt ?? ''))
    .filter(time => Number.isFinite(time) && time <= now).reduce((time, sample) => Math.max(time, sample), 0);
  const reportedTime = Date.parse(slide.observedAt ?? '');
  const sampleAt = latest ? new Date(latest).toISOString() : reportedTime > 0 && reportedTime <= now ? slide.observedAt : null;
  const evidence = healthBadgeInfo(slide, now);
  const age = freshness(slide, now);
  const sampleState = age === 'missing' ? 'empty' : age === 'failed' ? 'unknown' : age;
  const observed = { ...legacyUnknown, sampleAt, sampleState, reason: evidence.reason } as const;
  if (evidence.state !== 'unknown') return { ...observed, variant: evidence.variant, label: evidence.label, group: evidence.state };
  if (slide.attributes?.bindingState === 'unbound' || slide.attributes?.templateBound === false) return { ...observed, label: '未绑定', group: 'unbound' };
  if (slide.attributes?.bindingState === 'stopped' || slide.attributes?.collectionEnabled === false
    || ['inactive', 'paused', 'disabled'].includes(slide.status)) return { ...observed, label: '采集已暂停', group: 'paused' };
  if (age === 'stale') return { ...observed, label: monitoringSampleText.stale, group: 'stale', variant: 'warn' };
  if (age === 'missing' && !slide.gaps.includes('BINDING_STATE_UNAVAILABLE') && !slide.gaps.includes('OBSERVATIONS_FUTURE')) {
    return { ...observed, label: monitoringSampleText.empty, group: 'empty' };
  }
  return observed;
}
