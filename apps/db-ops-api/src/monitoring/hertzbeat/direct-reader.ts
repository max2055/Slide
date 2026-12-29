import { createHash } from 'node:crypto';
import { unbracketHost, type HertzBeatBinding, type HertzBeatMetricApp } from './bindings.js';
import { catalogApp, isAllowedHertzBeatApp, isNetworkApp, isServerApp } from './app-profiles.js';
import { isSafeHertzBeatAppName, type HertzBeatClient, type HertzBeatMonitorDetail, type HertzBeatResult } from './client.js';
import { hertzBeatMetricRanges, type HertzBeatMetricRange, type HertzBeatMonitorCard } from './contract.js';
import { describeHertzBeatMetrics, findHertzBeatAlertMetric, findHertzBeatMetric, type MetricDefinition } from './metric-catalog.js';
import { displayId, nativeDisplayGroupIdPattern, nativeDisplayMetricIdPattern, nativeDisplayTemplate, nativeMetricId, type NativeColumn, type NativeGroup } from './native-display-catalog.js';
import { platformAlertExpression, readHertzBeatPlatformBindings, type HertzBeatPlatformBinding } from './platform-alerts.js';
import { hasSafeAlertRuleLabels, MAX_ALERT_RULE_EXPR_LENGTH, splitTopLevelConjunction } from './tier2-alert-resolver.js';
import { object, type HertzBeatOperation, type HertzBeatReadArguments, type HertzBeatReader } from './transport.js';
import { readThroughTtlCache, type TtlEntry } from './ttl-cache.js';

const RETAINED_MONITOR_FIELDS = ['id', 'app', 'instance', 'intervals', 'status', 'scheduleType', 'scrape', 'type', 'jobId', 'gmtCreate', 'gmtUpdate'] as const;
const RETAINED_PARAMS = new Set(['host', 'port', 'database', 'enableSshTunnel', 'useProxy', 'contextName', 'url']);
const RETAINED_ALERT_LABELS = ['defineid', 'instance', 'severity', 'alertname', 'db_name', 'state', 'mounted', 'descr', 'ifIndex', '__monitor_id__', '__app__', 'slide_owner'] as const;
const RETAINED_NATIVE_ALERTS = ['id', 'fingerprint', 'status', 'startAt', 'activeAt', 'endAt'] as const;
const DAY_MS = 24 * 60 * 60_000, RAW_HISTORY_LIMIT = 20_000, DUCKDB_ROLLUP_TARGET_POINTS = 800;
export const APP_DEFINE_CACHE_TTL_MS = 60_000;
export const MONITOR_DETAIL_CACHE_TTL_MS = 3_000;
const MAX_DEFINE_CACHE_ENTRIES = 256, MAX_DETAIL_CACHE_ENTRIES = 1_024, MAX_DEFINE_RAW = 256, MAX_DEFINE_ITEMS = 96;
const SAFE_TEMPLATE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const SENSITIVE_FIELD_SUBSTRING = /password|passwd|passphrase|authentication|authstring|credential|secret|token|apikey|accesskey|privatekey|authorization|cookie|community|command|cmdline|argv|sqltext|sqlfulltext|digesttext|sqlquery|querytext|processargs|statementtext|payload/iu;
const SENSITIVE_FIELD_EXACT = /^(?:access|auth|bearer|cmd|command|dsn|hash|jwt|key|pwd|query|sql|statement|text|userpassword)$/iu;

/** Internal/sensitive groups excluded from Tier 1 detail-page display catalogs by default. */
export const HIDDEN_DISPLAY_GROUP_IDS: ReadonlySet<string> = new Set(['session-snapshot', 'workload-rank', 'slow-sql', 'slow-query', 'account-expiry']);

export interface DirectNativeColumn extends NativeColumn { history: boolean; }
export interface DirectNativeGroup { name: string; label: string; columns: DirectNativeColumn[]; }
export interface ParsedDefineGroup extends NativeGroup { priority: number; visible: boolean; }
export interface DirectHertzBeatReaderCache { clear(): void; }
export type HertzBeatReadFailureKind = 'auth_failed' | 'upstream_unavailable';

interface ClientCacheBucket {
  defineValues: Map<string, TtlEntry<readonly ParsedDefineGroup[]>>;
  defineInFlight: Map<string, Promise<HertzBeatResult<readonly ParsedDefineGroup[]>>>;
  detailValues: Map<number, TtlEntry<HertzBeatMonitorDetail>>;
  detailInFlight: Map<number, Promise<HertzBeatResult<HertzBeatMonitorDetail>>>;
}
interface ReaderCacheState { generation: number; buckets: WeakMap<HertzBeatClient, ClientCacheBucket>; }
const cacheStates = new WeakMap<DirectHertzBeatReaderCache, ReaderCacheState>();

export function createDirectHertzBeatReaderCache(): DirectHertzBeatReaderCache {
  const state: ReaderCacheState = { generation: 0, buckets: new WeakMap() };
  const cache: DirectHertzBeatReaderCache = { clear() { state.generation += 1; state.buckets = new WeakMap(); } };
  cacheStates.set(cache, state);
  return cache;
}

function getClientBucket(cache: DirectHertzBeatReaderCache, client: HertzBeatClient): { state: ReaderCacheState; bucket: ClientCacheBucket } {
  const state = cacheStates.get(cache);
  if (!state) throw new Error('HERTZBEAT_CACHE_INVALID');
  let bucket = state.buckets.get(client);
  if (!bucket) {
    bucket = { defineValues: new Map(), defineInFlight: new Map(), detailValues: new Map(), detailInFlight: new Map() };
    state.buckets.set(client, bucket);
  }
  return { state, bucket };
}

const list = (v: unknown): unknown[] => { if (!Array.isArray(v)) throw new Error('HERTZBEAT_RESPONSE_INVALID'); return v; };
const pick = (raw: unknown, keys: readonly string[]): Record<string, unknown> => {
  const value = object(raw);
  return Object.fromEntries(keys.filter((k) => Object.hasOwn(value, k)).map((k) => [k, value[k]]));
};
export const textValue = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v) ? v : undefined;

export function formatLocalTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/u.exec(raw);
  if (!parts) return null;
  const [, date, time] = parts, calendar = new Date(`${date}T${time}Z`);
  return Number.isFinite(calendar.getTime()) && calendar.toISOString().startsWith(`${date}T${time}`) ? `${date} ${time}` : null;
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
  return num !== null && typeof raw === 'string' && raw.length <= 64 && /^-?\d+(?:\.\d+)?$/u.test(raw) && String(num) !== raw ? raw : num;
}

export const upstreamHistoryRange = (range: HertzBeatMetricRange): string =>
  range.endsWith('d') || range.endsWith('w') ? range.toUpperCase() : range;

export function displayDimension(group: NativeGroup, labels: Record<string, unknown>): string | null {
  const values = group.columns.filter((c) => c.dimension).map((c) => textValue(labels[c.name], 1024));
  return values.length && values.every((v) => v && v !== '&nbsp;') ? values.join(' · ') : null;
}

const EXACT_APP_CLAUSE_RE = /^(?:equals\(\s*__app__\s*,\s*(?:"([^"\\]{1,64})"|'([^'\\]{1,64})')\s*\)|__app__\s*==\s*(?:"([^"\\]{1,64})"|'([^'\\]{1,64})'))$/u;
const EXACT_METRICS_CLAUSE_RE = /^(?:equals\(\s*__metrics__\s*,\s*(?:"([a-zA-Z0-9_]{1,64})"|'([a-zA-Z0-9_]{1,64})')\s*\)|__metrics__\s*==\s*(?:"([a-zA-Z0-9_]{1,64})"|'([a-zA-Z0-9_]{1,64})'))$/u;
const EXACT_INSTANCE_CLAUSE_RE = /^(?:equals\(\s*__instance__\s*,\s*(?:"([1-9]\d{0,15})"|'([1-9]\d{0,15})')\s*\)|__instance__\s*==\s*(?:"([1-9]\d{0,15})"|'([1-9]\d{0,15})'))$/u;
const CONTROL_CHARS_EXPR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const UNSAFE_JEXL_EXPR_RE = /__labels__|[`\\#@{};]|\/\*|\*\/|\/\/|->|\b(?:if|else|for|while|do|return|var|let|const|function|try|catch|finally|throw|new|break|continue|switch|case)\b/iu;
const FORBIDDEN_PROMQL_FUNCTIONS: ReadonlySet<string> = new Set([
  'label_replace', 'label_join', 'label_set', 'label_copy', 'label_move',
  'label_map', 'label_transform', 'label_graphite_group', 'label_del', 'alias', 'vector',
]);

function skipPromqlTrivia(expr: string, index: number): number {
  let i = index;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
    if (ch === '#') { while (i < expr.length && expr[i] !== '\n') i++; continue; }
    break;
  }
  return i;
}

function hasUnsafePeriodicExpr(expr: string): boolean {
  if (CONTROL_CHARS_EXPR_RE.test(expr)) return true;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote !== null) {
      if (quote !== '`' && ch === '\\') { if (++i >= expr.length) return true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '#') { while (i < expr.length && expr[i] !== '\n') i++; continue; }
    if (/[A-Za-z_]/u.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[A-Za-z0-9_]/u.test(expr[end])) end++;
      const ident = expr.slice(i, end).toLowerCase();
      if (FORBIDDEN_PROMQL_FUNCTIONS.has(ident)) {
        const next = skipPromqlTrivia(expr, end);
        if (next < expr.length && expr[next] === '(') return true;
      }
      i = end - 1;
    }
  }
  return quote !== null;
}

function stripQuotedLiterals(clause: string): string {
  let out = '', quote: '"' | "'" | null = null;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (quote !== null) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) { quote = null; out += ' '; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ' '; continue; }
    out += ch;
  }
  return out;
}

function hasUnsafeRealtimeAssignment(expr: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote !== null) {
      if (ch === '\r' || ch === '\n') return true;
      if (ch === '\\') { if (++i >= expr.length) return true; }
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '=') {
      const prev = i > 0 ? expr[i - 1] : '', next = i + 1 < expr.length ? expr[i + 1] : '';
      if (next === '=') { if (/[+\-*/%&|^!<>~=]/u.test(prev) || expr[i + 2] === '=') return true; i++; continue; }
      if (next === '~' || next === '^' || next === '$') { if (/[+\-*/%&|^!<>~=]/u.test(prev)) return true; i++; continue; }
      const prev2 = i > 1 ? expr[i - 2] : '';
      if (prev === '!' || (prev === '<' && prev2 !== '<') || (prev === '>' && prev2 !== '>')) continue;
      return true;
    }
  }
  return quote !== null;
}

function projectAlert(raw: unknown): Record<string, unknown> {
  const source = object(raw), rawLabels = source.labels == null ? {} : object(source.labels);
  const hasExternalSource = Object.keys(rawLabels).some((k) => k.trim().toLowerCase() === '__source__');
  const labels = hasExternalSource ? {} : pick(rawLabels, RETAINED_ALERT_LABELS);
  return {
    ...pick(raw, RETAINED_NATIVE_ALERTS),
    labels: Object.fromEntries(Object.entries(labels).flatMap(([k, v]) => {
      const text = textValue(v, 240);
      if (text !== undefined) return [[k, text]];
      return k === '__monitor_id__' ? [[k, 'invalid']] : k === '__app__' || k === 'slide_owner' ? [[k, '!invalid']] : [];
    })),
  };
}

function projectMonitorCard(raw: unknown, binding: HertzBeatBinding): HertzBeatMonitorCard {
  const monitor = object(raw), rawName = textValue(monitor.name, 100)?.trim() ?? null;
  const lowerName = rawName?.toLowerCase() ?? '';
  const hasBoundEndpoint = Boolean(rawName && [binding.monitorHost, binding.resourceHost, binding.monitorInstance].some((t) => lowerName.includes(unbracketHost(t).toLowerCase())));
  const ownerTokens = binding.ownerKey ? [binding.ownerKey.toLowerCase(), ...(binding.ownerKey.length >= 12 ? [binding.ownerKey.slice(0, 12).toLowerCase()] : [])] : [];
  const hasOwnerKey = Boolean(rawName && ownerTokens.some((t) => lowerName.includes(t)));
  const safeName = rawName && !hasBoundEndpoint && !hasOwnerKey && !/password|passphrase|credential|private.?key|secret|token/iu.test(rawName) ? rawName : null;
  const schedule = monitor.scheduleType, intervals = monitor.intervals;
  return {
    id: binding.monitorId, name: safeName,
    intervalSeconds: (schedule == null || schedule === '' || schedule === 'interval') && typeof intervals === 'number' && Number.isInteger(intervals) && intervals >= 10 && intervals <= 2_147_483_647 ? intervals : null,
    status: monitor.status === 1 ? 'up' : monitor.status === 2 ? 'down' : monitor.status === 0 ? 'paused' : 'unknown',
    instance: binding.monitorInstance.slice(0, 100), createdAt: formatLocalTime(monitor.gmtCreate), updatedAt: formatLocalTime(monitor.gmtUpdate),
  };
}

function jdbcValue(raw: unknown, binding: HertzBeatBinding): '' | 'verified' | 'configured' {
  if (raw == null || raw === '') return '';
  const prefix = binding.app === 'mysql' ? 'jdbc:mysql://' : binding.app === 'oracle' ? 'jdbc:oracle:thin:@//' : '';
  if (typeof raw !== 'string' || !prefix || !raw.startsWith(prefix) || !binding.database) return 'configured';
  const expectedHost = binding.monitorHost.includes(':') ? `[${unbracketHost(binding.monitorHost)}]` : binding.monitorHost;
  return raw.slice(prefix.length) === `${expectedHost}:${binding.monitorPort}/${binding.database}` ? 'verified' : 'configured';
}

export const isSensitiveFieldName = (name: string): boolean =>
  SENSITIVE_FIELD_SUBSTRING.test(name.replace(/[_-]/gu, '')) || SENSITIVE_FIELD_EXACT.test(name.toLowerCase());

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
    if (typeof rawName === 'string' && SAFE_TEMPLATE_IDENTIFIER.test(rawName)) {
      const id = displayId(rawName);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return new Set([...counts.entries()].filter(([, c]) => c === 1).map(([id]) => id));
}

export function parseAppDefineGroups(raw: unknown, expectedApp: string, fallbackGroups: readonly NativeGroup[] = []): ParsedDefineGroup[] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const def = raw as Record<string, unknown>;
  if (def.app !== expectedApp || !Array.isArray(def.metrics) || !def.metrics.length || def.metrics.length > MAX_DEFINE_RAW) return null;
  const rawMetrics = def.metrics.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e)));
  const fallbackByName = new Map(fallbackGroups.map((g) => [g.name, g]));
  const uniqueGroups = uniqueDisplayIds(rawMetrics, 'name');
  const parsed: Array<{ group: ParsedDefineGroup; index: number }> = [];

  for (let index = 0; index < rawMetrics.length; index++) {
    const metric = rawMetrics[index], name = metric.name;
    if (typeof name !== 'string' || !SAFE_TEMPLATE_IDENTIFIER.test(name)) continue;
    const groupId = displayId(name);
    if (!nativeDisplayGroupIdPattern.test(groupId) || !uniqueGroups.has(groupId) || !Array.isArray(metric.fields) || !metric.fields.length || metric.fields.length > MAX_DEFINE_RAW) continue;
    const rawFields = metric.fields.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e)));
    const uniqueFields = uniqueDisplayIds(rawFields, 'field');
    const fallbackGroup = fallbackByName.get(name);
    const fallbackCols = fallbackGroup ? new Map(fallbackGroup.columns.map((c) => [c.name, c])) : undefined;
    const columns: NativeColumn[] = [];
    for (const field of rawFields) {
      const fieldName = field.field;
      if (typeof fieldName !== 'string' || !SAFE_TEMPLATE_IDENTIFIER.test(fieldName) || isSensitiveFieldName(fieldName)) continue;
      const colId = displayId(fieldName);
      if (!nativeDisplayGroupIdPattern.test(colId) || !uniqueFields.has(colId)) continue;
      const type = typeof field.type === 'number' && Number.isInteger(field.type) ? field.type : 1;
      if (type === 0 && nativeMetricId(name, fieldName).length > 64) continue;
      columns.push({
        name: fieldName, label: resolveI18nLabel(field.i18n) ?? fallbackCols?.get(fieldName)?.label ?? fieldName,
        type, dimension: field.label === true, unit: typeof field.unit === 'string' ? (textValue(field.unit.trim(), 32) || null) : null,
      });
      if (columns.length >= MAX_DEFINE_ITEMS) break;
    }
    if (!columns.length) continue;
    parsed.push({
      group: {
        name, label: resolveI18nLabel(metric.i18n) ?? fallbackGroup?.label ?? name, columns,
        priority: typeof metric.priority === 'number' && Number.isFinite(metric.priority) ? metric.priority : Number.MAX_SAFE_INTEGER,
        visible: metric.visible !== false,
      },
      index,
    });
  }
  if (!parsed.length) return null;
  parsed.sort((l, r) => l.group.priority - r.group.priority || l.index - r.index);
  return parsed.map((e) => e.group);
}

function readCachedResult<K, V>(
  cache: DirectHertzBeatReaderCache, client: HertzBeatClient,
  select: (b: ClientCacheBucket) => { values: Map<K, TtlEntry<V>>; inFlight: Map<K, Promise<HertzBeatResult<V>>> },
  key: K, ttlMs: number, maxEntries: number, load: () => Promise<HertzBeatResult<V>>,
  options: { now?: () => number; signal?: AbortSignal },
): Promise<HertzBeatResult<V>> {
  const { state, bucket } = getClientBucket(cache, client), generation = state.generation;
  const { values, inFlight } = select(bucket);
  return readThroughTtlCache({
    values, inFlight, key, ttlMs, maxEntries, now: options.now ?? Date.now, signal: options.signal,
    isCurrent: () => state.generation === generation && state.buckets.get(client) === bucket,
    wrapCached: (data) => ({ kind: 'found', data }),
    extractCacheable: (r) => (r.kind === 'found' ? { store: true, value: r.data } : { store: false }),
    load,
  });
}

export async function getAppDefineGroups(client: HertzBeatClient, app: string, options: {
  cache: DirectHertzBeatReaderCache; now?: () => number; ttlMs?: number; signal?: AbortSignal; fallbackGroups?: readonly NativeGroup[];
}): Promise<HertzBeatResult<readonly ParsedDefineGroup[]>> {
  if (!isSafeHertzBeatAppName(app)) return { kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' };
  return readCachedResult(options.cache, client, (b) => ({ values: b.defineValues, inFlight: b.defineInFlight }), app, options.ttlMs ?? APP_DEFINE_CACHE_TTL_MS, MAX_DEFINE_CACHE_ENTRIES, async () => {
    const result = await client.getAppDefine(app);
    if (result.kind !== 'found') return result;
    const groups = parseAppDefineGroups(result.data, app, options.fallbackGroups);
    return groups ? { kind: 'found', data: groups } : { kind: 'upstream_unavailable', reason: 'DEFINE_INVALID' };
  }, options);
}

export async function getCachedMonitorDetail(client: HertzBeatClient, monitorId: number, options: {
  cache: DirectHertzBeatReaderCache; now?: () => number; ttlMs?: number; signal?: AbortSignal;
}): Promise<HertzBeatResult<HertzBeatMonitorDetail>> {
  return readCachedResult(options.cache, client, (b) => ({ values: b.detailValues, inFlight: b.detailInFlight }), monitorId, options.ttlMs ?? MONITOR_DETAIL_CACHE_TTL_MS, MAX_DETAIL_CACHE_ENTRIES, () => client.getMonitor(monitorId), options);
}

export const computeCatalogRevision = (app: string, groups: readonly DirectNativeGroup[]): string =>
  createHash('sha256').update(JSON.stringify({ app, groups })).digest('hex');

export const stampCatalogHistory = (groups: readonly NativeGroup[], historyEnabled: boolean): DirectNativeGroup[] =>
  groups.map((g) => ({ name: g.name, label: g.label, columns: g.columns.map((c) => ({ ...c, history: c.type === 0 && historyEnabled })) }));

function staticCatalog(app: HertzBeatMetricApp, historyEnabled: boolean, includeHidden = true): { groups: DirectNativeGroup[]; revision: string } {
  const template = nativeDisplayTemplate(catalogApp(app));
  const groups = stampCatalogHistory(includeHidden ? template.groups : template.groups.filter((g) => !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(g.name))), historyEnabled);
  return { groups, revision: computeCatalogRevision(app, groups) };
}

function classifyUpstreamReasonCode(reason: string | undefined): string {
  if (!reason) return 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
  if (reason === 'HERTZBEAT_ORIGIN_DENIED' || reason === 'HERTZBEAT_ORIGIN_INVALID') return 'HERTZBEAT_ORIGIN_POLICY_DENIED';
  if (reason === 'HERTZBEAT_ORIGIN_DNS_FAILED') return 'HERTZBEAT_ORIGIN_DNS_FAILED';
  if (/^HTTP_5\d\d$/u.test(reason)) return 'HERTZBEAT_UPSTREAM_HTTP_5XX';
  if (/^HTTP_4\d\d$/u.test(reason)) return 'HERTZBEAT_UPSTREAM_HTTP_4XX';
  if (reason === 'BODY_UNREADABLE' || reason === 'LOGIN_PAYLOAD_INVALID' || reason.endsWith('_INVALID') || reason.startsWith('UPSTREAM_CODE_')) return 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID';
  return 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
}

export class HertzBeatReadError extends Error {
  constructor(readonly failureKind: HertzBeatReadFailureKind, readonly reasonCode: string) {
    super('HERTZBEAT_READ_UNAVAILABLE');
    this.name = 'HertzBeatReadError';
  }
}

function unwrap<T>(result: HertzBeatResult<T>, onNotFound?: () => void): T {
  if (result.kind === 'found') return result.data;
  if (result.kind === 'not_found') { onNotFound?.(); throw new Error('HERTZBEAT_MONITOR_NOT_FOUND'); }
  if (result.kind === 'auth_failed') throw new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED');
  throw new HertzBeatReadError('upstream_unavailable', classifyUpstreamReasonCode(result.reason));
}

export interface DirectHertzBeatReaderOptions {
  client: HertzBeatClient; sourceId: string; bindings: () => Promise<readonly HertzBeatBinding[]> | readonly HertzBeatBinding[];
  signal?: AbortSignal; now?: () => number; allowMappedAlerts?: boolean; onMonitorNotFound?: (monitorId: number) => void;
  env?: NodeJS.ProcessEnv; cache?: DirectHertzBeatReaderCache; defineCacheTtlMs?: number; monitorDetailCacheTtlMs?: number;
}

export function createDirectHertzBeatReader(options: DirectHertzBeatReaderOptions): HertzBeatReader {
  const { client, sourceId, signal, now = Date.now, onMonitorNotFound, defineCacheTtlMs = APP_DEFINE_CACHE_TTL_MS, monitorDetailCacheTtlMs = MONITOR_DETAIL_CACHE_TTL_MS } = options;
  const cache = options.cache ?? createDirectHertzBeatReaderCache(), env = options.env ?? process.env;

  const currentBindings = async () => (await options.bindings()).filter((b) => b.sourceId === sourceId);
  const requireBindingByMonitor = async (monitorId: number) => {
    const binding = (await currentBindings()).find((b) => b.monitorId === monitorId);
    if (!binding) throw new Error('HERTZBEAT_READ_INVALID');
    return binding;
  };
  const fetchMonitorDetail = async (binding: HertzBeatBinding, useCache = true) =>
    unwrap(useCache ? await getCachedMonitorDetail(client, binding.monitorId, { cache, now, ttlMs: monitorDetailCacheTtlMs, signal }) : await client.getMonitor(binding.monitorId, signal),
      () => onMonitorNotFound?.(binding.monitorId));
  const snapshotFromDetail = (detail: HertzBeatMonitorDetail) => {
    const m = detail.monitor;
    return { jobId: m.jobId ?? null, createdAt: m.gmtCreate ?? null, updatedAt: m.gmtUpdate ?? null, status: m.status ?? null, scheduleType: m.scheduleType ?? 'interval', intervals: m.intervals ?? null };
  };
  const appMetrics = (app: HertzBeatMetricApp, group: string) =>
    describeHertzBeatMetrics(app, true).map((m) => findHertzBeatMetric(app, m.id)!).filter((m) => m.group === group);

  async function resolveCatalog(binding: HertzBeatBinding, approvedOnly: boolean): Promise<{ groups: DirectNativeGroup[]; revision: string }> {
    const historyEnabled = binding.historyFromMs !== undefined;
    if (approvedOnly) return staticCatalog(binding.app, historyEnabled, true);
    if (!isAllowedHertzBeatApp(binding.app)) throw new Error('HERTZBEAT_READ_INVALID');
    const defined = await getAppDefineGroups(client, binding.app, { cache, now, ttlMs: defineCacheTtlMs, signal, fallbackGroups: nativeDisplayTemplate(catalogApp(binding.app)).groups });
    if (defined.kind === 'found') {
      const groups = stampCatalogHistory(defined.data.filter((g) => g.visible && !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(g.name))).slice(0, MAX_DEFINE_ITEMS), historyEnabled);
      return { groups, revision: computeCatalogRevision(binding.app, groups) };
    }
    return staticCatalog(binding.app, historyEnabled, false);
  }

  function verifyPlatformTask(detail: HertzBeatMonitorDetail, binding: HertzBeatPlatformBinding) {
    const task = object(detail.monitor), assigned = new Map(detail.params.map((p) => [p.field, p.paramValue]));
    if (task.id !== binding.monitorId || task.app !== binding.app || (task.type != null && task.type !== 0)
      || (task.scrape != null && task.scrape !== '' && task.scrape !== 'static') || task.instance !== binding.monitorInstance
      || assigned.get('host') !== binding.monitorHost || assigned.get('port') !== String(binding.monitorPort)
      || assigned.get('uri') !== binding.uri || assigned.get('ssl') !== String(binding.https)
      || ['authType', 'username', 'password'].some((name) => assigned.get(name))) {
      throw new Error('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    }
    return task;
  }

  function assertHistoryHeader(raw: unknown, binding: HertzBeatBinding, groupName: string, fieldName: string) {
    const data = object(raw), field = pick(data.field, ['name', 'type', 'label', 'unit']);
    if (data.instance !== binding.monitorInstance || (data.app != null && data.app !== binding.app) || data.metrics !== groupName || field.name !== fieldName || field.type !== 0) {
      throw new Error('HERTZBEAT_RESPONSE_INVALID');
    }
    return { data, field };
  }

  async function readHistory(binding: HertzBeatBinding, metric: MetricDefinition, range: HertzBeatMetricRange, start: number, end: number, absolute: boolean) {
    const raw = unwrap(await client.getHistoryMetrics(binding.monitorInstance, `${binding.app}.${metric.group}.${metric.field}`, { history: upstreamHistoryRange(range), interval: 'false' }, signal));
    const { data: result, field } = assertHistoryHeader(raw, binding, metric.group, metric.field);
    let sampleCount = 0;
    const coverageBySeries: boolean[] = [];
    const values = Object.fromEntries(Object.entries(object(result.values ?? {})).map(([label, nativePoints], index) => {
      let dimension: string | undefined;
      if (metric.dimension) { try { dimension = textValue(object(JSON.parse(label))[metric.dimension.id], 1024); } catch { /* keep observed */ } }
      const key = JSON.stringify(dimension === undefined ? { reader_index: index } : { [metric.dimension!.id]: dimension, reader_index: index });
      let earliest = Number.POSITIVE_INFINITY, latest = 0;
      const validTimes: number[] = [];
      const points = list(nativePoints).flatMap((rawPoint) => {
        const point = pick(rawPoint, ['time', 'origin']), time = point.time;
        if (typeof time !== 'number' || !Number.isSafeInteger(time) || time <= 0) return [];
        sampleCount++;
        if (typeof point.origin === 'string' && point.origin.trim() && Number.isFinite(Number(point.origin))) {
          earliest = Math.min(earliest, time); latest = Math.max(latest, time);
          if (time >= start && time <= end) validTimes.push(time);
        }
        return time >= start && time <= end ? [point] : [];
      });
      if (absolute) {
        validTimes.sort((a, b) => a - b);
        const windowSpanMs = end - start;
        let continuous = earliest <= start && latest >= end;
        if (continuous && windowSpanMs > 5 * 60_000) {
          const boundaryTimes = [...(validTimes[0] === undefined || validTimes[0] > start ? [start] : []), ...validTimes, ...(validTimes[validTimes.length - 1] === undefined || validTimes[validTimes.length - 1] < end ? [end] : [])];
          const deltas: number[] = [];
          for (let i = 1; i < boundaryTimes.length; i++) { const d = boundaryTimes[i] - boundaryTimes[i - 1]; if (d > 0) deltas.push(d); }
          const sorted = [...deltas].sort((a, b) => a - b);
          const medianStep = sorted.length >= 2 ? sorted[Math.floor((sorted.length - 1) / 2)] : windowSpanMs;
          const cap = Math.min(Math.max(5 * 60_000, Math.floor(windowSpanMs / 4)), 15 * 60_000);
          if (validTimes.length < Math.max(3, Math.ceil(windowSpanMs / cap)) || (deltas.length ? Math.max(...deltas) : windowSpanMs) > Math.min(Math.max(medianStep * 4, 5 * 60_000), cap)) continuous = false;
        }
        coverageBySeries.push(continuous);
      }
      return [key, points];
    }));
    const base = { app: binding.app, instance: binding.monitorInstance, metrics: metric.group, field, values };
    if (!absolute) return base;
    return { ...base, coverage: sampleCount < RAW_HISTORY_LIMIT && coverageBySeries.length > 0 && coverageBySeries.every(Boolean) ? 'observed' : 'partial' };
  }

  return {
    async read<K extends HertzBeatOperation>(operation: K, args: HertzBeatReadArguments[K]): Promise<unknown> {
      try {
        switch (operation) {
          case 'monitor': {
            const binding = await requireBindingByMonitor((args as HertzBeatReadArguments['monitor']).monitorId);
            const detail = await fetchMonitorDetail(binding, false);
            return {
              monitor: pick(detail.monitor, RETAINED_MONITOR_FIELDS),
              params: detail.params.filter((p) => typeof p.field === 'string' && RETAINED_PARAMS.has(p.field)).map((p) => ({
                field: p.field,
                paramValue: p.field === 'url' ? jdbcValue(p.paramValue, binding) : p.field === 'contextName' ? (p.paramValue == null || p.paramValue === '' ? '' : 'configured') : p.paramValue == null ? null : (textValue(p.paramValue, 253) ?? 'invalid'),
              })),
            };
          }
          case 'monitorsByApp':
            return unwrap(await client.listMonitorsByApp((args as HertzBeatReadArguments['monitorsByApp']).app, signal)).map((e) => pick(e, ['id', 'app', 'instance']));
          case 'latest': {
            const { monitorId, group } = args as HertzBeatReadArguments['latest'];
            const binding = await requireBindingByMonitor(monitorId), allowed = appMetrics(binding.app, group);
            if (!allowed.length) throw new Error('HERTZBEAT_READ_INVALID');
            const raw = unwrap(await client.getLatestMetrics(binding.monitorId, allowed[0].group, signal));
            if (raw == null) return null;
            const data = object(raw), names = new Set(allowed.flatMap((m) => [m.field, ...(m.dimension ? [m.dimension.id] : [])]));
            const fields = list(data.fields ?? []).map((f) => pick(f, ['name', 'type', 'label', 'unit']));
            const selected = fields.flatMap((f, idx) => (typeof f.name === 'string' && names.has(f.name) ? [idx] : []));
            return {
              ...pick(data, ['id', 'app', 'metrics', 'time']), fields: selected.map((idx) => fields[idx]),
              valueRows: data.valueRows == null ? [] : list(data.valueRows).map((rawRow) => {
                const row = object(rawRow), values = list(row.values ?? []);
                return { labels: row.labels == null ? {} : pick(row.labels, [...names]), values: selected.map((idx) => (values[idx] ? pick(values[idx], ['origin']) : { origin: null })) };
              }),
            };
          }
          case 'displayCatalog': {
            const { monitorId, approvedOnly } = args as HertzBeatReadArguments['displayCatalog'];
            const binding = await requireBindingByMonitor(monitorId), detail = await fetchMonitorDetail(binding);
            const { groups, revision } = await resolveCatalog(binding, approvedOnly === true);
            return { catalogRevision: revision, monitor: snapshotFromDetail(detail), summary: projectMonitorCard(detail.monitor, binding), data: groups };
          }
          case 'latestGroup': {
            const { monitorId, group: groupId, catalogRevision, approvedOnly } = args as HertzBeatReadArguments['latestGroup'];
            if (!nativeDisplayGroupIdPattern.test(groupId)) throw new Error('HERTZBEAT_READ_INVALID');
            const binding = await requireBindingByMonitor(monitorId), detail = await fetchMonitorDetail(binding);
            const { groups, revision } = await resolveCatalog(binding, approvedOnly === true);
            if (catalogRevision !== undefined && catalogRevision !== revision) return { catalogChanged: true };
            const group = groups.find((g) => displayId(g.name) === groupId), monitor = snapshotFromDetail(detail);
            if (!group) return { catalogRevision: revision, monitor, data: null };
            const raw = unwrap(await client.getLatestMetrics(binding.monitorId, group.name, signal));
            if (raw == null) return { catalogRevision: revision, monitor, data: { group, sample: null } };
            const result = object(raw);
            if (result.id !== binding.monitorId || result.app !== binding.app || result.metrics !== group.name) throw new Error('HERTZBEAT_RESPONSE_INVALID');
            if (typeof result.time !== 'number' || !Number.isSafeInteger(result.time) || result.time < binding.verifiedFromMs) return { catalogRevision: revision, monitor, data: { group, sample: null } };
            const indexByName = new Map<string, number>();
            list(result.fields ?? []).map((f) => pick(f, ['name', 'type', 'label', 'unit'])).forEach((f, idx) => {
              if (typeof f.name === 'string' && !indexByName.has(f.name)) indexByName.set(f.name, idx);
            });
            const sample = {
              ...pick(result, ['id', 'app', 'metrics', 'time']),
              rows: list(result.valueRows ?? []).map((rawRow) => {
                const row = object(rawRow), values = list(row.values ?? []), rowLabels = row.labels == null ? {} : object(row.labels);
                const cellOrigin = (name: string) => { const idx = indexByName.get(name); return idx !== undefined && values[idx] ? object(values[idx]).origin : undefined; };
                const dimEntries = group.columns.filter((c) => c.dimension).flatMap((c) => {
                  const label = rowLabels[c.name];
                  return label !== undefined && label === cellOrigin(c.name) ? [[c.name, label]] : [];
                });
                return {
                  dimension: displayDimension(group, Object.fromEntries(dimEntries)),
                  values: group.columns.map((c) => { const origin = cellOrigin(c.name); return c.type === 0 ? displayLatestNumber(origin, c.unit) : (textValue(origin, 4096) ?? null); }),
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
            const detail = await fetchMonitorDetail(binding), { groups, revision } = await resolveCatalog(binding, approvedOnly === true);
            if (catalogRevision !== undefined && catalogRevision !== revision) return { catalogChanged: true };
            const group = groups.find((g) => g.columns.some((c) => nativeMetricId(g.name, c.name) === metricId));
            const column = group?.columns.find((c) => nativeMetricId(group.name, c.name) === metricId);
            const monitor = snapshotFromDetail(detail);
            if (!group || !column?.history) return { catalogRevision: revision, monitor, data: null };
            const duration = hertzBeatMetricRanges[range], aggregate = duration > DAY_MS;
            const raw = unwrap(await client.getHistoryMetrics(binding.monitorInstance, `${binding.app}.${group.name}.${column.name}`, { history: upstreamHistoryRange(range), interval: String(aggregate) }, signal));
            const { data } = assertHistoryHeader(raw, binding, group.name, column.name);
            const uncertainty = aggregate ? Math.max(60_000, Math.ceil((duration + 1_000) / DUCKDB_ROLLUP_TARGET_POINTS)) : 0;
            const start = Math.max(binding.historyFromMs + uncertainty, now() - duration);
            const series = Object.entries(object(data.values ?? {})).map(([key, rawPoints]) => {
              let labels: Record<string, unknown> = {};
              try { labels = object(JSON.parse(key)); } catch { /* Unlabelled series */ }
              const points = list(rawPoints).flatMap((rawPt) => {
                const pt = object(rawPt), time = pt.time;
                if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < start) return [];
                const min = aggregate ? displayNumber(pt.min) : null, max = aggregate ? displayNumber(pt.max) : null;
                return [{ time, value: displayNumber(aggregate ? pt.mean : pt.origin, column.unit), ...(min === null ? {} : { min }), ...(max === null ? {} : { max }) }];
              }).sort((a, b) => a.time - b.time);
              return { dimension: displayDimension(group, labels), points };
            });
            return { catalogRevision: revision, monitor, data: { group, column: column.name, sample: { instance: binding.monitorInstance, app: binding.app, metrics: group.name, field: { name: column.name, type: 0 }, series } } };
          }
          case 'history': {
            const { app, instance, group, field, range } = args as HertzBeatReadArguments['history'];
            const binding = (await currentBindings()).find((b) => b.app === app && b.monitorInstance === instance);
            const metric = binding ? appMetrics(binding.app, group).find((m) => m.field === field && m.history) : undefined;
            if (!binding || !metric) throw new Error('HERTZBEAT_READ_INVALID');
            return await readHistory(binding, metric, range, 0, Number.MAX_SAFE_INTEGER, false);
          }
          case 'historyWindow': {
            const { app, instance, monitorId, group, field, startMs, endMs } = args as HertzBeatReadArguments['historyWindow'];
            const binding = (await currentBindings()).find((b) => b.app === app && b.monitorInstance === instance && b.monitorId === monitorId);
            const metric = binding && endMs >= startMs && endMs - startMs <= DAY_MS ? appMetrics(binding.app, group).find((m) => m.field === field && m.history) : undefined;
            if (!binding || !metric) throw new Error('HERTZBEAT_READ_INVALID');
            const lookbackMs = Math.max(0, now() - startMs);
            if (lookbackMs > hertzBeatMetricRanges['12w'] || endMs > now()) {
              return { app: binding.app, instance: binding.monitorInstance, metrics: metric.group, field: { name: metric.field, type: 0 }, coverage: 'unsupported', values: {} };
            }
            const range: HertzBeatMetricRange = lookbackMs <= hertzBeatMetricRanges['1d'] ? '1d' : lookbackMs <= hertzBeatMetricRanges['1w'] ? '1w' : lookbackMs <= hertzBeatMetricRanges['4w'] ? '4w' : '12w';
            return await readHistory(binding, metric, range, startMs, endMs, true);
          }
          case 'alertRule': {
            const { ruleId } = args as HertzBeatReadArguments['alertRule'];
            if (!options.allowMappedAlerts) throw new Error('HERTZBEAT_READ_INVALID');
            const native = object(unwrap(await client.getAlertRule(ruleId, signal)));
            if (native.id !== ruleId || typeof native.expr !== 'string' || !native.expr.length || native.expr.length > MAX_ALERT_RULE_EXPR_LENGTH
              || !hasSafeAlertRuleLabels(native.labels)) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            const expr = native.expr;
            const platform = readHertzBeatPlatformBindings(sourceId, env).find((p) => p.ruleId === ruleId);
            if (platform) {
              if (native.type !== 'realtime_metric' || expr.trim() !== platformAlertExpression(platform.monitorId)) {
                throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
              }
              verifyPlatformTask(unwrap(await client.getMonitor(platform.monitorId, signal)), platform);
              return { id: ruleId, ruleType: 'platform', monitorId: platform.monitorId, app: platform.app, group: 'summary', metricId: 'slide.platform.availability' };
            }
            if (native.type === 'periodic_metric') {
              if (hasUnsafePeriodicExpr(expr)) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
              return { id: ruleId, ruleType: 'periodic_metric', app: null, monitorId: null, group: null, metricId: null };
            }
            if (native.type !== 'realtime_metric') throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            if (CONTROL_CHARS_EXPR_RE.test(expr) || UNSAFE_JEXL_EXPR_RE.test(expr) || hasUnsafeRealtimeAssignment(expr)) {
              throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            }
            const clauses = splitTopLevelConjunction(expr);
            if (!clauses) {
              return { id: ruleId, ruleType: 'realtime_metric', app: null, monitorId: null, group: null, metricId: null };
            }
            const apps = new Set<string>(), groups = new Set<string>(), monitorIds = new Set<number>(), remaining: string[] = [];
            let appAmbiguous = false, groupAmbiguous = false, monitorAmbiguous = false;
            for (const clause of clauses) {
              const appMatch = EXACT_APP_CLAUSE_RE.exec(clause);
              if (appMatch) {
                const candidate = (appMatch[1] ?? appMatch[2] ?? appMatch[3] ?? appMatch[4] ?? '').trim().toLowerCase();
                if (!isSafeHertzBeatAppName(candidate)) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
                apps.add(candidate); continue;
              }
              const metricMatch = EXACT_METRICS_CLAUSE_RE.exec(clause);
              if (metricMatch) {
                groups.add(metricMatch[1] ?? metricMatch[2] ?? metricMatch[3] ?? metricMatch[4] ?? ''); continue;
              }
              const instMatch = EXACT_INSTANCE_CLAUSE_RE.exec(clause);
              if (instMatch) {
                const num = Number(instMatch[1] ?? instMatch[2] ?? instMatch[3] ?? instMatch[4]);
                if (!Number.isSafeInteger(num) || num <= 0) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
                monitorIds.add(num); continue;
              }
              if (/__app__/u.test(clause)) appAmbiguous = true;
              if (/__metrics__/u.test(clause)) groupAmbiguous = true;
              if (/__instance__/u.test(clause)) monitorAmbiguous = true;
              remaining.push(clause);
            }
            if (apps.size > 1 || monitorIds.size > 1) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
            const app = !appAmbiguous && apps.size === 1 ? [...apps][0] : null;
            const monitorId = !monitorAmbiguous && monitorIds.size === 1 ? [...monitorIds][0] : null;
            const group = !groupAmbiguous && groups.size === 1 ? [...groups][0] : null;
            let metricId: string | null = null;
            if (app && isAllowedHertzBeatApp(app) && group && remaining.length) {
              const strippedRemaining = remaining.map(stripQuotedLiterals);
              const metricApp = app as HertzBeatMetricApp;
              const avail = findHertzBeatAlertMetric(metricApp, `${metricApp}.availability`);
              if (avail && group === avail.group && strippedRemaining.some((c) => /(?<![A-Za-z0-9_])__available__(?![A-Za-z0-9_])/u.test(c))) {
                try {
                  const define = object(unwrap(await client.getAppDefine(metricApp, signal)));
                  const expectedProtocol = isServerApp(metricApp) ? 'ssh' : isNetworkApp(metricApp) ? 'snmp' : 'jdbc';
                  const defs = list(define.metrics ?? []).map(object).filter((g) => g.name === group);
                  if (define.app === metricApp && defs.length === 1 && defs[0].priority === 0 && defs[0].protocol === expectedProtocol) {
                    metricId = avail.id;
                  }
                } catch { /* leave metricId null; resource association still stands */ }
              } else {
                const matches = appMetrics(metricApp, group).filter((m) => {
                  const re = new RegExp(`(?<![A-Za-z0-9_])${m.field}(?![A-Za-z0-9_])`, 'u');
                  return strippedRemaining.some((c) => re.test(c));
                });
                if (matches.length === 1) metricId = matches[0].id;
              }
            }
            return { id: ruleId, ruleType: 'realtime_metric', app, monitorId, group, metricId };
          }
          case 'platformProbe': {
            const uri = (args as HertzBeatReadArguments['platformProbe']).probe === 'liveness' ? '/api/health' : '/api/health/ready';
            const binding = readHertzBeatPlatformBindings(sourceId, env).find((p) => p.uri === uri);
            if (!binding) return { state: 'unconfigured', checkedAt: null, lastSuccessAt: null };
            const task = verifyPlatformTask(unwrap(await client.getMonitor(binding.monitorId, signal)), binding);
            if (task.status === 0) return { state: 'paused', checkedAt: null, lastSuccessAt: null };
            const raw = unwrap(await client.getLatestMetrics(binding.monitorId, 'summary', signal)), time = now(), sample = raw == null ? {} : object(raw);
            const fields = Array.isArray(sample.fields) ? sample.fields.map(object) : [];
            const rows = Array.isArray(sample.valueRows) ? sample.valueRows.map(object) : [];
            const cells = rows.length === 1 && Array.isArray(rows[0].values) ? rows[0].values.map(object) : [];
            const rtIdx = fields.findIndex((f) => f.name === 'responseTime'), rt = rtIdx >= 0 ? cells[rtIdx]?.origin : undefined;
            const sampleTime = sample.time;
            const lastSuccessAt = sample.id === binding.monitorId && sample.app === 'website' && sample.metrics === 'summary'
              && typeof sampleTime === 'number' && Number.isSafeInteger(sampleTime) && sampleTime <= time && sampleTime >= binding.verifiedFromMs
              && typeof rt === 'string' && rt.trim() !== '' && Number.isFinite(Number(rt)) && Number(rt) >= 0 ? sampleTime : null;
            if (task.status === 2) return { state: 'down', checkedAt: null, lastSuccessAt };
            const interval = typeof task.intervals === 'number' && Number.isSafeInteger(task.intervals) && task.intervals > 0 ? task.intervals : null;
            if (task.status !== 1 || lastSuccessAt === null || interval === null) return { state: 'unknown', checkedAt: null, lastSuccessAt };
            return { state: time - lastSuccessAt <= interval * 3000 ? 'up' : 'stale', checkedAt: lastSuccessAt, lastSuccessAt };
          }
          case 'alerts':
          case 'groups': {
            const { page, pageSize, status, sort } = args as HertzBeatReadArguments['alerts'];
            const query: Record<string, string> = { pageIndex: String(page), pageSize: String(pageSize), sort: sort === 'recent' ? 'gmtUpdate' : 'id', order: 'desc', ...(status ? { status } : {}) };
            const result = object(unwrap(operation === 'groups' ? await client.listAlertGroups(query, signal) : await client.listAlerts(query, signal)));
            const content = list(result.content ?? []).map((e) => operation === 'groups'
              ? { ...pick(e, ['id', 'status', 'alertFingerprints']), alerts: list(object(e).alerts ?? []).map(projectAlert) } : projectAlert(e));
            return { ...pick(result, ['number', 'size', 'totalPages', 'last', 'totalElements']), content };
          }
          default: throw new Error('HERTZBEAT_READ_INVALID');
        }
      } catch (error) {
        if (error instanceof HertzBeatReadError) throw error;
        if (error instanceof Error && error.message === 'HERTZBEAT_MONITOR_NOT_FOUND') throw error;
        if (error instanceof Error && error.message === 'HERTZBEAT_RESPONSE_INVALID') throw new HertzBeatReadError('upstream_unavailable', 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID');
        throw new Error('HERTZBEAT_READ_UNAVAILABLE');
      }
    },
  };
}
