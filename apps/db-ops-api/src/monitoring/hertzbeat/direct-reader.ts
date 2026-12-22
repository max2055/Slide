import { createHash } from 'node:crypto';
import type { HertzBeatBinding, HertzBeatMetricApp } from './bindings.js';
import {
  catalogApp,
  isAllowedHertzBeatApp,
  isServerApp,
} from './app-profiles.js';
import {
  isSafeHertzBeatAppName,
  type HertzBeatClient,
  type HertzBeatMonitorDetail,
  type HertzBeatResult,
} from './client.js';
import { hertzBeatMetricRanges, type HertzBeatMetricRange, type HertzBeatMonitorCard } from './contract.js';
import { readAlertRuleBindings, type AlertRuleBinding } from './events-source.js';
import { describeHertzBeatMetrics, findHertzBeatAlertMetric, findHertzBeatMetric, type MetricDefinition } from './metric-catalog.js';
import {
  displayId,
  nativeDisplayGroupIdPattern,
  nativeDisplayMetricIdPattern,
  nativeDisplayTemplate,
  nativeMetricId,
  type NativeColumn,
  type NativeGroup,
} from './native-display-catalog.js';
import { platformAlertExpression, readHertzBeatPlatformBindings, type HertzBeatPlatformBinding } from './platform-alerts.js';
import { unbracketHost } from './bindings.js';
import { object, type HertzBeatOperation, type HertzBeatReadArguments, type HertzBeatReader } from './transport.js';

const RETAINED_MONITOR_FIELDS = [
  'id', 'app', 'instance', 'intervals', 'status', 'scheduleType', 'scrape', 'type', 'jobId', 'gmtCreate', 'gmtUpdate',
] as const;
const RETAINED_PARAMS = new Set(['host', 'port', 'database', 'enableSshTunnel', 'useProxy', 'contextName', 'url']);
const RETAINED_ALERT_LABELS = ['defineid', 'instance', 'severity', 'alertname', 'db_name', 'state', 'mounted', 'descr', 'ifIndex', '__monitor_id__', '__app__'] as const;
const RETAINED_NATIVE_ALERTS = ['id', 'fingerprint', 'status', 'startAt', 'activeAt', 'endAt'] as const;
const DAY_MS = 24 * 60 * 60_000;
const RAW_HISTORY_LIMIT = 20_000;
const DUCKDB_ROLLUP_TARGET_POINTS = 800;
export const APP_DEFINE_CACHE_TTL_MS = 60_000;
export const MONITOR_DETAIL_CACHE_TTL_MS = 3_000;
const MAX_DEFINE_CACHE_ENTRIES = 256;
const MAX_DETAIL_CACHE_ENTRIES = 1_024;
const MAX_DEFINE_RAW_GROUPS = 256;
const MAX_DEFINE_RAW_FIELDS = 256;
const MAX_DEFINE_GROUPS = 96;
const MAX_DEFINE_COLUMNS = 96;
const SAFE_TEMPLATE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const SENSITIVE_FIELD_SUBSTRING = /password|passwd|passphrase|authentication|authstring|credential|secret|token|apikey|accesskey|privatekey|authorization|cookie|community|command|cmdline|argv|sqltext|sqlfulltext|digesttext|sqlquery|querytext|processargs|statementtext|payload/iu;
const SENSITIVE_FIELD_EXACT = /^(?:access|auth|bearer|cmd|command|dsn|hash|jwt|key|pwd|query|sql|statement|text|userpassword)$/iu;

/**
 * Internal/sensitive groups excluded from Tier 1 detail-page display catalogs by default.
 * Internal callers (database-snapshots.ts, report-monitoring.ts) pass `approvedOnly: true`
 * to read the stable static native-display-catalog.ts contract without being filtered here.
 */
export const HIDDEN_DISPLAY_GROUP_IDS: ReadonlySet<string> = new Set([
  'session-snapshot',
  'workload-rank',
  'slow-sql',
  'slow-query',
  'account-expiry',
]);

export interface DirectNativeColumn extends NativeColumn {
  history: boolean;
}
export interface DirectNativeGroup {
  name: string;
  label: string;
  columns: DirectNativeColumn[];
}
export interface ParsedDefineGroup extends NativeGroup {
  priority: number;
  visible: boolean;
}

interface TtlEntry<T> {
  value: T;
  expiresAt: number;
}

interface ClientCacheBucket {
  defineValues: Map<string, TtlEntry<readonly ParsedDefineGroup[]>>;
  defineInFlight: Map<string, Promise<HertzBeatResult<readonly ParsedDefineGroup[]>>>;
  detailValues: Map<number, TtlEntry<HertzBeatMonitorDetail>>;
  detailInFlight: Map<number, Promise<HertzBeatResult<HertzBeatMonitorDetail>>>;
}

interface ReaderCacheState {
  generation: number;
  buckets: WeakMap<HertzBeatClient, ClientCacheBucket>;
}

const cacheStates = new WeakMap<DirectHertzBeatReaderCache, ReaderCacheState>();

export interface DirectHertzBeatReaderCache {
  clear(): void;
}

export function createDirectHertzBeatReaderCache(): DirectHertzBeatReaderCache {
  const state: ReaderCacheState = {
    generation: 0,
    buckets: new WeakMap(),
  };
  const cache: DirectHertzBeatReaderCache = {
    clear() {
      state.generation += 1;
      state.buckets = new WeakMap();
    },
  };
  cacheStates.set(cache, state);
  return cache;
}

function getCacheState(cache: DirectHertzBeatReaderCache): ReaderCacheState {
  const state = cacheStates.get(cache);
  if (!state) throw new Error('HERTZBEAT_CACHE_INVALID');
  return state;
}

function getClientBucket(state: ReaderCacheState, client: HertzBeatClient): ClientCacheBucket {
  let bucket = state.buckets.get(client);
  if (!bucket) {
    bucket = {
      defineValues: new Map(),
      defineInFlight: new Map(),
      detailValues: new Map(),
      detailInFlight: new Map(),
    };
    state.buckets.set(client, bucket);
  }
  return bucket;
}

function pruneTtlMap<K, V>(map: Map<K, TtlEntry<V>>, currentTime: number, maxEntries: number): void {
  if (map.size < maxEntries) return;
  for (const [key, entry] of map) {
    if (entry.expiresAt <= currentTime) map.delete(key);
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('ABORTED'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { reject(signal.reason ?? new Error('ABORTED')); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('HERTZBEAT_RESPONSE_INVALID');
  return value;
}

function pick(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  const value = object(raw);
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
}

export function textValue(value: unknown, max: number): string | undefined {
  if (typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)) return value;
  return undefined;
}

export function formatLocalTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/u.exec(raw);
  if (!parts) return null;
  const [, date, time] = parts;
  const calendar = new Date(`${date}T${time}Z`);
  return Number.isFinite(calendar.getTime()) && calendar.toISOString().startsWith(`${date}T${time}`)
    ? `${date} ${time}`
    : null;
}

export function displayNumber(raw: unknown, unit?: string | null): number | null {
  if (typeof raw !== 'string') return null;
  const value = unit === '%' && raw.endsWith('%') ? raw.slice(0, -1) : raw;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value)) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function displayLatestNumber(raw: unknown, unit: string | null): string | number | null {
  const num = displayNumber(raw, unit);
  if (num === null || typeof raw !== 'string') return num;
  return raw.length <= 64 && /^-?\d+(?:\.\d+)?$/u.test(raw) && String(num) !== raw ? raw : num;
}

export function upstreamHistoryRange(range: HertzBeatMetricRange): string {
  return range.endsWith('d') || range.endsWith('w') ? range.toUpperCase() : range;
}

export function displayDimension(group: NativeGroup, labels: Record<string, unknown>): string | null {
  const values = group.columns
    .filter((column) => column.dimension)
    .map((column) => textValue(labels[column.name], 1024));
  return values.length && values.every((value) => value && value !== '&nbsp;') ? values.join(' · ') : null;
}

function noIdentityOverrides(raw: unknown): boolean {
  if (raw == null) return true;
  const names = Array.isArray(raw) ? raw.map((entry) => object(entry).name ?? object(entry).key) : Object.keys(object(raw));
  return !names.some((name) => ['defineid', 'instance', '__monitor_id__'].includes(String(name)));
}

function approvesThreshold(tail: string, metric: MetricDefinition): boolean {
  if (metric.field === '__available__') return tail.trim() === 'equals(__available__,"down")';
  const parts = tail.trim().split(/\s*&&\s*/u);
  if (parts.length > 2) return false;
  const numeric = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:[<>]=?|[!=]=)\s*-?\d+(?:\.\d+)?$/u.exec(parts[0]);
  const state = /^equals\(([a-zA-Z_][a-zA-Z0-9_]*),\s*"([^"\\]{1,64})"\)$/u.exec(parts[0]);
  if (!(numeric?.[1] === metric.field || (state?.[1] === metric.field && metric.valueType === 'state'))) return false;
  if (parts.length === 1) return true;
  const label = /^equals\(([a-zA-Z_][a-zA-Z0-9_]*),\s*"([^"\\]{1,256})"\)$/u.exec(parts[1]);
  return Boolean(label && label[1] === metric.dimension?.id && metric.readDimension?.(label[2]));
}

function projectAlert(raw: unknown): Record<string, unknown> {
  const source = object(raw);
  const rawLabels = source.labels == null ? {} : object(source.labels);
  const labels = Object.hasOwn(rawLabels, '__source__') ? {} : pick(rawLabels, RETAINED_ALERT_LABELS);
  return {
    ...pick(raw, RETAINED_NATIVE_ALERTS),
    labels: Object.fromEntries(Object.entries(labels).flatMap(([key, value]) => {
      const text = textValue(value, 240);
      if (text !== undefined) return [[key, text]];
      if (key === '__monitor_id__') return [[key, 'invalid']];
      if (key === '__app__') return [[key, '!invalid']];
      return [];
    })),
  };
}

function projectMonitorCard(raw: unknown, binding: HertzBeatBinding): HertzBeatMonitorCard {
  const monitor = object(raw);
  const rawName = textValue(monitor.name, 100)?.trim() ?? null;
  const hasBoundEndpoint = rawName
    ? [binding.monitorHost, binding.resourceHost, binding.monitorInstance]
      .some((target) => rawName.toLowerCase().includes(unbracketHost(target).toLowerCase()))
    : false;
  const safeName = rawName && !hasBoundEndpoint && !/password|passphrase|credential|private.?key|secret|token/iu.test(rawName)
    ? rawName
    : null;
  const schedule = monitor.scheduleType;
  const intervals = monitor.intervals;
  return {
    id: binding.monitorId,
    name: safeName,
    intervalSeconds: (schedule == null || schedule === '' || schedule === 'interval')
      && typeof intervals === 'number' && Number.isInteger(intervals) && intervals >= 10 && intervals <= 2_147_483_647
      ? intervals
      : null,
    status: monitor.status === 1 ? 'up' : monitor.status === 2 ? 'down' : monitor.status === 0 ? 'paused' : 'unknown',
    instance: binding.monitorInstance.slice(0, 100),
    createdAt: formatLocalTime(monitor.gmtCreate),
    updatedAt: formatLocalTime(monitor.gmtUpdate),
  };
}

function jdbcValue(raw: unknown, binding: HertzBeatBinding): '' | 'verified' | 'configured' {
  if (raw == null || raw === '') return '';
  const prefix = binding.app === 'mysql' ? 'jdbc:mysql://' : binding.app === 'oracle' ? 'jdbc:oracle:thin:@//' : '';
  if (typeof raw !== 'string' || !prefix || !raw.startsWith(prefix) || !binding.database) return 'configured';
  const target = raw.slice(prefix.length);
  const expectedHost = binding.monitorHost.includes(':') ? `[${unbracketHost(binding.monitorHost)}]` : binding.monitorHost;
  return target === `${expectedHost}:${binding.monitorPort}/${binding.database}` ? 'verified' : 'configured';
}

export function isSensitiveFieldName(name: string): boolean {
  return SENSITIVE_FIELD_SUBSTRING.test(name.replace(/[_-]/gu, '')) || SENSITIVE_FIELD_EXACT.test(name.toLowerCase());
}

export function resolveI18nLabel(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of ['zh-CN', 'zh_CN', 'en-US', 'en_US', 'en']) {
    const candidate = textValue(record[key], 128)?.trim();
    if (candidate) return candidate;
  }
  return undefined;
}

function uniqueDisplayIds(entries: readonly Record<string, unknown>[], key: string): Set<string> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const rawName = entry[key];
    if (typeof rawName !== 'string' || !SAFE_TEMPLATE_IDENTIFIER.test(rawName)) continue;
    const id = displayId(rawName);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const unique = new Set<string>();
  for (const [id, count] of counts) {
    if (count === 1) unique.add(id);
  }
  return unique;
}

/**
 * Parses a HertzBeat `/api/apps/:app/define` payload into validated, priority-sorted groups.
 * Returns `null` when the payload is malformed or does not match `expectedApp`.
 */
export function parseAppDefineGroups(
  raw: unknown,
  expectedApp: string,
  fallbackGroups: readonly NativeGroup[] = [],
): ParsedDefineGroup[] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const definition = raw as Record<string, unknown>;
  if (definition.app !== expectedApp) return null;
  if (!Array.isArray(definition.metrics) || definition.metrics.length === 0 || definition.metrics.length > MAX_DEFINE_RAW_GROUPS) {
    return null;
  }
  const rawMetrics: Record<string, unknown>[] = [];
  for (const entry of definition.metrics) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    rawMetrics.push(entry as Record<string, unknown>);
  }
  const fallbackByName = new Map(fallbackGroups.map((group) => [group.name, group]));
  const uniqueGroups = uniqueDisplayIds(rawMetrics, 'name');
  const parsed: Array<{ group: ParsedDefineGroup; index: number }> = [];

  for (let index = 0; index < rawMetrics.length; index++) {
    const metric = rawMetrics[index];
    const name = metric.name;
    if (typeof name !== 'string' || !SAFE_TEMPLATE_IDENTIFIER.test(name)) continue;
    const groupId = displayId(name);
    if (!nativeDisplayGroupIdPattern.test(groupId) || !uniqueGroups.has(groupId)) continue;
    if (!Array.isArray(metric.fields) || metric.fields.length === 0 || metric.fields.length > MAX_DEFINE_RAW_FIELDS) continue;

    const rawFields: Record<string, unknown>[] = [];
    for (const entry of metric.fields) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      rawFields.push(entry as Record<string, unknown>);
    }
    const uniqueFields = uniqueDisplayIds(rawFields, 'field');
    const fallbackGroup = fallbackByName.get(name);
    const fallbackCols = fallbackGroup ? new Map(fallbackGroup.columns.map((col) => [col.name, col])) : undefined;
    const columns: NativeColumn[] = [];

    for (const field of rawFields) {
      const fieldName = field.field;
      if (typeof fieldName !== 'string' || !SAFE_TEMPLATE_IDENTIFIER.test(fieldName)) continue;
      if (isSensitiveFieldName(fieldName)) continue;
      const colId = displayId(fieldName);
      if (!nativeDisplayGroupIdPattern.test(colId) || !uniqueFields.has(colId)) continue;
      const type = typeof field.type === 'number' && Number.isInteger(field.type) ? field.type : 1;
      if (type === 0 && nativeMetricId(name, fieldName).length > 64) continue;
      const dimension = field.label === true;
      const unit = typeof field.unit === 'string' ? (textValue(field.unit.trim(), 32) || null) : null;
      const label = resolveI18nLabel(field.i18n) ?? fallbackCols?.get(fieldName)?.label ?? fieldName;
      columns.push({ name: fieldName, label, type, dimension, unit });
      if (columns.length >= MAX_DEFINE_COLUMNS) break;
    }
    if (columns.length === 0) continue;

    const priority = typeof metric.priority === 'number' && Number.isFinite(metric.priority)
      ? metric.priority
      : Number.MAX_SAFE_INTEGER;
    const visible = metric.visible !== false;
    const label = resolveI18nLabel(metric.i18n) ?? fallbackGroup?.label ?? name;
    parsed.push({ group: { name, label, columns, priority, visible }, index });
  }

  if (parsed.length === 0) return null;
  parsed.sort((left, right) => left.group.priority - right.group.priority || left.index - right.index);
  return parsed.map((entry) => entry.group);
}

/**
 * Fetches and caches parsed template groups for `app` (default 60s TTL + in-flight dedup).
 * Only validates identifier safety so Tier 2 (#1196) can reuse it; Tier 1 callers must enforce
 * `isAllowedHertzBeatApp(app)` before invoking.
 */
export async function getAppDefineGroups(
  client: HertzBeatClient,
  app: string,
  options: {
    cache: DirectHertzBeatReaderCache;
    now?: () => number;
    ttlMs?: number;
    signal?: AbortSignal;
    fallbackGroups?: readonly NativeGroup[];
  },
): Promise<HertzBeatResult<readonly ParsedDefineGroup[]>> {
  if (!isSafeHertzBeatAppName(app)) {
    return { kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' };
  }
  const { cache, now = Date.now, ttlMs = APP_DEFINE_CACHE_TTL_MS, signal, fallbackGroups } = options;
  if (signal?.aborted) throw signal.reason ?? new Error('ABORTED');
  const state = getCacheState(cache);
  const bucket = getClientBucket(state, client);
  const currentTime = now();
  const cached = bucket.defineValues.get(app);
  if (cached && cached.expiresAt > currentTime) {
    return { kind: 'found', data: cached.value };
  }
  if (cached) bucket.defineValues.delete(app);

  let pending = bucket.defineInFlight.get(app);
  if (!pending) {
    const generation = state.generation;
    // Do not bind a single caller's AbortSignal to the shared upstream request.
    pending = client.getAppDefine(app).then<HertzBeatResult<readonly ParsedDefineGroup[]>>((result) => {
      if (result.kind !== 'found') return result;
      const groups = parseAppDefineGroups(result.data, app, fallbackGroups);
      if (!groups) return { kind: 'upstream_unavailable', reason: 'DEFINE_INVALID' };
      if (state.generation === generation && state.buckets.get(client) === bucket && ttlMs > 0) {
        const storedAt = now();
        pruneTtlMap(bucket.defineValues, storedAt, MAX_DEFINE_CACHE_ENTRIES);
        bucket.defineValues.set(app, { value: groups, expiresAt: storedAt + ttlMs });
      }
      return { kind: 'found', data: groups };
    }).finally(() => {
      if (bucket.defineInFlight.get(app) === pending) {
        bucket.defineInFlight.delete(app);
      }
    });
    bucket.defineInFlight.set(app, pending);
    void pending.catch(() => undefined);
  }
  return awaitWithSignal(pending, signal);
}

/**
 * Fetches and caches `GET /api/monitor/:id` by `monitorId` (default 3s TTL + in-flight dedup).
 * Reusable by Tier 2 (#1196) without requiring a Tier 1 `HertzBeatBinding`.
 * Failures (including `not_found`) are never cached.
 */
export async function getCachedMonitorDetail(
  client: HertzBeatClient,
  monitorId: number,
  options: {
    cache: DirectHertzBeatReaderCache;
    now?: () => number;
    ttlMs?: number;
    signal?: AbortSignal;
  },
): Promise<HertzBeatResult<HertzBeatMonitorDetail>> {
  const { cache, now = Date.now, ttlMs = MONITOR_DETAIL_CACHE_TTL_MS, signal } = options;
  if (signal?.aborted) throw signal.reason ?? new Error('ABORTED');
  const state = getCacheState(cache);
  const bucket = getClientBucket(state, client);
  const currentTime = now();
  const cached = bucket.detailValues.get(monitorId);
  if (cached && cached.expiresAt > currentTime) {
    return { kind: 'found', data: cached.value };
  }
  if (cached) bucket.detailValues.delete(monitorId);

  let pending = bucket.detailInFlight.get(monitorId);
  if (!pending) {
    const generation = state.generation;
    pending = client.getMonitor(monitorId).then((result) => {
      if (result.kind === 'found' && state.generation === generation && state.buckets.get(client) === bucket && ttlMs > 0) {
        const storedAt = now();
        pruneTtlMap(bucket.detailValues, storedAt, MAX_DETAIL_CACHE_ENTRIES);
        bucket.detailValues.set(monitorId, { value: result.data, expiresAt: storedAt + ttlMs });
      }
      return result;
    }).finally(() => {
      if (bucket.detailInFlight.get(monitorId) === pending) {
        bucket.detailInFlight.delete(monitorId);
      }
    });
    bucket.detailInFlight.set(monitorId, pending);
    void pending.catch(() => undefined);
  }
  return awaitWithSignal(pending, signal);
}

export function computeCatalogRevision(app: string, groups: readonly DirectNativeGroup[]): string {
  return createHash('sha256').update(JSON.stringify({ app, groups })).digest('hex');
}

export function stampCatalogHistory(groups: readonly NativeGroup[], historyEnabled: boolean): DirectNativeGroup[] {
  return groups.map((group) => ({
    name: group.name,
    label: group.label,
    columns: group.columns.map((column) => ({
      ...column,
      history: column.type === 0 && historyEnabled,
    })),
  }));
}

function staticCatalog(
  app: HertzBeatMetricApp,
  historyEnabled: boolean,
  includeHidden = true,
): { groups: DirectNativeGroup[]; revision: string } {
  const template = nativeDisplayTemplate(catalogApp(app));
  const selected = includeHidden
    ? template.groups
    : template.groups.filter((group) => !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(group.name)));
  const groups = stampCatalogHistory(selected, historyEnabled);
  return { groups, revision: computeCatalogRevision(app, groups) };
}

export type HertzBeatReadFailureKind = 'auth_failed' | 'upstream_unavailable';

function classifyUpstreamReasonCode(reason: string | undefined): string {
  if (!reason) return 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
  if (reason === 'HERTZBEAT_ORIGIN_DENIED' || reason === 'HERTZBEAT_ORIGIN_INVALID') {
    return 'HERTZBEAT_ORIGIN_POLICY_DENIED';
  }
  if (reason === 'HERTZBEAT_ORIGIN_DNS_FAILED') {
    return 'HERTZBEAT_ORIGIN_DNS_FAILED';
  }
  if (/^HTTP_5\d\d$/u.test(reason)) return 'HERTZBEAT_UPSTREAM_HTTP_5XX';
  if (/^HTTP_4\d\d$/u.test(reason)) return 'HERTZBEAT_UPSTREAM_HTTP_4XX';
  if (
    reason === 'BODY_UNREADABLE'
    || reason === 'LOGIN_PAYLOAD_INVALID'
    || reason.endsWith('_INVALID')
    || reason.startsWith('UPSTREAM_CODE_')
  ) {
    return 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID';
  }
  return 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
}

export class HertzBeatReadError extends Error {
  constructor(
    readonly failureKind: HertzBeatReadFailureKind,
    readonly reasonCode: string,
  ) {
    super('HERTZBEAT_READ_UNAVAILABLE');
    this.name = 'HertzBeatReadError';
  }
}

function unwrap<T>(result: HertzBeatResult<T>, onNotFound?: () => void): T {
  if (result.kind === 'found') return result.data;
  if (result.kind === 'not_found') {
    onNotFound?.();
    throw new Error('HERTZBEAT_MONITOR_NOT_FOUND');
  }
  if (result.kind === 'auth_failed') {
    throw new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED');
  }
  throw new HertzBeatReadError('upstream_unavailable', classifyUpstreamReasonCode(result.reason));
}

export interface DirectHertzBeatReaderOptions {
  client: HertzBeatClient;
  sourceId: string;
  bindings: () => Promise<readonly HertzBeatBinding[]> | readonly HertzBeatBinding[];
  signal?: AbortSignal;
  now?: () => number;
  allowMappedAlerts?: boolean;
  onMonitorNotFound?: (monitorId: number) => void;
  readAlertRules?: (bindings: readonly HertzBeatBinding[]) => Promise<readonly AlertRuleBinding[]>;
  env?: NodeJS.ProcessEnv;
  cache?: DirectHertzBeatReaderCache;
  defineCacheTtlMs?: number;
  monitorDetailCacheTtlMs?: number;
}

/**
 * In-process HertzBeatReader adapter fulfilling all 12 HertzBeatReadArguments operations
 * directly against HertzBeat REST API without the separate hertzbeat-reader daemon,
 * SHA-256 /define fingerprint lock, or strict gmtUpdate pinning.
 */
export function createDirectHertzBeatReader(options: DirectHertzBeatReaderOptions): HertzBeatReader {
  const {
    client,
    sourceId,
    signal,
    now = Date.now,
    onMonitorNotFound,
    defineCacheTtlMs = APP_DEFINE_CACHE_TTL_MS,
    monitorDetailCacheTtlMs = MONITOR_DETAIL_CACHE_TTL_MS,
  } = options;
  const cache = options.cache ?? createDirectHertzBeatReaderCache();
  const env = options.env ?? process.env;

  async function currentBindings(): Promise<readonly HertzBeatBinding[]> {
    const all = await options.bindings();
    return all.filter((b) => b.sourceId === sourceId);
  }

  async function requireBindingByMonitor(monitorId: number): Promise<HertzBeatBinding> {
    const all = await currentBindings();
    const binding = all.find((b) => b.monitorId === monitorId);
    if (!binding) throw new Error('HERTZBEAT_READ_INVALID');
    return binding;
  }

  async function fetchMonitorDetail(binding: HertzBeatBinding, useCache = true): Promise<HertzBeatMonitorDetail> {
    const result = useCache
      ? await getCachedMonitorDetail(client, binding.monitorId, {
        cache,
        now,
        ttlMs: monitorDetailCacheTtlMs,
        signal,
      })
      : await client.getMonitor(binding.monitorId, signal);
    return unwrap(result, () => onMonitorNotFound?.(binding.monitorId));
  }

  async function resolveCatalog(
    binding: HertzBeatBinding,
    approvedOnly: boolean,
  ): Promise<{ groups: DirectNativeGroup[]; revision: string }> {
    const historyEnabled = binding.historyFromMs !== undefined;
    if (approvedOnly) {
      return staticCatalog(binding.app, historyEnabled, true);
    }
    if (!isAllowedHertzBeatApp(binding.app)) {
      throw new Error('HERTZBEAT_READ_INVALID');
    }
    const fallbackGroups = nativeDisplayTemplate(catalogApp(binding.app)).groups;
    const defined = await getAppDefineGroups(client, binding.app, {
      cache,
      now,
      ttlMs: defineCacheTtlMs,
      signal,
      fallbackGroups,
    });
    if (defined.kind === 'found') {
      const visible = defined.data
        .filter((group) => group.visible && !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(group.name)))
        .slice(0, MAX_DEFINE_GROUPS);
      const groups = stampCatalogHistory(visible, historyEnabled);
      return { groups, revision: computeCatalogRevision(binding.app, groups) };
    }
    return staticCatalog(binding.app, historyEnabled, false);
  }

  function snapshotFromDetail(detail: HertzBeatMonitorDetail) {
    const m = detail.monitor;
    return {
      jobId: m.jobId ?? null,
      createdAt: m.gmtCreate ?? null,
      updatedAt: m.gmtUpdate ?? null,
      status: m.status ?? null,
      scheduleType: m.scheduleType ?? 'interval',
      intervals: m.intervals ?? null,
    };
  }

  function projectSafeMonitor(detail: HertzBeatMonitorDetail, binding: HertzBeatBinding) {
    return {
      monitor: pick(detail.monitor, RETAINED_MONITOR_FIELDS),
      params: detail.params
        .filter((p) => typeof p.field === 'string' && RETAINED_PARAMS.has(p.field))
        .map((p) => ({
          field: p.field,
          paramValue: p.field === 'url'
            ? jdbcValue(p.paramValue, binding)
            : p.field === 'contextName'
              ? (p.paramValue == null || p.paramValue === '' ? '' : 'configured')
              : p.paramValue == null ? null : (textValue(p.paramValue, 253) ?? 'invalid'),
        })),
    };
  }

  function appMetrics(app: HertzBeatMetricApp, group: string): MetricDefinition[] {
    return describeHertzBeatMetrics(app, true)
      .map((m) => findHertzBeatMetric(app, m.id)!)
      .filter((m) => m.group === group);
  }

  function verifyPlatformTask(detail: HertzBeatMonitorDetail, binding: HertzBeatPlatformBinding) {
    const task = object(detail.monitor);
    const assigned = new Map(detail.params.map((p) => [p.field, p.paramValue]));
    if (
      task.id !== binding.monitorId
      || task.app !== binding.app
      || (task.type != null && task.type !== 0)
      || (task.scrape != null && task.scrape !== '' && task.scrape !== 'static')
      || task.instance !== binding.monitorInstance
      || assigned.get('host') !== binding.monitorHost
      || assigned.get('port') !== String(binding.monitorPort)
      || assigned.get('uri') !== binding.uri
      || assigned.get('ssl') !== String(binding.https)
      || ['authType', 'username', 'password'].some((name) => assigned.get(name))
    ) {
      throw new Error('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    }
    return task;
  }

  async function readHistory(
    binding: HertzBeatBinding,
    metric: MetricDefinition,
    range: HertzBeatMetricRange,
    start: number,
    end: number,
    absolute: boolean,
  ) {
    const raw = unwrap(await client.getHistoryMetrics(
      binding.monitorInstance,
      `${binding.app}.${metric.group}.${metric.field}`,
      { history: upstreamHistoryRange(range), interval: 'false' },
      signal,
    ));
    const result = object(raw);
    const field = pick(result.field, ['name', 'type', 'label', 'unit']);
    if (
      result.instance !== binding.monitorInstance
      || (result.app != null && result.app !== binding.app)
      || result.metrics !== metric.group
      || field.name !== metric.field
      || field.type !== 0
    ) {
      throw new Error('HERTZBEAT_RESPONSE_INVALID');
    }
    let sampleCount = 0;
    const coverageBySeries: boolean[] = [];
    const values = Object.fromEntries(Object.entries(object(result.values ?? {})).map(([label, nativePoints], index) => {
      let dimension: string | undefined;
      if (metric.dimension) {
        try {
          dimension = textValue(object(JSON.parse(label))[metric.dimension.id], 1024);
        } catch { /* Unknown label keeps observed samples. */ }
      }
      const key = JSON.stringify(dimension === undefined
        ? { reader_index: index }
        : { [metric.dimension!.id]: dimension, reader_index: index });
      let earliest = Number.POSITIVE_INFINITY;
      let latest = 0;
      const validTimes: number[] = [];
      const points = list(nativePoints).flatMap((rawPoint) => {
        const point = pick(rawPoint, ['time', 'origin']);
        const time = point.time;
        if (typeof time !== 'number' || !Number.isSafeInteger(time) || time <= 0) return [];
        sampleCount++;
        if (typeof point.origin === 'string' && point.origin.trim() && Number.isFinite(Number(point.origin))) {
          earliest = Math.min(earliest, time);
          latest = Math.max(latest, time);
          if (time >= start && time <= end) validTimes.push(time);
        }
        return time >= start && time <= end ? [point] : [];
      });
      if (absolute) {
        validTimes.sort((a, b) => a - b);
        const windowSpanMs = end - start;
        let continuous = earliest <= start && latest >= end;
        if (continuous && windowSpanMs > 5 * 60_000) {
          const boundaryTimes = [
            ...(validTimes[0] === undefined || validTimes[0] > start ? [start] : []),
            ...validTimes,
            ...(validTimes[validTimes.length - 1] === undefined || validTimes[validTimes.length - 1] < end ? [end] : []),
          ];
          const deltas: number[] = [];
          for (let i = 1; i < boundaryTimes.length; i++) {
            const delta = boundaryTimes[i] - boundaryTimes[i - 1];
            if (delta > 0) deltas.push(delta);
          }
          const sorted = [...deltas].sort((a, b) => a - b);
          const medianStep = sorted.length >= 2 ? sorted[Math.floor((sorted.length - 1) / 2)] : windowSpanMs;
          const maxGap = deltas.length ? Math.max(...deltas) : windowSpanMs;
          const cap = Math.min(Math.max(5 * 60_000, Math.floor(windowSpanMs / 4)), 15 * 60_000);
          const allowedGap = Math.min(Math.max(medianStep * 4, 5 * 60_000), cap);
          const minPoints = Math.max(3, Math.ceil(windowSpanMs / cap));
          if (validTimes.length < minPoints || maxGap > allowedGap) continuous = false;
        }
        coverageBySeries.push(continuous);
      }
      return [key, points];
    }));
    const identity = {
      app: binding.app,
      instance: binding.monitorInstance,
      metrics: metric.group,
      field: { name: metric.field, type: 0 },
    };
    if (!absolute) return { ...identity, field, values };
    const coverage = sampleCount < RAW_HISTORY_LIMIT && coverageBySeries.length > 0 && coverageBySeries.every(Boolean)
      ? 'observed'
      : 'partial';
    return { ...identity, field, coverage, values };
  }

  return {
    async read<K extends HertzBeatOperation>(operation: K, args: HertzBeatReadArguments[K]): Promise<unknown> {
      try {
        switch (operation) {
          case 'monitor': {
            const { monitorId } = args as HertzBeatReadArguments['monitor'];
            const binding = await requireBindingByMonitor(monitorId);
            const detail = await fetchMonitorDetail(binding, false);
            return projectSafeMonitor(detail, binding);
          }
          case 'monitorsByApp': {
            const { app } = args as HertzBeatReadArguments['monitorsByApp'];
            const entries = unwrap(await client.listMonitorsByApp(app, signal));
            return entries.map((entry) => pick(entry, ['id', 'app', 'instance']));
          }
          case 'latest': {
            const { monitorId, group } = args as HertzBeatReadArguments['latest'];
            const binding = await requireBindingByMonitor(monitorId);
            const allowed = appMetrics(binding.app, group);
            if (!allowed.length) throw new Error('HERTZBEAT_READ_INVALID');
            const raw = unwrap(await client.getLatestMetrics(binding.monitorId, allowed[0].group, signal));
            if (raw == null) return null;
            const data = object(raw);
            const names = new Set(allowed.flatMap((m) => [m.field, ...(m.dimension ? [m.dimension.id] : [])]));
            const fields = list(data.fields ?? []).map((f) => pick(f, ['name', 'type', 'label', 'unit']));
            const selected = fields.flatMap((f, idx) => (typeof f.name === 'string' && names.has(f.name) ? [idx] : []));
            return {
              ...pick(data, ['id', 'app', 'metrics', 'time']),
              fields: selected.map((idx) => fields[idx]),
              valueRows: data.valueRows == null ? [] : list(data.valueRows).map((rawRow) => {
                const row = object(rawRow);
                const values = list(row.values ?? []);
                return {
                  labels: row.labels == null ? {} : pick(row.labels, [...names]),
                  values: selected.map((idx) => (values[idx] ? pick(values[idx], ['origin']) : { origin: null })),
                };
              }),
            };
          }
          case 'displayCatalog': {
            const { monitorId, approvedOnly } = args as HertzBeatReadArguments['displayCatalog'];
            const binding = await requireBindingByMonitor(monitorId);
            const detail = await fetchMonitorDetail(binding);
            const { groups, revision } = await resolveCatalog(binding, approvedOnly === true);
            return {
              catalogRevision: revision,
              monitor: snapshotFromDetail(detail),
              summary: projectMonitorCard(detail.monitor, binding),
              data: groups,
            };
          }
          case 'latestGroup': {
            const { monitorId, group: groupId, catalogRevision, approvedOnly } = args as HertzBeatReadArguments['latestGroup'];
            if (!nativeDisplayGroupIdPattern.test(groupId)) throw new Error('HERTZBEAT_READ_INVALID');
            const binding = await requireBindingByMonitor(monitorId);
            const detail = await fetchMonitorDetail(binding);
            const { groups, revision } = await resolveCatalog(binding, approvedOnly === true);
            if (catalogRevision !== undefined && catalogRevision !== revision) {
              return { catalogChanged: true };
            }
            const group = groups.find((g) => displayId(g.name) === groupId);
            const monitor = snapshotFromDetail(detail);
            if (!group) return { catalogRevision: revision, monitor, data: null };

            const raw = unwrap(await client.getLatestMetrics(binding.monitorId, group.name, signal));
            if (raw == null) {
              return { catalogRevision: revision, monitor, data: { group, sample: null } };
            }
            const result = object(raw);
            if (result.id !== binding.monitorId || result.app !== binding.app || result.metrics !== group.name) {
              throw new Error('HERTZBEAT_RESPONSE_INVALID');
            }
            const sampleTime = result.time;
            if (typeof sampleTime !== 'number' || !Number.isSafeInteger(sampleTime) || sampleTime < binding.verifiedFromMs) {
              return { catalogRevision: revision, monitor, data: { group, sample: null } };
            }
            // Lenient projection by fields[].name: ignore extra HertzBeat 2.0 fields, null missing ones.
            const fields = list(result.fields ?? []).map((f) => pick(f, ['name', 'type', 'label', 'unit']));
            const indexByName = new Map<string, number>();
            fields.forEach((f, idx) => {
              if (typeof f.name === 'string' && !indexByName.has(f.name)) indexByName.set(f.name, idx);
            });
            const sample = {
              ...pick(result, ['id', 'app', 'metrics', 'time']),
              rows: list(result.valueRows ?? []).map((rawRow) => {
                const row = object(rawRow);
                const values = list(row.values ?? []);
                const rowLabels = row.labels == null ? {} : object(row.labels);
                const dimEntries = group.columns
                  .filter((col) => col.dimension)
                  .flatMap((col) => {
                    const idx = indexByName.get(col.name);
                    const origin = idx !== undefined && values[idx] ? object(values[idx]).origin : undefined;
                    const label = rowLabels[col.name];
                    return label !== undefined && label === origin ? [[col.name, label]] : [];
                  });
                return {
                  dimension: displayDimension(group, Object.fromEntries(dimEntries)),
                  values: group.columns.map((col) => {
                    const idx = indexByName.get(col.name);
                    const origin = idx !== undefined && values[idx] ? object(values[idx]).origin : undefined;
                    return col.type === 0 ? displayLatestNumber(origin, col.unit) : (textValue(origin, 4096) ?? null);
                  }),
                };
              }),
            };
            return { catalogRevision: revision, monitor, data: { group, sample } };
          }
          case 'historyColumn': {
            const { monitorId, metricId, range, catalogRevision, approvedOnly } = args as HertzBeatReadArguments['historyColumn'];
            if (!nativeDisplayMetricIdPattern.test(metricId)) throw new Error('HERTZBEAT_READ_INVALID');
            const binding = await requireBindingByMonitor(monitorId);
            if (binding.historyFromMs === undefined) throw new Error('HERTZBEAT_READ_INVALID');
            const detail = await fetchMonitorDetail(binding);
            const { groups, revision } = await resolveCatalog(binding, approvedOnly === true);
            if (catalogRevision !== undefined && catalogRevision !== revision) {
              return { catalogChanged: true };
            }
            const group = groups.find((g) => g.columns.some((c) => nativeMetricId(g.name, c.name) === metricId));
            const column = group?.columns.find((c) => nativeMetricId(group.name, c.name) === metricId);
            const monitor = snapshotFromDetail(detail);
            if (!group || !column?.history) return { catalogRevision: revision, monitor, data: null };

            const duration = hertzBeatMetricRanges[range];
            const aggregate = duration > DAY_MS;
            const raw = unwrap(await client.getHistoryMetrics(
              binding.monitorInstance,
              `${binding.app}.${group.name}.${column.name}`,
              { history: upstreamHistoryRange(range), interval: String(aggregate) },
              signal,
            ));
            const data = object(raw);
            const field = pick(data.field, ['name', 'type', 'label', 'unit']);
            if (
              data.instance !== binding.monitorInstance
              || (data.app != null && data.app !== binding.app)
              || data.metrics !== group.name
              || field.name !== column.name
              || field.type !== 0
            ) {
              throw new Error('HERTZBEAT_RESPONSE_INVALID');
            }
            const uncertainty = aggregate ? Math.max(60_000, Math.ceil((duration + 1_000) / DUCKDB_ROLLUP_TARGET_POINTS)) : 0;
            const start = Math.max(binding.historyFromMs + uncertainty, now() - duration);
            const series = Object.entries(object(data.values ?? {})).map(([key, rawPoints]) => {
              let labels: Record<string, unknown> = {};
              try { labels = object(JSON.parse(key)); } catch { /* Unlabelled series. */ }
              const points = list(rawPoints).flatMap((rawPt) => {
                const pt = object(rawPt);
                const time = pt.time;
                if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < start) return [];
                const min = aggregate ? displayNumber(pt.min) : null;
                const max = aggregate ? displayNumber(pt.max) : null;
                return [{
                  time,
                  value: displayNumber(aggregate ? pt.mean : pt.origin, column.unit),
                  ...(min === null ? {} : { min }),
                  ...(max === null ? {} : { max }),
                }];
              }).sort((a, b) => a.time - b.time);
              return { dimension: displayDimension(group, labels), points };
            });
            return {
              catalogRevision: revision,
              monitor,
              data: {
                group,
                column: column.name,
                sample: {
                  instance: binding.monitorInstance,
                  app: binding.app,
                  metrics: group.name,
                  field: { name: column.name, type: 0 },
                  series,
                },
              },
            };
          }
          case 'history': {
            const { app, instance, group, field, range } = args as HertzBeatReadArguments['history'];
            const all = await currentBindings();
            const binding = all.find((b) => b.app === app && b.monitorInstance === instance);
            if (!binding) throw new Error('HERTZBEAT_READ_INVALID');
            const metric = appMetrics(binding.app, group).find((m) => m.field === field && m.history);
            if (!metric) throw new Error('HERTZBEAT_READ_INVALID');
            return await readHistory(binding, metric, range, 0, Number.MAX_SAFE_INTEGER, false);
          }
          case 'historyWindow': {
            const { app, instance, monitorId, group, field, startMs, endMs } = args as HertzBeatReadArguments['historyWindow'];
            const all = await currentBindings();
            const binding = all.find((b) => b.app === app && b.monitorInstance === instance && b.monitorId === monitorId);
            if (!binding || endMs < startMs || endMs - startMs > DAY_MS) throw new Error('HERTZBEAT_READ_INVALID');
            const metric = appMetrics(binding.app, group).find((m) => m.field === field && m.history);
            if (!metric) throw new Error('HERTZBEAT_READ_INVALID');
            const lookbackMs = Math.max(0, now() - startMs);
            if (lookbackMs > hertzBeatMetricRanges['12w'] || endMs > now()) {
              return {
                app: binding.app,
                instance: binding.monitorInstance,
                metrics: metric.group,
                field: { name: metric.field, type: 0 },
                coverage: 'unsupported',
                values: {},
              };
            }
            const range: HertzBeatMetricRange = lookbackMs <= hertzBeatMetricRanges['1d'] ? '1d'
              : lookbackMs <= hertzBeatMetricRanges['1w'] ? '1w'
              : lookbackMs <= hertzBeatMetricRanges['4w'] ? '4w'
              : '12w';
            return await readHistory(binding, metric, range, startMs, endMs, true);
          }
          case 'alertRule': {
            const { ruleId } = args as HertzBeatReadArguments['alertRule'];
            if (!options.allowMappedAlerts) throw new Error('HERTZBEAT_READ_INVALID');
            const bindings = await currentBindings();
            const rules = options.readAlertRules
              ? await options.readAlertRules(bindings)
              : readAlertRuleBindings(sourceId, bindings, env);
            const approved = rules.filter((r) => r.ruleId === ruleId);
            if (!approved.length) throw new Error('HERTZBEAT_READ_INVALID');
            const native = object(unwrap(await client.getAlertRule(ruleId, signal)));
            if (native.id !== ruleId || native.type !== 'realtime_metric' || typeof native.expr !== 'string'
              || !noIdentityOverrides(native.labels)) {
              throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            }
            const expression = native.expr;
            const platform = approved.find((e) => e.binding.resourceKind === 'platform')?.binding;
            if (platform?.resourceKind === 'platform') {
              if (expression.trim() !== platformAlertExpression(platform.monitorId)) {
                throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
              }
              const detail = unwrap(await client.getMonitor(platform.monitorId, signal));
              verifyPlatformTask(detail, platform);
              return { id: ruleId, monitorId: platform.monitorId, app: platform.app, group: 'summary' };
            }
            const head = /^\s*equals\(__app__,"([a-z0-9_]+)"\)\s*&&\s*equals\(__metrics__,"([a-zA-Z0-9_]+)"\)\s*&&\s*equals\(__instance__,\s*"([1-9]\d*)"\)\s*&&/u.exec(expression);
            if (!head || /__instance__|__app__|__metrics__|__labels__/u.test(expression.slice(head[0].length))) {
              throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            }
            const candidate = approved.find((entry) => {
              if (entry.binding.resourceKind === 'platform' || entry.binding.monitorId !== Number(head[3]) || entry.binding.app !== head[1]) return false;
              const metric = findHertzBeatAlertMetric(entry.binding.app, entry.metricId);
              return metric?.group === head[2] && approvesThreshold(expression.slice(head[0].length), metric);
            });
            if (!candidate) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            if (candidate.metricId === `${candidate.binding.app}.availability`) {
              if (!isAllowedHertzBeatApp(candidate.binding.app)) throw new Error('HERTZBEAT_READ_INVALID');
              const define = object(unwrap(await client.getAppDefine(candidate.binding.app, signal)));
              const expectedProtocol = isServerApp(candidate.binding.app) ? 'ssh'
                : candidate.binding.resourceKind === 'network-device' ? 'snmp'
                : 'jdbc';
              const groups = list(define.metrics ?? []).map(object).filter((g) => g.name === head[2]);
              if (define.app !== candidate.binding.app || groups.length !== 1
                || groups[0].priority !== 0 || groups[0].protocol !== expectedProtocol) {
                throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
              }
            }
            return { id: ruleId, monitorId: candidate.binding.monitorId, app: candidate.binding.app, group: head[2] };
          }
          case 'platformProbe': {
            const { probe } = args as HertzBeatReadArguments['platformProbe'];
            const uri = probe === 'liveness' ? '/api/health' : '/api/health/ready';
            const platformProbes = readHertzBeatPlatformBindings(sourceId, env);
            const binding = platformProbes.find((p) => p.uri === uri);
            if (!binding) return { state: 'unconfigured', checkedAt: null, lastSuccessAt: null };
            const detail = unwrap(await client.getMonitor(binding.monitorId, signal));
            const task = verifyPlatformTask(detail, binding);
            if (task.status === 0) return { state: 'paused', checkedAt: null, lastSuccessAt: null };
            const raw = unwrap(await client.getLatestMetrics(binding.monitorId, 'summary', signal));
            const time = now();
            const sample = raw == null ? {} : object(raw);
            const sampleTime = sample.time;
            const fields = Array.isArray(sample.fields) ? sample.fields.map(object) : [];
            const rows = Array.isArray(sample.valueRows) ? sample.valueRows.map(object) : [];
            const cells = rows.length === 1 && Array.isArray(rows[0].values) ? rows[0].values.map(object) : [];
            const rtIdx = fields.findIndex((f) => f.name === 'responseTime');
            const responseTime = rtIdx >= 0 ? cells[rtIdx]?.origin : undefined;
            const lastSuccessAt = sample.id === binding.monitorId
              && sample.app === 'website'
              && sample.metrics === 'summary'
              && typeof sampleTime === 'number'
              && Number.isSafeInteger(sampleTime)
              && sampleTime <= time
              && sampleTime >= binding.verifiedFromMs
              && typeof responseTime === 'string'
              && responseTime.trim() !== ''
              && Number.isFinite(Number(responseTime))
              && Number(responseTime) >= 0
              ? sampleTime
              : null;
            if (task.status === 2) return { state: 'down', checkedAt: null, lastSuccessAt };
            const interval = typeof task.intervals === 'number' && Number.isSafeInteger(task.intervals) && task.intervals > 0
              ? task.intervals
              : null;
            if (task.status !== 1 || lastSuccessAt === null || interval === null) {
              return { state: 'unknown', checkedAt: null, lastSuccessAt };
            }
            return {
              state: time - lastSuccessAt <= interval * 3000 ? 'up' : 'stale',
              checkedAt: lastSuccessAt,
              lastSuccessAt,
            };
          }
          case 'alerts':
          case 'groups': {
            const { page, pageSize, status, sort } = args as HertzBeatReadArguments['alerts'];
            const query: Record<string, string> = {
              pageIndex: String(page),
              pageSize: String(pageSize),
              sort: sort === 'recent' ? 'gmtUpdate' : 'id',
              order: 'desc',
            };
            if (status) query.status = status;
            const raw = operation === 'groups'
              ? unwrap(await client.listAlertGroups(query, signal))
              : unwrap(await client.listAlerts(query, signal));
            const result = object(raw);
            const content = list(result.content ?? []).map((entry) => (operation === 'groups'
              ? {
                ...pick(entry, ['id', 'status', 'alertFingerprints']),
                alerts: list(object(entry).alerts ?? []).map(projectAlert),
              }
              : projectAlert(entry)));
            return { ...pick(result, ['number', 'size', 'totalPages', 'last', 'totalElements']), content };
          }
          default:
            throw new Error('HERTZBEAT_READ_INVALID');
        }
      } catch (error) {
        if (error instanceof HertzBeatReadError) throw error;
        if (error instanceof Error && error.message === 'HERTZBEAT_MONITOR_NOT_FOUND') throw error;
        if (error instanceof Error && error.message === 'HERTZBEAT_RESPONSE_INVALID') {
          throw new HertzBeatReadError('upstream_unavailable', 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID');
        }
        throw new Error('HERTZBEAT_READ_UNAVAILABLE');
      }
    },
  };
}
