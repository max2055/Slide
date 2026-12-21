import { createHash } from 'node:crypto';
import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';
import { redactSensitiveText } from '../../security/log-redaction.js';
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
  formatLocalTime,
  getCachedMonitorDetail,
  isSensitiveFieldName,
  resolveI18nLabel,
  textValue,
  type DirectHertzBeatReaderCache,
} from './direct-reader.js';
import { availability, staleAfterMs, uniqueDimensions } from './metrics.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime, type HertzBeatRuntimeManager } from './runtime.js';
import { object } from './transport.js';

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
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/gu;

const COMPACT_SENSITIVE_CORE_RE = /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|secretkey|clientsecret|subscriptionkey|subscription|authorization|cookie|community|webhook|connectionstring|connstr|bearer|sessionid|sessionkey|signature/iu;
const COMPACT_SENSITIVE_LABEL_EXTRA_RE = /private|pem|ssh|cert|dsn|url|uri|session/iu;
const COMPACT_SENSITIVE_FIELD_EXTRA_RE = /sqltext|sqlfulltext|digesttext|sqlquery|querytext|command|cmdline|argv|processargs|statementtext|payload|authentication|authstring|pem|ssh/iu;

const SENSITIVE_KV_TOKENS = new Set(['pwd', 'pass', 'jwt', 'dsn', 'auth', 'sig', 'cert', 'bearer', 'salt', 'hash']);
const SENSITIVE_FIELD_EXTRA_TOKENS = new Set(['sql', 'query', 'cmd', 'command', 'statement']);
const SENSITIVE_LABEL_EXTRA_TOKENS = new Set(['url', 'uri', 'session', 'private', 'pem', 'ssh']);
const BENIGN_KEY_SUFFIX_TOKENS = new Set(['name', 'count', 'size', 'space', 'type', 'ttl', 'hits', 'misses', 'evicted', 'expired']);

const URL_TOKEN_RE = /(?:jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?(?:\/\/)?|[a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]+/giu;
const JDBC_USERINFO_RE = /(jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?)(?!\/\/)([^\s:@][^?\s#]*\/[^?\s#]*|[^\s:@][^?\s#]*:[^?\s#]+)@/giu;
const SCHEME_USERINFO_RE = /:\/\/[^/\s?#;]*@/gu;
const BARE_USERINFO_RE = /(?:^|(?<=[\s=,(]))(?!(?:https?|jdbc|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|postgres|postgresql|mysql|ftp|ftps|ssh|tcp|udp|ws|wss):)(?:[^\s/@=,("']*):(?:[^\s/,)"']*)@(?=[a-zA-Z0-9\[])/giu;
const RELATIVE_PATH_QUERY_RE = /(\/[^\s"'<>?#]*)\?[^\s"'<>#]+/gu;
const BASIC_AUTH_RE = /\b(Basic\s+)[A-Za-z0-9+/=_-]{4,}/giu;
const BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu;
const KV_PAIR_RE = /(^|[\s,&({;?\[])([a-zA-Z0-9_.:-]{1,64})(\s*[=:]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[REDACTED\]|[^\s&#;,\]}"']+)/gu;
const SENSITIVE_KV_KEY_MATCHER = { test: (key: string) => isSensitiveKvKey(key) } as unknown as RegExp;

function tokenizeKeyName(rawKey: string): string[] {
  return rawKey
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function isSensitiveKeyToken(tokens: readonly string[]): boolean {
  if (!tokens.includes('key')) return false;
  if (tokens.length > 1 && BENIGN_KEY_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) {
    return false;
  }
  return true;
}

function isSensitiveKvKey(rawKey: string): boolean {
  const compact = rawKey.replace(/[_.:-]/gu, '').toLowerCase();
  if (!compact) return false;
  if (COMPACT_SENSITIVE_CORE_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(rawKey);
  if (tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok))) return true;
  return isSensitiveKeyToken(tokens);
}

export function isSensitiveTier2LabelKey(rawKey: string): boolean {
  const trimmed = rawKey.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === 'slide_owner') return true;
  const compact = trimmed.replace(/[_.:-]/gu, '').toLowerCase();
  if (COMPACT_SENSITIVE_CORE_RE.test(compact) || COMPACT_SENSITIVE_LABEL_EXTRA_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(trimmed);
  if (tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok) || SENSITIVE_LABEL_EXTRA_TOKENS.has(tok))) return true;
  return tokens.includes('key');
}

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

function sanitizeUrlToken(token: string): string {
  let cleaned = token
    .replace(SCHEME_USERINFO_RE, '://')
    .replace(JDBC_USERINFO_RE, '$1');
  const cutIdx = cleaned.search(/[?#;]/u);
  if (cutIdx >= 0) {
    cleaned = cleaned.slice(0, cutIdx);
  }
  return cleaned;
}

function redactSemicolonSegments(text: string): string {
  if (!text.includes(';') || !text.includes('=')) return text;
  return text
    .split(';')
    .map((segment) => {
      const match = /^(\s*)([a-zA-Z0-9_.:-]{1,64})(\s*=\s*)(.+)$/u.exec(segment);
      if (!match) return segment;
      const [, leading, key, sep, value] = match;
      if (!isSensitiveKvKey(key)) return segment;
      if (value.trim() === '[REDACTED]') return segment;
      return `${leading}${key}${sep}[REDACTED]`;
    })
    .join(';');
}

/**
 * Deny-by-default text sanitizer for all Tier 2 user-visible fields (`name`,
 * `labels[].value`, and text metric cells):
 * - Strips ASCII control chars.
 * - Strips URL/JDBC userinfo segments (including `,`/`;` inside JDBC passwords) and bare `:secret@` / `user:secret@` prefixes.
 * - Strips the entire `?query`, `#fragment`, and JDBC `;attr=val` tail from URL/JDBC tokens and relative-path queries.
 * - Redacts JSON, ODBC `;`-delimited, and quoted/unquoted key-value secrets via normalized key stems,
 *   plus standalone Basic auth credentials, bare JWTs, and `redactSensitiveText`.
 */
export function sanitizeTier2DisplayText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!text) return '';

  text = text.replace(URL_TOKEN_RE, (token) => sanitizeUrlToken(token));
  text = text.replace(SCHEME_USERINFO_RE, '://');
  text = text.replace(JDBC_USERINFO_RE, '$1');
  text = text.replace(BARE_USERINFO_RE, '');
  text = text.replace(RELATIVE_PATH_QUERY_RE, '$1');

  text = text.replace(BASIC_AUTH_RE, '$1[REDACTED]');
  text = text.replace(BARE_JWT_RE, '[REDACTED]');

  text = redactJsonSensitiveValues(text, SENSITIVE_KV_KEY_MATCHER);

  text = redactSemicolonSegments(text);

  text = text.replace(KV_PAIR_RE, (full, prefix: string, key: string, sep: string, val: string) => {
    if (!isSensitiveKvKey(key)) return full;
    if (val === '[REDACTED]' || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
    if (val.startsWith('"') && val.endsWith('"')) return `${prefix}${key}${sep}"[REDACTED]"`;
    if (val.startsWith("'") && val.endsWith("'")) return `${prefix}${key}${sep}'[REDACTED]'`;
    return `${prefix}${key}${sep}[REDACTED]`;
  });

  text = redactSensitiveText(text).trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

/**
 * Stricter deny-by-default sanitizer for `monitor.instance`: strips any URL/JDBC/bare userinfo
 * first, then truncates unconditionally at the first `?`, `#`, or `;` even when no scheme is present.
 */
export function sanitizeTier2Instance(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!text) return '';
  text = text.replace(URL_TOKEN_RE, (token) => sanitizeUrlToken(token));
  text = text.replace(SCHEME_USERINFO_RE, '://');
  text = text.replace(JDBC_USERINFO_RE, '$1');
  text = text.replace(BARE_USERINFO_RE, '');
  const cutIdx = text.search(/[?#;]/u);
  if (cutIdx >= 0) {
    text = text.slice(0, cutIdx);
  }
  return sanitizeTier2DisplayText(text, maxLen);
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
  ) {
    this.fallbackReadCache = createDirectHertzBeatReaderCache();
    this.runtime.onChange?.(() => {
      this.clearCaches();
    });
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

  private async readSummaryFromRuntime(active: ActiveHertzBeatRuntime & { client: HertzBeatClient }): Promise<HertzBeatTier2Summary> {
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
        const summary = buildTier2Summary(res.data.apps);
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
    return pending;
  }

  private async resolveDefine(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    app: string,
  ): Promise<Tier2ParsedDefine> {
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
    return pending;
  }

  private async getScannedSnapshot(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    categoryByApp: ReadonlyMap<string, string>,
    app?: string,
    statusCode?: number,
  ): Promise<ListSnapshot> {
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
            const category = categoryByApp.get(raw.app) ?? 'other';
            const projected = projectTier2MonitorItem(raw, category);
            if (!projected || seenIds.has(projected.id)) continue;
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
    return pending;
  }

  private async fetchTier2MonitorDetail(
    active: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    monitorId: number,
  ): Promise<HertzBeatMonitorDetail> {
    const cache = active.readCache ?? this.fallbackReadCache;
    const res = await getCachedMonitorDetail(active.client, monitorId, { cache, now: this.now });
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

  async getSummary(): Promise<HertzBeatTier2Summary> {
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
    return this.readSummaryFromRuntime(active as ActiveHertzBeatRuntime & { client: HertzBeatClient });
  }

  async listMonitors(options: ListTier2MonitorsOptions = {}): Promise<HertzBeatTier2MonitorList> {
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
    const summary = await this.readSummaryFromRuntime(typedRuntime);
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

    // Single-page fast path: explicit `app` without keyword filter issues exactly 1 upstream request.
    if (options.app && !keyword) {
      const res = await typedRuntime.client.listMonitorsPage({
        app: options.app,
        ...(statusCode !== undefined ? { status: statusCode } : {}),
        pageIndex: page,
        pageSize,
      });
      if (res.kind !== 'found') throw mapUpstreamFailure(res);
      const fallbackCategory = categoryByApp.get(options.app) ?? 'other';
      const items: Tier2MonitorItem[] = [];
      for (const raw of res.data.content) {
        if (raw.app !== options.app) continue;
        const projected = projectTier2MonitorItem(raw, fallbackCategory);
        if (projected) items.push(projected);
      }
      return {
        configured: true,
        items,
        total: res.data.totalElements,
        page,
        pageSize,
        truncated: false,
      };
    }

    const snapshot = await this.getScannedSnapshot(typedRuntime, categoryByApp, options.app, statusCode);
    const needleLower = keyword.toLowerCase();
    const filtered = snapshot.items.filter((item) => {
      if (options.category && item.category !== options.category) return false;
      if (needleLower && !matchesKeyword(item, needleLower)) return false;
      return true;
    });
    const offset = page * pageSize;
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
  ): Promise<HertzBeatGroupLatest> {
    const active = await this.resolveRequiredRuntime();
    const detail = await this.fetchTier2MonitorDetail(active, monitorId);
    const define = await this.resolveDefine(active, detail.monitor.app);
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

    const rawRes = await active.client.getLatestMetrics(monitorId, group.name);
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
