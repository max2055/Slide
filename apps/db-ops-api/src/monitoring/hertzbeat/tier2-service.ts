import { createHash } from 'node:crypto';
import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import { isSafeHertzBeatAppName, type HertzBeatClient, type HertzBeatMonitorDetail, type HertzBeatMonitorRecord, type HertzBeatResult, type HertzBeatSummaryEntry } from './client.js';
import {
  hertzBeatMetricRanges, type HertzBeatDisplayGroup, type HertzBeatGroupLatest, type HertzBeatMetricRange,
  type HertzBeatTier2AppSummary, type HertzBeatTier2CategorySummary, type HertzBeatTier2MonitorList,
  type HertzBeatTier2MonitorMetrics, type HertzBeatTier2Summary, type Tier2MonitorItem, type Tier2MonitorLabel,
} from './contract.js';
import {
  APP_DEFINE_CACHE_TTL_MS, createDirectHertzBeatReaderCache, displayLatestNumber, displayNumber, formatLocalTime,
  getCachedMonitorDetail, isSensitiveFieldName, resolveI18nLabel, textValue, upstreamHistoryRange, type DirectHertzBeatReaderCache,
} from './direct-reader.js';
import { availability, staleAfterMs, uniqueDimensions } from './metrics.js';
import { readHertzBeatPlatformBindings } from './platform-alerts.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime, type HertzBeatRuntimeManager } from './runtime.js';
import {
  COMPACT_SENSITIVE_CORE_RE, CONTROL_CHARS_RE, SENSITIVE_KV_TOKENS, isSensitiveKeyToken,
  isSensitiveTier2LabelKey, sanitizeTier2DisplayText, sanitizeTier2Instance, tokenizeKeyName,
} from './tier2-redaction.js';
import { object } from './transport.js';
import { awaitWithSignal, readThroughTtlCache, type TtlEntry } from './ttl-cache.js';

export { isSensitiveTier2LabelKey, sanitizeTier2DisplayText, sanitizeTier2Instance };

export const TIER2_SUMMARY_CACHE_TTL_MS = 15_000;
export const TIER2_LIST_CACHE_TTL_MS = 12_000;
export const TIER2_DEFINE_CACHE_MAX_ENTRIES = 128;
export const TIER2_LIST_CACHE_MAX_ENTRIES = 32;
export const TIER2_MAX_SCAN_PAGES = 20;
export const TIER2_SCAN_PAGE_SIZE = 100;
export const TIER2_MAX_GROUP_ROWS = 500;
export const TIER2_MAX_LABELS = 32;

const MAX_DEFINE_RAW = 256, MAX_DEFINE_ITEMS = 96;
const SAFE_CATEGORY_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const SAFE_RAW_DEFINE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const HAS_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const COMPACT_SENSITIVE_FIELD_EXTRA_RE = /sqltext|sqlfulltext|digesttext|sqlquery|querytext|command|cmdline|argv|processargs|statementtext|payload|authentication|authstring|pem|ssh/iu;
const SENSITIVE_FIELD_EXTRA_TOKENS = new Set(['sql', 'query', 'cmd', 'command', 'statement']);

export function isSensitiveTier2FieldName(rawField: string): boolean {
  if (isSensitiveFieldName(rawField)) return true;
  const compact = rawField.replace(/[_.:-]/gu, '').toLowerCase();
  if (!compact || COMPACT_SENSITIVE_CORE_RE.test(compact) || COMPACT_SENSITIVE_FIELD_EXTRA_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(rawField);
  return tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok) || SENSITIVE_FIELD_EXTRA_TOKENS.has(tok)) || isSensitiveKeyToken(tokens);
}

export class Tier2ActionError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export interface Tier2ParsedColumn { id: string; name: string; label: string; type: number; dimension: boolean; unit: string | null; }
export interface Tier2ParsedGroup { id: string; name: string; label: string; priority: number; visible: boolean; columns: Tier2ParsedColumn[]; }
export interface Tier2ParsedDefine { category: string; revision: string; groups: readonly Tier2ParsedGroup[]; visibleGroups: readonly Tier2ParsedGroup[]; }
interface ListSnapshot { items: readonly Tier2MonitorItem[]; truncated: boolean; }
export type Tier2MonitorStatusFilter = 'up' | 'down' | 'paused';
export interface ListTier2MonitorsOptions { category?: string; app?: string; status?: Tier2MonitorStatusFilter; keyword?: string; page?: number; pageSize?: number; offset?: number; }
export interface Tier2RuntimeSource {
  resolve(): Promise<ActiveHertzBeatRuntime | null>;
  inspectConfigState?(): Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'>;
  onChange?(listener: () => void): () => void;
}
type ActiveClientRuntime = ActiveHertzBeatRuntime & { client: HertzBeatClient };

const isPositiveSafeId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const nonNegInt = (v: unknown): number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
const domAbortError = () => new DOMException('Aborted', 'AbortError');
const awaitWithAbort = <T>(p: Promise<T>, signal?: AbortSignal): Promise<T> => awaitWithSignal(p, signal, domAbortError);
const mapMonitorStatus = (s: unknown): Tier2MonitorItem['status'] => s === 1 ? 'up' : s === 2 ? 'down' : s === 0 ? 'paused' : 'unknown';
const statusFilterToCode = (s?: Tier2MonitorStatusFilter): number | undefined => s === 'up' ? 1 : s === 'down' ? 2 : s === 'paused' ? 0 : undefined;

export function normalizeTier2Category(raw: unknown): string {
  if (typeof raw !== 'string') return 'other';
  const lowered = raw.replace(CONTROL_CHARS_RE, '').trim().toLowerCase();
  return !lowered || !SAFE_CATEGORY_PATTERN.test(lowered) || lowered.includes('..') ? 'other' : lowered;
}

export function sanitizeTier2Labels(raw: unknown): Tier2MonitorLabel[] {
  if (!raw || typeof raw !== 'object') return [];
  const pairs: Array<[unknown, unknown]> = Array.isArray(raw)
    ? raw.flatMap((entry) => entry && typeof entry === 'object' ? [[(entry as { key?: unknown; name?: unknown }).key ?? (entry as { name?: unknown }).name, (entry as { value?: unknown }).value] as [unknown, unknown]] : [])
    : Object.entries(raw as Record<string, unknown>);
  const out: Tier2MonitorLabel[] = [], seenKeys = new Set<string>();
  for (const [rawKey, rawValue] of pairs) {
    if (typeof rawKey !== 'string') continue;
    const key = rawKey.replace(CONTROL_CHARS_RE, '').trim();
    if (!key || key.length > 64 || isSensitiveTier2LabelKey(key) || (rawValue !== null && rawValue !== undefined && typeof rawValue === 'object') || seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({ key, value: rawValue == null ? '' : sanitizeTier2DisplayText(String(rawValue), 128) });
    if (out.length >= TIER2_MAX_LABELS) break;
  }
  return out;
}

export function projectTier2MonitorItem(record: HertzBeatMonitorRecord, category: string): Tier2MonitorItem | null {
  if (!isPositiveSafeId(record.id) || !isSafeHertzBeatAppName(record.app) || ALLOWED_HERTZBEAT_APP_SET.has(record.app)) return null;
  const intervals = typeof record.intervals === 'number' && Number.isInteger(record.intervals) && record.intervals >= 1 && record.intervals <= 2_147_483_647 ? record.intervals : null;
  return {
    id: record.id, name: sanitizeTier2DisplayText(record.name, 120) || `${record.app} #${record.id}`, app: record.app,
    category: normalizeTier2Category(category), instance: sanitizeTier2Instance(record.instance, 200) || null,
    status: mapMonitorStatus(record.status), intervals, labels: sanitizeTier2Labels(record.labels), updatedAt: formatLocalTime(record.gmtUpdate),
  };
}

function toUniqueDisplayId(rawName: string, prefix: 'g' | 'f', used: Set<string>): string {
  let base = rawName.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
  if (!base || !/^[a-z]/u.test(base)) base = `${prefix}-${base || 'item'}`;
  if (base.length > 64) base = base.slice(0, 64).replace(/-+$/gu, '') || `${prefix}-item`;
  let candidate = base, suffix = 2;
  while (used.has(candidate)) {
    const tag = `-${suffix++}`;
    candidate = `${base.slice(0, Math.max(1, 64 - tag.length)).replace(/-+$/gu, '')}${tag}`;
  }
  used.add(candidate);
  return candidate;
}

export function parseTier2AppDefine(raw: unknown, expectedApp: string): Tier2ParsedDefine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const def = raw as Record<string, unknown>;
  if (def.app !== expectedApp || !Array.isArray(def.metrics) || !def.metrics.length || def.metrics.length > MAX_DEFINE_RAW) return null;
  const category = normalizeTier2Category(def.category), usedGroupIds = new Set<string>();
  const parsed: Array<{ group: Tier2ParsedGroup; index: number }> = [];

  for (let index = 0; index < def.metrics.length; index++) {
    const entry = def.metrics[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const metric = entry as Record<string, unknown>, rawName = metric.name;
    if (typeof rawName !== 'string' || !SAFE_RAW_DEFINE_NAME.test(rawName) || rawName.includes('..') || !Array.isArray(metric.fields) || !metric.fields.length || metric.fields.length > MAX_DEFINE_RAW) continue;
    const usedFieldIds = new Set<string>(), columns: Tier2ParsedColumn[] = [];
    for (const rawField of metric.fields) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
      const field = rawField as Record<string, unknown>, fieldName = field.field;
      if (typeof fieldName !== 'string' || !SAFE_RAW_DEFINE_NAME.test(fieldName) || fieldName.includes('..') || isSensitiveTier2FieldName(fieldName)) continue;
      columns.push({
        id: toUniqueDisplayId(fieldName, 'f', usedFieldIds), name: fieldName,
        label: resolveI18nLabel(field.i18n) ?? fieldName,
        type: typeof field.type === 'number' && Number.isInteger(field.type) ? field.type : 1,
        dimension: field.label === true,
        unit: typeof field.unit === 'string' ? (textValue(field.unit.trim(), 32) || null) : null,
      });
      if (columns.length >= MAX_DEFINE_ITEMS) break;
    }
    if (!columns.length) continue;
    parsed.push({
      group: {
        id: toUniqueDisplayId(rawName, 'g', usedGroupIds), name: rawName, label: resolveI18nLabel(metric.i18n) ?? rawName,
        priority: typeof metric.priority === 'number' && Number.isFinite(metric.priority) ? metric.priority : Number.MAX_SAFE_INTEGER,
        visible: metric.visible !== false, columns,
      },
      index,
    });
    if (parsed.length >= MAX_DEFINE_ITEMS) break;
  }
  if (!parsed.length) return null;
  parsed.sort((l, r) => l.group.priority - r.group.priority || l.index - r.index);
  const groups = parsed.map((e) => e.group), visibleGroups = groups.filter((g) => g.visible);
  const revisionPayload = visibleGroups.map(({ id, name, label, columns }) => ({ id, name, label, columns }));
  const revision = createHash('sha256').update(JSON.stringify({ app: expectedApp, groups: revisionPayload })).digest('hex');
  return { category, revision, groups, visibleGroups };
}

const toDisplayGroups = (groups: readonly Tier2ParsedGroup[]): HertzBeatDisplayGroup[] =>
  groups.map(({ id, label, columns }) => ({ id, label, columns: columns.map((c) => ({ id: c.id, label: c.label, unit: c.unit, type: c.type === 0 ? 'number' : 'text' })) }));

const mapUpstreamFailure = (result: Exclude<HertzBeatResult<unknown>, { kind: 'found' }>, allowNotFound = false): Tier2ActionError =>
  allowNotFound && result.kind === 'not_found' ? new Tier2ActionError(404, 'MONITOR_NOT_FOUND')
    : new Tier2ActionError(502, result.kind === 'auth_failed' ? 'HERTZBEAT_AUTH_FAILED' : 'HERTZBEAT_UPSTREAM_UNAVAILABLE');

const matchesKeyword = (item: Tier2MonitorItem, needle: string): boolean =>
  item.name.toLowerCase().includes(needle) || item.app.toLowerCase().includes(needle) || item.category.toLowerCase().includes(needle)
  || Boolean(item.instance?.toLowerCase().includes(needle))
  || item.labels.some((e) => e.key.toLowerCase().includes(needle) || e.value.toLowerCase().includes(needle));

function buildDimensionLabel(dimCols: readonly Tier2ParsedColumn[], readVal: (colName: string) => unknown, maxLen: number): string | null {
  if (!dimCols.length) return null;
  const parts: string[] = [];
  for (const col of dimCols) {
    const raw = readVal(col.name);
    const clean = typeof raw === 'string' && raw !== '&nbsp;' ? sanitizeTier2DisplayText(raw, maxLen) : '';
    if (!clean) return null;
    parts.push(clean);
  }
  return parts.join(' · ');
}

function rebuildSummaryFromApps(apps: readonly HertzBeatTier2AppSummary[]): HertzBeatTier2Summary {
  const sortedApps = [...apps].filter((e) => e.total > 0).sort((a, b) => b.total - a.total || a.app.localeCompare(b.app));
  const categoryMap = new Map<string, HertzBeatTier2CategorySummary>();
  let total = 0, available = 0, unavailable = 0, paused = 0;
  for (const entry of sortedApps) {
    total += entry.total; available += entry.available; unavailable += entry.unavailable; paused += entry.paused;
    const cat = categoryMap.get(entry.category);
    if (cat) { cat.total += entry.total; cat.available += entry.available; cat.unavailable += entry.unavailable; cat.paused += entry.paused; }
    else categoryMap.set(entry.category, { category: entry.category, total: entry.total, available: entry.available, unavailable: entry.unavailable, paused: entry.paused });
  }
  return { configured: true, total, available, unavailable, paused, categories: [...categoryMap.values()].sort((a, b) => b.total - a.total || a.category.localeCompare(b.category)), apps: sortedApps };
}

export class HertzBeatTier2Service {
  private cacheGeneration = 0;
  private readonly summaryCache = new Map<string, TtlEntry<HertzBeatTier2Summary>>();
  private readonly summaryInFlight = new Map<string, Promise<HertzBeatTier2Summary>>();
  private readonly listCache = new Map<string, TtlEntry<ListSnapshot>>();
  private readonly listInFlight = new Map<string, Promise<ListSnapshot>>();
  private readonly defineCache = new Map<string, TtlEntry<Tier2ParsedDefine>>();
  private readonly defineInFlight = new Map<string, Promise<Tier2ParsedDefine>>();
  private readonly fallbackReadCache: DirectHertzBeatReaderCache;

  constructor(
    private readonly runtime: Tier2RuntimeSource = hertzBeatRuntime as HertzBeatRuntimeManager,
    private readonly now: () => number = Date.now,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.fallbackReadCache = createDirectHertzBeatReaderCache();
    this.runtime.onChange?.(() => this.clearCaches());
  }

  private resolvePlatformProbeMonitorIds(sourceId: string): ReadonlySet<number> {
    try { return new Set(readHertzBeatPlatformBindings(sourceId, this.env).map((b) => b.monitorId)); }
    catch { throw new Tier2ActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE'); }
  }

  clearCaches(): void {
    this.cacheGeneration += 1;
    this.summaryCache.clear(); this.summaryInFlight.clear();
    this.listCache.clear(); this.listInFlight.clear();
    this.defineCache.clear(); this.defineInFlight.clear();
    this.fallbackReadCache.clear();
  }

  private async resolveActiveRuntime(): Promise<ActiveClientRuntime | null> {
    let active: ActiveHertzBeatRuntime | null;
    try { active = await this.runtime.resolve(); } catch { throw new Tier2ActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE'); }
    if (!active?.client) {
      if ((await this.runtime.inspectConfigState?.().catch(() => 'error' as const)) === 'error') throw new Tier2ActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
      return null;
    }
    return active as ActiveClientRuntime;
  }

  private async resolveRequiredRuntime(): Promise<ActiveClientRuntime> {
    const active = await this.resolveActiveRuntime();
    if (!active) throw new Tier2ActionError(409, 'HERTZBEAT_NOT_ENABLED');
    return active;
  }

  private readCached<V>(
    values: Map<string, TtlEntry<V>>, inFlight: Map<string, Promise<V>>, key: string, ttlMs: number, load: () => Promise<V>,
    options: { maxEntries?: number; signal?: AbortSignal } = {},
  ): Promise<V> {
    const generation = this.cacheGeneration;
    return readThroughTtlCache({
      values, inFlight, key, ttlMs, maxEntries: options.maxEntries, now: this.now, signal: options.signal,
      fallbackAbortError: domAbortError, isCurrent: () => this.cacheGeneration === generation,
      wrapCached: (v) => v, extractCacheable: (value) => ({ store: true, value }), load,
    });
  }

  private async readSummaryFromRuntime(active: ActiveClientRuntime, signal?: AbortSignal): Promise<HertzBeatTier2Summary> {
    signal?.throwIfAborted();
    const platformIds = this.resolvePlatformProbeMonitorIds(active.sourceId);
    return this.readCached(this.summaryCache, this.summaryInFlight, active.sourceId, TIER2_SUMMARY_CACHE_TTL_MS, async () => {
      const res = await active.client.summary();
      if (res.kind !== 'found') throw mapUpstreamFailure(res);
      let summary = buildTier2Summary(res.data.apps);
      const websiteEntry = platformIds.size > 0 ? summary.apps.find((e) => e.app === 'website') : undefined;
      if (websiteEntry) {
        const snap = await this.getScannedSnapshot(active, new Map([['website', websiteEntry.category]]), platformIds, 'website');
        let available = 0, unavailable = 0, paused = 0;
        for (const item of snap.items) { if (item.status === 'up') available++; else if (item.status === 'down') unavailable++; else if (item.status === 'paused') paused++; }
        summary = rebuildSummaryFromApps(summary.apps.flatMap((entry) =>
          entry.app !== 'website' ? [entry] : snap.items.length > 0 ? [{ app: 'website', category: entry.category, total: snap.items.length, available, unavailable, paused }] : []));
      }
      return summary;
    }, { signal });
  }

  private async resolveDefine(active: ActiveClientRuntime, app: string, signal?: AbortSignal): Promise<Tier2ParsedDefine> {
    signal?.throwIfAborted();
    if (!isSafeHertzBeatAppName(app)) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    return this.readCached(this.defineCache, this.defineInFlight, `${active.sourceId}|${app}`, APP_DEFINE_CACHE_TTL_MS, async () => {
      const res = await active.client.getAppDefine(app);
      if (res.kind !== 'found') throw mapUpstreamFailure(res);
      const parsed = parseTier2AppDefine(res.data, app);
      if (!parsed) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      return parsed;
    }, { maxEntries: TIER2_DEFINE_CACHE_MAX_ENTRIES, signal });
  }

  private async getScannedSnapshot(
    active: ActiveClientRuntime, categoryByApp: ReadonlyMap<string, string>, platformIds: ReadonlySet<number>,
    app?: string, statusCode?: number, signal?: AbortSignal,
  ): Promise<ListSnapshot> {
    signal?.throwIfAborted();
    return this.readCached(this.listCache, this.listInFlight, `${active.sourceId}|${app ?? '*'}|${statusCode ?? '*'}`, TIER2_LIST_CACHE_TTL_MS, async () => {
      const items: Tier2MonitorItem[] = [], seenIds = new Set<number>();
      let truncated = false;
      for (let pageIndex = 0; pageIndex < TIER2_MAX_SCAN_PAGES; pageIndex++) {
        const res = await active.client.listMonitorsPage({ ...(app !== undefined ? { app } : {}), ...(statusCode !== undefined ? { status: statusCode } : {}), pageIndex, pageSize: TIER2_SCAN_PAGE_SIZE });
        if (res.kind !== 'found') throw mapUpstreamFailure(res);
        for (const raw of res.data.content) {
          if (app !== undefined && raw.app !== app) continue;
          const projected = projectTier2MonitorItem(raw, categoryByApp.get(raw.app) ?? 'other');
          if (!projected || platformIds.has(projected.id) || seenIds.has(projected.id)) continue;
          seenIds.add(projected.id);
          items.push(projected);
        }
        if (res.data.last || res.data.content.length < TIER2_SCAN_PAGE_SIZE) { truncated = false; break; }
        if (pageIndex === TIER2_MAX_SCAN_PAGES - 1) truncated = true;
      }
      items.sort((l, r) => r.id - l.id);
      return { items, truncated };
    }, { maxEntries: TIER2_LIST_CACHE_MAX_ENTRIES, signal });
  }

  private async fetchTier2MonitorDetail(active: ActiveClientRuntime, monitorId: number, signal?: AbortSignal): Promise<HertzBeatMonitorDetail> {
    signal?.throwIfAborted();
    if (this.resolvePlatformProbeMonitorIds(active.sourceId).has(monitorId)) throw new Tier2ActionError(404, 'MONITOR_NOT_FOUND');
    const res = await awaitWithAbort(getCachedMonitorDetail(active.client, monitorId, { cache: active.readCache ?? this.fallbackReadCache, now: this.now }), signal);
    if (res.kind !== 'found') throw mapUpstreamFailure(res, true);
    const app = res.data.monitor?.app;
    if (typeof app !== 'string') throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    if (ALLOWED_HERTZBEAT_APP_SET.has(app)) throw new Tier2ActionError(409, 'TIER1_USE_TIER1_ROUTE');
    if (!isSafeHertzBeatAppName(app)) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    return res.data;
  }

  private resolveMonitorCategoryFromCache(sourceId: string, app: string, fallback: string): string {
    const cached = this.summaryCache.get(sourceId);
    return cached && cached.expiresAt > this.now() ? (cached.value.apps.find((e) => e.app === app)?.category ?? fallback) : fallback;
  }

  async getSummary(signal?: AbortSignal): Promise<HertzBeatTier2Summary> {
    signal?.throwIfAborted();
    const active = await this.resolveActiveRuntime();
    return active ? this.readSummaryFromRuntime(active, signal) : { configured: false, total: 0, available: 0, unavailable: 0, paused: 0, categories: [], apps: [] };
  }

  async listMonitors(options: ListTier2MonitorsOptions = {}, signal?: AbortSignal): Promise<HertzBeatTier2MonitorList> {
    signal?.throwIfAborted();
    const page = options.page ?? 0, pageSize = options.pageSize ?? 20;
    const empty = (configured: boolean): HertzBeatTier2MonitorList => ({ configured, items: [], total: 0, page, pageSize, truncated: false });
    const active = await this.resolveActiveRuntime();
    if (!active) return empty(false);

    const platformIds = this.resolvePlatformProbeMonitorIds(active.sourceId);
    const summary = await this.readSummaryFromRuntime(active, signal);
    const categoryByApp = new Map(summary.apps.map((e) => [e.app, e.category]));
    if (summary.total === 0) return empty(true);
    if (options.app) {
      const appSummary = summary.apps.find((e) => e.app === options.app);
      if (!appSummary || (options.category && appSummary.category !== options.category)) return empty(true);
    } else if (options.category && !summary.categories.some((e) => e.category === options.category)) return empty(true);

    const statusCode = statusFilterToCode(options.status), keyword = options.keyword?.trim() || '';
    const alignedFastPath = options.offset === undefined || options.offset % pageSize === 0;
    if (options.app && !keyword && alignedFastPath && !(options.app === 'website' && platformIds.size > 0)) {
      const effectivePage = options.offset !== undefined ? Math.floor(options.offset / pageSize) : page;
      const res = await active.client.listMonitorsPage({ app: options.app, ...(statusCode !== undefined ? { status: statusCode } : {}), pageIndex: effectivePage, pageSize }, signal);
      if (res.kind !== 'found') throw mapUpstreamFailure(res);
      const fallbackCategory = categoryByApp.get(options.app) ?? 'other';
      const items = res.data.content.flatMap((raw) => {
        if (raw.app !== options.app) return [];
        const projected = projectTier2MonitorItem(raw, fallbackCategory);
        return projected && !platformIds.has(projected.id) ? [projected] : [];
      });
      return { configured: true, items, total: res.data.totalElements, page: effectivePage, pageSize, truncated: false };
    }

    const snapshot = await this.getScannedSnapshot(active, categoryByApp, platformIds, options.app, statusCode, signal);
    const needle = keyword.toLowerCase();
    const filtered = snapshot.items.filter((item) => (!options.category || item.category === options.category) && (!needle || matchesKeyword(item, needle)));
    const offset = options.offset ?? page * pageSize;
    return { configured: true, items: filtered.slice(offset, offset + pageSize), total: filtered.length, page, pageSize, truncated: snapshot.truncated };
  }

  async inspectMonitorGroupsForTool(monitorId: number, signal?: AbortSignal): Promise<{ monitor: Tier2MonitorItem; groups: readonly Tier2ParsedGroup[]; catalogRevision: string }> {
    signal?.throwIfAborted();
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId, signal);
    const define = await this.resolveDefine(active, detail.monitor.app, signal);
    const monitor = projectTier2MonitorItem(detail.monitor, this.resolveMonitorCategoryFromCache(active.sourceId, detail.monitor.app, define.category));
    if (!monitor) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    return { monitor, groups: define.visibleGroups, catalogRevision: define.revision };
  }

  async getMonitorMetrics(monitorId: number): Promise<HertzBeatTier2MonitorMetrics> {
    const { monitor, groups, catalogRevision } = await this.inspectMonitorGroupsForTool(monitorId);
    return { source: 'hertzbeat', profileVersion: 1, monitor, groups: toDisplayGroups(groups), catalogRevision };
  }

  async queryMonitorMetricGroup(monitorId: number, metricId: string, catalogRevision?: string, signal?: AbortSignal): Promise<HertzBeatGroupLatest> {
    signal?.throwIfAborted();
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId, signal);
    const define = await this.resolveDefine(active, detail.monitor.app, signal);
    if (catalogRevision !== undefined && catalogRevision !== define.revision) throw new Tier2ActionError(409, 'HERTZBEAT_CATALOG_CHANGED');
    const group = define.visibleGroups.find((e) => e.id === metricId);
    if (!group) throw new Tier2ActionError(400, 'HERTZBEAT_METRIC_UNAVAILABLE');

    const staleLimit = staleAfterMs({ status: detail.monitor.status, scheduleType: detail.monitor.scheduleType, intervals: detail.monitor.intervals });
    const emptyResult: HertzBeatGroupLatest = { operation: 'latest-group', status: 'empty', metricId: group.id, time: null, staleAfterMs: staleLimit, rows: [] };
    const rawRes = await active.client.getLatestMetrics(monitorId, group.name, signal);
    if (rawRes.kind === 'not_found') return emptyResult;
    if (rawRes.kind !== 'found') throw mapUpstreamFailure(rawRes);
    if (rawRes.data == null) return emptyResult;

    let result: Record<string, unknown>;
    try { result = object(rawRes.data); } catch { throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'); }
    if (result.id !== monitorId || result.app !== detail.monitor.app || result.metrics !== group.name) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    const sampleTime = result.time;
    if (typeof sampleTime !== 'number' || !Number.isSafeInteger(sampleTime) || sampleTime <= 0) return emptyResult;

    const indexByName = new Map<string, number>();
    (Array.isArray(result.fields) ? result.fields : []).forEach((f, idx) => {
      if (f && typeof f === 'object' && !Array.isArray(f) && typeof (f as { name?: unknown }).name === 'string' && !indexByName.has((f as { name: string }).name)) {
        indexByName.set((f as { name: string }).name, idx);
      }
    });
    const allValueRows = Array.isArray(result.valueRows) ? result.valueRows : [];
    const truncated = allValueRows.length > TIER2_MAX_GROUP_ROWS;
    const dimColumns = group.columns.filter((c) => c.dimension);
    const projectedRows = uniqueDimensions((truncated ? allValueRows.slice(0, TIER2_MAX_GROUP_ROWS) : allValueRows).map((rawRow) => {
      const row = rawRow && typeof rawRow === 'object' && !Array.isArray(rawRow) ? rawRow as Record<string, unknown> : {};
      const values = Array.isArray(row.values) ? row.values : [];
      const rowLabels = row.labels && typeof row.labels === 'object' && !Array.isArray(row.labels) ? row.labels as Record<string, unknown> : {};
      const cellOrigin = (name: string) => {
        const idx = indexByName.get(name);
        return idx !== undefined && values[idx] && typeof values[idx] === 'object' ? (values[idx] as { origin?: unknown }).origin : undefined;
      };
      const dimension = buildDimensionLabel(dimColumns, (name) => rowLabels[name] !== undefined ? rowLabels[name] : cellOrigin(name), 1024);
      const rowValues = group.columns.map((col) => {
        const origin = cellOrigin(col.name);
        if (col.type === 0) return displayLatestNumber(origin, col.unit);
        return typeof origin === 'string' && origin !== '&nbsp;' ? (sanitizeTier2DisplayText(origin, 4096) || null) : null;
      });
      return { dimension, values: rowValues };
    }));
    const isEmpty = projectedRows.every((r) => r.values.every((v) => v === null));
    return { operation: 'latest-group', status: availability(isEmpty, sampleTime, staleLimit, this.now()), metricId: group.id, time: sampleTime, staleAfterMs: staleLimit, rows: projectedRows, ...(truncated ? { truncated: true } : {}) };
  }

  async queryMonitorRealtimeGroupForTool(monitorId: number, metricGroup: string, signal?: AbortSignal): Promise<{ monitor: Tier2MonitorItem; group: Tier2ParsedGroup; result: HertzBeatGroupLatest }> {
    signal?.throwIfAborted();
    const { monitor, groups, catalogRevision } = await this.inspectMonitorGroupsForTool(monitorId, signal);
    const group = groups.find((e) => e.id === metricGroup || e.name === metricGroup);
    if (!group) throw new Tier2ActionError(400, 'HERTZBEAT_METRIC_UNAVAILABLE');
    return { monitor, group, result: await this.queryMonitorMetricGroup(monitorId, group.id, catalogRevision, signal) };
  }

  async queryMonitorHistoryGroupForTool(
    monitorId: number, metricGroup: string, requestedFields: readonly string[], period: '1h' | '6h' | '24h' | '7d', signal?: AbortSignal,
  ): Promise<{
    monitor: Tier2MonitorItem; group: Tier2ParsedGroup; period: '1h' | '6h' | '24h' | '7d';
    metrics: Array<{ id: string; name: string; label: string; unit: string | null; status: 'available' | 'empty'; series: Array<{ dimension: string | null; points: Array<{ time: number; value: number | null; min?: number; max?: number }> }> }>;
  }> {
    signal?.throwIfAborted();
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId, signal);
    const app = detail.monitor.app;
    const define = await this.resolveDefine(active, app, signal);
    const group = define.visibleGroups.find((e) => e.id === metricGroup || e.name === metricGroup);
    if (!group) throw new Tier2ActionError(400, 'HERTZBEAT_METRIC_UNAVAILABLE');

    const selectedCols: Tier2ParsedColumn[] = [], seenColNames = new Set<string>();
    for (const fieldRef of requestedFields) {
      const col = group.columns.find((e) => e.name === fieldRef || e.id === fieldRef);
      if (!col || col.type !== 0) throw new Tier2ActionError(400, 'INVALID_ARGUMENTS');
      if (!seenColNames.has(col.name)) { seenColNames.add(col.name); selectedCols.push(col); }
    }
    if (!selectedCols.length) throw new Tier2ActionError(400, 'INVALID_ARGUMENTS');

    const rawInstance = typeof detail.monitor.instance === 'string' ? detail.monitor.instance.trim() : '';
    if (!rawInstance || rawInstance === '.' || rawInstance === '..' || HAS_CONTROL_CHARS_RE.test(rawInstance)) throw new Tier2ActionError(409, 'TIER2_HISTORY_UNAVAILABLE');

    // Prove exclusive `(app, instance)` ownership across all pages of `app` (fail closed on partial/malformed/case-colliding scans).
    const targetKey = rawInstance.toLowerCase(), matchingPeerIds = new Set<number>();
    let completed = false, seenCount = 0;
    for (let pageIndex = 0; pageIndex < TIER2_MAX_SCAN_PAGES; pageIndex++) {
      signal?.throwIfAborted();
      const pageRes = await active.client.listMonitorsPage({ app, pageIndex, pageSize: TIER2_SCAN_PAGE_SIZE }, signal);
      if (pageRes.kind !== 'found') throw mapUpstreamFailure(pageRes);
      for (const entry of pageRes.data.content) {
        if (!entry || typeof entry !== 'object' || !isPositiveSafeId(entry.id) || entry.app !== app || (entry.instance !== undefined && entry.instance !== null && typeof entry.instance !== 'string')) {
          throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        }
        if (typeof entry.instance === 'string' && entry.instance.trim().toLowerCase() === targetKey) matchingPeerIds.add(entry.id);
      }
      seenCount += pageRes.data.content.length;
      if (matchingPeerIds.size > 1) throw new Tier2ActionError(409, 'TIER2_HISTORY_KEY_AMBIGUOUS');
      if (pageRes.data.last) {
        if (pageRes.data.totalElements > seenCount) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        completed = true; break;
      }
      if (!pageRes.data.content.length) break;
    }
    if (!completed || matchingPeerIds.size !== 1 || !matchingPeerIds.has(monitorId)) throw new Tier2ActionError(409, 'TIER2_HISTORY_KEY_AMBIGUOUS');

    const monitor = projectTier2MonitorItem(detail.monitor, this.resolveMonitorCategoryFromCache(active.sourceId, app, define.category));
    if (!monitor) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');

    const range: HertzBeatMetricRange = period === '24h' ? '1d' : period === '7d' ? '1w' : period;
    const aggregate = period === '7d', currentNow = this.now(), startMs = Math.max(1, currentNow - hertzBeatMetricRanges[range]);
    const dimCols = group.columns.filter((c) => c.dimension);

    const metrics = await Promise.all(selectedCols.map(async (col) => {
      signal?.throwIfAborted();
      const historyRes = await active.client.getHistoryMetrics(rawInstance, `${app}.${group.name}.${col.name}`, { history: upstreamHistoryRange(range), interval: String(aggregate) }, signal);
      if (historyRes.kind === 'not_found') return { id: col.id, name: col.name, label: col.label, unit: col.unit, status: 'empty' as const, series: [] };
      if (historyRes.kind !== 'found') throw mapUpstreamFailure(historyRes);
      if (historyRes.data == null) return { id: col.id, name: col.name, label: col.label, unit: col.unit, status: 'empty' as const, series: [] };
      let data: Record<string, unknown>, fieldObj: Record<string, unknown>;
      try { data = object(historyRes.data); fieldObj = object(data.field); } catch { throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'); }
      if (data.instance !== rawInstance || (data.app != null && data.app !== app) || data.metrics !== group.name || fieldObj.name !== col.name || fieldObj.type !== 0) {
        throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }
      const rawValues = data.values && typeof data.values === 'object' && !Array.isArray(data.values) ? data.values as Record<string, unknown> : {};
      const series = uniqueDimensions(Object.entries(rawValues).map(([labelKey, rawPoints]) => {
        let labels: Record<string, unknown> = {};
        try { const p = JSON.parse(labelKey); if (p && typeof p === 'object' && !Array.isArray(p)) labels = p as Record<string, unknown>; } catch { /* opaque key */ }
        const dim = buildDimensionLabel(dimCols, (name) => labels[name], 256);
        const points = (Array.isArray(rawPoints) ? rawPoints : []).flatMap((rawPt) => {
          if (!rawPt || typeof rawPt !== 'object' || Array.isArray(rawPt)) return [];
          const pt = rawPt as Record<string, unknown>, time = pt.time;
          if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < startMs || time > currentNow + 60_000) return [];
          const value = displayNumber(aggregate ? pt.mean : pt.origin, col.unit);
          const min = aggregate ? displayNumber(pt.min, col.unit) : null;
          const max = aggregate ? displayNumber(pt.max, col.unit) : null;
          return [{ time, value, ...(min === null ? {} : { min }), ...(max === null ? {} : { max }) }];
        }).sort((a, b) => a.time - b.time);
        return { dimension: dim ? dim.slice(0, 256) : null, points };
      }).filter((e) => e.points.length > 0));
      return { id: col.id, name: col.name, label: col.label, unit: col.unit, status: series.some((e) => e.points.some((pt) => pt.value !== null)) ? 'available' as const : 'empty' as const, series };
    }));
    return { monitor, group, period, metrics };
  }
}

export function buildTier2Summary(entries: readonly HertzBeatSummaryEntry[]): HertzBeatTier2Summary {
  const appsMap = new Map<string, HertzBeatTier2AppSummary>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !isSafeHertzBeatAppName(entry.app) || ALLOWED_HERTZBEAT_APP_SET.has(entry.app)) continue;
    const available = nonNegInt(entry.availableSize), unavailable = nonNegInt(entry.unAvailableSize), paused = nonNegInt(entry.unManageSize);
    const sum = available + unavailable + paused;
    const total = Math.max(typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : sum, sum);
    if (total <= 0) continue;
    const category = normalizeTier2Category(entry.category), existing = appsMap.get(entry.app);
    if (existing) { existing.total += total; existing.available += available; existing.unavailable += unavailable; existing.paused += paused; }
    else appsMap.set(entry.app, { app: entry.app, category, total, available, unavailable, paused });
  }
  return rebuildSummaryFromApps([...appsMap.values()]);
}

export const hertzBeatTier2Service = new HertzBeatTier2Service();
