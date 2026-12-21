import { Value } from '@sinclair/typebox/value';
import { unbracketHost, type HertzBeatBinding } from './bindings.js';
import {
  hertzBeatMetricRanges, HertzBeatMonitorCard, type HertzBeatGroupLatest, type HertzBeatMetricHistory, type HertzBeatMetricLatest, type HertzBeatMetricQuery, type HertzBeatMonitoringSummaryItem,
} from './contract.js';
import { describeHertzBeatMetrics, findHertzBeatAlertMetric, findHertzBeatMetric, type MetricDefinition } from './metric-catalog.js';
import { describeNativeDisplay, displayId, nativeDisplayGroupIdPattern, nativeDisplayMetricIdPattern, nativeMetricId, type NativeColumn, type NativeGroup } from './native-display-catalog.js';
import { object as transportObject, type HertzBeatReader } from './transport.js';

const revisionPattern = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-][0-2]\d:[0-5]\d)?$/u;
// HertzBeat SnowFlakeIdWorker uses 4 worker bits and 8 sequence bits.
const jobEpochMs = 1622476800000;

interface HertzBeatMonitorSnapshot {
  jobId: unknown;
  createdAt: unknown;
  updatedAt: unknown;
  status: unknown;
  scheduleType: unknown;
  intervals: unknown;
}

function switchDisabled(value: unknown): boolean {
  return value == null || value === '' || value === 'false';
}

function hertzBeatJobStart(jobId: unknown): number | undefined {
  if (typeof jobId === 'number' && Number.isSafeInteger(jobId) && jobId > 0) {
    return Math.floor(jobId / 4096) + jobEpochMs;
  }
}

function verifyHertzBeatMonitor(binding: HertzBeatBinding, raw: unknown, display = false): HertzBeatMonitorSnapshot {
  const detail = transportObject(raw);
  const monitor = transportObject(detail.monitor);
  if (monitor.id !== binding.monitorId || monitor.app !== binding.app || monitor.instance !== binding.monitorInstance
    || (!binding.managed && (typeof monitor.gmtUpdate !== 'string' || monitor.gmtUpdate !== monitor.gmtUpdate.trim() || !revisionPattern.test(monitor.gmtUpdate)))
    || (monitor.scrape != null && monitor.scrape !== '' && monitor.scrape !== 'static')
    || (monitor.type != null && monitor.type !== 0)) return unavailable();
  if (!binding.managed && monitor.gmtUpdate !== binding.monitorRevision) {
    const jobStart = hertzBeatJobStart(monitor.jobId);
    if (!display || jobStart === undefined || jobStart <= binding.verifiedFromMs) return unavailable();
  }

  if (!Array.isArray(detail.params)) return unavailable();
  const params = detail.params.map(transportObject);
  const parameter = (name: string) => {
    const values = params.filter(param => param.field === name);
    if (values.length > 1) return unavailable();
    return values[0]?.paramValue;
  };
  const host = parameter('host');
  const port = parameter('port');
  const url = parameter('url');
  const verifiedDirectUrl = url === 'verified' && (binding.app === 'mysql' || binding.app === 'oracle');
  const contextName = parameter('contextName');
  if (typeof host !== 'string' || unbracketHost(host) !== unbracketHost(binding.monitorHost)
    || port !== String(binding.monitorPort)
    || (!binding.managed && url != null && url !== '' && !verifiedDirectUrl)
    || !switchDisabled(parameter('enableSshTunnel')) || !switchDisabled(parameter('useProxy'))
    || (contextName != null && contextName !== '')
    || (!binding.managed && binding.database !== undefined && parameter('database') !== binding.database)) return unavailable();
  return {
    jobId: monitor.jobId, createdAt: monitor.gmtCreate, updatedAt: monitor.gmtUpdate,
    status: monitor.status, scheduleType: monitor.scheduleType, intervals: monitor.intervals,
  };
}

type MonitorIdentity = Partial<Pick<HertzBeatMonitorSnapshot, 'jobId' | 'createdAt' | 'updatedAt'>>;
function sameHertzBeatMonitor(before: MonitorIdentity, after: MonitorIdentity): boolean {
  return before.jobId === after.jobId && before.createdAt === after.createdAt && before.updatedAt === after.updatedAt;
}

export class HertzBeatAccessChanged extends Error {
  constructor() {
    super('HERTZBEAT_ACCESS_CHANGED');
  }
}

type Reauthorize = () => Promise<boolean>;

export class HertzBeatCatalogChanged extends Error {}

type SourceSnapshot = Pick<HertzBeatMonitorSnapshot, 'status' | 'scheduleType' | 'intervals'>;

function unavailable(): never {
  throw new Error('HERTZBEAT_UPSTREAM_UNAVAILABLE');
}

function asObject(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

function object(raw: unknown): Record<string, unknown> {
  return asObject(raw) ?? unavailable();
}

function array(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : unavailable();
}

function sampleTime(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : unavailable();
}

function dimensionValue(metric: MetricDefinition, raw: unknown): string | null {
  if (!metric.dimension || typeof raw !== 'string' || !raw.length || /[\u0000-\u001f\u007f]/u.test(raw)) return null;
  return metric.readDimension?.(raw) ? raw : null;
}

export function uniqueDimensions<T extends { dimension: string | null }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { dimension } of rows) {
    if (dimension === null) continue;
    if (seen.has(dimension)) duplicates.add(dimension);
    seen.add(dimension);
  }
  return rows.map(row => row.dimension !== null && duplicates.has(row.dimension) ? { ...row, dimension: null } : row);
}

function numericValue(metric: MetricDefinition, raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') return unavailable();
  const text = metric.numericType === 'percent' && raw.endsWith('%') ? raw.slice(0, -1) : raw;
  const validator = metric.numericType === 'count' ? /^\d+(?:\.0+)?$/u : /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu;
  if (text !== text.trim() || !validator.test(text)) return unavailable();
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return unavailable();
  if (metric.numericType === 'count' && !Number.isSafeInteger(value)) return unavailable();
  if (metric.maximum !== undefined && value > metric.maximum) return unavailable();
  return value;
}

function stateValue(metric: MetricDefinition, raw: unknown): string | null {
  if (typeof raw !== 'string' || !metric.stateValues) return null;
  const name = raw.toUpperCase();
  return Object.hasOwn(metric.stateValues, name) ? metric.stateValues[name] : null;
}

export function staleAfterMs(snapshot: SourceSnapshot): number | null {
  if (snapshot.status === 0 || snapshot.status === 2) return 0;
  if (snapshot.status !== 1
    || (snapshot.scheduleType != null && snapshot.scheduleType !== '' && snapshot.scheduleType !== 'interval')) return null;
  const seconds = snapshot.intervals;
  return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 10 && seconds <= 2147483647
    ? seconds * 3000 : null;
}

export function availability(empty: boolean, time: number, staleLimit: number | null, now: number): HertzBeatMetricLatest['status'] {
  if (empty) return 'empty';
  if (staleLimit === 0 || (staleLimit !== null && now - time > staleLimit)) return 'stale';
  if (staleLimit === null || time > now) return 'unknown';
  return 'available';
}

function fieldIndex(fields: Record<string, unknown>[], name: string, type: number, label: boolean): number {
  const matching = fields.filter(field => field.name === name);
  if (matching.length !== 1 || matching[0].type !== type || matching[0].label !== label) return unavailable();
  return fields.indexOf(matching[0]);
}

function projectLatest(
  raw: unknown, binding: HertzBeatBinding, metric: MetricDefinition, snapshot: SourceSnapshot, now: number,
): HertzBeatMetricLatest {
  const staleLimit = staleAfterMs(snapshot);
  const empty: HertzBeatMetricLatest = {
    operation: 'latest', status: 'empty', metricId: metric.id, time: null, staleAfterMs: staleLimit, rows: [],
  };
  if (raw == null) return empty;
  const sample = object(raw);
  if (sample.id !== binding.monitorId || sample.app !== binding.app || sample.metrics !== metric.group) return unavailable();
  const time = sampleTime(sample.time);
  // HertzBeat caches latest by monitor ID, including samples retained after target edits.
  if (!Number.isSafeInteger(binding.verifiedFromMs) || binding.verifiedFromMs <= 0) return unavailable();
  if (time < binding.verifiedFromMs) return binding.managed ? empty : unavailable();
  const fields = array(sample.fields).map(object);
  const metricIndex = fieldIndex(fields, metric.field, metric.nativeType ?? (metric.valueType === 'number' ? 0 : 1), false);
  if (metric.numericType === 'percent' || metric.numericType === 'duration') {
    if (fields[metricIndex].unit !== metric.unit) return unavailable();
  }
  const dimensionId = metric.dimension?.id;
  const dimensionIndex = dimensionId ? fieldIndex(fields, dimensionId, 1, true) : -1;
  const rawRows = sample.valueRows == null ? [] : array(sample.valueRows);
  if (dimensionIndex === -1 && rawRows.length > 1) return unavailable();
  const rows = uniqueDimensions(rawRows.map(rawRow => {
    const row = object(rawRow);
    const values = array(row.values);
    const label = dimensionValue(metric, asObject(values[dimensionIndex])?.origin);
    const dimension = label !== null && dimensionId && asObject(row.labels)?.[dimensionId] === label ? label : null;
    const origin = object(values[metricIndex]).origin;
    const value = metric.valueType === 'state' ? stateValue(metric, origin) : numericValue(metric, origin);
    return { dimension, value };
  }));
  const status = availability(rows.every(row => row.value === null), time, staleLimit, now);
  return { ...empty, status, time, rows };
}

function displayText(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null;
}

function displayNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function displayLatestNumber(value: unknown): number | string | null {
  if (typeof value === 'string' && value.length <= 64 && /^-?\d+(?:\.\d+)?$/u.test(value)) return value;
  return displayNumber(value);
}

function projectDisplayGroup(
  raw: unknown, binding: HertzBeatBinding, group: NativeGroup, metricId: string, snapshot: SourceSnapshot, now: number,
): HertzBeatGroupLatest {
  const staleLimit = staleAfterMs(snapshot);
  const empty: HertzBeatGroupLatest = {
    operation: 'latest-group', metricId, status: 'empty', time: null, staleAfterMs: staleLimit, rows: [],
  };
  if (raw == null) return empty;
  const sample = object(raw);
  if (sample.id !== binding.monitorId || sample.app !== binding.app || sample.metrics !== group.name) return unavailable();
  const time = sampleTime(sample.time);
  if (time < binding.verifiedFromMs) return binding.managed ? empty : unavailable();
  const rows = uniqueDimensions(array(sample.rows).map(rawRow => {
    const row = object(rawRow);
    const values = array(row.values);
    if (values.length !== group.columns.length) return unavailable();
    return {
      dimension: displayText(row.dimension),
      values: group.columns.map((column, index) => column.type === 0 ? displayLatestNumber(values[index]) : displayText(values[index])),
    };
  }));
  const status = availability(rows.every(row => row.values.every(value => value === null)), time, staleLimit, now);
  return { ...empty, status, time, rows };
}

function historyDimension(metric: MetricDefinition, key: string): string | null {
  if (!metric.dimension) return null;
  try {
    return dimensionValue(metric, asObject(JSON.parse(key))?.[metric.dimension.id]);
  } catch {
    return null;
  }
}

const rangeMs = hertzBeatMetricRanges;

function projectHistory(
  raw: unknown, binding: HertzBeatBinding, metric: MetricDefinition, start: number, end: number,
): HertzBeatMetricHistory {
  const data = object(raw);
  const field = object(data.field);
  // The v1.9.1 DTO may omit the app. The read is fixed to the same app and instance.
  if (data.instance !== binding.monitorInstance || (data.app != null && data.app !== binding.app)
    || data.metrics !== metric.group || field.name !== metric.field || field.type !== 0) return unavailable();
  const series = uniqueDimensions(Object.entries(object(data.values)).map(([labels, rawPoints]) => ({
    dimension: historyDimension(metric, labels),
    points: array(rawPoints).flatMap(rawPoint => {
      const point = object(rawPoint);
      const time = sampleTime(point.time);
      if (time < start || time > end) return [];
      return [{ time, value: numericValue(metric, point.origin) }];
    }).sort((left, right) => left.time - right.time),
  })).filter(group => group.points.length));
  if (metric.dimension === null && series.length > 1) return unavailable();
  return {
    operation: 'history', metricId: metric.id,
    status: series.some(group => group.points.some(point => point.value !== null)) ? 'available' : 'empty',
    series,
  };
}

function projectDisplayHistory(
  raw: unknown, binding: HertzBeatBinding, metric: { group: NativeGroup; column: NativeColumn },
  metricId: string, start: number, end: number,
): HertzBeatMetricHistory {
  const data = object(raw);
  const field = object(data.field);
  if (data.instance !== binding.monitorInstance || data.app !== binding.app
    || data.metrics !== metric.group.name || field.name !== metric.column.name || field.type !== 0) {
    return unavailable();
  }
  const series = uniqueDimensions(array(data.series).map(rawSeries => {
    const group = object(rawSeries);
    const points = array(group.points).flatMap(rawPoint => {
      const point = object(rawPoint);
      const time = sampleTime(point.time);
      if (time < start || time > end) return [];
      const min = displayNumber(point.min);
      const max = displayNumber(point.max);
      return [{
        time, value: displayNumber(point.value), ...(min === null ? {} : { min }), ...(max === null ? {} : { max }),
      }];
    }).sort((left, right) => left.time - right.time);
    return { dimension: displayText(group.dimension), points };
  })).filter(group => group.points.length);
  return {
    operation: 'history', metricId, series,
    status: series.some(group => group.points.some(point => point.value !== null)) ? 'available' : 'empty',
  };
}

function displayGroupMetadata(raw: unknown): NativeGroup {
  const group = object(raw);
  const name = displayText(group.name);
  const label = displayText(group.label);
  if (!name || !label) return unavailable();
  const columns = array(group.columns).map(value => {
    const field = object(value);
    const name = displayText(field.name);
    const label = displayText(field.label);
    if (!name || !label || typeof field.type !== 'number' || typeof field.dimension !== 'boolean'
      || typeof field.history !== 'boolean') return unavailable();
    return { name, label, type: field.type, dimension: field.dimension, unit: displayText(field.unit), history: field.history };
  });
  return { name, label, columns };
}

export function createHertzBeatMetricReader(reader: HertzBeatReader, now: () => number = Date.now) {
  async function authorized(reauthorize: Reauthorize): Promise<void> {
    if (!await reauthorize()) throw new HertzBeatAccessChanged();
  }

  async function readBoundMonitor(binding: HertzBeatBinding) {
    return verifyHertzBeatMonitor(binding, await reader.read('monitor', { monitorId: binding.monitorId }));
  }

  async function assertExclusiveHistoryKey(binding: HertzBeatBinding): Promise<void> {
    const entries = array(await reader.read('monitorsByApp', { app: binding.app })).map(object);
    if (entries.some(entry => entry.app !== binding.app || typeof entry.id !== 'number' || typeof entry.instance !== 'string')) {
      return unavailable();
    }
    const matching = entries.filter(entry => entry.instance === binding.monitorInstance);
    if (matching.length !== 1 || matching[0].id !== binding.monitorId) return unavailable();
  }

  async function readVerified(
    binding: HertzBeatBinding, reauthorize: Reauthorize, read: () => Promise<unknown>, historical: boolean,
  ) {
    await authorized(reauthorize);
    const before = await readBoundMonitor(binding);
    if (binding.managed) {
      if (historical) await assertExclusiveHistoryKey(binding);
      const raw = await read();
      await authorized(reauthorize);
      return { raw, after: before };
    }
    if (historical) {
      await authorized(reauthorize);
      await assertExclusiveHistoryKey(binding);
    }
    await authorized(reauthorize);
    const raw = await read();
    await authorized(reauthorize);
    const after = await readBoundMonitor(binding);
    if (!sameHertzBeatMonitor(before, after)) return unavailable();
    if (historical) {
      await authorized(reauthorize);
      await assertExclusiveHistoryKey(binding);
    }
    await authorized(reauthorize);
    return { raw, after };
  }

  function displayResult(raw: unknown, revision?: string) {
    const result = object(raw);
    if (result.catalogChanged === true) throw new HertzBeatCatalogChanged();
    const catalogRevision = result.catalogRevision;
    if (typeof catalogRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(catalogRevision)) return unavailable();
    if (revision !== undefined && revision !== catalogRevision) throw new HertzBeatCatalogChanged();
    return { data: result.data, catalogRevision, monitor: object(result.monitor), summary: result.summary };
  }

  async function readDisplay(reauthorize: Reauthorize, read: () => Promise<unknown>, revision?: string) {
    await authorized(reauthorize);
    const raw = await read();
    await authorized(reauthorize);
    return displayResult(raw, revision);
  }

  async function readEditedSummary(binding: HertzBeatBinding, before: HertzBeatMonitorSnapshot, approved: ReadonlyMap<string, MetricDefinition>) {
    const catalog = displayResult(await reader.read('displayCatalog', { monitorId: binding.monitorId }));
    if (!sameHertzBeatMonitor(before, catalog.monitor)) return unavailable();
    const groups = array(catalog.data).map(displayGroupMetadata)
      .sort((left, right) => Number(approved.has(right.name)) - Number(approved.has(left.name))).slice(0, 3);
    return Promise.allSettled(groups.map(async original => {
      const { catalogRevision } = catalog;
      const groupId = displayId(original.name);
      const { data, monitor } = displayResult(await reader.read('latestGroup', {
        monitorId: binding.monitorId, group: groupId, catalogRevision,
      }), catalogRevision);
      if (!sameHertzBeatMonitor(before, monitor)) return unavailable();
      if (data == null) return { status: 'empty', time: null } as const;
      const { group: rawGroup, sample } = object(data);
      const group = displayGroupMetadata(rawGroup);
      if (group.name !== original.name) return unavailable();
      const projected = projectDisplayGroup(sample, binding, group, groupId, before, now());
      const hasValue = projected.rows.some(row => row.values.some((value, index) => value !== null && !group.columns[index].dimension));
      return hasValue ? projected : { status: 'empty', time: null } as const;
    }));
  }

  async function monitoringSummary(binding: HertzBeatBinding): Promise<Pick<HertzBeatMonitoringSummaryItem, 'task' | 'sample' | 'sampleAt'>> {
    const unknown = { sample: 'unknown', sampleAt: null } as const;
    const checked = async () => verifyHertzBeatMonitor(binding, await reader.read('monitor', { monitorId: binding.monitorId }), true);
    const taskOf = (status: unknown) => status === 1 ? 'up' : status === 2 ? 'down' : status === 0 ? 'paused' : 'unknown';
    const before = await checked();
    const task = taskOf(before.status);
    // The fixed-metric API validates the original job revision. Edited jobs use
    // the existing display catalog to enforce their current group and job boundary.
    const groups = new Map<string, MetricDefinition>();
    for (const { id } of describeHertzBeatMetrics(binding.app, false)) {
      const metric = findHertzBeatMetric(binding.app, id);
      if (metric && !groups.has(metric.group)) groups.set(metric.group, metric);
    }
    try {
      const reads = (binding.managed || before.updatedAt === binding.monitorRevision)
        ? await Promise.allSettled([...groups.values()].map(async metric => projectLatest(
          await reader.read('latest', { monitorId: binding.monitorId, group: metric.group }), binding, metric, before, now())))
        : await readEditedSummary(binding, before, groups).catch(() => []);

      const after = binding.managed ? before : await checked();
      if (!binding.managed && (!sameHertzBeatMonitor(before, after) || before.status !== after.status
        || before.scheduleType !== after.scheduleType || before.intervals !== after.intervals)) return { task: 'unknown', ...unknown };

      const time = now();
      const newest = reads.flatMap(read => read.status === 'fulfilled' && read.value.status !== 'empty'
        && read.value.time !== null && read.value.time <= time ? [read.value.time] : [])
        .reduce<number | null>((latest, sample) => latest === null ? sample : Math.max(latest, sample), null);
      if (newest === null) return {
        task, ...unknown, sample: reads.length && reads.every(read => read.status === 'fulfilled' && read.value.status === 'empty') ? 'empty' : 'unknown',
      };
      const staleLimit = staleAfterMs(after);
      return {
        task, sampleAt: newest, sample: staleLimit === null ? 'unknown' : time - newest > staleLimit || staleLimit === 0 ? 'stale' : 'fresh',
      };
    } catch {
      // An unreadable or changed second snapshot cannot confirm the original task.
      return { task: 'unknown', ...unknown };
    }
  }

  return {
    monitoringSummary,
    assertExclusiveHistoryKey,
    async assertBoundMonitor(binding: HertzBeatBinding): Promise<void> {
      await readBoundMonitor(binding);
    },

    async catalog(binding: HertzBeatBinding, reauthorize: Reauthorize, options?: { approvedOnly?: true }) {
      const { data, catalogRevision, summary } = await readDisplay(reauthorize, () =>
        reader.read('displayCatalog', {
          monitorId: binding.monitorId,
          ...(options?.approvedOnly ? { approvedOnly: true } : {}),
        }));
      if (!Value.Check(HertzBeatMonitorCard, summary) || summary.id !== binding.monitorId) return unavailable();
      return { ...describeNativeDisplay(array(data).map(displayGroupMetadata)), catalogRevision, monitor: summary };
    },

    async query(binding: HertzBeatBinding, query: HertzBeatMetricQuery, reauthorize: Reauthorize, options?: { approvedOnly: true }) {
      if (query.operation === 'latest-group') {
        if (!nativeDisplayGroupIdPattern.test(query.metricId)) return undefined;
        const { data, monitor } = await readDisplay(reauthorize, () => reader.read('latestGroup', {
          monitorId: binding.monitorId, group: query.metricId, catalogRevision: query.catalogRevision,
          ...(options?.approvedOnly ? { approvedOnly: true } : {}),
        }), query.catalogRevision);
        if (data == null) return undefined;
        const { group: rawGroup, sample } = object(data);
        const group = displayGroupMetadata(rawGroup);
        if (displayId(group.name) !== query.metricId) return unavailable();
        const { status, scheduleType, intervals } = monitor;
        return projectDisplayGroup(sample, binding, group, query.metricId, { status, scheduleType, intervals }, now());
      }
      const metric = findHertzBeatMetric(binding.app, query.metricId);
      if (query.operation === 'latest') {
        if (!metric) return undefined;
        const { raw, after } = await readVerified(binding, reauthorize,
          () => reader.read('latest', { monitorId: binding.monitorId, group: metric.group }), false);
        return projectLatest(raw, binding, metric, after, now());
      }
      const historyFromMs = binding.historyFromMs;
      if (historyFromMs === undefined) return undefined;
      const nativeId = metric?.history && rangeMs[query.range] > rangeMs['1d']
        ? nativeMetricId(metric.group, metric.field) : query.metricId;
      if (nativeDisplayMetricIdPattern.test(nativeId)) {
        const approvedOnly = Boolean(metric || options?.approvedOnly);
        // Core metrics (range > 1d) reuse historyColumn solely for DuckDB rollup
        // against the approved static catalog; do not compare a caller's dynamic
        // display catalogRevision against that static approvedOnly revision.
        const revision = metric ? undefined : query.catalogRevision;
        const { data } = await readDisplay(reauthorize, () => reader.read('historyColumn', {
          monitorId: binding.monitorId, metricId: nativeId, range: query.range,
          ...(revision !== undefined ? { catalogRevision: revision } : {}),
          ...(approvedOnly ? { approvedOnly: true } : {}),
        }), revision);
        if (data == null) return undefined;
        const { group: rawGroup, column: rawName, sample } = object(data);
        const group = displayGroupMetadata(rawGroup);
        const column = group.columns.find(column => column.name === rawName && column.type === 0 && column.history);
        if (!column || nativeMetricId(group.name, column.name) !== nativeId) return unavailable();
        const end = now();
        return projectDisplayHistory(sample, binding, { group, column }, query.metricId, Math.max(historyFromMs, end - rangeMs[query.range]), end);
      }
      if (!metric?.history) return undefined;
      const { raw } = await readVerified(binding, reauthorize, () => reader.read('history', {
        app: binding.app, instance: binding.monitorInstance, group: metric.group, field: metric.field, range: query.range,
      }), true);
      const end = now();
      return projectHistory(raw, binding, metric, Math.max(historyFromMs, end - rangeMs[query.range]), end);
    },

    async evidence(binding: HertzBeatBinding, metricId: string, startMs: number, endMs: number, reauthorize: Reauthorize) {
      await authorized(reauthorize);
      const metric = findHertzBeatAlertMetric(binding.app, metricId);
      if (!metric || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs <= 0 || endMs < startMs) {
        return undefined;
      }
      const reference = {
        sourceId: binding.sourceId, monitorId: binding.monitorId, metricId, unit: metric.unit, startMs, endMs,
      };
      const unsupported = {
        ...reference, status: 'unsupported' as const, coverage: 'unsupported' as const,
        series: [] as HertzBeatMetricHistory['series'],
      };
      if (!metric.history || binding.historyFromMs === undefined || startMs < binding.historyFromMs
        || endMs > now() || endMs - startMs > rangeMs['1d']) {
        return { ...unsupported, reason: 'HERTZBEAT_WINDOW_OUTSIDE_BINDING' };
      }
      const { raw } = await readVerified(binding, reauthorize, () => reader.read('historyWindow', {
        app: binding.app, instance: binding.monitorInstance, monitorId: binding.monitorId,
        group: metric.group, field: metric.field, startMs, endMs,
      }), true);
      const { coverage } = object(raw);
      if (coverage === 'unsupported') return { ...unsupported, reason: 'HERTZBEAT_ABSOLUTE_WINDOW_UNAVAILABLE' };
      if (coverage !== 'observed' && coverage !== 'partial') return unavailable();
      const history = projectHistory(raw, binding, metric, startMs, endMs);
      return {
        ...reference, coverage, status: coverage === 'partial' ? 'partial' as const : history.status,
        series: history.series,
        ...(coverage === 'partial' ? { reason: 'HERTZBEAT_ABSOLUTE_WINDOW_PARTIAL' } : {}),
      };
    },
  };
}
