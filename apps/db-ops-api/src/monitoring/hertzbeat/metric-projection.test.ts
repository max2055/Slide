import { describe, expect, it } from 'vitest';
import { projectMetricSeries } from './metric-projection.js';
import { investigationToolContextResult } from '../../investigations/executor.js';

const start = 1_760_000_000_000, stepMs = 30_000;

describe('Wave 3 (4A): question-driven metric projection (§7.3 1% -> 100% local 100x experiment)', () => {
  it('achieves 6,000/6,000 (100%) peak visibility on 50 databases x 120 points under a 60-point budget', () => {
    const dbCount = 50, ptsPerDb = 120, win = { from: start, to: start + ptsPerDb * stepMs };
    const baseSeries = Array.from({ length: dbCount }, (_, d) => ({ dimension: `db_${d}`, points: Array.from({ length: ptsPerDb }, (_, p) => ({ time: start + p * stepMs, value: 10 })) }));
    let firstStageHits = 0, finalPreviewHits = 0, finalPreviewOmitted = 0, maxPreviewBytes = 0;

    for (let targetDb = 0; targetDb < dbCount; targetDb++) {
      for (let spikePos = 0; spikePos < ptsPerDb; spikePos++) {
        const spikeTime = start + spikePos * stepMs;
        const series = baseSeries.map((e, idx) => idx !== targetDb ? e : { ...e, points: e.points.map((pt, i) => i === spikePos ? { time: pt.time, value: 99 } : pt) });
        const projected = projectMetricSeries(series, { maxTotalPoints: 60, focus: 'balanced', window: win });
        expect(projected.totalOutputPoints).toBeLessThanOrEqual(60);
        const tp = projected.series.find(s => s.dimension === `db_${targetDb}`);
        if (tp?.points.some(p => p.time === spikeTime && p.value === 99) && tp.projectionSummary.peak?.time === spikeTime && tp.projectionSummary.peak?.value === 99) firstStageHits++;

        const previewRaw = String(investigationToolContextResult({
          success: true, status: 'warning',
          data: { source: 'hertzbeat', resource: { type: 'instance', id: 1 }, status: 'partial', truncated: projected.truncated, metrics: [{ id: 'postgresql.connections.by-database', unit: 'count', coverage: 'observed', status: 'available', series: projected.series }], window: win },
        }, 'call', 'ops', 'query_metrics'));
        maxPreviewBytes = Math.max(maxPreviewBytes, Buffer.byteLength(previewRaw));
        const preview = JSON.parse(previewRaw);
        if (preview.data?.evidenceOmitted) finalPreviewOmitted++;
        const ps = preview.data?.metrics?.[0]?.series as Array<any> | undefined;
        if (ps?.some(s => s.dimension === `db_${targetDb}` && (s.points?.some((p: any) => p.time === spikeTime && p.value === 99) || (s.projectionSummary?.peak?.time === spikeTime && s.projectionSummary.peak.value === 99)))) finalPreviewHits++;
      }
    }
    expect([firstStageHits, finalPreviewHits, finalPreviewOmitted, maxPreviewBytes <= 16384]).toEqual([6000, 6000, 0, true]);
  }, 30_000);

  it('handles interference spikes, peak/trough/onset focuses, unsorted/null/gapped/stale points, and omittedSeriesCount', () => {
    const series = [
      { dimension: 'db_interference', points: Array.from({ length: 120 }, (_, i) => ({ time: start + i * stepMs, value: i === 20 ? 999 : 10 })) },
      { dimension: 'db_target', points: Array.from({ length: 120 }, (_, i) => ({ time: start + i * stepMs, value: i === 5 || i === 40 ? 99 : i === 70 ? 1 : 10 })) },
    ];
    const tp = projectMetricSeries(series, { maxTotalPoints: 4, focus: 'peak' }).series.find(s => s.dimension === 'db_target')!;
    expect([tp.projectionSummary.peak, tp.points.some(p => p.time === start + 5 * stepMs && p.value === 99)]).toEqual([{ time: start + 5 * stepMs, value: 99 }, true]);

    const tt = projectMetricSeries(series, { maxTotalPoints: 4, focus: 'trough' }).series.find(s => s.dimension === 'db_target')!;
    expect([tt.projectionSummary.trough, tt.points.some(p => p.time === start + 70 * stepMs && p.value === 1)]).toEqual([{ time: start + 70 * stepMs, value: 1 }, true]);

    const on = projectMetricSeries([series[1]], { maxTotalPoints: 4, focus: 'onset', threshold: 50 }).series[0];
    expect([on.projectionSummary.firstCrossing, on.points.some(p => p.time === start + 4 * stepMs)]).toEqual([{ time: start + 5 * stepMs, value: 99 }, true]);

    const summary = projectMetricSeries([{
      dimension: 'db_gapped',
      points: [{ time: start + 600_000, value: 25 }, { time: start + 120_000, value: null }, { time: start + 90_000, value: 80 }, { time: start + 60_000, value: 10 }],
    }], { maxTotalPoints: 10, focus: 'balanced', window: { from: start, to: start + 900_000 }, nowMs: start + 1_200_000, staleAfterMs: 300_000 }).series[0].projectionSummary;
    expect(summary).toMatchObject({ nullPoints: 1, validPoints: 3, peak: { time: start + 90_000, value: 80 }, maxGapMs: 510_000, leadingGapMs: 60_000, trailingGapMs: 300_000, stale: true });

    const many = Array.from({ length: 80 }, (_, idx) => ({ dimension: `db_${idx}`, points: [{ time: start, value: idx }] }));
    const proj = projectMetricSeries(many, { maxTotalPoints: 60, focus: 'peak' });
    expect([proj.series.length, proj.omittedSeriesCount, proj.truncated]).toEqual([60, 20, true]);
  });
});
