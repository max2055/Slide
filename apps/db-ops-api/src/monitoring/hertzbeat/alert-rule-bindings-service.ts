import { dbConnection } from '../../db-connection.js';
import type { HertzBeatMetricApp } from './bindings.js';
import { formatMonitorInstance, isAllowedHertzBeatApp } from './app-profiles.js';
import { DEFAULT_HERTZBEAT_SOURCE_ID, HERTZBEAT_CONFIG_KEY, type HertzBeatConfigExecutor } from './config-service.js';
import { parseAlertRuleBindingInputs, type AlertRuleBindingInput } from './events-source.js';
import { findHertzBeatAlertMetric } from './metric-catalog.js';
import { readHertzBeatPlatformBindings } from './platform-alerts.js';

export const ALERT_RULE_BINDINGS_CONFIG_KEY = 'hertzbeat.alert_rule_bindings';
const CACHE_TTL_MS = 5_000;
const DESCRIPTION = 'HertzBeat 告警规则与监控任务/指标的显式绑定（JSON 数组；存在时优先于 SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS）';

export class AlertRuleBindingsError extends Error {
  constructor(public readonly code: string, public readonly status: number) { super(code); this.name = 'AlertRuleBindingsError'; }
}
export interface PublicAlertRuleBindings { items: AlertRuleBindingInput[]; source: 'db' | 'env' | 'none'; hasDbOverride: boolean; }
export type BoundMonitorIdsResult = { ok: true; ids: Set<number>; reason?: undefined } | { ok: false; reason: 'invalid' | 'unavailable'; ids?: undefined };
interface CacheEntry { hasRow: boolean; items: readonly AlertRuleBindingInput[]; expiresAt: number; }
interface LiveMonitorRow { monitor_id: number; app: string | null; monitor_host: string | null; host: string | null; monitor_port: number | null; port: number | null; }

const canonicalize = (items: readonly AlertRuleBindingInput[]): AlertRuleBindingInput[] =>
  [...items].map(({ ruleId, monitorId, metricId, verifiedFromMs }) => ({ ruleId, monitorId, metricId, verifiedFromMs }))
    .sort((a, b) => a.ruleId - b.ruleId || a.monitorId - b.monitorId);
const cloneItems = (items: readonly AlertRuleBindingInput[]): AlertRuleBindingInput[] => items.map((i) => ({ ...i }));

function assertUniqueRuleMonitor(items: readonly AlertRuleBindingInput[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.ruleId}:${item.monitorId}`;
    if (seen.has(key)) throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE', 400);
    seen.add(key);
  }
}

function parseValidated(raw: unknown, errorStatus: number): AlertRuleBindingInput[] {
  try {
    const validated = parseAlertRuleBindingInputs(typeof raw === 'string' ? JSON.parse(raw) : raw);
    assertUniqueRuleMonitor(validated);
    return canonicalize(validated);
  } catch (err) {
    if (err instanceof AlertRuleBindingsError && errorStatus === 400) throw err;
    throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', errorStatus);
  }
}

function parseEnvFallback(env: NodeJS.ProcessEnv): { present: boolean; items: AlertRuleBindingInput[] } {
  const raw = env.SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS?.trim();
  return raw ? { present: true, items: parseValidated(raw, 503) } : { present: false, items: [] };
}

function validateSavePayload(rawBody: unknown): AlertRuleBindingInput[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400);
  const record = rawBody as Record<string, unknown>, keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'items') throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400);
  return parseValidated(record.items, 400);
}

export class AlertRuleBindingsService {
  private cache: CacheEntry | null = null;
  private cacheGeneration = 0;
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly poolProvider: () => HertzBeatConfigExecutor | null = () => dbConnection.getPool() as unknown as HertzBeatConfigExecutor | null,
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void { this.cacheGeneration += 1; this.cache = null; }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private requirePool(): HertzBeatConfigExecutor {
    const pool = this.poolProvider();
    if (!pool) throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503);
    return pool;
  }

  private async queryRawRow(executor: HertzBeatConfigExecutor): Promise<{ exists: boolean; raw: unknown }> {
    try {
      const [rows] = await executor.execute('SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1', [ALERT_RULE_BINDINGS_CONFIG_KEY]);
      const row = Array.isArray(rows) ? rows[0] as { config_value?: unknown } | undefined : undefined;
      return row ? { exists: true, raw: row.config_value } : { exists: false, raw: undefined };
    } catch { throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503); }
  }

  private async loadStoredStrict(executor: HertzBeatConfigExecutor, bypassCache: boolean): Promise<{ hasRow: boolean; items: readonly AlertRuleBindingInput[] }> {
    if (!bypassCache && this.cache && this.cache.expiresAt > this.now()) return { hasRow: this.cache.hasRow, items: this.cache.items };
    const gen = this.cacheGeneration, row = await this.queryRawRow(executor);
    const items = row.exists ? parseValidated(row.raw, 503) : [];
    if (!bypassCache && gen === this.cacheGeneration) this.cache = { hasRow: row.exists, items, expiresAt: this.now() + CACHE_TTL_MS };
    return { hasRow: row.exists, items };
  }

  private async resolveSourceId(executor: HertzBeatConfigExecutor): Promise<string> {
    try {
      const [rows] = await executor.execute('SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1', [HERTZBEAT_CONFIG_KEY]);
      const raw = (Array.isArray(rows) ? rows[0] as { config_value?: unknown } | undefined : undefined)?.config_value;
      if (!raw) return DEFAULT_HERTZBEAT_SOURCE_ID;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const id = parsed && typeof parsed === 'object' && typeof (parsed as { sourceId?: unknown }).sourceId === 'string' ? (parsed as { sourceId: string }).sourceId.trim() : '';
      return id || DEFAULT_HERTZBEAT_SOURCE_ID;
    } catch { return DEFAULT_HERTZBEAT_SOURCE_ID; }
  }

  private async validateAgainstLiveInventory(executor: HertzBeatConfigExecutor, items: readonly AlertRuleBindingInput[]): Promise<void> {
    if (!items.length) return;
    let platforms: ReturnType<typeof readHertzBeatPlatformBindings>;
    try { platforms = readHertzBeatPlatformBindings(await this.resolveSourceId(executor), this.envProvider()); }
    catch { throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503); }
    const platformRuleIds = new Set(platforms.map((p) => p.ruleId)), platformMonitorIds = new Set(platforms.map((p) => p.monitorId));
    for (const item of items) {
      if (platformRuleIds.has(item.ruleId) || platformMonitorIds.has(item.monitorId)) throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', 400);
    }
    const monitorIds = [...new Set(items.map((i) => i.monitorId))], placeholders = monitorIds.map(() => '?').join(', ');
    let rows: LiveMonitorRow[];
    try {
      const results = await Promise.all([['database_instances', 'port'], ['servers', 'port'], ['network_devices', 'snmp_port']].map(([tbl, portCol]) =>
        executor.execute(
          `SELECT hertzbeat_monitor_id AS monitor_id, hertzbeat_app AS app, hertzbeat_monitor_host AS monitor_host, host, hertzbeat_monitor_port AS monitor_port, ${portCol} AS port
             FROM ${tbl} WHERE lifecycle_state <> 'deleted' AND hertzbeat_sync_status <> 'none' AND hertzbeat_monitor_id IN (${placeholders})`,
          monitorIds,
        )));
      rows = results.flatMap(([r]) => (Array.isArray(r) ? r as LiveMonitorRow[] : []));
    } catch { throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503); }

    const byMonitor = new Map<number, LiveMonitorRow>();
    for (const row of rows) { const id = Number(row.monitor_id); if (Number.isSafeInteger(id) && !byMonitor.has(id)) byMonitor.set(id, row); }
    const seenRuleInstance = new Set<string>();
    for (const item of items) {
      const live = byMonitor.get(item.monitorId);
      if (!live) continue;
      if (!live.app || !isAllowedHertzBeatApp(live.app) || !findHertzBeatAlertMetric(live.app as HertzBeatMetricApp, item.metricId)) {
        throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_METRIC_INVALID', 400);
      }
      const host = live.monitor_host || live.host, port = live.monitor_port ?? live.port;
      if (host && port != null) {
        const key = `${item.ruleId}:${formatMonitorInstance(String(host), Number(port))}`;
        if (seenRuleInstance.has(key)) throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', 400);
        seenRuleInstance.add(key);
      }
    }
  }

  async getPublic(): Promise<PublicAlertRuleBindings> {
    const stored = await this.loadStoredStrict(this.requirePool(), true);
    if (stored.hasRow) return { items: cloneItems(stored.items), source: 'db', hasDbOverride: true };
    const envParsed = parseEnvFallback(this.envProvider());
    return { items: envParsed.items, source: envParsed.present ? 'env' : 'none', hasDbOverride: false };
  }

  async readEffectiveEntries(executor?: HertzBeatConfigExecutor | null, envOverride?: NodeJS.ProcessEnv): Promise<readonly AlertRuleBindingInput[]> {
    const env = envOverride ?? this.envProvider(), defaultPool = this.poolProvider();
    const target = executor ?? defaultPool;
    if (!target) return parseEnvFallback(env).items;
    const stored = await this.loadStoredStrict(target, executor != null && executor !== defaultPool);
    return stored.hasRow ? cloneItems(stored.items) : parseEnvFallback(env).items;
  }

  async readBoundMonitorIdsStrict(executor?: HertzBeatConfigExecutor | null, envOverride?: NodeJS.ProcessEnv): Promise<BoundMonitorIdsResult> {
    const target = executor ?? this.poolProvider();
    if (!target) return { ok: false, reason: 'unavailable' };
    try {
      const stored = await this.loadStoredStrict(target, true);
      const entries = stored.hasRow ? stored.items : parseEnvFallback(envOverride ?? this.envProvider()).items;
      return { ok: true, ids: new Set(entries.map((i) => i.monitorId)) };
    } catch (error) {
      return { ok: false, reason: error instanceof AlertRuleBindingsError && error.code === 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' ? 'unavailable' : 'invalid' };
    }
  }

  async save(rawBody: unknown, updatedBy?: number | null): Promise<{ bindings: PublicAlertRuleBindings; changed: boolean; count: number }> {
    const normalized = validateSavePayload(rawBody), serialized = JSON.stringify(normalized);
    const actorId = typeof updatedBy === 'number' && Number.isSafeInteger(updatedBy) && updatedBy > 0 ? updatedBy : null;
    return this.runSerialized(async () => {
      const pool = this.requirePool();
      await this.validateAgainstLiveInventory(pool, normalized);
      const existing = await this.queryRawRow(pool);
      const setCache = () => { this.cacheGeneration += 1; this.cache = { hasRow: true, items: normalized, expiresAt: this.now() + CACHE_TTL_MS }; };
      if (existing.exists) {
        try {
          if (JSON.stringify(parseValidated(existing.raw, 503)) === serialized) {
            setCache(); return { bindings: { items: cloneItems(normalized), source: 'db', hasDbOverride: true }, changed: false, count: normalized.length };
          }
        } catch { /* overwrite corrupt value */ }
      }
      try {
        await pool.execute(
          `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by) VALUES (?, ?, 'json', ?, ?)
           ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), value_type = VALUES(value_type), description = VALUES(description), updated_by = VALUES(updated_by)`,
          [ALERT_RULE_BINDINGS_CONFIG_KEY, serialized, DESCRIPTION, actorId],
        );
      } catch { throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503); }
      setCache();
      return { bindings: { items: cloneItems(normalized), source: 'db', hasDbOverride: true }, changed: true, count: normalized.length };
    });
  }

  async reset(): Promise<{ bindings: PublicAlertRuleBindings; changed: boolean }> {
    return this.runSerialized(async () => {
      const envParsed = parseEnvFallback(this.envProvider()), pool = this.requirePool();
      const existing = await this.queryRawRow(pool);
      if (existing.exists) {
        try { await pool.execute('DELETE FROM system_config WHERE config_key = ?', [ALERT_RULE_BINDINGS_CONFIG_KEY]); }
        catch { throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503); }
      }
      this.cacheGeneration += 1;
      this.cache = { hasRow: false, items: [], expiresAt: this.now() + CACHE_TTL_MS };
      return { bindings: { items: envParsed.items, source: envParsed.present ? 'env' : 'none', hasDbOverride: false }, changed: existing.exists };
    });
  }
}

export const alertRuleBindingsService = new AlertRuleBindingsService();
