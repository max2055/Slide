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

    const totalDays = input.mode === 'daily' ? 14 : 28;
    const chunks: Array<{ from: number; to: number }> = [];
    for (let dayOffset = 0; dayOffset < totalDays; dayOffset++) {
      const chunkFrom = from + dayOffset * DAY;
      const chunkTo = chunkFrom + DAY;
      chunks.push({ from: chunkFrom, to: chunkTo });
    }
    if (now > until) {
      chunks.push({ from: until, to: Math.min(now, until + DAY) });
    }

    const dimensionTarget = Object.values(input.dimensions)[0];
    let supportedChunks = 0;
    let unavailableChunks = 0;
    let metricUnit = '';
    let staleAfterMs = 300_000;
    let observedDimensionKey: string | undefined;
    const allPoints: Array<{ time: number; value: number; chunkObserved: boolean; chunkTruncated: boolean }> = [];

    // Use a queue so any high-frequency chunk that still truncates under the
    // 8,640-point raw budget can be subdivided (down to 1-hour windows) to
    // recover exact raw samples before hourly aggregation.
    const queue: Array<{ from: number; to: number }> = [...chunks];
    while (queue.length > 0) {
      const chunk = queue.shift()!;
      let response: Awaited<ReturnType<typeof readInvestigationMetrics>>;
      try {
        response = await this.reader(actor, input.resource, {
          ids: [input.metric],
          window: { from: chunk.from, to: chunk.to },
          limit: 8640,
          preserveRaw: true,
        });
      } catch {
        unavailableChunks += 1;
        continue;
      }

      if (response.truncated && chunk.to - chunk.from > HOUR) {
        const spanHours = Math.max(2, Math.round((chunk.to - chunk.from) / HOUR));
        const halfMs = Math.floor(spanHours / 2) * HOUR;
        if (halfMs >= HOUR && chunk.from + halfMs < chunk.to) {
          queue.unshift(
            { from: chunk.from, to: chunk.from + halfMs },
            { from: chunk.from + halfMs, to: chunk.to },
          );
          continue;
        }
      }

      const metric = (response.metrics as Array<Record<string, any>>).find(m => m.id === input.metric);
      if (!metric || metric.status === 'unsupported' || metric.status === 'unknown') {
        continue;
      }
      supportedChunks += 1;
      if (typeof metric.unit === 'string' && !metricUnit) metricUnit = metric.unit;
      if (typeof metric.staleAfterMs === 'number' && Number.isFinite(metric.staleAfterMs)) {
        staleAfterMs = metric.staleAfterMs;
      }

      const seriesList = Array.isArray(metric.series) ? metric.series : [];
      if (!dimensionTarget && seriesList.length > 1) {
        return stop('series_identity_changed');
      }
      const chosenSeries = dimensionTarget
        ? seriesList.find((s: any) => s.dimension === dimensionTarget)
        : seriesList[0];
      if (!chosenSeries) continue;

      const currentDim = typeof chosenSeries.dimension === 'string' ? chosenSeries.dimension : '';
      if (observedDimensionKey === undefined) observedDimensionKey = currentDim;
      else if (observedDimensionKey !== currentDim) return stop('series_identity_changed');

      const chunkTruncated = Boolean(response.truncated || metric.truncated);
      const chunkObserved = metric.coverage === 'observed' && metric.status === 'available' && !chunkTruncated;
      const pts: Array<{ time: number; value: number | null }> = Array.isArray(chosenSeries.points)
        ? chosenSeries.points
        : [];
      for (const p of pts) {
        if (p && Number.isFinite(p.time) && typeof p.value === 'number' && Number.isFinite(p.value)) {
          allPoints.push({ time: p.time, value: p.value, chunkObserved, chunkTruncated });
        }
      }
    }

    if (supportedChunks === 0) {
      return stop(unavailableChunks > 0 ? 'hertzbeat_source_unavailable' : 'not_covered');
    }
    if (!allPoints.length) return stop('formal_samples_missing');

    const ordered = [...allPoints].sort((a, b) => a.time - b.time);
    const latest = ordered[ordered.length - 1];
    if (latest.time > now) return stop('future_timestamp');
    const validUntilMs = Math.min(latest.time + staleAfterMs, until + HOUR);

    const identity: BaselineSeriesIdentity = {
      resource: input.resource,
      metric: `${input.metric}@1.0.0`,
      unit: metricUnit,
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

    // Aggregate observed samples into UTC hourly buckets without inventing missing hours.
    // Honest per-hour accuracy & coverage: truncated/decimated chunks MUST be marked
    // 'estimated' (never 'exact' / qualified); 'partial' chunks compute coverage from
    // observed 5-minute slots without faking 0.9 on sparse outages.
    const byHour = new Map<number, { values: number[]; allObserved: boolean; anyTruncated: boolean; slots: Set<number> }>();
    for (const pt of ordered) {
      if (pt.time < from || pt.time >= until) continue;
      const hourStart = Math.floor(pt.time / HOUR) * HOUR;
      const entry = byHour.get(hourStart) ?? { values: [], allObserved: true, anyTruncated: false, slots: new Set<number>() };
      entry.values.push(pt.value);
      if (!pt.chunkObserved) entry.allObserved = false;
      if (pt.chunkTruncated) entry.anyTruncated = true;
      entry.slots.add(Math.min(11, Math.floor((pt.time - hourStart) / (5 * 60_000))));
      byHour.set(hourStart, entry);
    }

    const buckets: SemanticBucket[] = [...byHour.entries()]
      .sort(([a], [b]) => a - b)
      .map(([hourStart, entry]) => {
        const hourCoverage = entry.allObserved && !entry.anyTruncated
          ? 1
          : Math.min(0.9, Math.round((entry.slots.size / 12) * 1000) / 1000);
        return {
          window: { from: iso(hourStart), to: iso(hourStart + HOUR) },
          value: { encoding: 'float64', value: entry.values.reduce((a, b) => a + b, 0) / entry.values.length },
          accuracy: entry.anyTruncated ? 'estimated' : 'exact',
          quality: entry.anyTruncated
            ? { status: 'partial', reason: 'truncated' }
            : entry.allObserved
              ? { status: 'good' }
              : { status: 'partial', reason: 'gap' },
          coverage: hourCoverage,
          sample_count: entry.values.length,
        };
      });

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
