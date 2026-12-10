import type { HistorySeries } from './hertzbeat-viewer-protocol';

export function uniqueDimension<T extends { dimension: string | null }>(
  rows: readonly T[], dimension?: string | null,
): T | undefined {
  if (!dimension) return undefined;
  const matches = rows.filter(row => row.dimension === dimension);
  return matches.length === 1 ? matches[0] : undefined;
}

export function selectHistorySeries(
  allSeries: readonly HistorySeries[], requestedDimension?: string | null,
): { series: HistorySeries[]; selectedLabel?: string; fallbackMessage?: string } {
  const series = allSeries.filter(item => item.points.some(point => point.value !== null));
  if (requestedDimension === undefined) return { series };

  const match = uniqueDimension(allSeries, requestedDimension);
  if (match && requestedDimension !== null && series.includes(match)) {
    return { series: [match], selectedLabel: requestedDimension };
  }

  const reason = requestedDimension === null
    ? '所选行的维度缺失或重复。'
    : '在所选时间范围内无法唯一匹配该行的有效历史数据。';
  return { series, fallbackMessage: reason + (series.length ? '图表显示所有有数据的序列。' : '') };
}
