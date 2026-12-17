import { dbConnection } from '../../db-connection.js';
import type { HertzBeatMetricApp } from './bindings.js';
import { formatMonitorInstance, isAllowedHertzBeatApp } from './app-profiles.js';
import {
  DEFAULT_HERTZBEAT_SOURCE_ID,
  HERTZBEAT_CONFIG_KEY,
  type HertzBeatConfigExecutor,
} from './config-service.js';
import {
  parseAlertRuleBindingInputs,
  type AlertRuleBindingInput,
} from './events-source.js';
import { findHertzBeatAlertMetric } from './metric-catalog.js';
import { readHertzBeatPlatformBindings } from './platform-alerts.js';

export const ALERT_RULE_BINDINGS_CONFIG_KEY = 'hertzbeat.alert_rule_bindings';
const CACHE_TTL_MS = 5_000;
const DESCRIPTION = 'HertzBeat 告警规则与监控任务/指标的显式绑定（JSON 数组；存在时优先于 SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS）';

export class AlertRuleBindingsError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
    this.name = 'AlertRuleBindingsError';
  }
}

export interface PublicAlertRuleBindings {
  items: AlertRuleBindingInput[];
  source: 'db' | 'env' | 'none';
  hasDbOverride: boolean;
}

export type BoundMonitorIdsResult =
  | { ok: true; ids: Set<number>; reason?: undefined }
  | { ok: false; reason: 'invalid' | 'unavailable'; ids?: undefined };

interface CacheEntry {
  hasRow: boolean;
  items: readonly AlertRuleBindingInput[];
  expiresAt: number;
}

function canonicalize(items: readonly AlertRuleBindingInput[]): AlertRuleBindingInput[] {
  return [...items]
    .map(({ ruleId, monitorId, metricId, verifiedFromMs }) => ({
      ruleId,
      monitorId,
      metricId,
      verifiedFromMs,
    }))
    .sort((a, b) => a.ruleId - b.ruleId || a.monitorId - b.monitorId);
}

function assertUniqueRuleMonitor(items: readonly AlertRuleBindingInput[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.ruleId}:${item.monitorId}`;
    if (seen.has(key)) {
      throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE', 400);
    }
    seen.add(key);
  }
}

function cloneItems(items: readonly AlertRuleBindingInput[]): AlertRuleBindingInput[] {
  return items.map((item) => ({ ...item }));
}

function parseRawJsonColumn(raw: unknown): AlertRuleBindingInput[] {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const validated = parseAlertRuleBindingInputs(parsed);
    assertUniqueRuleMonitor(validated);
    return canonicalize(validated);
  } catch {
    throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503);
  }
}

function parseEnvFallback(env: NodeJS.ProcessEnv): { present: boolean; items: AlertRuleBindingInput[] } {
  const raw = env.SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS?.trim();
  if (!raw) return { present: false, items: [] };
  try {
    const validated = parseAlertRuleBindingInputs(JSON.parse(raw));
    assertUniqueRuleMonitor(validated);
    return { present: true, items: canonicalize(validated) };
  } catch {
    throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503);
  }
}

function validateSavePayload(rawBody: unknown): AlertRuleBindingInput[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400);
  }
  const record = rawBody as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'items') {
    throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400);
  }
  let parsed: AlertRuleBindingInput[];
  try {
    parsed = parseAlertRuleBindingInputs(record.items);
  } catch {
    throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400);
  }
  assertUniqueRuleMonitor(parsed);
  return canonicalize(parsed);
}

interface LiveMonitorRow {
  monitor_id: number;
  app: string | null;
  monitor_host: string | null;
  host: string | null;
  monitor_port: number | null;
  port: number | null;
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

  invalidate(): void {
    this.cacheGeneration += 1;
    this.cache = null;
  }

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
      const [rows] = await executor.execute(
        'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1',
        [ALERT_RULE_BINDINGS_CONFIG_KEY],
      );
      const row = Array.isArray(rows) ? rows[0] as { config_value?: unknown } | undefined : undefined;
      return row ? { exists: true, raw: row.config_value } : { exists: false, raw: undefined };
    } catch {
      throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503);
    }
  }

  private async loadStoredStrict(
    executor: HertzBeatConfigExecutor,
    bypassCache: boolean,
  ): Promise<{ hasRow: boolean; items: readonly AlertRuleBindingInput[] }> {
    const currentTime = this.now();
    if (!bypassCache && this.cache && this.cache.expiresAt > currentTime) {
      return { hasRow: this.cache.hasRow, items: this.cache.items };
    }
    const gen = this.cacheGeneration;
    const row = await this.queryRawRow(executor);
    const items = row.exists ? parseRawJsonColumn(row.raw) : [];
    if (!bypassCache && gen === this.cacheGeneration) {
      this.cache = { hasRow: row.exists, items, expiresAt: this.now() + CACHE_TTL_MS };
    }
    return { hasRow: row.exists, items };
  }

  private async resolveSourceId(executor: HertzBeatConfigExecutor): Promise<string> {
    try {
      const [rows] = await executor.execute(
        'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1',
        [HERTZBEAT_CONFIG_KEY],
      );
      const row = Array.isArray(rows) ? rows[0] as { config_value?: unknown } | undefined : undefined;
      if (!row?.config_value) return DEFAULT_HERTZBEAT_SOURCE_ID;
      const parsed = typeof row.config_value === 'string' ? JSON.parse(row.config_value) : row.config_value;
      if (parsed && typeof parsed === 'object' && typeof (parsed as { sourceId?: unknown }).sourceId === 'string') {
        const id = (parsed as { sourceId: string }).sourceId.trim();
        if (id) return id;
      }
      return DEFAULT_HERTZBEAT_SOURCE_ID;
    } catch {
      return DEFAULT_HERTZBEAT_SOURCE_ID;
    }
  }

  private async validateAgainstLiveInventory(
    executor: HertzBeatConfigExecutor,
    items: readonly AlertRuleBindingInput[],
  ): Promise<void> {
    // Allow saving an explicit empty override even if SLIDE_HERTZBEAT_PLATFORM_ALERTS is malformed.
    if (!items.length) return;
    const env = this.envProvider();
    const sourceId = await this.resolveSourceId(executor);
    let platforms: ReturnType<typeof readHertzBeatPlatformBindings>;
    try {
      platforms = readHertzBeatPlatformBindings(sourceId, env);
    } catch {
      throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503);
    }
    const platformRuleIds = new Set(platforms.map((p) => p.ruleId));
    const platformMonitorIds = new Set(platforms.map((p) => p.monitorId));
    for (const item of items) {
      if (platformRuleIds.has(item.ruleId) || platformMonitorIds.has(item.monitorId)) {
        throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', 400);
      }
    }

    const monitorIds = [...new Set(items.map((item) => item.monitorId))];
    const placeholders = monitorIds.map(() => '?').join(', ');
    let rows: LiveMonitorRow[];
    try {
      // Query the three tables separately and coalesce host/port in JS to avoid
      // mixing ascii_bin (hertzbeat_monitor_host) and utf8mb4_unicode_ci (host) in SQL.
      const [instRes, srvRes, devRes] = await Promise.all([
        executor.execute(
          `SELECT hertzbeat_monitor_id AS monitor_id, hertzbeat_app AS app,
                  hertzbeat_monitor_host AS monitor_host, host,
                  hertzbeat_monitor_port AS monitor_port, port
             FROM database_instances
            WHERE lifecycle_state <> 'deleted' AND hertzbeat_sync_status <> 'none' AND hertzbeat_monitor_id IN (${placeholders})`,
          monitorIds,
        ),
        executor.execute(
          `SELECT hertzbeat_monitor_id AS monitor_id, hertzbeat_app AS app,
                  hertzbeat_monitor_host AS monitor_host, host,
                  hertzbeat_monitor_port AS monitor_port, port
             FROM servers
            WHERE lifecycle_state <> 'deleted' AND hertzbeat_sync_status <> 'none' AND hertzbeat_monitor_id IN (${placeholders})`,
          monitorIds,
        ),
        executor.execute(
          `SELECT hertzbeat_monitor_id AS monitor_id, hertzbeat_app AS app,
                  hertzbeat_monitor_host AS monitor_host, host,
                  hertzbeat_monitor_port AS monitor_port, snmp_port AS port
             FROM network_devices
            WHERE lifecycle_state <> 'deleted' AND hertzbeat_sync_status <> 'none' AND hertzbeat_monitor_id IN (${placeholders})`,
          monitorIds,
        ),
      ]);
      rows = [
        ...(Array.isArray(instRes[0]) ? instRes[0] as LiveMonitorRow[] : []),
        ...(Array.isArray(srvRes[0]) ? srvRes[0] as LiveMonitorRow[] : []),
        ...(Array.isArray(devRes[0]) ? devRes[0] as LiveMonitorRow[] : []),
      ];
    } catch {
      throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503);
    }

    const byMonitor = new Map<number, LiveMonitorRow>();
    for (const row of rows) {
      const id = Number(row.monitor_id);
      if (Number.isSafeInteger(id) && !byMonitor.has(id)) {
        byMonitor.set(id, row);
      }
    }

    const seenRuleInstance = new Set<string>();
    for (const item of items) {
      const live = byMonitor.get(item.monitorId);
      if (!live) continue;
      if (!live.app || !isAllowedHertzBeatApp(live.app)
        || !findHertzBeatAlertMetric(live.app as HertzBeatMetricApp, item.metricId)) {
        throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_METRIC_INVALID', 400);
      }
      const effectiveHost = live.monitor_host || live.host;
      const effectivePort = live.monitor_port ?? live.port;
      if (effectiveHost && effectivePort != null) {
        const instance = formatMonitorInstance(String(effectiveHost), Number(effectivePort));
        const key = `${item.ruleId}:${instance}`;
        if (seenRuleInstance.has(key)) {
          throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', 400);
        }
        seenRuleInstance.add(key);
      }
    }
  }

  async getPublic(): Promise<PublicAlertRuleBindings> {
    const pool = this.requirePool();
    const stored = await this.loadStoredStrict(pool, true);
    if (stored.hasRow) {
      return { items: cloneItems(stored.items), source: 'db', hasDbOverride: true };
    }
    const envParsed = parseEnvFallback(this.envProvider());
    return {
      items: envParsed.items,
      source: envParsed.present ? 'env' : 'none',
      hasDbOverride: false,
    };
  }

  async readEffectiveEntries(
    executor?: HertzBeatConfigExecutor | null,
    envOverride?: NodeJS.ProcessEnv,
  ): Promise<readonly AlertRuleBindingInput[]> {
    const env = envOverride ?? this.envProvider();
    const defaultPool = this.poolProvider();
    // Bypass cache for explicit transactional connections or injected pools,
    // while keeping the 5s TTL cache active on the default singleton pool.
    const bypassCache = executor != null && executor !== defaultPool;
    const target = executor ?? defaultPool;
    if (!target) {
      return parseEnvFallback(env).items;
    }
    const stored = await this.loadStoredStrict(target, bypassCache);
    if (stored.hasRow) {
      return cloneItems(stored.items);
    }
    return parseEnvFallback(env).items;
  }

  async readBoundMonitorIdsStrict(
    executor?: HertzBeatConfigExecutor | null,
    envOverride?: NodeJS.ProcessEnv,
  ): Promise<BoundMonitorIdsResult> {
    const env = envOverride ?? this.envProvider();
    const target = executor ?? this.poolProvider();
    if (!target) {
      return { ok: false, reason: 'unavailable' };
    }
    try {
      const stored = await this.loadStoredStrict(target, true);
      const entries = stored.hasRow ? stored.items : parseEnvFallback(env).items;
      return { ok: true, ids: new Set(entries.map((item) => item.monitorId)) };
    } catch (error) {
      if (error instanceof AlertRuleBindingsError && error.code === 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE') {
        return { ok: false, reason: 'unavailable' };
      }
      return { ok: false, reason: 'invalid' };
    }
  }

  async save(
    rawBody: unknown,
    updatedBy?: number | null,
  ): Promise<{ bindings: PublicAlertRuleBindings; changed: boolean; count: number }> {
    const normalized = validateSavePayload(rawBody);
    const serialized = JSON.stringify(normalized);
    const actorId = typeof updatedBy === 'number' && Number.isSafeInteger(updatedBy) && updatedBy > 0
      ? updatedBy
      : null;

    return this.runSerialized(async () => {
      const pool = this.requirePool();
      await this.validateAgainstLiveInventory(pool, normalized);
      // Read raw column without failing on previously corrupt JSON so save() can overwrite it.
      const existing = await this.queryRawRow(pool);
      if (existing.exists) {
        try {
          const parsedExisting = parseRawJsonColumn(existing.raw);
          if (JSON.stringify(parsedExisting) === serialized) {
            this.cacheGeneration += 1;
            this.cache = { hasRow: true, items: normalized, expiresAt: this.now() + CACHE_TTL_MS };
            return {
              bindings: { items: cloneItems(normalized), source: 'db', hasDbOverride: true },
              changed: false,
              count: normalized.length,
            };
          }
        } catch {
          // Overwrite corrupt stored value below.
        }
      }

      try {
        await pool.execute(
          `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by)
           VALUES (?, ?, 'json', ?, ?)
           ON DUPLICATE KEY UPDATE
             config_value = VALUES(config_value),
             value_type = VALUES(value_type),
             description = VALUES(description),
             updated_by = VALUES(updated_by)`,
          [ALERT_RULE_BINDINGS_CONFIG_KEY, serialized, DESCRIPTION, actorId],
        );
      } catch {
        throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503);
      }

      this.cacheGeneration += 1;
      this.cache = { hasRow: true, items: normalized, expiresAt: this.now() + CACHE_TTL_MS };
      return {
        bindings: { items: cloneItems(normalized), source: 'db', hasDbOverride: true },
        changed: true,
        count: normalized.length,
      };
    });
  }

  async reset(): Promise<{ bindings: PublicAlertRuleBindings; changed: boolean }> {
    return this.runSerialized(async () => {
      // Validate the env fallback BEFORE deleting the DB override so a malformed env
      // var cannot leave a committed delete paired with a failure response/audit entry.
      // Operators can still clear a corrupt DB row via save({ items: [] }).
      const envParsed = parseEnvFallback(this.envProvider());
      const pool = this.requirePool();
      // Check raw existence without parsing so DELETE can always clear a corrupt row.
      const existing = await this.queryRawRow(pool);
      if (existing.exists) {
        try {
          await pool.execute('DELETE FROM system_config WHERE config_key = ?', [ALERT_RULE_BINDINGS_CONFIG_KEY]);
        } catch {
          throw new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503);
        }
      }
      this.cacheGeneration += 1;
      this.cache = { hasRow: false, items: [], expiresAt: this.now() + CACHE_TTL_MS };
      return {
        bindings: {
          items: envParsed.items,
          source: envParsed.present ? 'env' : 'none',
          hasDbOverride: false,
        },
        changed: existing.exists,
      };
    });
  }
}

export const alertRuleBindingsService = new AlertRuleBindingsService();
