/**
 * HertzBeat-backed resource metric read adapter.
 * Replaces retired V2 `metrics/consumers/resource-api.ts` for live server,
 * network device, and report callers without fabricating healthy defaults.
 */
import type { ActorContext } from '../../auth/actor-context.js';
import type { Ref } from '../../resources/policy-primitives.js';
import { readInvestigationMetrics } from './investigation-monitoring.js';

export interface ResourceMetricRow {
  metric_id: string;
  semantic_version: string;
  dimensions: Record<string, string>;
  value: { encoding: 'float64'; value: number } | null;
  unit: string;
  recorded_at: string | null;
  quality: { status: 'good' | 'partial' | 'unknown'; reason?: string };
  freshness: 'fresh' | 'stale' | 'unknown';
}

export interface ResourceMetricReadResponse {
  source_contract: 'hertzbeat';
  metrics: ResourceMetricRow[];
  recorded_at: string | null;
  status: 'available' | 'partial' | 'empty' | 'unavailable';
  semantic_metrics?: unknown;
}

export async function resourceMetricRead(
  actor: ActorContext,
  resource: Ref,
  options: { from?: string; to?: string; bucket_ms?: number; metric_ids?: string[] } = {},
): Promise<ResourceMetricReadResponse> {
  const fromMs = options.from ? Date.parse(options.from) : undefined;
  const toMs = options.to ? Date.parse(options.to) : undefined;
  const window = fromMs !== undefined && toMs !== undefined && Number.isFinite(fromMs) && Number.isFinite(toMs) && fromMs < toMs
    ? { from: fromMs, to: toMs }
    : undefined;

  let response: Awaited<ReturnType<typeof readInvestigationMetrics>>;
  try {
    response = await readInvestigationMetrics(actor, resource, {
      ...(options.metric_ids?.length ? { ids: options.metric_ids } : {}),
      ...(window ? { window } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'RESOURCE_FORBIDDEN') throw error;
    return { source_contract: 'hertzbeat', metrics: [], recorded_at: null, status: 'unavailable' };
  }

  const metrics: ResourceMetricRow[] = [];
  let latestMs: number | null = null;
  const now = Date.now();

  for (const metric of response.metrics as Array<Record<string, any>>) {
    const unit = typeof metric.unit === 'string' ? metric.unit : '';
    const metricId = String(metric.id ?? '');
    if (Array.isArray(metric.series)) {
      for (const series of metric.series) {
        const dims: Record<string, string> = series.dimension ? { dimension: String(series.dimension) } : {};
        for (const pt of Array.isArray(series.points) ? series.points : []) {
          const observedMs = Number(pt.time);
          const recordedAt = Number.isFinite(observedMs) ? new Date(observedMs).toISOString() : null;
          if (Number.isFinite(observedMs) && (latestMs === null || observedMs > latestMs)) latestMs = observedMs;
          const valid = typeof pt.value === 'number' && Number.isFinite(pt.value);
          metrics.push({
            metric_id: metricId,
            semantic_version: '1.0.0',
            dimensions: dims,
            value: valid ? { encoding: 'float64', value: pt.value } : null,
            unit,
            recorded_at: recordedAt,
            quality: { status: valid ? (metric.status === 'available' ? 'good' : 'partial') : 'unknown' },
            freshness: valid ? 'fresh' : 'unknown',
          });
        }
      }
    } else if (Array.isArray(metric.rows)) {
      const observedMs = typeof metric.time === 'number' ? metric.time : null;
      const staleAfterMs = typeof metric.staleAfterMs === 'number' ? metric.staleAfterMs : null;
      const recordedAt = observedMs !== null && Number.isFinite(observedMs) ? new Date(observedMs).toISOString() : null;
      if (observedMs !== null && Number.isFinite(observedMs) && (latestMs === null || observedMs > latestMs)) latestMs = observedMs;
      const isStale = observedMs !== null && staleAfterMs !== null && (now - observedMs) > staleAfterMs;
      for (const row of metric.rows) {
        const dims: Record<string, string> = row.dimension ? { dimension: String(row.dimension) } : {};
        const valid = typeof row.value === 'number' && Number.isFinite(row.value);
        metrics.push({
          metric_id: metricId,
          semantic_version: '1.0.0',
          dimensions: dims,
          value: valid ? { encoding: 'float64', value: row.value } : null,
          unit,
          recorded_at: recordedAt,
          quality: { status: valid ? (metric.status === 'available' ? 'good' : 'partial') : 'unknown' },
          freshness: !valid ? 'unknown' : isStale ? 'stale' : 'fresh',
        });
      }
    }
  }

  const normalizedStatus: ResourceMetricReadResponse['status'] =
    response.status === 'available' || response.status === 'empty' || response.status === 'partial'
      ? response.status
      : 'unavailable';

  return {
    source_contract: 'hertzbeat',
    metrics,
    recorded_at: latestMs !== null ? new Date(latestMs).toISOString() : null,
    status: normalizedStatus,
    semantic_metrics: response,
  };
}
