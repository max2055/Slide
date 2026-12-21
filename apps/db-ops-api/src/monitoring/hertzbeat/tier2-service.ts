import { createHash } from 'node:crypto';
import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import {
  isSafeHertzBeatAppName,
  type HertzBeatClient,
  type HertzBeatMonitorDetail,
  type HertzBeatMonitorRecord,
  type HertzBeatResult,
  type HertzBeatSummaryEntry,
} from './client.js';
import type {
  HertzBeatDisplayGroup,
  HertzBeatGroupLatest,
  HertzBeatTier2AppSummary,
  HertzBeatTier2CategorySummary,
  HertzBeatTier2MonitorList,
  HertzBeatTier2MonitorMetrics,
  HertzBeatTier2Summary,
  Tier2MonitorItem,
  Tier2MonitorLabel,
} from './contract.js';
import {
  APP_DEFINE_CACHE_TTL_MS,
  createDirectHertzBeatReaderCache,
  displayLatestNumber,
  displayNumber,
  formatLocalTime,
  getCachedMonitorDetail,
  isSensitiveFieldName,
  resolveI18nLabel,
  textValue,
  upstreamHistoryRange,
  type DirectHertzBeatReaderCache,
} from './direct-reader.js';
import { hertzBeatMetricRanges, type HertzBeatMetricRange } from './contract.js';
import { availability, staleAfterMs, uniqueDimensions } from './metrics.js';
import { readHertzBeatPlatformBindings } from './platform-alerts.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime, type HertzBeatRuntimeManager } from './runtime.js';
import {
  COMPACT_SENSITIVE_CORE_RE,
  CONTROL_CHARS_RE,
  SENSITIVE_KV_TOKENS,
  isSensitiveKeyToken,
  isSensitiveTier2LabelKey,
  sanitizeTier2DisplayText,
  sanitizeTier2Instance,
  tokenizeKeyName,
} from './tier2-redaction.js';
import { object } from './transport.js';

export { isSensitiveTier2LabelKey, sanitizeTier2DisplayText, sanitizeTier2Instance };

export const TIER2_SUMMARY_CACHE_TTL_MS = 15_000;
export const TIER2_LIST_CACHE_TTL_MS = 12_000;
export const TIER2_DEFINE_CACHE_MAX_ENTRIES = 128;
export const TIER2_LIST_CACHE_MAX_ENTRIES = 32;
export const TIER2_MAX_SCAN_PAGES = 20;
export const TIER2_SCAN_PAGE_SIZE = 100;
export const TIER2_MAX_GROUP_ROWS = 500;
export const TIER2_MAX_LABELS = 32;

const MAX_DEFINE_RAW_GROUPS = 256;
const MAX_DEFINE_RAW_FIELDS = 256;
const MAX_DEFINE_GROUPS = 96;
const MAX_DEFINE_COLUMNS = 96;

const SAFE_CATEGORY_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const SAFE_RAW_DEFINE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const HAS_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

const COMPACT_SENSITIVE_FIELD_EXTRA_RE = /sqltext|sqlfulltext|digesttext|sqlquery|querytext|command|cmdline|argv|processargs|statementtext|payload|authentication|authstring|pem|ssh/iu;
const SENSITIVE_FIELD_EXTRA_TOKENS = new Set(['sql', 'query', 'cmd', 'command', 'statement']);

export function isSensitiveTier2FieldName(rawField: string): boolean {
  if (isSensitiveFieldName(rawField)) return true;
  const compact = rawField.replace(/[_.:-]/gu, '').toLowerCase();
  if (!compact) return true;
  if (COMPACT_SENSITIVE_CORE_RE.test(compact) || COMPACT_SENSITIVE_FIELD_EXTRA_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(rawField);
  if (tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok) || SENSITIVE_FIELD_EXTRA_TOKENS.has(tok))) return true;
  return isSensitiveKeyToken(tokens);
}

export class Tier2ActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export interface Tier2ParsedColumn {
  id: string;
  name: string;
  label: string;
  type: number;
  dimension: boolean;
  unit: string | null;
}

export interface Tier2ParsedGroup {
  id: string;
  name: string;
  label: string;
  priority: number;
  visible: boolean;
  columns: Tier2ParsedColumn[];
}

export interface Tier2ParsedDefine {
  category: string;
  revision: string;
  groups: readonly Tier2ParsedGroup[];
  visibleGroups: readonly Tier2ParsedGroup[];
}

interface TtlEntry<T> {
  value: T;
  expiresAt: number;
}

interface ListSnapshot {
  items: readonly Tier2MonitorItem[];
  truncated: boolean;
}

export type Tier2MonitorStatusFilter = 'up' | 'down' | 'paused';

export interface ListTier2MonitorsOptions {
  category?: string;
  app?: string;
  status?: Tier2MonitorStatusFilter;
  keyword?: string;
  page?: number;
  pageSize?: number;
  offset?: number;
}

function isPositiveSafeId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function normalizeTier2Category(raw: unknown): string {
  if (typeof raw !== 'string') return 'other';
  const lowered = raw.replace(CONTROL_CHARS_RE, '').trim().toLowerCase();
  if (!lowered || !SAFE_CATEGORY_PATTERN.test(lowered) || lowered.includes('..')) {
    return 'other';
  }
  return lowered;
}

export function sanitizeTier2Labels(raw: unknown): Tier2MonitorLabel[] {
  if (!raw) return [];
  const pairs: Array<[unknown, unknown]> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as { key?: unknown; name?: unknown; value?: unknown };
      pairs.push([rec.key ?? rec.name, rec.value]);
    }
  } else if (typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      pairs.push([key, value]);
    }
  } else {
    return [];
  }

  const out: Tier2MonitorLabel[] = [];
  const seenKeys = new Set<string>();
  for (const [rawKey, rawValue] of pairs) {
    if (typeof rawKey !== 'string') continue;
    const key = rawKey.replace(CONTROL_CHARS_RE, '').trim();
    if (!key || key.length > 64) continue;
    if (isSensitiveTier2LabelKey(key)) continue;
    if (rawValue !== null && rawValue !== undefined && typeof rawValue === 'object') continue;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const value = rawValue == null ? '' : sanitizeTier2DisplayText(String(rawValue), 128);
    out.push({ key, value });
    if (out.length >= TIER2_MAX_LABELS) break;
  }
  return out;
}

function mapMonitorStatus(status: unknown): Tier2MonitorItem['status'] {
  if (status === 1) return 'up';
  if (status === 2) return 'down';
  if (status === 0) return 'paused';
  return 'unknown';
}

export function projectTier2MonitorItem(
  record: HertzBeatMonitorRecord,
  category: string,
): Tier2MonitorItem | null {
  if (!isPositiveSafeId(record.id) || !isSafeHertzBeatAppName(record.app) || ALLOWED_HERTZBEAT_APP_SET.has(record.app)) {
    return null;
  }
  const cleanName = sanitizeTier2DisplayText(record.name, 120) || `${record.app} #${record.id}`;
  const cleanInstance = sanitizeTier2Instance(record.instance, 200);
  const intervals = typeof record.intervals === 'number' && Number.isInteger(record.intervals) && record.intervals >= 1 && record.intervals <= 2_147_483_647
    ? record.intervals
    : null;
  return {
    id: record.id,
    name: cleanName,
    app: record.app,
    category: normalizeTier2Category(category),
    instance: cleanInstance || null,
    status: mapMonitorStatus(record.status),
    intervals,
    labels: sanitizeTier2Labels(record.labels),
    updatedAt: formatLocalTime(record.gmtUpdate),
  };
}

function toUniqueDisplayId(rawName: string, prefix: 'g' | 'f', used: Set<string>): string {
  let base = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (!base || !/^[a-z]/u.test(base)) {
    base = `${prefix}-${base || 'item'}`;
  }
  if (base.length > 64) {
    base = base.slice(0, 64).replace(/-+$/gu, '') || `${prefix}-item`;
  }
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const tag = `-${suffix++}`;
    const trimmed = base.slice(0, Math.max(1, 64 - tag.length)).replace(/-+$/gu, '');
    candidate = `${trimmed}${tag}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Parses a HertzBeat `/api/apps/:app/define` payload for any Tier 2 template.
 * Immediately drops `params`, scripts, protocol configs, and raw i18n dictionaries.
 * Deduplicates colliding display IDs (`foo_bar` vs `foo-bar`, leading digits, `.`/`:`)
 * while preserving the raw group/field names for upstream metric queries.
 */
export function parseTier2AppDefine(raw: unknown, expectedApp: string): Tier2ParsedDefine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const definition = raw as Record<string, unknown>;
  if (definition.app !== expectedApp) return null;
  if (!Array.isArray(definition.metrics) || definition.metrics.length === 0 || definition.metrics.length > MAX_DEFINE_RAW_GROUPS) {
    return null;
  }

  const category = normalizeTier2Category(definition.category);
  const usedGroupIds = new Set<string>();
  const parsed: Array<{ group: Tier2ParsedGroup; index: number }> = [];

  for (let index = 0; index < definition.metrics.length; index++) {
    const entry = definition.metrics[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const metric = entry as Record<string, unknown>;
    const rawName = metric.name;
    if (typeof rawName !== 'string' || !SAFE_RAW_DEFINE_NAME.test(rawName) || rawName.includes('..')) continue;
    if (!Array.isArray(metric.fields) || metric.fields.length === 0 || metric.fields.length > MAX_DEFINE_RAW_FIELDS) continue;

    const usedFieldIds = new Set<string>();
    const columns: Tier2ParsedColumn[] = [];
    for (const rawField of metric.fields) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
      const field = rawField as Record<string, unknown>;
      const fieldName = field.field;
      if (typeof fieldName !== 'string' || !SAFE_RAW_DEFINE_NAME.test(fieldName) || fieldName.includes('..')) continue;
      if (isSensitiveTier2FieldName(fieldName)) continue;
      const colId = toUniqueDisplayId(fieldName, 'f', usedFieldIds);
      const type = typeof field.type === 'number' && Number.isInteger(field.type) ? field.type : 1;
      const dimension = field.label === true;
      const unit = typeof field.unit === 'string' ? (textValue(field.unit.trim(), 32) || null) : null;
      const label = resolveI18nLabel(field.i18n) ?? fieldName;
      columns.push({ id: colId, name: fieldName, label, type, dimension, unit });
      if (columns.length >= MAX_DEFINE_COLUMNS) break;
    }
    if (columns.length === 0) continue;

    const groupId = toUniqueDisplayId(rawName, 'g', usedGroupIds);
    const priority = typeof metric.priority === 'number' && Number.isFinite(metric.priority)
      ? metric.priority
      : Number.MAX_SAFE_INTEGER;
    const visible = metric.visible !== false;
    const label = resolveI18nLabel(metric.i18n) ?? rawName;
    parsed.push({
      group: { id: groupId, name: rawName, label, priority, visible, columns },
      index,
    });
    if (parsed.length >= MAX_DEFINE_GROUPS) break;
  }

  if (parsed.length === 0) return null;
  parsed.sort((left, right) => left.group.priority - right.group.priority || left.index - right.index);
  const groups = parsed.map((entry) => entry.group);
  const visibleGroups = groups.filter((group) => group.visible);
  const revisionPayload = visibleGroups.map((group) => ({
    id: group.id,
    name: group.name,
    label: group.label,
    columns: group.columns.map((col) => ({
      id: col.id,
      name: col.name,
      label: col.label,
      type: col.type,
      dimension: col.dimension,
      unit: col.unit,
    })),
  }));
  const revision = createHash('sha256').update(JSON.stringify({ app: expectedApp, groups: revisionPayload })).digest('hex');
  return { category, revision, groups, visibleGroups };
}

function toDisplayGroups(groups: readonly Tier2ParsedGroup[]): HertzBeatDisplayGroup[] {
  return groups.map((group) => ({
    id: group.id,
    label: group.label,
    columns: group.columns.map((col) => ({
      id: col.id,
      label: col.label,
      unit: col.unit,
      type: col.type === 0 ? 'number' : 'text',
    })),
  }));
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

function mapUpstreamFailure(
  result: Exclude<HertzBeatResult<unknown>, { kind: 'found' }>,
  allowNotFound = false,
): Tier2ActionError {
  if (allowNotFound && result.kind === 'not_found') return new Tier2ActionError(404, 'MONITOR_NOT_FOUND');
  if (result.kind === 'auth_failed') return new Tier2ActionError(502, 'HERTZBEAT_AUTH_FAILED');
  return new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
}

function statusFilterToCode(status?: Tier2MonitorStatusFilter): number | undefined {
  if (status === 'up') return 1;
  if (status === 'down') return 2;
  if (status === 'paused') return 0;
  return undefined;
}

function matchesKeyword(item: Tier2MonitorItem, needleLower: string): boolean {
  if (item.name.toLowerCase().includes(needleLower)) return true;
  if (item.app.toLowerCase().includes(needleLower)) return true;
  if (item.category.toLowerCase().includes(needleLower)) return true;
  if (item.instance && item.instance.toLowerCase().includes(needleLower)) return true;
  return item.labels.some(
    (entry) => entry.key.toLowerCase().includes(needleLower) || entry.value.toLowerCase().includes(needleLower),
  );
}

export interface Tier2RuntimeSource {
  resolve(): Promise<ActiveHertzBeatRuntime | null>;
  inspectConfigState?(): Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'>;
  onChange?(listener: () => void): () => void;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function rebuildSummaryFromApps(apps: readonly HertzBeatTier2AppSummary[]): HertzBeatTier2Summary {
  const sortedApps = [...apps]
    .filter((entry) => entry.total > 0)
    .sort((a, b) => b.total - a.total || a.app.localeCompare(b.app));
  const categoryMap = new Map<string, HertzBeatTier2CategorySummary>();
  let total = 0;
  let available = 0;
  let unavailable = 0;
  let paused = 0;
  for (const appEntry of sortedApps) {
    total += appEntry.total;
    available += appEntry.available;
    unavailable += appEntry.unavailable;
    paused += appEntry.paused;
    const cat = categoryMap.get(appEntry.category);
    if (cat) {
      cat.total += appEntry.total;
      cat.available += appEntry.available;
      cat.unavailable += appEntry.unavailable;
      cat.paused += appEntry.paused;
    } else {
      categoryMap.set(appEntry.category, {
        category: appEntry.category,
        total: appEntry.total,
        available: appEntry.available,
        unavailable: appEntry.unavailable,
        paused: appEntry.paused,
      });
    }
  }
  const categories = [...categoryMap.values()].sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));
  return {
    configured: true,
    total,
    available,
    unavailable,
    paused,
    categories,
    apps: sortedApps,
  };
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
    this.runtime.onChange?.(() => {
      this.clearCaches();
    });
  }

  private resolvePlatformProbeMonitorIds(sourceId: string): ReadonlySet<number> {
    try {
      const bindings = readHertzBeatPlatformBindings(sourceId, this.env);
      return new Set(bindings.map((binding) => binding.monitorId));
    } catch {
      throw new Tier2ActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
    }
  }

  clearCaches(): void {
    this.cacheGeneration += 1;
    this.summaryCache.clear();
    this.summaryInFlight.clear();
    this.listCache.clear();
    this.listInFlight.clear();
    this.defineCache.clear();
    this.defineInFlight.clear();
    this.fallbackReadCache.clear();
  }

  private async resolveActiveRuntime(): Promise<ActiveHertzBeatRuntime | null> {
    let active: ActiveHertzBeatRuntime | null;
    try {
      active = await this.runtime.resolve();
    } catch {
      throw new Tier2ActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
    }
    if (!active?.client) {
      const state = await this.runtime.inspectConfigState?.().catch(() => 'error' as const);
      if (state === 'error') {
        throw new Tier2ActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
      }
      return null;
    }
    return active;
  }

  private async resolveRequiredRuntime(): Promise<ActiveHertzBeatRuntime & { client: HertzBeatClient }> {
    const active = await this.resolveActiveRuntime();
    if (!active?.client) {
      throw new Tier2ActionError(409, 'HERTZBEAT_NOT_ENABLED');
    }
    return active as ActiveHertzBeatRuntime & { client: HertzBeatClient };
  }

  private async readSummaryFromRuntime(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    signal?: AbortSignal,
  ): Promise<HertzBeatTier2Summary> {
    signal?.throwIfAborted();
    const platformIds = this.resolvePlatformProbeMonitorIds(active.sourceId);
    const key = active.sourceId;
    const currentTime = this.now();
    const cached = this.summaryCache.get(key);
    if (cached && cached.expiresAt > currentTime) {
      return cached.value;
    }
    if (cached) this.summaryCache.delete(key);

    let pending = this.summaryInFlight.get(key);
    if (!pending) {
      const generation = this.cacheGeneration;
      pending = (async () => {
        const res = await active.client.summary();
        if (res.kind !== 'found') throw mapUpstreamFailure(res);
        let summary = buildTier2Summary(res.data.apps);
        if (platformIds.size > 0 && summary.apps.some((entry) => entry.app === 'website')) {
          const websiteEntry = summary.apps.find((entry) => entry.app === 'website')!;
          const websiteSnap = await this.getScannedSnapshot(
            active,
            new Map([['website', websiteEntry.category]]),
            platformIds,
            'website',
            undefined,
          );
          let available = 0;
          let unavailable = 0;
          let paused = 0;
          for (const item of websiteSnap.items) {
            if (item.status === 'up') available += 1;
            else if (item.status === 'down') unavailable += 1;
            else if (item.status === 'paused') paused += 1;
          }
          const adjustedApps = summary.apps.flatMap((entry) => {
            if (entry.app !== 'website') return [entry];
            const total = websiteSnap.items.length;
            return total > 0
              ? [{ app: 'website', category: entry.category, total, available, unavailable, paused }]
              : [];
          });
          summary = rebuildSummaryFromApps(adjustedApps);
        }
        if (this.cacheGeneration === generation) {
          this.summaryCache.set(key, { value: summary, expiresAt: this.now() + TIER2_SUMMARY_CACHE_TTL_MS });
        }
        return summary;
      })().finally(() => {
        if (this.summaryInFlight.get(key) === pending) {
          this.summaryInFlight.delete(key);
        }
      });
      this.summaryInFlight.set(key, pending);
      void pending.catch(() => undefined);
    }
    return awaitWithAbort(pending, signal);
  }

  private async resolveDefine(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    app: string,
    signal?: AbortSignal,
  ): Promise<Tier2ParsedDefine> {
    signal?.throwIfAborted();
    if (!isSafeHertzBeatAppName(app)) {
      throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    const cacheKey = `${active.sourceId}|${app}`;
    const currentTime = this.now();
    const cached = this.defineCache.get(cacheKey);
    if (cached && cached.expiresAt > currentTime) {
      return cached.value;
    }
    if (cached) this.defineCache.delete(cacheKey);

    let pending = this.defineInFlight.get(cacheKey);
    if (!pending) {
      const generation = this.cacheGeneration;
      pending = (async () => {
        const res = await active.client.getAppDefine(app);
        if (res.kind !== 'found') throw mapUpstreamFailure(res);
        const parsed = parseTier2AppDefine(res.data, app);
        if (!parsed) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        if (this.cacheGeneration === generation) {
          const storedAt = this.now();
          pruneTtlMap(this.defineCache, storedAt, TIER2_DEFINE_CACHE_MAX_ENTRIES);
          this.defineCache.set(cacheKey, { value: parsed, expiresAt: storedAt + APP_DEFINE_CACHE_TTL_MS });
        }
        return parsed;
      })().finally(() => {
        if (this.defineInFlight.get(cacheKey) === pending) {
          this.defineInFlight.delete(cacheKey);
        }
      });
      this.defineInFlight.set(cacheKey, pending);
      void pending.catch(() => undefined);
    }
    return awaitWithAbort(pending, signal);
  }

  private async getScannedSnapshot(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    categoryByApp: ReadonlyMap<string, string>,
    platformIds: ReadonlySet<number>,
    app?: string,
    statusCode?: number,
    signal?: AbortSignal,
  ): Promise<ListSnapshot> {
    signal?.throwIfAborted();
    const cacheKey = `${active.sourceId}|${app ?? '*'}|${statusCode ?? '*'}`;
    const currentTime = this.now();
    const cached = this.listCache.get(cacheKey);
    if (cached && cached.expiresAt > currentTime) {
      return cached.value;
    }
    if (cached) this.listCache.delete(cacheKey);

    let pending = this.listInFlight.get(cacheKey);
    if (!pending) {
      const generation = this.cacheGeneration;
      pending = (async () => {
        const items: Tier2MonitorItem[] = [];
        const seenIds = new Set<number>();
        let truncated = false;
        for (let pageIndex = 0; pageIndex < TIER2_MAX_SCAN_PAGES; pageIndex++) {
          const res = await active.client.listMonitorsPage({
            ...(app !== undefined ? { app } : {}),
            ...(statusCode !== undefined ? { status: statusCode } : {}),
            pageIndex,
            pageSize: TIER2_SCAN_PAGE_SIZE,
          });
          if (res.kind !== 'found') throw mapUpstreamFailure(res);
          for (const raw of res.data.content) {
            if (app !== undefined && raw.app !== app) continue;
            const category = categoryByApp.get(raw.app) ?? 'other';
            const projected = projectTier2MonitorItem(raw, category);
            if (!projected || platformIds.has(projected.id) || seenIds.has(projected.id)) continue;
            seenIds.add(projected.id);
            items.push(projected);
          }
          if (res.data.last || res.data.content.length < TIER2_SCAN_PAGE_SIZE) {
            truncated = false;
            break;
          }
          if (pageIndex === TIER2_MAX_SCAN_PAGES - 1) {
            truncated = true;
          }
        }
        items.sort((left, right) => right.id - left.id);
        const snapshot: ListSnapshot = { items, truncated };
        if (this.cacheGeneration === generation) {
          const storedAt = this.now();
          pruneTtlMap(this.listCache, storedAt, TIER2_LIST_CACHE_MAX_ENTRIES);
          this.listCache.set(cacheKey, { value: snapshot, expiresAt: storedAt + TIER2_LIST_CACHE_TTL_MS });
        }
        return snapshot;
      })().finally(() => {
        if (this.listInFlight.get(cacheKey) === pending) {
          this.listInFlight.delete(cacheKey);
        }
      });
      this.listInFlight.set(cacheKey, pending);
      void pending.catch(() => undefined);
    }
    return awaitWithAbort(pending, signal);
  }

  private async fetchTier2MonitorDetail(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    monitorId: number,
    signal?: AbortSignal,
  ): Promise<HertzBeatMonitorDetail> {
    signal?.throwIfAborted();
    const platformIds = this.resolvePlatformProbeMonitorIds(active.sourceId);
    if (platformIds.has(monitorId)) {
      throw new Tier2ActionError(404, 'MONITOR_NOT_FOUND');
    }
    const cache = active.readCache ?? this.fallbackReadCache;
    const res = await awaitWithAbort(getCachedMonitorDetail(active.client, monitorId, { cache, now: this.now }), signal);
    if (res.kind !== 'found') throw mapUpstreamFailure(res, true);
    const app = res.data.monitor?.app;
    if (typeof app !== 'string') {
      throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    if (ALLOWED_HERTZBEAT_APP_SET.has(app)) {
      throw new Tier2ActionError(409, 'TIER1_USE_TIER1_ROUTE');
    }
    if (!isSafeHertzBeatAppName(app)) {
      throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    return res.data;
  }

  async getSummary(signal?: AbortSignal): Promise<HertzBeatTier2Summary> {
    signal?.throwIfAborted();
    const active = await this.resolveActiveRuntime();
    if (!active?.client) {
      return {
        configured: false,
        total: 0,
        available: 0,
        unavailable: 0,
        paused: 0,
        categories: [],
        apps: [],
      };
    }
    return this.readSummaryFromRuntime(active as ActiveHertzBeatRuntime & { client: HertzBeatClient }, signal);
  }

  async listMonitors(options: ListTier2MonitorsOptions = {}, signal?: AbortSignal): Promise<HertzBeatTier2MonitorList> {
    signal?.throwIfAborted();
    const page = options.page ?? 0;
    const pageSize = options.pageSize ?? 20;
    const active = await this.resolveActiveRuntime();
    if (!active?.client) {
      return {
        configured: false,
        items: [],
        total: 0,
        page,
        pageSize,
        truncated: false,
      };
    }

    const typedRuntime = active as ActiveHertzBeatRuntime & { client: HertzBeatClient };
    const platformIds = this.resolvePlatformProbeMonitorIds(typedRuntime.sourceId);
    const summary = await this.readSummaryFromRuntime(typedRuntime, signal);
    const categoryByApp = new Map(summary.apps.map((entry) => [entry.app, entry.category]));

    if (summary.total === 0) {
      return { configured: true, items: [], total: 0, page, pageSize, truncated: false };
    }
    if (options.app) {
      const appSummary = summary.apps.find((entry) => entry.app === options.app);
      if (!appSummary || (options.category && appSummary.category !== options.category)) {
        return { configured: true, items: [], total: 0, page, pageSize, truncated: false };
      }
    } else if (options.category && !summary.categories.some((entry) => entry.category === options.category)) {
      return { configured: true, items: [], total: 0, page, pageSize, truncated: false };
    }

    const statusCode = statusFilterToCode(options.status);
    const keyword = options.keyword?.trim() || '';

    // Single-page fast path: explicit `app` without keyword filter, aligned offset, and no platform probe overlap.
    const alignedFastPath = options.offset === undefined || options.offset % pageSize === 0;
    const hasPlatformOverlap = options.app === 'website' && platformIds.size > 0;
    if (options.app && !keyword && alignedFastPath && !hasPlatformOverlap) {
      const effectivePage = options.offset !== undefined ? Math.floor(options.offset / pageSize) : page;
      const res = await typedRuntime.client.listMonitorsPage({
        app: options.app,
        ...(statusCode !== undefined ? { status: statusCode } : {}),
        pageIndex: effectivePage,
        pageSize,
      }, signal);
      if (res.kind !== 'found') throw mapUpstreamFailure(res);
      const fallbackCategory = categoryByApp.get(options.app) ?? 'other';
      const items: Tier2MonitorItem[] = [];
      for (const raw of res.data.content) {
        if (raw.app !== options.app) continue;
        const projected = projectTier2MonitorItem(raw, fallbackCategory);
        if (projected && !platformIds.has(projected.id)) items.push(projected);
      }
      return {
        configured: true,
        items,
        total: res.data.totalElements,
        page: effectivePage,
        pageSize,
        truncated: false,
      };
    }

    const snapshot = await this.getScannedSnapshot(typedRuntime, categoryByApp, platformIds, options.app, statusCode, signal);
    const needleLower = keyword.toLowerCase();
    const filtered = snapshot.items.filter((item) => {
      if (options.category && item.category !== options.category) return false;
      if (needleLower && !matchesKeyword(item, needleLower)) return false;
      return true;
    });
    const offset = options.offset ?? page * pageSize;
    return {
      configured: true,
      items: filtered.slice(offset, offset + pageSize),
      total: filtered.length,
      page,
      pageSize,
      truncated: snapshot.truncated,
    };
  }

  async getMonitorMetrics(monitorId: number): Promise<HertzBeatTier2MonitorMetrics> {
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId);
    const define = await this.resolveDefine(active, detail.monitor.app);
    let category = define.category;
    const cachedSummary = this.summaryCache.get(active.sourceId);
    if (cachedSummary && cachedSummary.expiresAt > this.now()) {
      const matched = cachedSummary.value.apps.find((entry) => entry.app === detail.monitor.app);
      if (matched) category = matched.category;
    }
    const monitor = projectTier2MonitorItem(detail.monitor, category);
    if (!monitor) {
      throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    return {
      source: 'hertzbeat',
      profileVersion: 1,
      monitor,
      groups: toDisplayGroups(define.visibleGroups),
      catalogRevision: define.revision,
    };
  }

  async queryMonitorMetricGroup(
    monitorId: number,
    metricId: string,
    catalogRevision?: string,
    signal?: AbortSignal,
  ): Promise<HertzBeatGroupLatest> {
    signal?.throwIfAborted();
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId, signal);
    const define = await this.resolveDefine(active, detail.monitor.app, signal);
    if (catalogRevision !== undefined && catalogRevision !== define.revision) {
      throw new Tier2ActionError(409, 'HERTZBEAT_CATALOG_CHANGED');
    }
    const group = define.visibleGroups.find((entry) => entry.id === metricId);
    if (!group) {
      throw new Tier2ActionError(400, 'HERTZBEAT_METRIC_UNAVAILABLE');
    }

    const staleLimit = staleAfterMs({
      status: detail.monitor.status,
      scheduleType: detail.monitor.scheduleType,
      intervals: detail.monitor.intervals,
    });
    const emptyResult: HertzBeatGroupLatest = {
      operation: 'latest-group',
      status: 'empty',
      metricId: group.id,
      time: null,
      staleAfterMs: staleLimit,
      rows: [],
    };

    const rawRes = await active.client.getLatestMetrics(monitorId, group.name, signal);
    if (rawRes.kind === 'not_found') return emptyResult;
    if (rawRes.kind !== 'found') throw mapUpstreamFailure(rawRes);
    if (rawRes.data == null) return emptyResult;

    let result: Record<string, unknown>;
    try {
      result = object(rawRes.data);
    } catch {
      throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    if (result.id !== monitorId || result.app !== detail.monitor.app || result.metrics !== group.name) {
      throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    const sampleTime = result.time;
    if (typeof sampleTime !== 'number' || !Number.isSafeInteger(sampleTime) || sampleTime <= 0) {
      return emptyResult;
    }

    const rawFields = Array.isArray(result.fields) ? result.fields : [];
    const indexByName = new Map<string, number>();
    rawFields.forEach((rawField, idx) => {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) return;
      const name = (rawField as { name?: unknown }).name;
      if (typeof name === 'string' && !indexByName.has(name)) {
        indexByName.set(name, idx);
      }
    });

    const allValueRows = Array.isArray(result.valueRows) ? result.valueRows : [];
    const truncated = allValueRows.length > TIER2_MAX_GROUP_ROWS;
    const boundedRows = truncated ? allValueRows.slice(0, TIER2_MAX_GROUP_ROWS) : allValueRows;

    const projectedRows = uniqueDimensions(boundedRows.map((rawRow) => {
      const row = rawRow && typeof rawRow === 'object' && !Array.isArray(rawRow)
        ? rawRow as Record<string, unknown>
        : {};
      const values = Array.isArray(row.values) ? row.values : [];
      const rowLabels = row.labels && typeof row.labels === 'object' && !Array.isArray(row.labels)
        ? row.labels as Record<string, unknown>
        : {};

      const dimParts: string[] = [];
      let allDimsPresent = true;
      const dimColumns = group.columns.filter((col) => col.dimension);
      for (const col of dimColumns) {
        const idx = indexByName.get(col.name);
        const cell = idx !== undefined && values[idx] && typeof values[idx] === 'object'
          ? (values[idx] as { origin?: unknown }).origin
          : undefined;
        const labelCandidate = rowLabels[col.name] !== undefined ? rowLabels[col.name] : cell;
        const cleanDim = typeof labelCandidate === 'string' && labelCandidate !== '&nbsp;'
          ? sanitizeTier2DisplayText(labelCandidate, 1024)
          : '';
        if (!cleanDim) {
          allDimsPresent = false;
          break;
        }
        dimParts.push(cleanDim);
      }
      const dimension = dimColumns.length > 0 && allDimsPresent ? dimParts.join(' · ') : null;

      const rowValues = group.columns.map((col) => {
        const idx = indexByName.get(col.name);
        const origin = idx !== undefined && values[idx] && typeof values[idx] === 'object'
          ? (values[idx] as { origin?: unknown }).origin
          : undefined;
        if (col.type === 0) {
          return displayLatestNumber(origin, col.unit);
        }
        if (typeof origin !== 'string' || origin === '&nbsp;') return null;
        const clean = sanitizeTier2DisplayText(origin, 4096);
        return clean || null;
      });

      return { dimension, values: rowValues };
    }));

    const isEmpty = projectedRows.every((row) => row.values.every((value) => value === null));
    const status = availability(isEmpty, sampleTime, staleLimit, this.now());
    return {
      operation: 'latest-group',
      status,
      metricId: group.id,
      time: sampleTime,
      staleAfterMs: staleLimit,
      rows: projectedRows,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  private resolveMonitorCategoryFromCache(sourceId: string, app: string, fallback: string): string {
    const cachedSummary = this.summaryCache.get(sourceId);
    if (cachedSummary && cachedSummary.expiresAt > this.now()) {
      const matched = cachedSummary.value.apps.find((entry) => entry.app === app);
      if (matched) return matched.category;
    }
    return fallback;
  }

  async inspectMonitorGroupsForTool(monitorId: number, signal?: AbortSignal): Promise<{
    monitor: Tier2MonitorItem;
    groups: readonly Tier2ParsedGroup[];
    catalogRevision: string;
  }> {
    signal?.throwIfAborted();
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId, signal);
    const define = await this.resolveDefine(active, detail.monitor.app, signal);
    const category = this.resolveMonitorCategoryFromCache(active.sourceId, detail.monitor.app, define.category);
    const monitor = projectTier2MonitorItem(detail.monitor, category);
    if (!monitor) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    return { monitor, groups: define.visibleGroups, catalogRevision: define.revision };
  }

  async queryMonitorRealtimeGroupForTool(monitorId: number, metricGroup: string, signal?: AbortSignal): Promise<{
    monitor: Tier2MonitorItem;
    group: Tier2ParsedGroup;
    result: HertzBeatGroupLatest;
  }> {
    signal?.throwIfAborted();
    const { monitor, groups, catalogRevision } = await this.inspectMonitorGroupsForTool(monitorId, signal);
    const group = groups.find((entry) => entry.id === metricGroup || entry.name === metricGroup);
    if (!group) throw new Tier2ActionError(400, 'HERTZBEAT_METRIC_UNAVAILABLE');
    const result = await this.queryMonitorMetricGroup(monitorId, group.id, catalogRevision, signal);
    return { monitor, group, result };
  }

  async queryMonitorHistoryGroupForTool(
    monitorId: number,
    metricGroup: string,
    requestedFields: readonly string[],
    period: '1h' | '6h' | '24h' | '7d',
    signal?: AbortSignal,
  ): Promise<{
    monitor: Tier2MonitorItem;
    group: Tier2ParsedGroup;
    period: '1h' | '6h' | '24h' | '7d';
    metrics: Array<{
      id: string;
      name: string;
      label: string;
      unit: string | null;
      status: 'available' | 'empty';
      series: Array<{
        dimension: string | null;
        points: Array<{ time: number; value: number | null; min?: number; max?: number }>;
      }>;
    }>;
  }> {
    signal?.throwIfAborted();
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId, signal);
    const app = detail.monitor.app;
    const define = await this.resolveDefine(active, app, signal);
    const group = define.visibleGroups.find((entry) => entry.id === metricGroup || entry.name === metricGroup);
    if (!group) throw new Tier2ActionError(400, 'HERTZBEAT_METRIC_UNAVAILABLE');

    const selectedCols: Tier2ParsedColumn[] = [];
    const seenColNames = new Set<string>();
    for (const fieldRef of requestedFields) {
      const col = group.columns.find((entry) => entry.name === fieldRef || entry.id === fieldRef);
      if (!col || col.type !== 0) {
        throw new Tier2ActionError(400, 'INVALID_ARGUMENTS');
      }
      if (!seenColNames.has(col.name)) {
        seenColNames.add(col.name);
        selectedCols.push(col);
      }
    }
    if (selectedCols.length === 0) {
      throw new Tier2ActionError(400, 'INVALID_ARGUMENTS');
    }

    const rawInstance = typeof detail.monitor.instance === 'string' ? detail.monitor.instance.trim() : '';
    if (!rawInstance || rawInstance === '.' || rawInstance === '..' || HAS_CONTROL_CHARS_RE.test(rawInstance)) {
      throw new Tier2ActionError(409, 'TIER2_HISTORY_UNAVAILABLE');
    }

    // Prove exclusive `(app, instance)` ownership across all pages of `app` (fail closed on partial/malformed/case-colliding scans).
    const targetKey = rawInstance.toLowerCase();
    const matchingPeerIds = new Set<number>();
    let completed = false;
    let seenCount = 0;
    for (let pageIndex = 0; pageIndex < TIER2_MAX_SCAN_PAGES; pageIndex++) {
      signal?.throwIfAborted();
      const pageRes = await active.client.listMonitorsPage({
        app,
        pageIndex,
        pageSize: TIER2_SCAN_PAGE_SIZE,
      }, signal);
      if (pageRes.kind !== 'found') throw mapUpstreamFailure(pageRes);
      const content = pageRes.data.content;
      for (const entry of content) {
        if (
          !entry
          || typeof entry !== 'object'
          || !isPositiveSafeId(entry.id)
          || entry.app !== app
          || (entry.instance !== undefined && entry.instance !== null && typeof entry.instance !== 'string')
        ) {
          throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        }
        if (typeof entry.instance === 'string' && entry.instance.trim().toLowerCase() === targetKey) {
          matchingPeerIds.add(entry.id);
        }
      }
      seenCount += content.length;
      if (matchingPeerIds.size > 1) {
        throw new Tier2ActionError(409, 'TIER2_HISTORY_KEY_AMBIGUOUS');
      }
      if (pageRes.data.last) {
        if (pageRes.data.totalElements > seenCount) {
          throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        }
        completed = true;
        break;
      }
      if (content.length === 0) {
        break;
      }
    }
    if (!completed || matchingPeerIds.size !== 1 || !matchingPeerIds.has(monitorId)) {
      throw new Tier2ActionError(409, 'TIER2_HISTORY_KEY_AMBIGUOUS');
    }

    const category = this.resolveMonitorCategoryFromCache(active.sourceId, app, define.category);
    const monitor = projectTier2MonitorItem(detail.monitor, category);
    if (!monitor) throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');

    const rangeMap: Record<'1h' | '6h' | '24h' | '7d', HertzBeatMetricRange> = {
      '1h': '1h',
      '6h': '6h',
      '24h': '1d',
      '7d': '1w',
    };
    const range = rangeMap[period];
    const durationMs = hertzBeatMetricRanges[range];
    const aggregate = period === '7d';
    const currentNow = this.now();
    const startMs = Math.max(1, currentNow - durationMs);
    const dimCols = group.columns.filter((col) => col.dimension);

    const metrics = await Promise.all(selectedCols.map(async (col) => {
      signal?.throwIfAborted();
      const historyRes = await active.client.getHistoryMetrics(
        rawInstance,
        `${app}.${group.name}.${col.name}`,
        { history: upstreamHistoryRange(range), interval: String(aggregate) },
        signal,
      );
      if (historyRes.kind === 'not_found') {
        return { id: col.id, name: col.name, label: col.label, unit: col.unit, status: 'empty' as const, series: [] };
      }
      if (historyRes.kind !== 'found') throw mapUpstreamFailure(historyRes);
      if (historyRes.data == null) {
        return { id: col.id, name: col.name, label: col.label, unit: col.unit, status: 'empty' as const, series: [] };
      }
      let data: Record<string, unknown>;
      let fieldObj: Record<string, unknown>;
      try {
        data = object(historyRes.data);
        fieldObj = object(data.field);
      } catch {
        throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }
      if (
        data.instance !== rawInstance
        || (data.app != null && data.app !== app)
        || data.metrics !== group.name
        || fieldObj.name !== col.name
        || fieldObj.type !== 0
      ) {
        throw new Tier2ActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }

      const rawValues = data.values && typeof data.values === 'object' && !Array.isArray(data.values)
        ? data.values as Record<string, unknown>
        : {};
      const series = uniqueDimensions(Object.entries(rawValues).map(([labelKey, rawPoints]) => {
        let labels: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(labelKey);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            labels = parsed as Record<string, unknown>;
          }
        } catch {
          // Unlabelled or opaque key.
        }
        let dimension: string | null = null;
        if (dimCols.length > 0) {
          const parts: string[] = [];
          let ok = true;
          for (const dCol of dimCols) {
            const rawVal = labels[dCol.name];
            const clean = typeof rawVal === 'string' && rawVal !== '&nbsp;'
              ? sanitizeTier2DisplayText(rawVal, 256)
              : '';
            if (!clean) {
              ok = false;
              break;
            }
            parts.push(clean);
          }
          if (ok && parts.length > 0) dimension = parts.join(' · ').slice(0, 256);
        }
        const rawList = Array.isArray(rawPoints) ? rawPoints : [];
        const points = rawList.flatMap((rawPt) => {
          if (!rawPt || typeof rawPt !== 'object' || Array.isArray(rawPt)) return [];
          const pt = rawPt as Record<string, unknown>;
          const time = pt.time;
          if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < startMs || time > currentNow + 60_000) {
            return [];
          }
          const value = displayNumber(aggregate ? pt.mean : pt.origin, col.unit);
          const min = aggregate ? displayNumber(pt.min, col.unit) : null;
          const max = aggregate ? displayNumber(pt.max, col.unit) : null;
          return [{
            time,
            value,
            ...(min === null ? {} : { min }),
            ...(max === null ? {} : { max }),
          }];
        }).sort((a, b) => a.time - b.time);
        return { dimension, points };
      }).filter((entry) => entry.points.length > 0));

      const hasValidValue = series.some((entry) => entry.points.some((pt) => pt.value !== null));
      return {
        id: col.id,
        name: col.name,
        label: col.label,
        unit: col.unit,
        status: hasValidValue ? 'available' as const : 'empty' as const,
        series,
      };
    }));

    return { monitor, group, period, metrics };
  }
}

export function buildTier2Summary(entries: readonly HertzBeatSummaryEntry[]): HertzBeatTier2Summary {
  const appsMap = new Map<string, HertzBeatTier2AppSummary>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (!isSafeHertzBeatAppName(entry.app) || ALLOWED_HERTZBEAT_APP_SET.has(entry.app)) continue;
    const available = nonNegInt(entry.availableSize);
    const unavailable = nonNegInt(entry.unAvailableSize);
    const paused = nonNegInt(entry.unManageSize);
    const rawTotal = typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size >= 0
      ? entry.size
      : available + unavailable + paused;
    const total = Math.max(rawTotal, available + unavailable + paused);
    if (total <= 0) continue;

    const category = normalizeTier2Category(entry.category);
    const existing = appsMap.get(entry.app);
    if (existing) {
      existing.total += total;
      existing.available += available;
      existing.unavailable += unavailable;
      existing.paused += paused;
    } else {
      appsMap.set(entry.app, { app: entry.app, category, total, available, unavailable, paused });
    }
  }

  const apps = [...appsMap.values()].sort((a, b) => b.total - a.total || a.app.localeCompare(b.app));
  const categoryMap = new Map<string, HertzBeatTier2CategorySummary>();
  let total = 0;
  let available = 0;
  let unavailable = 0;
  let paused = 0;

  for (const appEntry of apps) {
    total += appEntry.total;
    available += appEntry.available;
    unavailable += appEntry.unavailable;
    paused += appEntry.paused;
    const cat = categoryMap.get(appEntry.category);
    if (cat) {
      cat.total += appEntry.total;
      cat.available += appEntry.available;
      cat.unavailable += appEntry.unavailable;
      cat.paused += appEntry.paused;
    } else {
      categoryMap.set(appEntry.category, {
        category: appEntry.category,
        total: appEntry.total,
        available: appEntry.available,
        unavailable: appEntry.unavailable,
        paused: appEntry.paused,
      });
    }
  }

  const categories = [...categoryMap.values()].sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));
  return {
    configured: true,
    total,
    available,
    unavailable,
    paused,
    categories,
    apps,
  };
}

export const hertzBeatTier2Service = new HertzBeatTier2Service();
