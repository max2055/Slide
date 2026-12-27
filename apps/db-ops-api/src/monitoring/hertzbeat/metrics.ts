import { Value } from '@sinclair/typebox/value';
import { unbracketHost, type HertzBeatBinding } from './bindings.js';
import { hertzBeatMetricRanges, HertzBeatMonitorCard, type HertzBeatGroupLatest, type HertzBeatMetricHistory, type HertzBeatMetricLatest, type HertzBeatMetricQuery, type HertzBeatMonitoringSummaryItem } from './contract.js';
import { describeHertzBeatMetrics, findHertzBeatAlertMetric, findHertzBeatMetric, type MetricDefinition } from './metric-catalog.js';
import { describeNativeDisplay, displayId, nativeDisplayGroupIdPattern, nativeDisplayMetricIdPattern, nativeMetricId, type NativeColumn, type NativeGroup } from './native-display-catalog.js';
import { object as transportObject, type HertzBeatReader } from './transport.js';

const revisionPattern = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-][0-2]\d:[0-5]\d)?$/u;
const jobEpochMs = 1622476800000;
const rangeMs = hertzBeatMetricRanges;

interface HertzBeatMonitorSnapshot { jobId: unknown; createdAt: unknown; updatedAt: unknown; status: unknown; scheduleType: unknown; intervals: unknown; }
type MonitorIdentity = Partial<Pick<HertzBeatMonitorSnapshot, 'jobId' | 'createdAt' | 'updatedAt'>>;
type SourceSnapshot = Pick<HertzBeatMonitorSnapshot, 'status' | 'scheduleType' | 'intervals'>;
type Reauthorize = () => Promise<boolean>;

export class HertzBeatAccessChanged extends Error { constructor() { super('HERTZBEAT_ACCESS_CHANGED'); } }
export class HertzBeatCatalogChanged extends Error {}
export type HertzBeatMonitorErrorReason = 'HERTZBEAT_MONITOR_MISMATCH' | 'HERTZBEAT_HISTORY_KEY_CONFLICT' | 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID';
export class HertzBeatMonitorError extends Error {
  constructor(readonly reasonCode: HertzBeatMonitorErrorReason) {
    super('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    this.name = 'HertzBeatMonitorError';
  }
}

const unavailable = (): never => { throw new Error('HERTZBEAT_UPSTREAM_UNAVAILABLE'); };
const mismatch = (): never => { throw new HertzBeatMonitorError('HERTZBEAT_MONITOR_MISMATCH'); };
const historyKeyConflict = (): never => { throw new HertzBeatMonitorError('HERTZBEAT_HISTORY_KEY_CONFLICT'); };
const invalidResponse = (): never => { throw new HertzBeatMonitorError('HERTZBEAT_UPSTREAM_RESPONSE_INVALID'); };
const asObject = (raw: unknown): Record<string, unknown> | undefined => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
const object = (raw: unknown): Record<string, unknown> => asObject(raw) ?? unavailable();
const array = (raw: unknown): unknown[] => Array.isArray(raw) ? raw : unavailable();
const sampleTime = (raw: unknown): number => typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : unavailable();
const switchDisabled = (v: unknown): boolean => v == null || v === '' || v === 'false';
const hertzBeatJobStart = (jobId: unknown): number | undefined => typeof jobId === 'number' && Number.isSafeInteger(jobId) && jobId > 0 ? Math.floor(jobId / 4096) + jobEpochMs : undefined;
const sameHertzBeatMonitor = (a: MonitorIdentity, b: MonitorIdentity): boolean => a.jobId === b.jobId && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt;
const displayText = (v: unknown): string | null => typeof v === 'string' && v.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(v) ? v : null;
const displayNumber = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const displayLatestNumber = (v: unknown): number | string | null => typeof v === 'string' && v.length <= 64 && /^-?\d+(?:\.\d+)?$/u.test(v) ? v : displayNumber(v);

function verifyHertzBeatMonitor(binding: HertzBeatBinding, raw: unknown, display = false): HertzBeatMonitorSnapshot {
  const detail = transportObject(raw), monitor = transportObject(detail.monitor);
  if (monitor.id !== binding.monitorId || monitor.app !== binding.app || monitor.instance !== binding.monitorInstance
    || (!binding.managed && (typeof monitor.gmtUpdate !== 'string' || monitor.gmtUpdate !== monitor.gmtUpdate.trim() || !revisionPattern.test(monitor.gmtUpdate)))
    || (monitor.scrape != null && monitor.scrape !== '' && monitor.scrape !== 'static') || (monitor.type != null && monitor.type !== 0)) return mismatch();
  if (!binding.managed && monitor.gmtUpdate !== binding.monitorRevision) {
    const jobStart = hertzBeatJobStart(monitor.jobId);
    if (!display || jobStart === undefined || jobStart <= binding.verifiedFromMs) return mismatch();
  }
  if (!Array.isArray(detail.params)) return invalidResponse();
  const params = detail.params.map(transportObject);
  const param = (name: string) => { const v = params.filter((p) => p.field === name); if (v.length > 1) return invalidResponse(); return v[0]?.paramValue; };
  const host = param('host'), url = param('url'), contextName = param('contextName');
  const verifiedDirectUrl = url === 'verified' && (binding.app === 'mysql' || binding.app === 'oracle');
  if (typeof host !== 'string' || unbracketHost(host) !== unbracketHost(binding.monitorHost) || param('port') !== String(binding.monitorPort)
    || (!binding.managed && url != null && url !== '' && !verifiedDirectUrl) || !switchDisabled(param('enableSshTunnel')) || !switchDisabled(param('useProxy'))
    || (contextName != null && contextName !== '') || (!binding.managed && binding.database !== undefined && param('database') !== binding.database)) return mismatch();
  return { jobId: monitor.jobId, createdAt: monitor.gmtCreate, updatedAt: monitor.gmtUpdate, status: monitor.status, scheduleType: monitor.scheduleType, intervals: monitor.intervals };
}

export function uniqueDimensions<T extends { dimension: string | null }>(rows: T[]): T[] {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const { dimension } of rows) if (dimension !== null) { if (seen.has(dimension)) duplicates.add(dimension); seen.add(dimension); }
  return rows.map((row) => row.dimension !== null && duplicates.has(row.dimension) ? { ...row, dimension: null } : row);
}

const dimensionValue = (metric: MetricDefinition, raw: unknown): string | null =>
  metric.dimension && typeof raw === 'string' && raw.length && !/[\u0000-\u001f\u007f]/u.test(raw) && metric.readDimension?.(raw) ? raw : null;

function numericValue(metric: MetricDefinition, raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') return unavailable();
  const text = metric.numericType === 'percent' && raw.endsWith('%') ? raw.slice(0, -1) : raw;
  const validator = metric.numericType === 'count' ? /^\d+(?:\.0+)?$/u : /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu;
  if (text !== text.trim() || !validator.test(text)) return unavailable();
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || (metric.numericType === 'count' && !Number.isSafeInteger(value)) || (metric.maximum !== undefined && value > metric.maximum)) return unavailable();
  return value;
}

const stateValue = (metric: MetricDefinition, raw: unknown): string | null => {
  if (typeof raw !== 'string' || !metric.stateValues) return null;
  const name = raw.toUpperCase();
  return Object.hasOwn(metric.stateValues, name) ? metric.stateValues[name] : null;
};

export function staleAfterMs(snapshot: SourceSnapshot): number | null {
  if (snapshot.status === 0 || snapshot.status === 2) return 0;
  if (snapshot.status !== 1 || (snapshot.scheduleType != null && snapshot.scheduleType !== '' && snapshot.scheduleType !== 'interval')) return null;
  const s = snapshot.intervals;
  return typeof s === 'number' && Number.isInteger(s) && s >= 10 && s <= 2147483647 ? s * 3000 : null;
}

export function availability(empty: boolean, time: number, staleLimit: number | null, now: number): HertzBeatMetricLatest['status'] {
  if (empty) return 'empty';
  if (staleLimit === 0 || (staleLimit !== null && now - time > staleLimit)) return 'stale';
  return staleLimit === null || time > now ? 'unknown' : 'available';
}

function fieldIndex(fields: Record<string, unknown>[], name: string, type: number, label: boolean): number {
  const matching = fields.filter((f) => f.name === name);
  if (matching.length !== 1 || matching[0].type !== type || matching[0].label !== label) return unavailable();
  return fields.indexOf(matching[0]);
}

function projectLatest(raw: unknown, binding: HertzBeatBinding, metric: MetricDefinition, snapshot: SourceSnapshot, now: number): HertzBeatMetricLatest {
  const staleLimit = staleAfterMs(snapshot);
  const empty: HertzBeatMetricLatest = { operation: 'latest', status: 'empty', metricId: metric.id, time: null, staleAfterMs: staleLimit, rows: [] };
  if (raw == null) return empty;
  const sample = object(raw);
  if (sample.id !== binding.monitorId || sample.app !== binding.app || sample.metrics !== metric.group) return unavailable();
  const time = sampleTime(sample.time);
  if (!Number.isSafeInteger(binding.verifiedFromMs) || binding.verifiedFromMs <= 0) return unavailable();
  if (time < binding.verifiedFromMs) return binding.managed ? empty : unavailable();
  const fields = array(sample.fields).map(object);
  const metricIndex = fieldIndex(fields, metric.field, metric.nativeType ?? (metric.valueType === 'number' ? 0 : 1), false);
  if ((metric.numericType === 'percent' || metric.numericType === 'duration') && fields[metricIndex].unit !== metric.unit) return unavailable();
  const dimensionId = metric.dimension?.id, dimensionIndex = dimensionId ? fieldIndex(fields, dimensionId, 1, true) : -1;
  const rawRows = sample.valueRows == null ? [] : array(sample.valueRows);
  if (dimensionIndex === -1 && rawRows.length > 1) return unavailable();
  const rows = uniqueDimensions(rawRows.map((rawRow) => {
    const row = object(rawRow), values = array(row.values);
    const label = dimensionValue(metric, asObject(values[dimensionIndex])?.origin);
    const dimension = label !== null && dimensionId && asObject(row.labels)?.[dimensionId] === label ? label : null;
    const origin = object(values[metricIndex]).origin;
    return { dimension, value: metric.valueType === 'state' ? stateValue(metric, origin) : numericValue(metric, origin) };
  }));
  return { ...empty, status: availability(rows.every((r) => r.value === null), time, staleLimit, now), time, rows };
}

function projectDisplayGroup(raw: unknown, binding: HertzBeatBinding, group: NativeGroup, metricId: string, snapshot: SourceSnapshot, now: number): HertzBeatGroupLatest {
  const staleLimit = staleAfterMs(snapshot);
  const empty: HertzBeatGroupLatest = { operation: 'latest-group', metricId, status: 'empty', time: null, staleAfterMs: staleLimit, rows: [] };
  if (raw == null) return empty;
  const sample = object(raw);
  if (sample.id !== binding.monitorId || sample.app !== binding.app || sample.metrics !== group.name) return unavailable();
  const time = sampleTime(sample.time);
  if (time < binding.verifiedFromMs) return binding.managed ? empty : unavailable();
  const rows = uniqueDimensions(array(sample.rows).map((rawRow) => {
    const row = object(rawRow), values = array(row.values);
    if (values.length !== group.columns.length) return unavailable();
    return { dimension: displayText(row.dimension), values: group.columns.map((c, i) => c.type === 0 ? displayLatestNumber(values[i]) : displayText(values[i])) };
  }));
  return { ...empty, status: availability(rows.every((r) => r.values.every((v) => v === null)), time, staleLimit, now), time, rows };
}

function historyDimension(metric: MetricDefinition, key: string): string | null {
  if (!metric.dimension) return null;
  try { return dimensionValue(metric, asObject(JSON.parse(key))?.[metric.dimension.id]); } catch { return null; }
}

function projectHistory(raw: unknown, binding: HertzBeatBinding, metric: MetricDefinition, start: number, end: number): HertzBeatMetricHistory {
  const data = object(raw), field = object(data.field);
  if (data.instance !== binding.monitorInstance || (data.app != null && data.app !== binding.app) || data.metrics !== metric.group || field.name !== metric.field || field.type !== 0) return unavailable();
  const series = uniqueDimensions(Object.entries(object(data.values)).map(([labels, rawPoints]) => ({
    dimension: historyDimension(metric, labels),
    points: array(rawPoints).flatMap((rp) => { const pt = object(rp), time = sampleTime(pt.time); return time < start || time > end ? [] : [{ time, value: numericValue(metric, pt.origin) }]; }).sort((a, b) => a.time - b.time),
  })).filter((g) => g.points.length));
  if (metric.dimension === null && series.length > 1) return unavailable();
  return { operation: 'history', metricId: metric.id, status: series.some((g) => g.points.some((p) => p.value !== null)) ? 'available' : 'empty', series };
}

function projectDisplayHistory(raw: unknown, binding: HertzBeatBinding, metric: { group: NativeGroup; column: NativeColumn }, metricId: string, start: number, end: number): HertzBeatMetricHistory {
  const data = object(raw), field = object(data.field);
  if (data.instance !== binding.monitorInstance || data.app !== binding.app || data.metrics !== metric.group.name || field.name !== metric.column.name || field.type !== 0) return unavailable();
  const series = uniqueDimensions(array(data.series).map((rawSeries) => {
    const group = object(rawSeries);
    const points = array(group.points).flatMap((rp) => {
      const pt = object(rp), time = sampleTime(pt.time);
      if (time < start || time > end) return [];
      const min = displayNumber(pt.min), max = displayNumber(pt.max);
      return [{ time, value: displayNumber(pt.value), ...(min === null ? {} : { min }), ...(max === null ? {} : { max }) }];
    }).sort((a, b) => a.time - b.time);
    return { dimension: displayText(group.dimension), points };
  })).filter((g) => g.points.length);
  return { operation: 'history', metricId, series, status: series.some((g) => g.points.some((p) => p.value !== null)) ? 'available' : 'empty' };
}

function displayGroupMetadata(raw: unknown): NativeGroup {
  const group = object(raw), name = displayText(group.name), label = displayText(group.label);
  if (!name || !label) return unavailable();
  return {
    name, label,
    columns: array(group.columns).map((v) => {
      const f = object(v), fn = displayText(f.name), fl = displayText(f.label);
      if (!fn || !fl || typeof f.type !== 'number' || typeof f.dimension !== 'boolean' || typeof f.history !== 'boolean') return unavailable();
      return { name: fn, label: fl, type: f.type, dimension: f.dimension, unit: displayText(f.unit), history: f.history };
    }),
  };
}

export function createHertzBeatMetricReader(reader: HertzBeatReader, now: () => number = Date.now) {
  const authorized = async (reauth: Reauthorize) => { if (!await reauth()) throw new HertzBeatAccessChanged(); };
  const readBoundMonitor = async (binding: HertzBeatBinding) => verifyHertzBeatMonitor(binding, await reader.read('monitor', { monitorId: binding.monitorId }));

  async function assertExclusiveHistoryKey(binding: HertzBeatBinding): Promise<void> {
    const entries = array(await reader.read('monitorsByApp', { app: binding.app })).map(object);
    if (entries.some((e) => e.app !== binding.app || typeof e.id !== 'number' || typeof e.instance !== 'string')) return invalidResponse();
    const matching = entries.filter((e) => e.instance === binding.monitorInstance);
    if (matching.length > 1) return historyKeyConflict();
    if (matching.length !== 1 || matching[0].id !== binding.monitorId) return mismatch();
  }

  async function readVerified(binding: HertzBeatBinding, reauth: Reauthorize, read: () => Promise<unknown>, historical: boolean) {
    await authorized(reauth);
    const before = await readBoundMonitor(binding);
    if (binding.managed) {
      if (historical) await assertExclusiveHistoryKey(binding);
      const raw = await read();
      await authorized(reauth);
      return { raw, after: before };
    }
    if (historical) { await authorized(reauth); await assertExclusiveHistoryKey(binding); }
    await authorized(reauth);
    const raw = await read();
    await authorized(reauth);
    const after = await readBoundMonitor(binding);
    if (!sameHertzBeatMonitor(before, after)) return mismatch();
    if (historical) { await authorized(reauth); await assertExclusiveHistoryKey(binding); }
    await authorized(reauth);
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

  async function readDisplay(reauth: Reauthorize, read: () => Promise<unknown>, revision?: string) {
    await authorized(reauth);
    const raw = await read();
    await authorized(reauth);
    return displayResult(raw, revision);
  }

  async function readEditedSummary(binding: HertzBeatBinding, before: HertzBeatMonitorSnapshot, approved: ReadonlyMap<string, MetricDefinition>) {
    const catalog = displayResult(await reader.read('displayCatalog', { monitorId: binding.monitorId }));
    if (!sameHertzBeatMonitor(before, catalog.monitor)) return unavailable();
    const groups = array(catalog.data).map(displayGroupMetadata).sort((l, r) => Number(approved.has(r.name)) - Number(approved.has(l.name))).slice(0, 3);
    return Promise.allSettled(groups.map(async (original) => {
      const groupId = displayId(original.name);
      const { data, monitor } = displayResult(await reader.read('latestGroup', { monitorId: binding.monitorId, group: groupId, catalogRevision: catalog.catalogRevision }), catalog.catalogRevision);
      if (!sameHertzBeatMonitor(before, monitor)) return unavailable();
      if (data == null) return { status: 'empty', time: null } as const;
      const { group: rawGroup, sample } = object(data), group = displayGroupMetadata(rawGroup);
      if (group.name !== original.name) return unavailable();
      const projected = projectDisplayGroup(sample, binding, group, groupId, before, now());
      return projected.rows.some((r) => r.values.some((v, i) => v !== null && !group.columns[i].dimension)) ? projected : { status: 'empty', time: null } as const;
    }));
  }

  async function monitoringSummary(binding: HertzBeatBinding): Promise<Pick<HertzBeatMonitoringSummaryItem, 'task' | 'sample' | 'sampleAt'>> {
    const unknown = { sample: 'unknown', sampleAt: null } as const;
    const checked = async () => verifyHertzBeatMonitor(binding, await reader.read('monitor', { monitorId: binding.monitorId }), true);
    const before = await checked();
    const task: HertzBeatMonitoringSummaryItem['task'] = before.status === 1 ? 'up' : before.status === 2 ? 'down' : before.status === 0 ? 'paused' : 'unknown';
    const groups = new Map<string, MetricDefinition>();
    for (const { id } of describeHertzBeatMetrics(binding.app, false)) { const m = findHertzBeatMetric(binding.app, id); if (m && !groups.has(m.group)) groups.set(m.group, m); }
    try {
      const reads = binding.managed || before.updatedAt === binding.monitorRevision
        ? await Promise.allSettled([...groups.values()].map(async (m) => projectLatest(await reader.read('latest', { monitorId: binding.monitorId, group: m.group }), binding, m, before, now())))
        : await readEditedSummary(binding, before, groups).catch(() => []);
      const after = binding.managed ? before : await checked();
      if (!binding.managed && (!sameHertzBeatMonitor(before, after) || before.status !== after.status || before.scheduleType !== after.scheduleType || before.intervals !== after.intervals)) return { task: 'unknown', ...unknown };
      const time = now();
      const newest = reads.flatMap((r) => r.status === 'fulfilled' && r.value.status !== 'empty' && r.value.time !== null && r.value.time <= time ? [r.value.time] : []).reduce<number | null>((a, b) => a === null ? b : Math.max(a, b), null);
      if (newest === null) return { task, ...unknown, sample: reads.length && reads.every((r) => r.status === 'fulfilled' && r.value.status === 'empty') ? 'empty' : 'unknown' };
      const staleLimit = staleAfterMs(after);
      return { task, sampleAt: newest, sample: staleLimit === null ? 'unknown' : time - newest > staleLimit || staleLimit === 0 ? 'stale' : 'fresh' };
    } catch { return { task: 'unknown', ...unknown }; }
  }

  return {
    monitoringSummary,
    assertExclusiveHistoryKey,
    async assertBoundMonitor(binding: HertzBeatBinding): Promise<void> { await readBoundMonitor(binding); },

    async catalog(binding: HertzBeatBinding, reauthorize: Reauthorize, options?: { approvedOnly?: true }) {
      const { data, catalogRevision, summary } = await readDisplay(reauthorize, () => reader.read('displayCatalog', { monitorId: binding.monitorId, ...(options?.approvedOnly ? { approvedOnly: true } : {}) }));
      if (!Value.Check(HertzBeatMonitorCard, summary) || summary.id !== binding.monitorId) return unavailable();
      return { ...describeNativeDisplay(array(data).map(displayGroupMetadata)), catalogRevision, monitor: summary };
    },

    async query(binding: HertzBeatBinding, query: HertzBeatMetricQuery, reauthorize: Reauthorize, options?: { approvedOnly?: true }) {
      if (query.operation === 'latest-group') {
        if (!nativeDisplayGroupIdPattern.test(query.metricId)) return undefined;
        const { data, monitor } = await readDisplay(reauthorize, () => reader.read('latestGroup', { monitorId: binding.monitorId, group: query.metricId, catalogRevision: query.catalogRevision, ...(options?.approvedOnly ? { approvedOnly: true } : {}) }), query.catalogRevision);
        if (data == null) return undefined;
        const { group: rawGroup, sample } = object(data), group = displayGroupMetadata(rawGroup);
        if (displayId(group.name) !== query.metricId) return unavailable();
        return projectDisplayGroup(sample, binding, group, query.metricId, { status: monitor.status, scheduleType: monitor.scheduleType, intervals: monitor.intervals }, now());
      }
      const metric = findHertzBeatMetric(binding.app, query.metricId);
      if (query.operation === 'latest') {
        if (!metric) return undefined;
        const { raw, after } = await readVerified(binding, reauthorize, () => reader.read('latest', { monitorId: binding.monitorId, group: metric.group }), false);
        return projectLatest(raw, binding, metric, after, now());
      }
      const historyFromMs = binding.historyFromMs;
      if (historyFromMs === undefined) return undefined;
      const nativeId = metric?.history && rangeMs[query.range] > rangeMs['1d'] ? nativeMetricId(metric.group, metric.field) : query.metricId;
      if (nativeDisplayMetricIdPattern.test(nativeId)) {
        const approvedOnly = Boolean(metric || options?.approvedOnly), revision = metric ? undefined : query.catalogRevision;
        const { data } = await readDisplay(reauthorize, () => reader.read('historyColumn', { monitorId: binding.monitorId, metricId: nativeId, range: query.range, ...(revision !== undefined ? { catalogRevision: revision } : {}), ...(approvedOnly ? { approvedOnly: true } : {}) }), revision);
        if (data == null) return undefined;
        const { group: rawGroup, column: rawName, sample } = object(data), group = displayGroupMetadata(rawGroup);
        const column = group.columns.find((c) => c.name === rawName && c.type === 0 && c.history);
        if (!column || nativeMetricId(group.name, column.name) !== nativeId) return unavailable();
        const end = now();
        return projectDisplayHistory(sample, binding, { group, column }, query.metricId, Math.max(historyFromMs, end - rangeMs[query.range]), end);
      }
      if (!metric?.history) return undefined;
      const { raw } = await readVerified(binding, reauthorize, () => reader.read('history', { app: binding.app, instance: binding.monitorInstance, group: metric.group, field: metric.field, range: query.range }), true);
      const end = now();
      return projectHistory(raw, binding, metric, Math.max(historyFromMs, end - rangeMs[query.range]), end);
    },

    async evidence(binding: HertzBeatBinding, metricId: string, startMs: number, endMs: number, reauthorize: Reauthorize) {
      await authorized(reauthorize);
      const metric = findHertzBeatAlertMetric(binding.app, metricId);
      if (!metric || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs <= 0 || endMs < startMs) return undefined;
      const reference = { sourceId: binding.sourceId, monitorId: binding.monitorId, metricId, unit: metric.unit, startMs, endMs };
      const unsupported = { ...reference, status: 'unsupported' as const, coverage: 'unsupported' as const, series: [] as HertzBeatMetricHistory['series'] };
      if (!metric.history || binding.historyFromMs === undefined || startMs < binding.historyFromMs || endMs > now() || endMs - startMs > rangeMs['1d']) {
        return { ...unsupported, reason: 'HERTZBEAT_WINDOW_OUTSIDE_BINDING' };
      }
      const { raw } = await readVerified(binding, reauthorize, () => reader.read('historyWindow', { app: binding.app, instance: binding.monitorInstance, monitorId: binding.monitorId, group: metric.group, field: metric.field, startMs, endMs }), true);
      const { coverage } = object(raw);
      if (coverage === 'unsupported') return { ...unsupported, reason: 'HERTZBEAT_ABSOLUTE_WINDOW_UNAVAILABLE' };
      if (coverage !== 'observed' && coverage !== 'partial') return unavailable();
      const history = projectHistory(raw, binding, metric, startMs, endMs);
      return { ...reference, coverage, status: coverage === 'partial' ? 'partial' as const : history.status, series: history.series, ...(coverage === 'partial' ? { reason: 'HERTZBEAT_ABSOLUTE_WINDOW_PARTIAL' } : {}) };
    },
  };
}
