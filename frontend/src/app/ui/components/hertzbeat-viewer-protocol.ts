export const protocolVersion = 4;
export const maxViewerContentHeight = 300_000;
export const ranges = ['30m', '1h', '6h', '1d', '1w', '4w', '12w'] as const;
export type HistoryRange = typeof ranges[number];
const monitorCronFormat = /^(?:@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)|[0-9*/,\-]+ [0-9*/,\-]+ [0-9*/,\-]+ [0-9*/,?LW\-]+ [a-z0-9*/,\-]+ [a-z0-9*/,?#\-]+)(?![\s\S])/iu;

export interface ViewerMetric {
  id: string;
  label: string;
  unit: string | null;
  valueType: 'number' | 'state';
  dimension: { id: string; label: string } | null;
  history: boolean;
}

export interface ViewerMonitor {
  id: number;
  name: string | null;
  intervalSeconds: number | null;
  cronExpression?: string | null;
  status: 'up' | 'down' | 'paused' | 'unknown';
  instance?: string | null;
  labels?: { name: string; value: string }[];
  annotations?: { name: string; value: string }[];
  description?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface ViewerColumn {
  id: string;
  label: string;
  unit: string | null;
  type: 'number' | 'text';
  historyMetricId?: string;
}

export interface ViewerGroup {
  id: string;
  label: string;
  columns: ViewerColumn[];
}

export type MetricQuery = { operation: 'latest' | 'latest-group'; metricId: string }
  | { operation: 'history'; metricId: string; range: HistoryRange };

export interface MetricRow {
  dimension: string | null;
  value: number | string | null;
}

export interface LatestData {
  operation: 'latest';
  metricId: string;
  time: number | null;
  staleAfterMs: number | null;
  status: 'available' | 'empty' | 'stale' | 'unknown';
  rows: MetricRow[];
}

export interface LatestGroupData extends Omit<LatestData, 'operation' | 'rows'> {
  operation: 'latest-group';
  rows: { dimension: string | null; values: (number | string | null)[] }[];
}

export interface HistorySeries {
  dimension: string | null;
  points: { time: number; value: number | null; min?: number | null; max?: number | null }[];
}

export interface HistoryData {
  operation: 'history';
  metricId: string;
  status: 'available' | 'empty';
  series: HistorySeries[];
}

export interface MetricResult<T extends LatestData | LatestGroupData | HistoryData> {
  code: 0;
  data: T;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isOptionalText(value: unknown, limit: number): value is string | null | undefined {
  return value == null || (typeof value === 'string' && value.length <= limit);
}

function isOptionalMonitorTime(value: unknown): value is string | null | undefined {
  return value == null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(value));
}

function parseMonitorEntries(value: unknown): ViewerMonitor['labels'] {
  if (!Array.isArray(value) || value.length > 32) return;
  const entries: NonNullable<ViewerMonitor['labels']> = [];
  for (const entry of value as unknown[]) {
    if (!isRecord(entry) || !isText(entry.name) || typeof entry.value !== 'string' || entry.value.length > 256) return;
    entries.push({ name: entry.name, value: entry.value });
  }
  return entries;
}

export function parseMonitor(input: unknown): ViewerMonitor | undefined {
  if (!isRecord(input)) return;
  const { id, name, intervalSeconds, cronExpression, status, instance, labels, annotations, description, createdAt, updatedAt } = input;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
    || (name !== null && !isText(name))
    || (intervalSeconds !== null && (typeof intervalSeconds !== 'number' || !Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0))
    || !isOptionalText(cronExpression, 100)
    || (typeof cronExpression === 'string' && (intervalSeconds !== null || !monitorCronFormat.test(cronExpression)))
    || (status !== 'up' && status !== 'down' && status !== 'paused' && status !== 'unknown')
    || !isOptionalText(instance, 100) || !isOptionalText(description, 255)
    || !isOptionalMonitorTime(createdAt) || !isOptionalMonitorTime(updatedAt)) return;

  const monitor: ViewerMonitor = {
    id, status,
    name: typeof name === 'string' ? name : null,
    intervalSeconds: typeof intervalSeconds === 'number' ? intervalSeconds : null,
  };
  if (cronExpression !== undefined) monitor.cronExpression = cronExpression;
  if (instance !== undefined) monitor.instance = instance;
  if (description !== undefined) monitor.description = description;
  if (createdAt !== undefined) monitor.createdAt = createdAt;
  if (updatedAt !== undefined) monitor.updatedAt = updatedAt;
  if (labels !== undefined) {
    const projected = parseMonitorEntries(labels);
    if (!projected) return;
    monitor.labels = projected;
  }
  if (annotations !== undefined) {
    const projected = parseMonitorEntries(annotations);
    if (!projected) return;
    monitor.annotations = projected;
  }
  return monitor;
}

export function parseMetrics(input: unknown): ViewerMetric[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > 512) return;
  const metrics = new Map<string, ViewerMetric>();
  for (const entry of input as unknown[]) {
    if (!isRecord(entry)) return;
    const { id, label, unit, valueType, dimension, history } = entry;
    if (!isText(id) || !/^[a-z0-9][a-z0-9._-]*$/.test(id) || metrics.has(id)
      || !isText(label) || (unit !== null && !isText(unit))
      || (valueType !== 'number' && valueType !== 'state') || typeof history !== 'boolean'
      || (history && valueType !== 'number')) return;

    let descriptor: ViewerMetric['dimension'] = null;
    if (dimension !== null) {
      if (!isRecord(dimension) || !isText(dimension.id) || !isText(dimension.label)) return;
      descriptor = { id: dimension.id, label: dimension.label };
    }
    metrics.set(id, { id, label, unit: typeof unit === 'string' ? unit : null, valueType, dimension: descriptor, history });
  }
  return [...metrics.values()];
}


export function parseGroups(input: unknown, metrics?: readonly ViewerMetric[]): ViewerGroup[] | undefined {
  if (!Array.isArray(input) || input.length > 96) return;
  const groups: ViewerGroup[] = [];
  const groupIds = new Set<string>();
  const chartIds = metrics && new Set(metrics.filter(metric => metric.valueType === 'number').map(metric => metric.id));
  for (const entry of input as unknown[]) {
    if (!isRecord(entry)) return;
    const { id, label, columns } = entry;
    if (!isText(id) || !/^[a-z0-9][a-z0-9._-]*$/.test(id) || groupIds.has(id) || !isText(label)
      || !Array.isArray(columns) || !columns.length || columns.length > 96) return;
    const columnIds = new Set<string>();
    const parsed: ViewerColumn[] = [];
    for (const column of columns as unknown[]) {
      if (!isRecord(column) || !isText(column.id) || columnIds.has(column.id) || !isText(column.label)
        || (column.unit !== null && !isText(column.unit)) || (column.type !== 'number' && column.type !== 'text')
        || (column.historyMetricId !== undefined
          && (column.type !== 'number' || !isText(column.historyMetricId) || (chartIds && !chartIds.has(column.historyMetricId))))) return;
      columnIds.add(column.id);
      parsed.push({
        id: column.id, label: column.label, unit: typeof column.unit === 'string' ? column.unit : null, type: column.type,
        ...(typeof column.historyMetricId === 'string' ? { historyMetricId: column.historyMetricId } : {}),
      });
    }
    groupIds.add(id);
    groups.push({ id, label, columns: parsed });
  }
  return groups;
}
