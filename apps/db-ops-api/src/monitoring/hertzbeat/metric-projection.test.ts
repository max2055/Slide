import { describe, expect, it } from 'vitest';
import { projectMetricSeries } from './metric-projection.js';
import { investigationToolContextResult } from '../../investigations/executor.js';

describe('Wave 3 (4A): question-driven metric projection (§7.3 1% -> 100% local 100x experiment)', () => {
  it('achieves 6,000/6,000 (100%) peak visibility on 50 databases x 120 points under a 60-point budget', () => {
    const start = 1_760_000_000_000;
    const stepMs = 30_000;
    const dbCount = 50;
    const ptsPerDb = 120;
    const baseSeries = Array.from({ length: dbCount }, (_, dbIdx) => ({
      dimension: `db_${dbIdx}`,
      points: Array.from({ length: ptsPerDb }, (_, ptIdx) => ({
        time: start + ptIdx * stepMs,
        value: 10,
      })),
    }));

    let firstStageHits = 0;
    let finalPreviewHits = 0;
    let finalPreviewOmitted = 0;
    let maxPreviewBytes = 0;

    // Test every single (db, position) combination = 6,000 trials through BOTH
    // projectMetricSeries AND formal investigationToolContextResult (16,384B ceiling).
    for (let targetDb = 0; targetDb < dbCount; targetDb++) {
      for (let spikePos = 0; spikePos < ptsPerDb; spikePos++) {
        const spikeTime = start + spikePos * stepMs;
        const series = baseSeries.map((entry, idx) => idx !== targetDb
          ? entry
          : {
              ...entry,
              points: entry.points.map((pt, i) => (i === spikePos ? { time: pt.time, value: 99 } : pt)),
            });

        const projected = projectMetricSeries(series, {
          maxTotalPoints: 60,
          focus: 'balanced',
          window: { from: start, to: start + ptsPerDb * stepMs },
        });
        expect(projected.totalOutputPoints).toBeLessThanOrEqual(60);
        const targetProjected = projected.series.find(s => s.dimension === `db_${targetDb}`);
        if (
          targetProjected?.points.some(p => p.time === spikeTime && p.value === 99)
          && targetProjected.projectionSummary.peak?.time === spikeTime
          && targetProjected.projectionSummary.peak?.value === 99
        ) {
          firstStageHits += 1;
        }

        const toolResult = {
          success: true,
          status: 'warning',
          data: {
            source: 'hertzbeat',
            resource: { type: 'instance', id: 1 },
            status: 'partial',
            truncated: projected.truncated,
            metrics: [{ id: 'postgresql.connections.by-database', unit: 'count', coverage: 'observed', status: 'available', series: projected.series }],
            window: { from: start, to: start + ptsPerDb * stepMs },
          },
        };
        const previewRaw = String(investigationToolContextResult(toolResult, 'call', 'ops', 'query_metrics'));
        maxPreviewBytes = Math.max(maxPreviewBytes, Buffer.byteLength(previewRaw));
        const preview = JSON.parse(previewRaw);
        if (preview.data?.evidenceOmitted) finalPreviewOmitted += 1;
        const previewSeries = preview.data?.metrics?.[0]?.series as Array<any> | undefined;
        if (previewSeries?.some(s => s.dimension === `db_${targetDb}`
          && (s.points?.some((p: any) => p.time === spikeTime && p.value === 99)
            || (s.projectionSummary?.peak?.time === spikeTime && s.projectionSummary.peak.value === 99)))) {
          finalPreviewHits += 1;
        }
      }
    }

    // Plan §7.3 baseline: single global 60-point tail slice hits 60/6000 (1.0%).
    expect(firstStageHits).toBe(6000);
    expect(finalPreviewHits).toBe(6000);
    expect(finalPreviewOmitted).toBe(0);
    expect(maxPreviewBytes).toBeLessThanOrEqual(16384);
  }, 30_000);

  it('remains immune to a larger cross-DB interference spike and handles double peaks, troughs, ties, unsorted, nulls, gaps, and staleness', () => {
    const start = 1_760_000_000_000;
    const stepMs = 30_000;

    // Cross-DB larger interference peak (db_interference has 999, db_target has 99 at t=5)
    const series = [
      {
        dimension: 'db_interference',
        points: Array.from({ length: 120 }, (_, i) => ({ time: start + i * stepMs, value: i === 20 ? 999 : 10 })),
      },
      {
        dimension: 'db_target',
        points: Array.from({ length: 120 }, (_, i) => ({ time: start + i * stepMs, value: i === 5 ? 99 : i === 40 ? 99 : i === 70 ? 1 : 10 })),
      },
    ];

    // Peak + tie-breaking (earliest timestamp i=5 wins over i=40) + interference immunity
    const peakResult = projectMetricSeries(series, { maxTotalPoints: 4, focus: 'peak' });
    const targetPeak = peakResult.series.find(s => s.dimension === 'db_target')!;
    expect(targetPeak.projectionSummary.peak).toEqual({ time: start + 5 * stepMs, value: 99 });
    expect(targetPeak.points.some(p => p.time === start + 5 * stepMs && p.value === 99)).toBe(true);

    // Trough focus preserves minimum value (1 at i=70)
    const troughResult = projectMetricSeries(series, { maxTotalPoints: 4, focus: 'trough' });
    const targetTrough = troughResult.series.find(s => s.dimension === 'db_target')!;
    expect(targetTrough.projectionSummary.trough).toEqual({ time: start + 70 * stepMs, value: 1 });
    expect(targetTrough.points.some(p => p.time === start + 70 * stepMs && p.value === 1)).toBe(true);

    // Onset focus preserves first threshold crossing + preceding point
    const onsetResult = projectMetricSeries([series[1]], { maxTotalPoints: 4, focus: 'onset', threshold: 50 });
    expect(onsetResult.series[0].projectionSummary.firstCrossing).toEqual({ time: start + 5 * stepMs, value: 99 });
    expect(onsetResult.series[0].points.some(p => p.time === start + 4 * stepMs)).toBe(true);

    // Out-of-order timestamps, nulls, leading/interior/trailing gaps, and staleness
    const messy = [{
      dimension: 'db_gapped',
      points: [
        { time: start + 600_000, value: 25 },
        { time: start + 120_000, value: null },
        { time: start + 90_000, value: 80 },
        { time: start + 60_000, value: 10 },
      ],
    }];
    const gapped = projectMetricSeries(messy, {
      maxTotalPoints: 10,
      focus: 'balanced',
      window: { from: start, to: start + 900_000 },
      nowMs: start + 1_200_000,
      staleAfterMs: 300_000,
    });
    const summary = gapped.series[0].projectionSummary;
    expect(summary.nullPoints).toBe(1);
    expect(summary.validPoints).toBe(3);
    expect(summary.peak).toEqual({ time: start + 90_000, value: 80 });
    expect(summary.maxGapMs).toBe(510_000); // 600s - 90s interior gap
    expect(summary.leadingGapMs).toBe(60_000);
    expect(summary.trailingGapMs).toBe(300_000);
    expect(summary.stale).toBe(true); // 1200s - 600s = 600s > 300s
  });

  it('explicitly reports omittedSeriesCount when series count exceeds point budget', () => {
    const start = 1_760_000_000_000;
    const many = Array.from({ length: 80 }, (_, idx) => ({
      dimension: `db_${idx}`,
      points: [{ time: start, value: idx }],
    }));
    const projected = projectMetricSeries(many, { maxTotalPoints: 60, focus: 'peak' });
    expect(projected.series).toHaveLength(60);
    expect(projected.omittedSeriesCount).toBe(20);
    expect(projected.truncated).toBe(true);
  });
});
