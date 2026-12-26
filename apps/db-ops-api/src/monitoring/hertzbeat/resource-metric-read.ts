/** HertzBeat-backed resource metric read adapter for live server, network device, and report callers. */
import type { ActorContext } from '../../auth/actor-context.js';
import type { Ref } from '../../resources/policy-primitives.js';
import { readInvestigationMetrics } from './investigation-monitoring.js';

export interface ResourceMetricRow {
  metric_id: string; semantic_version: string; dimensions: Record<string, string>;
  value: { encoding: 'float64'; value: number } | null; unit: string; recorded_at: string | null;
  quality: { status: 'good' | 'partial' | 'unknown'; reason?: string }; freshness: 'fresh' | 'stale' | 'unknown';
}
export interface ResourceMetricReadResponse {
  source_contract: 'hertzbeat'; metrics: ResourceMetricRow[]; recorded_at: string | null;
  status: 'available' | 'partial' | 'empty' | 'unavailable'; semantic_metrics?: unknown;
}

export async function resourceMetricRead(
  actor: ActorContext, resource: Ref, options: { from?: string; to?: string; bucket_ms?: number; metric_ids?: string[] } = {},
): Promise<ResourceMetricReadResponse> {
  const fromMs = options.from ? Date.parse(options.from) : undefined, toMs = options.to ? Date.parse(options.to) : undefined;
  const window = fromMs !== undefined && toMs !== undefined && Number.isFinite(fromMs) && Number.isFinite(toMs) && fromMs < toMs ? { from: fromMs, to: toMs } : undefined;
  let response: Awaited<ReturnType<typeof readInvestigationMetrics>>;
  try {
    response = await readInvestigationMetrics(actor, resource, { ...(options.metric_ids?.length ? { ids: options.metric_ids } : {}), ...(window ? { window } : {}) });
  } catch (err) {
    if (err instanceof Error && err.message === 'RESOURCE_FORBIDDEN') throw err;
    return { source_contract: 'hertzbeat', metrics: [], recorded_at: null, status: 'unavailable' };
  }

  const metrics: ResourceMetricRow[] = [], now = Date.now();
  let latestMs: number | null = null;
  const track = (ms: number | null) => {
    if (ms === null || !Number.isFinite(ms)) return null;
    if (latestMs === null || ms > latestMs) latestMs = ms;
    return new Date(ms).toISOString();
  };
  const pushRow = (metricId: string, unit: string, status: unknown, dimension: unknown, val: unknown, recordedAt: string | null, isStale: boolean) => {
    const valid = typeof val === 'number' && Number.isFinite(val);
    metrics.push({
      metric_id: metricId, semantic_version: '1.0.0', dimensions: dimension ? { dimension: String(dimension) } : {},
      value: valid ? { encoding: 'float64', value: val } : null, unit, recorded_at: recordedAt,
      quality: { status: valid ? (status === 'available' ? 'good' : 'partial') : 'unknown' },
      freshness: !valid ? 'unknown' : isStale ? 'stale' : 'fresh',
    });
  };

  for (const metric of response.metrics as Array<Record<string, any>>) {
    const unit = typeof metric.unit === 'string' ? metric.unit : '', metricId = String(metric.id ?? '');
    if (Array.isArray(metric.series)) {
      for (const s of metric.series) {
        for (const pt of Array.isArray(s.points) ? s.points : []) {
          pushRow(metricId, unit, metric.status, s.dimension, pt.value, track(Number(pt.time)), false);
        }
      }
    } else if (Array.isArray(metric.rows)) {
      const observedMs = typeof metric.time === 'number' ? metric.time : null;
      const recordedAt = track(observedMs);
      const isStale = observedMs !== null && typeof metric.staleAfterMs === 'number' && (now - observedMs) > metric.staleAfterMs;
      for (const row of metric.rows) pushRow(metricId, unit, metric.status, row.dimension, row.value, recordedAt, isStale);
    }
  }

  const status: ResourceMetricReadResponse['status'] = response.status === 'available' || response.status === 'empty' || response.status === 'partial' ? response.status : 'unavailable';
  return { source_contract: 'hertzbeat', metrics, recorded_at: latestMs !== null ? new Date(latestMs).toISOString() : null, status, semantic_metrics: response };
}
