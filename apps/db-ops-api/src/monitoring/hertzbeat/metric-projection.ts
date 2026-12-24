/** Question-Driven Metric Series Projection (§7.3). */

export interface MetricSamplePoint { time: number; value: number | null; }
export interface MetricSeriesInput { dimension?: string | null; points: readonly MetricSamplePoint[]; [key: string]: unknown; }
export type ProjectionFocus = 'peak' | 'trough' | 'latest' | 'onset' | 'balanced';
export interface SeriesProjectionSummary {
  method: ProjectionFocus; inputPoints: number; validPoints: number; nullPoints: number; outputPoints: number;
  peak: { time: number; value: number } | null; trough: { time: number; value: number } | null; latest: { time: number; value: number } | null;
  firstCrossing?: { time: number; value: number } | null; maxGapMs: number | null; leadingGapMs?: number | null; trailingGapMs?: number | null;
  stale?: boolean; truncated: boolean;
}
export interface ProjectedMetricSeries extends MetricSeriesInput { points: MetricSamplePoint[]; receiptPointCount?: number; projectionSummary: SeriesProjectionSummary; }
export interface MetricProjectionOptions {
  maxTotalPoints: number; focus?: ProjectionFocus; threshold?: number;
  window?: { from: number; to: number }; nowMs?: number; staleAfterMs?: number;
}

function summarizeSeries(rawPoints: readonly MetricSamplePoint[], focus: ProjectionFocus, options: Pick<MetricProjectionOptions, 'threshold' | 'window' | 'nowMs' | 'staleAfterMs'>) {
  const sortedAll = [...rawPoints].filter((p) => p && Number.isFinite(p.time)).sort((a, b) => a.time - b.time);
  const sortedValid: Array<{ time: number; value: number }> = [];
  let nullPoints = 0;
  for (const p of sortedAll) {
    if (p.value === null || !Number.isFinite(p.value)) nullPoints += 1;
    else sortedValid.push({ time: p.time, value: p.value });
  }
  let peak: { time: number; value: number } | null = null, trough: { time: number; value: number } | null = null;
  let firstCrossing: { time: number; value: number } | null = null, maxGapMs: number | null = null;
  for (let i = 0; i < sortedValid.length; i++) {
    const pt = sortedValid[i];
    if (!peak || pt.value > peak.value) peak = pt;
    if (!trough || pt.value < trough.value) trough = pt;
    if (options.threshold !== undefined && !firstCrossing && pt.value >= options.threshold) firstCrossing = pt;
    if (i > 0) { const gap = pt.time - sortedValid[i - 1].time; if (maxGapMs === null || gap > maxGapMs) maxGapMs = gap; }
  }
  const latest = sortedValid.length ? sortedValid[sortedValid.length - 1] : null, first = sortedValid.length ? sortedValid[0] : null;
  const stale = options.nowMs !== undefined && options.staleAfterMs !== undefined && latest ? (options.nowMs - latest.time) > options.staleAfterMs : undefined;
  return {
    sortedValid, sortedAll,
    summary: {
      method: focus, inputPoints: sortedAll.length, validPoints: sortedValid.length, nullPoints, peak, trough, latest,
      ...(options.threshold !== undefined ? { firstCrossing } : {}), maxGapMs,
      ...(options.window ? { leadingGapMs: first ? Math.max(0, first.time - options.window.from) : null, trailingGapMs: latest ? Math.max(0, options.window.to - latest.time) : null } : {}),
      ...(stale !== undefined ? { stale } : {}),
    },
  };
}

function selectPointsForSeries(
  sortedAll: readonly MetricSamplePoint[], sortedValid: readonly { time: number; value: number }[],
  summary: Omit<SeriesProjectionSummary, 'outputPoints' | 'truncated'>, budget: number, focus: ProjectionFocus,
): MetricSamplePoint[] {
  if (budget <= 0 || !sortedAll.length) return [];
  if (sortedAll.length <= budget) return [...sortedAll];
  if (!sortedValid.length) return sortedAll.slice(-budget);
  const chosen = new Map<number, MetricSamplePoint>();
  const add = (pt: { time: number; value: number } | null | undefined) => { if (pt && chosen.size < budget && !chosen.has(pt.time)) chosen.set(pt.time, pt); };
  const anchors = focus === 'trough' ? [summary.trough, summary.latest, summary.peak, sortedValid[0]]
    : focus === 'latest' ? [summary.latest, summary.peak, summary.trough, sortedValid[0]]
    : focus === 'onset' ? (() => {
      const idx = summary.firstCrossing ? sortedValid.findIndex((p) => p.time === summary.firstCrossing!.time) : -1;
      return [summary.firstCrossing ?? summary.peak, idx > 0 ? sortedValid[idx - 1] : null, summary.peak, summary.latest];
    })()
    : [summary.peak, summary.latest, summary.trough, sortedValid[0]];
  for (const pt of anchors) add(pt);

  if (chosen.size < budget && sortedValid.length > chosen.size) {
    const rem = budget - chosen.size, step = (sortedValid.length - 1) / Math.max(1, rem + 1);
    for (let k = 1; k <= rem && chosen.size < budget; k++) add(sortedValid[Math.min(sortedValid.length - 1, Math.round(k * step))]);
    for (let i = sortedValid.length - 1; i >= 0 && chosen.size < budget; i--) add(sortedValid[i]);
  }
  return [...chosen.values()].sort((a, b) => a.time - b.time);
}

export function projectMetricSeries<T extends MetricSeriesInput>(seriesList: readonly T[], options: MetricProjectionOptions): {
  series: Array<T & { points: MetricSamplePoint[]; projectionSummary: SeriesProjectionSummary }>;
  totalInputPoints: number; totalOutputPoints: number; omittedSeriesCount: number; truncated: boolean;
} {
  const focus: ProjectionFocus = options.focus ?? 'balanced', maxTotal = Math.max(0, Math.floor(options.maxTotalPoints)), count = seriesList.length;
  if (!count) return { series: [], totalInputPoints: 0, totalOutputPoints: 0, omittedSeriesCount: 0, truncated: false };
  const analyzed = seriesList.map((entry) => ({
    entry, ...summarizeSeries(options.window ? entry.points.filter((p) => p.time >= options.window!.from && p.time < options.window!.to) : entry.points, focus, options),
  }));
  const totalInputPoints = analyzed.reduce((acc, i) => acc + i.sortedAll.length, 0);
  const budgets = new Array<number>(count).fill(0);

  if (maxTotal >= count) {
    const base = Math.floor(maxTotal / count);
    let extra = maxTotal % count;
    for (let i = 0; i < count; i++) { budgets[i] = Math.min(analyzed[i].sortedAll.length, base + (extra > 0 ? 1 : 0)); if (extra > 0) extra--; }
    let surplus = maxTotal - budgets.reduce((a, b) => a + b, 0);
    while (surplus > 0) {
      let progressed = false;
      for (let i = 0; i < count && surplus > 0; i++) if (budgets[i] < analyzed[i].sortedAll.length) { budgets[i]++; surplus--; progressed = true; }
      if (!progressed) break;
    }
  } else {
    const ranked = analyzed.map((item, idx) => ({
      idx,
      score: focus === 'trough' ? -(item.summary.trough?.value ?? Number.POSITIVE_INFINITY)
        : focus === 'latest' ? (item.summary.latest?.value ?? Number.NEGATIVE_INFINITY) : (item.summary.peak?.value ?? Number.NEGATIVE_INFINITY),
    })).sort((a, b) => b.score - a.score || a.idx - b.idx);
    for (let k = 0; k < Math.min(maxTotal, ranked.length); k++) budgets[ranked[k].idx] = 1;
  }

  const projected: Array<T & { points: MetricSamplePoint[]; projectionSummary: SeriesProjectionSummary }> = [];
  let totalOutputPoints = 0, omittedSeriesCount = 0, truncated = false;
  for (let i = 0; i < count; i++) {
    const item = analyzed[i], budget = budgets[i];
    if (budget === 0 && item.sortedAll.length > 0) { omittedSeriesCount++; truncated = true; continue; }
    const points = selectPointsForSeries(item.sortedAll, item.sortedValid, item.summary, budget, focus);
    const seriesTruncated = points.length < item.sortedAll.length;
    if (seriesTruncated) truncated = true;
    totalOutputPoints += points.length;
    projected.push({ ...item.entry, points, projectionSummary: { ...item.summary, outputPoints: points.length, truncated: seriesTruncated } });
  }
  return { series: projected, totalInputPoints, totalOutputPoints, omittedSeriesCount, truncated };
}
