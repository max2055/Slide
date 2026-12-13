/**
 * HertzBeat-backed baseline source adapter (§9.1 5A).
 * Replaces retired native `MysqlFormalMetricStore` + `MetricConsumerService`
 * with bounded HertzBeat history queries while keeping identical hourly
 * SemanticBucket quality/gap contracts for `calculateBaseline`.
 */
import { tb, type TbInfer } from '../../validation/typebox-schema.js';
import type { Pool } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { readInvestigationMetrics } from '../../monitoring/hertzbeat/investigation-monitoring.js';
import { operationsContentHash, resourceRefSchema, type BaselineSeriesIdentity } from '../contracts.js';

export const HOUR = 3_600_000, DAY = 24 * HOUR;
export const baselineInputSchema = tb.strictObject({
  resource: resourceRefSchema,
  metric: tb.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/),
  dimensions: tb.record(tb.string().max(128), tb.string().max(256)).refine(v => Object.keys(v).length <= 16),
  mode: tb.enum(['daily', 'weekly']),
  staticThreshold: tb.strictObject({ operator: tb.enum(['>', '<']), value: tb.number().finite() }).optional(),
});
export type BaselineInput = TbInfer<typeof baselineInputSchema>;

export interface SemanticBucket {
  window: { from: string; to: string };
  value: { encoding: 'float64'; value: number } | null;
  accuracy: 'exact' | 'estimated';
  quality: { status: 'good' | 'partial' | 'unknown'; reason?: string };
  coverage: number;
  sample_count: number;
}

export interface BaselineSourceWindow {
  identity: BaselineSeriesIdentity | null;
  from: string; until: string; evaluatedAt: string; validUntil: string;
  intervalMs: number; maxGapMs: number; buckets: SemanticBucket[];
  reason: string | null; latest: { value: number | null; observedAt: string | null };
  fence: string;
}

export interface BaselineSource {
  load(actor: ActorContext, input: BaselineInput, fence: string, targetVersion: string): Promise<BaselineSourceWindow>;
}

export const scalarNumber = (value: { encoding?: string; value?: unknown } | null | undefined): number | null => {
  if (!value || !('value' in value)) return null;
  const n = Number(value.value);
  return Number.isFinite(n) && (value.encoding === 'float64' || Number.isSafeInteger(n)) ? n : null;
};

export class HertzBeatBaselineSource implements BaselineSource {
  constructor(
    private readonly reader = readInvestigationMetrics,
    private readonly clock = () => new Date(),
  ) {}

  async load(actor: ActorContext, input: BaselineInput, fence: string, targetVersion: string): Promise<BaselineSourceWindow> {
    const now = +this.clock();
    const until = Math.floor(now / HOUR) * HOUR;
    const from = until - (input.mode === 'daily' ? 14 : 28) * DAY;
    const iso = (n: number) => new Date(n).toISOString();
    const base: BaselineSourceWindow = {
      identity: null,
      from: iso(from),
      until: iso(until),
      evaluatedAt: iso(now),
      validUntil: iso(now),
      intervalMs: 60_000,
      maxGapMs: HOUR,
      buckets: [],
      reason: null,
      latest: { value: null, observedAt: null },
      fence,
    };
    const stop = (reason: string): BaselineSourceWindow => ({ ...base, reason });

    let response: Awaited<ReturnType<typeof readInvestigationMetrics>>;
    try {
      response = await this.reader(actor, input.resource, {
        ids: [input.metric],
        window: { from, to: now },
        limit: 100,
      });
    } catch {
      return stop('hertzbeat_source_unavailable');
    }

    const metric = (response.metrics as Array<Record<string, any>>).find(m => m.id === input.metric);
    if (!metric || metric.status === 'unsupported' || metric.status === 'unknown') {
      return stop('not_covered');
    }

    const dimensionTarget = Object.values(input.dimensions)[0];
    const seriesList = Array.isArray(metric.series) ? metric.series : [];
    const chosenSeries = dimensionTarget
      ? seriesList.find((s: any) => s.dimension === dimensionTarget)
      : seriesList[0];
    const points: Array<{ time: number; value: number | null }> = Array.isArray(chosenSeries?.points)
      ? chosenSeries.points.filter((p: any) => p && Number.isFinite(p.time) && typeof p.value === 'number' && Number.isFinite(p.value))
      : [];

    if (!points.length) return stop('formal_samples_missing');

    const ordered = [...points].sort((a, b) => a.time - b.time);
    const latest = ordered[ordered.length - 1];
    if (latest.time > now) return stop('future_timestamp');
    const staleAfterMs = typeof metric.staleAfterMs === 'number' && Number.isFinite(metric.staleAfterMs) ? metric.staleAfterMs : 300_000;
    const validUntilMs = Math.min(latest.time + staleAfterMs, until + HOUR);

    const identity: BaselineSeriesIdentity = {
      resource: input.resource,
      metric: `${input.metric}@1.0.0`,
      unit: typeof metric.unit === 'string' ? metric.unit : '',
      dimensions: { ...input.dimensions },
      source: {
        id: 'hertzbeat',
        bindingId: `${input.resource.type}:${input.resource.id}`,
        version: operationsContentHash(['hertzbeat', input.metric, targetVersion]),
      },
      configurationVersion: 'hertzbeat-v1',
      transformVersion: 'hertzbeat-hourly/v1',
      counterEpoch: null,
    };

    if (validUntilMs <= now) {
      return { ...base, identity, latest: { value: latest.value, observedAt: iso(latest.time) }, reason: 'stale_observation' };
    }

    // Aggregate observed samples into UTC hourly buckets without inventing missing hours
    const byHour = new Map<number, number[]>();
    for (const pt of ordered) {
      if (pt.time < from || pt.time >= until || pt.value === null) continue;
      const hourStart = Math.floor(pt.time / HOUR) * HOUR;
      const list = byHour.get(hourStart) ?? [];
      list.push(pt.value);
      byHour.set(hourStart, list);
    }

    const buckets: SemanticBucket[] = [...byHour.entries()]
      .sort(([a], [b]) => a - b)
      .map(([hourStart, values]) => ({
        window: { from: iso(hourStart), to: iso(hourStart + HOUR) },
        value: { encoding: 'float64', value: values.reduce((a, b) => a + b, 0) / values.length },
        accuracy: 'exact',
        quality: { status: metric.coverage === 'observed' ? 'good' : 'partial', ...(metric.coverage === 'observed' ? {} : { reason: 'gap' }) },
        coverage: metric.coverage === 'observed' ? 1 : 0.9,
        sample_count: values.length,
      }));

    return {
      ...base,
      identity,
      validUntil: iso(validUntilMs),
      buckets,
      latest: { value: latest.value, observedAt: iso(latest.time) },
    };
  }
}

export const formalBaselineSource = (_pool: Pool): BaselineSource => new HertzBeatBaselineSource();
