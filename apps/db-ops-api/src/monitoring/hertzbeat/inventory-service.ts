import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { auditLogManager } from '../../audit/audit-log.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../../auth/require-instance-access.js';
import { hasPermission } from '../../auth/require-permission.js';
import { dbConnection } from '../../db-connection.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import {
  networkDeviceDatabaseService,
  type NetworkDeviceCredentials,
} from '../../network-devices/network-device-database-service.js';
import { validateNetworkHost } from '../../resources/network-device-types.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { authorizeNetworkDeviceTarget } from '../../security/network-device-target-policy.js';
import { authorizeServerTarget } from '../../security/server-target-policy.js';
import {
  SERVER_HAS_HISTORICAL_REPORTS,
  serverDatabaseService,
} from '../../server-database-service.js';
import {
  ALLOWED_HERTZBEAT_APPS,
  appResourceKind,
  buildDatabaseMonitorParams,
  buildNetworkMonitorParams,
  buildServerMonitorParams,
  databaseTypeForApp,
  DEFAULT_COLLECTION_INTERVAL,
  extractAdoptableMonitorInfo,
  formatMonitorInstance,
  isAllowedHertzBeatApp,
  isDatabaseApp,
  isNetworkApp,
  isServerApp,
  MAX_MONITOR_INSTANCE_LENGTH,
  mergeMonitorParams,
  parseCollectionInterval,
  sanitizeMonitorName,
  type AdoptableMonitorInfo,
} from './app-profiles.js';
import {
  readHertzBeatBindings,
  unbracketHost,
  type HertzBeatBinding,
  type HertzBeatMetricApp,
  type HertzBeatResourceKind,
} from './bindings.js';
import type { HertzBeatClient, HertzBeatMonitorParam, HertzBeatResult } from './client.js';
import { digest, readAlertRuleBindings } from './events-source.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime, type HertzBeatRuntimeManager, type HertzBeatSyncStatus } from './runtime.js';

export const HERTZBEAT_OVERRIDE_FIELDS = [
  'hertzbeat_collection_interval',
  'hertzbeat_monitor_host',
  'hertzbeat_monitor_port',
] as const;

export interface MonitorOverrideInput {
  collectionInterval?: number;
  monitorHost?: string | null;
  monitorPort?: number | null;
  hasOverrideChange: boolean;
  hostOrPortChanged: boolean;
}

export interface SyncOutcome {
  synced: boolean;
  syncStatus: HertzBeatSyncStatus;
  monitorId?: number | null;
  warning?: string;
  bindingKeyRotated?: boolean;
}

export interface DeleteOptions {
  deleteRemote?: boolean;
  forceLocal?: boolean;
}

export interface DeleteOutcome {
  success: boolean;
  statusCode?: number;
  error?: string;
  state?: 'deleting' | 'deleted';
  reasons?: string[];
  forceLocalAllowed?: boolean;
}

export interface AdoptMonitorInput {
  monitorId: number;
  mode: 'create' | 'link';
  resourceKind: HertzBeatResourceKind;
  resourceId?: number;
  name?: string;
  environment?: 'development' | 'testing' | 'staging' | 'production';
  host?: string;
  port?: number;
  vendor?: 'huawei' | 'cisco';
  description?: string;
  label?: string;
  site?: string;
}

export interface UnclaimedMonitorItem {
  monitorId: number;
  app: HertzBeatMetricApp;
  resourceKind: HertzBeatResourceKind;
  name: string;
  instance: string;
  status: number;
  intervals: number;
  candidates: Array<{ id: number; name: string; host: string; port: number }>;
}

export class InventoryActionError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra?: Record<string, unknown>) {
    super(code);
    this.name = 'InventoryActionError';
  }
}

/**
 * In-process async keyed mutex. Avoids holding MySQL connections/GET_LOCK across 8.5s HTTP calls.
 * Always acquires `monitor:*` locks before `resource:*` locks in sorted order to prevent deadlocks.
 */
export class AsyncKeyMutex {
  private readonly tails = new Map<string, Promise<void>>();

  private sortKeys(keys: readonly string[]): string[] {
    const unique = [...new Set(keys)];
    const rank = (k: string) => (k.startsWith('monitor:') ? 0 : 1);
    return unique.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  }

  async runExclusive<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ordered = this.sortKeys(keys);
    const releases: Array<() => void> = [];
    for (const key of ordered) {
      const previous = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => { release = resolve; });
      const chained = previous.then(() => current, () => current);
      this.tails.set(key, chained);
      await previous;
      releases.push(() => {
        release();
        if (this.tails.get(key) === chained) this.tails.delete(key);
      });
    }
    try {
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
    }
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function sanitizeErrorCode(code: string): string {
  const clean = code.toUpperCase().replace(/[^A-Z0-9_]/gu, '_').slice(0, 64);
  return clean || 'SYNC_FAILED';
}

function resultErrorCode<T>(res: Exclude<HertzBeatResult<T>, { kind: 'found' }>): string {
  if (res.kind === 'not_found') return 'MONITOR_NOT_FOUND';
  if (res.kind === 'auth_failed') return 'HERTZBEAT_AUTH_FAILED';
  return sanitizeErrorCode(res.reason || 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
}

function tableForKind(kind: HertzBeatResourceKind): 'database_instances' | 'servers' | 'network_devices' {
  return kind === 'instance' ? 'database_instances' : kind === 'server' ? 'servers' : 'network_devices';
}

export function extractMonitorOverrides(body: Record<string, unknown> | null | undefined): {
  stripped: Record<string, unknown>;
  overrides: MonitorOverrideInput;
} {
  const stripped: Record<string, unknown> = { ...(body ?? {}) };
  let hasOverrideChange = false;
  let hostOrPortChanged = false;
  let collectionInterval: number | undefined;
  let monitorHost: string | null | undefined;
  let monitorPort: number | null | undefined;

  if (Object.hasOwn(stripped, 'hertzbeat_collection_interval')) {
    const raw = stripped.hertzbeat_collection_interval;
    delete stripped.hertzbeat_collection_interval;
    if (raw !== undefined) {
      collectionInterval = parseCollectionInterval(raw, DEFAULT_COLLECTION_INTERVAL);
      hasOverrideChange = true;
    }
  }
  if (Object.hasOwn(stripped, 'hertzbeat_monitor_host')) {
    const raw = stripped.hertzbeat_monitor_host;
    delete stripped.hertzbeat_monitor_host;
    if (raw !== undefined) {
      if (raw === null || raw === '') {
        monitorHost = null;
      } else if (typeof raw === 'string' && raw.trim().length <= 253 && !/[\u0000-\u001f\u007f\s/\\]/u.test(raw.trim())) {
        monitorHost = unbracketHost(raw.trim());
      } else {
        throw new Error('MONITOR_HOST_INVALID');
      }
      hasOverrideChange = true;
      hostOrPortChanged = true;
    }
  }
  if (Object.hasOwn(stripped, 'hertzbeat_monitor_port')) {
    const raw = stripped.hertzbeat_monitor_port;
    delete stripped.hertzbeat_monitor_port;
    if (raw !== undefined) {
      if (raw === null || raw === '') {
        monitorPort = null;
      } else {
        const port = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MONITOR_PORT_INVALID');
        monitorPort = port;
      }
      hasOverrideChange = true;
      hostOrPortChanged = true;
    }
  }
  return {
    stripped,
    overrides: { collectionInterval, monitorHost, monitorPort, hasOverrideChange, hostOrPortChanged },
  };
}

function parseAlertRuleMonitorIds(env: NodeJS.ProcessEnv): Set<number> {
  const raw = env.SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS;
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const ids = new Set<number>();
    for (const item of parsed) {
      if (item && typeof item === 'object' && isPositiveInt((item as { monitorId?: unknown }).monitorId)) {
        ids.add(Number((item as { monitorId: number }).monitorId));
      }
    }
    return ids;
  } catch {
    return new Set();
  }
}

function computeAlertBindingKey(sourceId: string, ruleId: number, metricId: string, verifiedFromMs: number, binding: HertzBeatBinding): Buffer {
  const identity = [
    sourceId, ruleId, binding.monitorId, metricId, verifiedFromMs,
    binding.app, binding.monitorInstance, binding.monitorHost, binding.monitorPort,
    binding.managed ? null : binding.monitorRevision,
    binding.historyFromMs && binding.managed ? binding.historyFromMs : binding.verifiedFromMs,
    binding.resourceKind, binding.resourceId, binding.resourceHost, binding.resourcePort,
    binding.database ?? null,
  ];
  return digest(identity);
}

async function migrateLegacyAlertBindingKeys(
  conn: PoolConnection,
  sourceId: string,
  newBinding: HertzBeatBinding,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!env.SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS || !env.SLIDE_HERTZBEAT_BINDINGS) return;
  const legacyBindings = readHertzBeatBindings(env).filter(
    (b) => b.sourceId === sourceId && b.monitorId === newBinding.monitorId,
  );
  if (!legacyBindings.length) return;
  let legacyRules;
  try {
    legacyRules = readAlertRuleBindings(sourceId, legacyBindings, env);
  } catch {
    return;
  }
  for (const rule of legacyRules) {
    if (rule.binding.resourceKind === 'platform' || rule.binding.monitorId !== newBinding.monitorId) continue;
    const oldKey = rule.key;
    const newKey = computeAlertBindingKey(sourceId, rule.ruleId, rule.metricId, rule.verifiedFromMs, newBinding);
    if (oldKey.equals(newKey)) continue;
    await conn.execute(
      'UPDATE hertzbeat_alert_occurrences SET binding_key = ? WHERE source_id = ? AND binding_key = ?',
      [newKey, sourceId, oldKey],
    );
  }
}

export class ManagedInventoryService {
  readonly mutex = new AsyncKeyMutex();

  constructor(
    private readonly runtimeManager: Pick<HertzBeatRuntimeManager, 'resolve'> = hertzBeatRuntime,
    private readonly poolProvider: () => Pool | null = () => dbConnection.getPool(),
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly now: () => number = Date.now,
  ) {}

  private requirePool(): Pool {
    const pool = this.poolProvider();
    if (!pool) throw new InventoryActionError(503, 'PLATFORM_UNAVAILABLE');
    return pool;
  }

  private async resolveDbRuntime(): Promise<(ActiveHertzBeatRuntime & { client: HertzBeatClient }) | null> {
    const runtime = await this.runtimeManager.resolve();
    if (!runtime || runtime.mode !== 'db' || !runtime.client) return null;
    return runtime as ActiveHertzBeatRuntime & { client: HertzBeatClient };
  }

  async assertMonitorHostAllowed(
    kind: HertzBeatResourceKind,
    monitorHost: string | null | undefined,
    effectivePort: number,
    dbType?: string,
  ): Promise<void> {
    if (!monitorHost) return;
    const runtime = await this.resolveDbRuntime();
    await this.validateMonitorHost(kind, monitorHost, effectivePort, runtime?.allowedMonitorHosts ?? [], dbType);
  }

  private async validateMonitorHost(
    kind: HertzBeatResourceKind,
    monitorHost: string | null | undefined,
    effectivePort: number,
    allowedHosts: readonly string[],
    dbType?: string,
  ): Promise<void> {
    if (!monitorHost) return;
    const bare = unbracketHost(monitorHost.trim()).toLowerCase();
    if (allowedHosts.includes(bare)) return;
    try {
      if (kind === 'instance') {
        await authorizeDatabaseTarget({ host: bare, port: effectivePort, dbType: dbType ?? 'mysql' });
      } else if (kind === 'server') {
        await authorizeServerTarget({ host: bare, port: effectivePort });
      } else {
        await authorizeNetworkDeviceTarget({ host: bare, port: effectivePort });
      }
    } catch {
      throw new InventoryActionError(400, 'MONITOR_HOST_DENIED');
    }
  }

  private async persistOverrides(
    pool: Pool,
    kind: HertzBeatResourceKind,
    id: number,
    overrides: MonitorOverrideInput,
  ): Promise<void> {
    if (!overrides.hasOverrideChange) return;
    const table = tableForKind(kind);
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (overrides.collectionInterval !== undefined) {
      sets.push('hertzbeat_collection_interval = ?');
      values.push(overrides.collectionInterval);
    }
    if (overrides.monitorHost !== undefined) {
      sets.push('hertzbeat_monitor_host = ?');
      values.push(overrides.monitorHost);
    }
    if (overrides.monitorPort !== undefined) {
      sets.push('hertzbeat_monitor_port = ?');
      values.push(overrides.monitorPort);
    }
    if (!sets.length) return;
    values.push(id);
    await pool.execute(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, values);
  }

  private async setSyncColumns(
    pool: Pool,
    kind: HertzBeatResourceKind,
    id: number,
    patch: {
      monitorId?: number | null;
      app?: string | null;
      syncStatus: HertzBeatSyncStatus;
      ownerKey?: string | null;
      boundAtMs?: number | null;
      lastError?: string | null;
    },
  ): Promise<void> {
    const table = tableForKind(kind);
    const sets = ['hertzbeat_sync_status = ?'];
    const values: Array<string | number | null> = [patch.syncStatus];
    if (patch.monitorId !== undefined) { sets.push('hertzbeat_monitor_id = ?'); values.push(patch.monitorId); }
    if (patch.app !== undefined) { sets.push('hertzbeat_app = ?'); values.push(patch.app); }
    if (patch.ownerKey !== undefined) { sets.push('hertzbeat_owner_key = ?'); values.push(patch.ownerKey); }
    if (patch.boundAtMs !== undefined) { sets.push('hertzbeat_bound_at_ms = ?'); values.push(patch.boundAtMs); }
    if (patch.lastError !== undefined) { sets.push('hertzbeat_last_error = ?'); values.push(patch.lastError); }
    values.push(id);
    await pool.execute(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, values);
  }

  private async readSnmpCredentialsSafe(deviceId: number): Promise<NetworkDeviceCredentials | null> {
    try {
      const v3 = await networkDeviceDatabaseService.getCredentials(deviceId, 'snmpv3');
      if (v3) return v3;
    } catch { /* Rotated/unusable key. */ }
    try {
      const v2 = await networkDeviceDatabaseService.getCredentials(deviceId, 'snmpv2c');
      if (v2) return v2;
    } catch { /* Rotated/unusable key. */ }
    return null;
  }

  private async pushCreateOrDedup(
    pool: Pool,
    client: HertzBeatClient,
    kind: HertzBeatResourceKind,
    id: number,
    label: string,
    ownerKey: string,
    app: HertzBeatMetricApp,
    effectiveHost: string,
    effectivePort: number,
    interval: number,
    params: HertzBeatMonitorParam[],
  ): Promise<SyncOutcome> {
    const instance = formatMonitorInstance(effectiveHost, effectivePort);
    if (instance.length > MAX_MONITOR_INSTANCE_LENGTH) {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: 'MONITOR_INSTANCE_TOO_LONG' });
      return { synced: false, syncStatus: 'sync_failed', warning: 'MONITOR_INSTANCE_TOO_LONG' };
    }
    const prefix = kind === 'instance' ? 'slide-db' : kind === 'server' ? 'slide-srv' : 'slide-net';
    const monitorName = sanitizeMonitorName(prefix, label, ownerKey);

    await this.setSyncColumns(pool, kind, id, {
      app,
      ownerKey,
      syncStatus: 'creating',
      lastError: null,
    });

    // Idempotent dedup before POST /api/monitor.
    const existing = await client.findMonitorByOwnerKey(app, ownerKey, monitorName);
    if (existing.kind !== 'found') {
      const code = resultErrorCode(existing);
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code });
      return { synced: false, syncStatus: 'sync_failed', warning: code };
    }

    let monitorId = existing.data?.id ?? null;
    if (monitorId === null) {
      const created = await client.createMonitor(app, {
        monitor: {
          app,
          name: monitorName,
          instance,
          intervals: interval,
          scheduleType: 'interval',
          type: 0,
          labels: { slide_owner: ownerKey },
        },
        params,
      }, ownerKey, monitorName);
      if (created.kind !== 'found') {
        const code = resultErrorCode(created);
        await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code });
        return { synced: false, syncStatus: 'sync_failed', warning: code };
      }
      monitorId = created.data;
    }

    const boundAtMs = Math.max(1, this.now() - 60_000);
    try {
      await this.setSyncColumns(pool, kind, id, {
        monitorId,
        app,
        syncStatus: 'synced',
        boundAtMs,
        lastError: null,
      });
    } catch {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: 'MONITOR_ID_CONFLICT' });
      return { synced: false, syncStatus: 'sync_failed', warning: 'MONITOR_ID_CONFLICT' };
    }
    return { synced: true, syncStatus: 'synced', monitorId };
  }

  private async pushUpdateExisting(
    pool: Pool,
    client: HertzBeatClient,
    kind: HertzBeatResourceKind,
    id: number,
    monitorId: number,
    effectiveHost: string,
    effectivePort: number,
    interval: number,
    desiredParams: HertzBeatMonitorParam[],
    updateSecrets: boolean,
  ): Promise<SyncOutcome> {
    const instance = formatMonitorInstance(effectiveHost, effectivePort);
    if (instance.length > MAX_MONITOR_INSTANCE_LENGTH) {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: 'MONITOR_INSTANCE_TOO_LONG' });
      return { synced: false, syncStatus: 'sync_failed', warning: 'MONITOR_INSTANCE_TOO_LONG' };
    }
    const detailRes = await client.getMonitor(monitorId);
    if (detailRes.kind === 'not_found') {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'remote_missing', lastError: 'MONITOR_NOT_FOUND' });
      return { synced: false, syncStatus: 'remote_missing', monitorId, warning: 'MONITOR_NOT_FOUND' };
    }
    if (detailRes.kind !== 'found') {
      const code = resultErrorCode(detailRes);
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code });
      return { synced: false, syncStatus: 'sync_failed', monitorId, warning: code };
    }
    const detail = detailRes.data;
    if (!isAllowedHertzBeatApp(detail.monitor.app)) {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: 'MONITOR_APP_NOT_ALLOWED' });
      return { synced: false, syncStatus: 'sync_failed', monitorId, warning: 'MONITOR_APP_NOT_ALLOWED' };
    }
    const mergedParams = mergeMonitorParams(detail.params, desiredParams, { updateSecrets });
    const instanceChanged = detail.monitor.instance !== instance;
    const updated = await client.updateMonitor({
      monitor: {
        ...detail.monitor,
        instance,
        intervals: interval,
        labels: detail.monitor.labels ?? {},
        annotations: detail.monitor.annotations ?? {},
      },
      params: mergedParams,
      ...(detail.collector !== undefined ? { collector: detail.collector } : {}),
    });
    if (updated.kind !== 'found') {
      const code = resultErrorCode(updated);
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code });
      return { synced: false, syncStatus: 'sync_failed', monitorId, warning: code };
    }
    await this.setSyncColumns(pool, kind, id, { syncStatus: 'synced', lastError: null });
    return { synced: true, syncStatus: 'synced', monitorId, ...(instanceChanged ? { bindingKeyRotated: true } : {}) };
  }

  async syncInstanceCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    if (overrides.hasOverrideChange) {
      if (overrides.monitorHost) {
        const instCheck = await instanceDatabaseService.getInstanceById(id);
        const portCheck = overrides.monitorPort ?? instCheck?.port ?? 3306;
        try {
          await this.validateMonitorHost('instance', overrides.monitorHost, portCheck, runtime?.allowedMonitorHosts ?? [], instCheck?.db_type);
        } catch (err) {
          if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
          throw err;
        }
      }
      await this.persistOverrides(pool, 'instance', id, overrides);
    }
    if (!runtime) return { synced: false, syncStatus: 'none' };

    return this.mutex.runExclusive([`resource:instance:${id}`], async () => {
      const inst = await instanceDatabaseService.getInstanceById(id);
      if (!inst || inst.lifecycle_state !== 'available') return { synced: false, syncStatus: 'none' };
      const effectiveHost = inst.hertzbeat_monitor_host || inst.host;
      const effectivePort = inst.hertzbeat_monitor_port ?? inst.port;
      try {
        await this.validateMonitorHost('instance', inst.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts, inst.db_type);
      } catch (err) {
        if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
        throw err;
      }
      const password = await instanceDatabaseService.getInstancePassword(id).catch(() => null);
      if (!inst.username?.trim() || !password?.trim()) {
        return { synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
      }
      const built = buildDatabaseMonitorParams({
        dbType: inst.db_type,
        host: effectiveHost,
        port: effectivePort,
        databaseName: inst.database_name,
        username: inst.username,
        password,
      });
      if (!built.supported) return { synced: false, syncStatus: 'none', warning: built.reason };
      const ownerKey = inst.hertzbeat_owner_key || randomUUID();
      return this.pushCreateOrDedup(
        pool, runtime.client, 'instance', id, inst.name, ownerKey,
        built.value.app, effectiveHost, effectivePort, inst.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL,
        built.value.params,
      );
    });
  }

  async syncInstanceUpdate(
    id: number,
    opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean },
  ): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const instBefore = await instanceDatabaseService.getInstanceById(id);
    if (!instBefore || instBefore.lifecycle_state !== 'available') return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    const status = instBefore.hertzbeat_sync_status ?? 'none';
    const monitorId = instBefore.hertzbeat_monitor_id ?? null;
    if (opts.overrides?.hasOverrideChange) {
      const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? instBefore.port) : (instBefore.hertzbeat_monitor_port ?? instBefore.port);
      if (opts.overrides.monitorHost) {
        try {
          await this.validateMonitorHost('instance', opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? [], instBefore.db_type);
        } catch (err) {
          if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId, warning: err.code };
          throw err;
        }
      }
      await this.persistOverrides(pool, 'instance', id, opts.overrides);
    }
    if (status === 'none' || (!monitorId && !instBefore.hertzbeat_owner_key)) {
      return { synced: false, syncStatus: 'none' };
    }
    const relevant = Boolean(opts.monitorRelevantChanged || opts.credentialsChanged || opts.overrides?.hasOverrideChange);
    if (!relevant) return { synced: false, syncStatus: status, monitorId };
    if (!runtime) return { synced: false, syncStatus: status, monitorId, warning: 'HERTZBEAT_DISABLED' };

    const locks = monitorId ? [`monitor:${monitorId}`, `resource:instance:${id}`] : [`resource:instance:${id}`];
    return this.mutex.runExclusive(locks, async () => {
      const inst = await instanceDatabaseService.getInstanceById(id);
      if (!inst || inst.lifecycle_state !== 'available') return { synced: false, syncStatus: 'none' };
      const effectiveHost = inst.hertzbeat_monitor_host || inst.host;
      const effectivePort = inst.hertzbeat_monitor_port ?? inst.port;
      const password = opts.credentialsChanged
        ? (await instanceDatabaseService.getInstancePassword(id).catch(() => null))
        : null;
      const built = buildDatabaseMonitorParams({
        dbType: inst.db_type,
        host: effectiveHost,
        port: effectivePort,
        databaseName: inst.database_name,
        username: inst.username || undefined,
        password: password || undefined,
      });
      if (!built.supported) {
        await this.setSyncColumns(pool, 'instance', id, { syncStatus: 'sync_failed', lastError: built.reason });
        return { synced: false, syncStatus: 'sync_failed', monitorId: inst.hertzbeat_monitor_id, warning: built.reason };
      }
      if (!inst.hertzbeat_monitor_id) {
        const fullPw = password ?? (await instanceDatabaseService.getInstancePassword(id).catch(() => null));
        if (!fullPw) {
          return { synced: false, syncStatus: inst.hertzbeat_sync_status ?? 'sync_failed', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
        }
        const fullBuilt = buildDatabaseMonitorParams({
          dbType: inst.db_type, host: effectiveHost, port: effectivePort, databaseName: inst.database_name,
          username: inst.username, password: fullPw,
        });
        if (!fullBuilt.supported) return { synced: false, syncStatus: 'sync_failed', warning: fullBuilt.reason };
        return this.pushCreateOrDedup(
          pool, runtime.client, 'instance', id, inst.name, inst.hertzbeat_owner_key || randomUUID(),
          fullBuilt.value.app, effectiveHost, effectivePort, inst.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL,
          fullBuilt.value.params,
        );
      }
      return this.pushUpdateExisting(
        pool, runtime.client, 'instance', id, inst.hertzbeat_monitor_id,
        effectiveHost, effectivePort, inst.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL,
        built.value.params, Boolean(opts.credentialsChanged && password),
      );
    });
  }

  async syncServerCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    if (overrides.hasOverrideChange) {
      if (overrides.monitorHost) {
        const srvCheck = await serverDatabaseService.getServerById(id);
        const portCheck = overrides.monitorPort ?? srvCheck?.port ?? 22;
        try {
          await this.validateMonitorHost('server', overrides.monitorHost, portCheck, runtime?.allowedMonitorHosts ?? []);
        } catch (err) {
          if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
          throw err;
        }
      }
      await this.persistOverrides(pool, 'server', id, overrides);
    }
    if (!runtime) return { synced: false, syncStatus: 'none' };

    return this.mutex.runExclusive([`resource:server:${id}`], async () => {
      const srv = await serverDatabaseService.getServerById(id);
      if (!srv) return { synced: false, syncStatus: 'none' };
      const effectiveHost = srv.hertzbeat_monitor_host || srv.host;
      const effectivePort = srv.hertzbeat_monitor_port ?? srv.port;
      try {
        await this.validateMonitorHost('server', srv.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts);
      } catch (err) {
        if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
        throw err;
      }
      const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
      if (!creds?.username || (srv.credential_type === 'password' && !creds.password)) {
        return { synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
      }
      const { password: srvPassword } = creds;
      const built = buildServerMonitorParams({
        osType: srv.os_type,
        existingApp: srv.hertzbeat_app,
        host: effectiveHost,
        port: effectivePort,
        credentialType: srv.credential_type,
        username: creds.username,
        password: srvPassword,
      });
      if (!built.supported) return { synced: false, syncStatus: 'none', warning: built.reason };
      const ownerKey = srv.hertzbeat_owner_key || randomUUID();
      return this.pushCreateOrDedup(
        pool, runtime.client, 'server', id, srv.label || srv.host, ownerKey,
        built.value.app, effectiveHost, effectivePort, srv.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL,
        built.value.params,
      );
    });
  }

  async syncServerUpdate(
    id: number,
    opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean },
  ): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const before = await serverDatabaseService.getServerById(id);
    if (!before) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    const status = before.hertzbeat_sync_status ?? 'none';
    const monitorId = before.hertzbeat_monitor_id ?? null;
    if (opts.overrides?.hasOverrideChange) {
      const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? before.port) : (before.hertzbeat_monitor_port ?? before.port);
      if (opts.overrides.monitorHost) {
        try {
          await this.validateMonitorHost('server', opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? []);
        } catch (err) {
          if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId, warning: err.code };
          throw err;
        }
      }
      await this.persistOverrides(pool, 'server', id, opts.overrides);
    }
    if (status === 'none' || (!monitorId && !before.hertzbeat_owner_key)) {
      return { synced: false, syncStatus: 'none' };
    }
    const relevant = Boolean(opts.monitorRelevantChanged || opts.credentialsChanged || opts.overrides?.hasOverrideChange);
    if (!relevant) return { synced: false, syncStatus: status, monitorId };
    if (!runtime) return { synced: false, syncStatus: status, monitorId, warning: 'HERTZBEAT_DISABLED' };

    const locks = monitorId ? [`monitor:${monitorId}`, `resource:server:${id}`] : [`resource:server:${id}`];
    return this.mutex.runExclusive(locks, async () => {
      const srv = await serverDatabaseService.getServerById(id);
      if (!srv) return { synced: false, syncStatus: 'none' };
      const effectiveHost = srv.hertzbeat_monitor_host || srv.host;
      const effectivePort = srv.hertzbeat_monitor_port ?? srv.port;
      const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
      const nextCred = opts.credentialsChanged ? creds?.password : undefined;
      const built = buildServerMonitorParams({
        osType: srv.os_type,
        existingApp: srv.hertzbeat_app,
        host: effectiveHost,
        port: effectivePort,
        credentialType: srv.credential_type,
        username: creds?.username,
        password: nextCred,
      });
      if (!built.supported) {
        await this.setSyncColumns(pool, 'server', id, { syncStatus: 'sync_failed', lastError: built.reason });
        return { synced: false, syncStatus: 'sync_failed', monitorId: srv.hertzbeat_monitor_id, warning: built.reason };
      }
      if (!srv.hertzbeat_monitor_id) {
        if (!creds?.password || !creds.username) {
          return { synced: false, syncStatus: srv.hertzbeat_sync_status ?? 'sync_failed', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
        }
        const full = buildServerMonitorParams({
          osType: srv.os_type, existingApp: srv.hertzbeat_app, host: effectiveHost, port: effectivePort,
          credentialType: srv.credential_type, username: creds.username, password: creds.password,
        });
        if (!full.supported) return { synced: false, syncStatus: 'sync_failed', warning: full.reason };
        return this.pushCreateOrDedup(
          pool, runtime.client, 'server', id, srv.label || srv.host, srv.hertzbeat_owner_key || randomUUID(),
          full.value.app, effectiveHost, effectivePort, srv.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL,
          full.value.params,
        );
      }
      return this.pushUpdateExisting(
        pool, runtime.client, 'server', id, srv.hertzbeat_monitor_id,
        effectiveHost, effectivePort, srv.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL,
        built.value.params, Boolean(opts.credentialsChanged && creds?.password),
      );
    });
  }

  async syncNetworkDeviceCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    if (overrides.hasOverrideChange) {
      if (overrides.monitorHost) {
        const [[devCheck]] = await pool.execute<RowDataPacket[]>('SELECT snmp_port FROM network_devices WHERE id = ? LIMIT 1', [id]);
        const portCheck = overrides.monitorPort ?? (devCheck ? Number(devCheck.snmp_port) : 161);
        try {
          await this.validateMonitorHost('network-device', overrides.monitorHost, portCheck, runtime?.allowedMonitorHosts ?? []);
        } catch (err) {
          if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
          throw err;
        }
      }
      await this.persistOverrides(pool, 'network-device', id, overrides);
    }
    if (!runtime) return { synced: false, syncStatus: 'none' };

    return this.mutex.runExclusive([`resource:network-device:${id}`], async () => {
      const [[row]] = await pool.execute<RowDataPacket[]>('SELECT * FROM network_devices WHERE id = ? LIMIT 1', [id]);
      if (!row) return { synced: false, syncStatus: 'none' };
      const effectiveHost = row.hertzbeat_monitor_host || row.host;
      const effectivePort = Number(row.hertzbeat_monitor_port ?? row.snmp_port);
      try {
        await this.validateMonitorHost('network-device', row.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts);
      } catch (err) {
        if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
        throw err;
      }
      const creds = await this.readSnmpCredentialsSafe(id);
      const built = buildNetworkMonitorParams({
        vendor: row.vendor,
        existingApp: row.hertzbeat_app,
        host: effectiveHost,
        snmpPort: effectivePort,
        credentials: creds,
      });
      if (!built.supported) return { synced: false, syncStatus: 'none', warning: built.reason };
      const ownerKey = row.hertzbeat_owner_key || randomUUID();
      return this.pushCreateOrDedup(
        pool, runtime.client, 'network-device', id, row.name || row.host, ownerKey,
        built.value.app, effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL),
        built.value.params,
      );
    });
  }

  async syncNetworkDeviceUpdate(
    id: number,
    opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean },
  ): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const [[before]] = await pool.execute<RowDataPacket[]>('SELECT * FROM network_devices WHERE id = ? LIMIT 1', [id]);
    if (!before) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    const status = (before.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
    const monitorId = before.hertzbeat_monitor_id != null ? Number(before.hertzbeat_monitor_id) : null;
    if (opts.overrides?.hasOverrideChange) {
      const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? Number(before.snmp_port)) : Number(before.hertzbeat_monitor_port ?? before.snmp_port);
      if (opts.overrides.monitorHost) {
        try {
          await this.validateMonitorHost('network-device', opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? []);
        } catch (err) {
          if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId, warning: err.code };
          throw err;
        }
      }
      await this.persistOverrides(pool, 'network-device', id, opts.overrides);
    }
    if (status === 'none' || (!monitorId && !before.hertzbeat_owner_key)) {
      return { synced: false, syncStatus: 'none' };
    }
    const relevant = Boolean(opts.monitorRelevantChanged || opts.credentialsChanged || opts.overrides?.hasOverrideChange);
    if (!relevant) return { synced: false, syncStatus: status, monitorId };
    if (!runtime) return { synced: false, syncStatus: status, monitorId, warning: 'HERTZBEAT_DISABLED' };

    const locks = monitorId ? [`monitor:${monitorId}`, `resource:network-device:${id}`] : [`resource:network-device:${id}`];
    return this.mutex.runExclusive(locks, async () => {
      const [[row]] = await pool.execute<RowDataPacket[]>('SELECT * FROM network_devices WHERE id = ? LIMIT 1', [id]);
      if (!row) return { synced: false, syncStatus: 'none' };
      const effectiveHost = row.hertzbeat_monitor_host || row.host;
      const effectivePort = Number(row.hertzbeat_monitor_port ?? row.snmp_port);
      const creds = await this.readSnmpCredentialsSafe(id);
      if (opts.credentialsChanged || !row.hertzbeat_monitor_id || creds) {
        const built = buildNetworkMonitorParams({
          vendor: row.vendor,
          existingApp: row.hertzbeat_app,
          host: effectiveHost,
          snmpPort: effectivePort,
          credentials: creds,
        });
        if (!built.supported) {
          // If adopted without Slide SNMP creds and only interval/monitorHost changed, update non-secret params only.
          if (!opts.credentialsChanged && !creds && row.hertzbeat_monitor_id) {
            return this.pushUpdateExisting(
              pool, runtime.client, 'network-device', id, Number(row.hertzbeat_monitor_id),
              effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL),
              [
                { field: 'host', type: 1, paramValue: unbracketHost(effectiveHost) },
                { field: 'port', type: 0, paramValue: String(effectivePort) },
              ],
              false,
            );
          }
          await this.setSyncColumns(pool, 'network-device', id, { syncStatus: 'sync_failed', lastError: built.reason });
          return { synced: false, syncStatus: 'sync_failed', monitorId: row.hertzbeat_monitor_id ? Number(row.hertzbeat_monitor_id) : null, warning: built.reason };
        }
        if (!row.hertzbeat_monitor_id) {
          return this.pushCreateOrDedup(
            pool, runtime.client, 'network-device', id, row.name || row.host, row.hertzbeat_owner_key || randomUUID(),
            built.value.app, effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL),
            built.value.params,
          );
        }
        return this.pushUpdateExisting(
          pool, runtime.client, 'network-device', id, Number(row.hertzbeat_monitor_id),
          effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL),
          built.value.params, Boolean(opts.credentialsChanged),
        );
      }
      return this.pushUpdateExisting(
        pool, runtime.client, 'network-device', id, Number(row.hertzbeat_monitor_id),
        effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL),
        [
          { field: 'host', type: 1, paramValue: unbracketHost(effectiveHost) },
          { field: 'port', type: 0, paramValue: String(effectivePort) },
        ],
        false,
      );
    });
  }

  private async removeRemoteMonitorIfNeeded(
    monitorId: number | null,
    options: DeleteOptions,
  ): Promise<
    | { ok: true; statusCode?: undefined; error?: undefined; forceLocalAllowed?: undefined }
    | { ok: false; statusCode: number; error: string; forceLocalAllowed?: boolean }
  > {
    const deleteRemote = options.deleteRemote !== false;
    const forceLocal = options.forceLocal === true;
    if (monitorId === null || !deleteRemote) return { ok: true };

    const boundRuleMonitors = parseAlertRuleMonitorIds(this.envProvider());
    if (boundRuleMonitors.has(monitorId)) {
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' };
    }

    const runtime = await this.resolveDbRuntime();
    if (!runtime) return { ok: true };

    // Verify monitor app is within the 9-app whitelist before deleting (never delete `website`!).
    const detail = await runtime.client.getMonitor(monitorId);
    if (detail.kind === 'not_found') return { ok: true };
    if (detail.kind !== 'found') {
      if (forceLocal) return { ok: true };
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true };
    }
    if (!isAllowedHertzBeatApp(detail.data.monitor.app)) {
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_APP_NOT_DELETABLE' };
    }
    const deleted = await runtime.client.deleteMonitors([monitorId]);
    if (deleted.kind !== 'found' && deleted.kind !== 'not_found') {
      if (forceLocal) return { ok: true };
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true };
    }
    return { ok: true };
  }

  async deleteInstance(
    id: number,
    options: DeleteOptions = {},
    deleteLocal: (instanceId: number) => ReturnType<typeof instanceDatabaseService.deleteInstance> = (instanceId) => instanceDatabaseService.deleteInstance(instanceId),
  ): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    for (let attempt = 0; attempt < 2; attempt++) {
      const [[peek]] = await pool.execute<RowDataPacket[]>(
        'SELECT id, lifecycle_state, hertzbeat_monitor_id FROM database_instances WHERE id = ? LIMIT 1',
        [id],
      );
      const peekMonitorId = peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:instance:${id}`] : [`resource:instance:${id}`];
      const outcome = await this.mutex.runExclusive<DeleteOutcome | 'retry'>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>(
          'SELECT id, lifecycle_state, hertzbeat_monitor_id FROM database_instances WHERE id = ? LIMIT 1',
          [id],
        );
        const monitorId = row?.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        if (monitorId !== null) {
          if (options.deleteRemote === false) {
            // Clear binding BEFORE instanceRemovalService.begin() so crash recovery never deletes remote.
            await this.setSyncColumns(pool, 'instance', id, {
              monitorId: null, app: null, syncStatus: 'none', ownerKey: null, boundAtMs: null, lastError: null,
            });
          } else {
            // Run remote delete OUTSIDE instanceRemovalService's 5000ms cleanupDeadline.
            const remote = await this.removeRemoteMonitorIfNeeded(monitorId, options);
            if (!remote.ok) {
              return {
                success: false,
                statusCode: remote.statusCode,
                error: remote.error,
                state: 'deleting',
                reasons: [remote.error],
                forceLocalAllowed: remote.forceLocalAllowed,
              };
            }
          }
        }
        const res = await deleteLocal(id);
        return {
          success: res.success,
          statusCode: res.statusCode,
          error: res.error,
          state: res.state,
          reasons: res.reasons,
        };
      });
      if (outcome !== 'retry') return outcome;
    }
    return { success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED', state: 'deleting', reasons: ['RESOURCE_STATE_CHANGED'] };
  }

  async deleteServer(
    id: number,
    options: DeleteOptions = {},
    deleteLocal: (serverId: number) => ReturnType<typeof serverDatabaseService.deleteServer> = (serverId) => serverDatabaseService.deleteServer(serverId),
  ): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    for (let attempt = 0; attempt < 2; attempt++) {
      const [[peek]] = await pool.execute<RowDataPacket[]>(
        'SELECT id, hertzbeat_monitor_id FROM servers WHERE id = ? LIMIT 1',
        [id],
      );
      const peekMonitorId = peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:server:${id}`] : [`resource:server:${id}`];
      const outcome = await this.mutex.runExclusive<DeleteOutcome | 'retry'>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>(
          'SELECT id, hertzbeat_monitor_id FROM servers WHERE id = ? LIMIT 1',
          [id],
        );
        if (!row) return { success: false, statusCode: 400, error: '服务器不存在' };
        const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        // Read-only 409 precheck BEFORE calling HertzBeat HTTP (no DB transaction held across HTTP).
        const [rels] = await pool.execute<RowDataPacket[]>(
          `SELECT id FROM resource_relations
            WHERE source_type = 'instance' AND target_type = 'server' AND target_id = ?
              AND relation_type = 'runs_on' AND (valid_until IS NULL OR valid_until > NOW(6)) LIMIT 1`,
          [id],
        );
        if (rels.length > 0) return { success: false, statusCode: 409, error: 'SERVER_HAS_INSTANCE_RELATIONS' };
        const [reports] = await pool.execute<RowDataPacket[]>(
          'SELECT id FROM reports WHERE server_id = ? LIMIT 1',
          [id],
        );
        if (reports.length > 0) return { success: false, statusCode: 409, error: SERVER_HAS_HISTORICAL_REPORTS };

        const remote = await this.removeRemoteMonitorIfNeeded(monitorId, options);
        if (!remote.ok) {
          return { success: false, statusCode: remote.statusCode, error: remote.error, forceLocalAllowed: remote.forceLocalAllowed };
        }
        const res = await deleteLocal(id);
        if (!res.success) {
          const statusCode = res.error === 'SERVER_HAS_INSTANCE_RELATIONS' || res.error === SERVER_HAS_HISTORICAL_REPORTS ? 409 : 400;
          return { success: false, statusCode, error: res.error };
        }
        return { success: true };
      });
      if (outcome !== 'retry') return outcome;
    }
    return { success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED' };
  }

  async deleteNetworkDevice(
    id: number,
    options: DeleteOptions = {},
    deleteLocal: (deviceId: number) => ReturnType<typeof networkDeviceDatabaseService.deleteDevice> = (deviceId) => networkDeviceDatabaseService.deleteDevice(deviceId),
  ): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    for (let attempt = 0; attempt < 2; attempt++) {
      const [[peek]] = await pool.execute<RowDataPacket[]>(
        'SELECT id, hertzbeat_monitor_id FROM network_devices WHERE id = ? LIMIT 1',
        [id],
      );
      const peekMonitorId = peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:network-device:${id}`] : [`resource:network-device:${id}`];
      const outcome = await this.mutex.runExclusive<DeleteOutcome | 'retry'>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>(
          'SELECT id, hertzbeat_monitor_id FROM network_devices WHERE id = ? LIMIT 1',
          [id],
        );
        if (!row) return { success: false, statusCode: 404, error: '网络设备不存在' };
        const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        const [rels] = await pool.execute<RowDataPacket[]>(
          `SELECT id FROM resource_relations
            WHERE ((source_type = 'network_device' AND source_id = ?) OR (target_type = 'network_device' AND target_id = ?))
              AND (valid_until IS NULL OR valid_until > NOW(6)) LIMIT 1`,
          [id, id],
        );
        if (rels.length > 0) return { success: false, statusCode: 409, error: 'NETWORK_DEVICE_HAS_RELATIONS' };

        const remote = await this.removeRemoteMonitorIfNeeded(monitorId, options);
        if (!remote.ok) {
          return { success: false, statusCode: remote.statusCode, error: remote.error, forceLocalAllowed: remote.forceLocalAllowed };
        }
        const res = await deleteLocal(id);
        if (!res.success) {
          const statusCode = res.error === '网络设备不存在' ? 404 : res.error === 'NETWORK_DEVICE_HAS_RELATIONS' ? 409 : 400;
          return { success: false, statusCode, error: res.error };
        }
        return { success: true };
      });
      if (outcome !== 'retry') return outcome;
    }
    return { success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED' };
  }

  private assertHumanUnboundedActor(actor: ActorContext): void {
    if (actor.principalKind === 'service' || actor.resourceBoundary) {
      throw new InventoryActionError(403, 'FORBIDDEN');
    }
  }

  private assertResourceWritePermission(actor: ActorContext, kind: HertzBeatResourceKind, resourceId?: number): void {
    const perms = new Set(actor.permissions);
    const isAdmin = perms.has('admin:*') || perms.has('*');
    if (kind === 'instance') {
      if (resourceId !== undefined) {
        if ((!isAdmin && !hasPermission(perms, 'instance:update')) || !hasInstanceAccess(actor, resourceId, 'read-write')) {
          throw new InventoryActionError(403, 'FORBIDDEN');
        }
      } else if (!isAdmin && !(hasPermission(perms, 'instance:create') && hasPermission(perms, 'instance:manage'))) {
        throw new InventoryActionError(403, 'FORBIDDEN');
      }
      return;
    }
    if (kind === 'server') {
      if (!isAdmin && !hasPermission(perms, 'servers:manage')) throw new InventoryActionError(403, 'FORBIDDEN');
      return;
    }
    if (!isAdmin && !hasPermission(perms, 'network_devices:manage')) throw new InventoryActionError(403, 'FORBIDDEN');
  }

  private async isMonitorBoundAnywhere(executor: Pick<Pool, 'execute'>, monitorId: number): Promise<boolean> {
    const [rows] = await executor.execute<RowDataPacket[]>(
      `SELECT 1 AS hit FROM database_instances WHERE hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted'
       UNION ALL
       SELECT 1 AS hit FROM servers WHERE hertzbeat_monitor_id = ?
       UNION ALL
       SELECT 1 AS hit FROM network_devices WHERE hertzbeat_monitor_id = ?
       LIMIT 1`,
      [monitorId, monitorId, monitorId],
    );
    return rows.length > 0;
  }

  async listUnclaimed(actor: ActorContext, options: { includePaused?: boolean } = {}): Promise<UnclaimedMonitorItem[]> {
    this.assertHumanUnboundedActor(actor);
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();

    const perms = new Set(actor.permissions);
    const isAdmin = perms.has('admin:*') || perms.has('*');
    const allowDb = isAdmin || (hasPermission(perms, 'instance:create') && hasPermission(perms, 'instance:manage'));
    const allowSrv = isAdmin || hasPermission(perms, 'servers:manage');
    const allowNet = isAdmin || hasPermission(perms, 'network_devices:manage');

    const apps = ALLOWED_HERTZBEAT_APPS.filter((app) =>
      (isDatabaseApp(app) && allowDb) || (isServerApp(app) && allowSrv) || (isNetworkApp(app) && allowNet),
    );
    if (!apps.length) throw new InventoryActionError(403, 'FORBIDDEN');

    const [boundRows] = await pool.execute<RowDataPacket[]>(
      `SELECT hertzbeat_monitor_id AS mid FROM database_instances WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
       UNION
       SELECT hertzbeat_monitor_id AS mid FROM servers WHERE hertzbeat_monitor_id IS NOT NULL
       UNION
       SELECT hertzbeat_monitor_id AS mid FROM network_devices WHERE hertzbeat_monitor_id IS NOT NULL`,
    );
    const boundIds = new Set(boundRows.map((r) => Number(r.mid)));

    const [dbRows, srvRows, netRows] = await Promise.all([
      allowDb ? pool.execute<RowDataPacket[]>(
        "SELECT id, name, host, port FROM database_instances WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL",
      ).then(([r]) => r) : Promise.resolve([]),
      allowSrv ? pool.execute<RowDataPacket[]>(
        'SELECT id, COALESCE(label, host) AS name, host, port FROM servers WHERE hertzbeat_monitor_id IS NULL',
      ).then(([r]) => r) : Promise.resolve([]),
      allowNet ? pool.execute<RowDataPacket[]>(
        'SELECT id, name, host, snmp_port AS port FROM network_devices WHERE hertzbeat_monitor_id IS NULL',
      ).then(([r]) => r) : Promise.resolve([]),
    ]);

    const items: UnclaimedMonitorItem[] = [];
    for (const app of apps) {
      const listed = await runtime.client.listMonitorsByApp(app);
      if (listed.kind !== 'found') {
        throw new InventoryActionError(502, resultErrorCode(listed));
      }
      const kind = appResourceKind(app);
      for (const m of listed.data) {
        if (!isPositiveInt(m.id) || boundIds.has(m.id)) continue;
        const status = typeof m.status === 'number' ? m.status : 0;
        if (!options.includePaused && status === 0) continue;
        const instance = typeof m.instance === 'string' ? m.instance : '';
        const poolRows = kind === 'instance' ? dbRows : kind === 'server' ? srvRows : netRows;
        const candidates = poolRows
          .filter((r) => {
            if (kind === 'instance' && !hasInstanceAccess(actor, Number(r.id), 'read-write')) return false;
            return formatMonitorInstance(String(r.host), Number(r.port)) === instance;
          })
          .map((r) => ({ id: Number(r.id), name: String(r.name), host: String(r.host), port: Number(r.port) }));
        items.push({
          monitorId: m.id,
          app,
          resourceKind: kind,
          name: typeof m.name === 'string' ? m.name : `${app}-${m.id}`,
          instance,
          status,
          intervals: typeof m.intervals === 'number' ? m.intervals : DEFAULT_COLLECTION_INTERVAL,
          candidates,
        });
      }
    }
    return items.sort((a, b) => a.monitorId - b.monitorId);
  }

  async adoptMonitor(
    actor: ActorContext,
    input: AdoptMonitorInput,
    clientIp = '127.0.0.1',
  ): Promise<{ resourceKind: HertzBeatResourceKind; resourceId: number; monitorId: number; app: HertzBeatMetricApp }> {
    this.assertHumanUnboundedActor(actor);
    if (!isPositiveInt(input.monitorId)) throw new InventoryActionError(400, 'MONITOR_ID_INVALID');
    if (input.mode !== 'create' && input.mode !== 'link') throw new InventoryActionError(400, 'ADOPT_MODE_INVALID');
    if (!['instance', 'server', 'network-device'].includes(input.resourceKind)) {
      throw new InventoryActionError(400, 'RESOURCE_KIND_INVALID');
    }
    for (const key of ['name', 'host', 'description', 'label', 'site'] as const) {
      const value = input[key];
      if (value !== undefined && typeof value !== 'string') {
        throw new InventoryActionError(400, 'HERTZBEAT_ADOPT_INVALID');
      }
    }
    if (input.environment !== undefined && !['development', 'testing', 'staging', 'production'].includes(input.environment)) {
      throw new InventoryActionError(400, 'HERTZBEAT_ADOPT_INVALID');
    }
    if (input.mode === 'link') {
      if (!isPositiveInt(input.resourceId)) throw new InventoryActionError(400, 'RESOURCE_ID_INVALID');
      this.assertResourceWritePermission(actor, input.resourceKind, input.resourceId);
    } else {
      this.assertResourceWritePermission(actor, input.resourceKind);
    }

    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();

    const locks = input.mode === 'link'
      ? [`monitor:${input.monitorId}`, `resource:${input.resourceKind}:${input.resourceId}`]
      : [`monitor:${input.monitorId}`];

    return this.mutex.runExclusive(locks, async () => {
      if (await this.isMonitorBoundAnywhere(pool, input.monitorId)) {
        throw new InventoryActionError(409, 'MONITOR_ALREADY_BOUND');
      }
      const detailRes = await runtime.client.getMonitor(input.monitorId);
      if (detailRes.kind === 'not_found') throw new InventoryActionError(404, 'MONITOR_NOT_FOUND');
      if (detailRes.kind !== 'found') throw new InventoryActionError(502, resultErrorCode(detailRes));
      const info: AdoptableMonitorInfo | null = extractAdoptableMonitorInfo(detailRes.data);
      if (!info) throw new InventoryActionError(400, 'MONITOR_UNSUPPORTED_OR_INCOMPLETE');
      if (info.resourceKind !== input.resourceKind) {
        throw new InventoryActionError(400, 'RESOURCE_KIND_MISMATCH');
      }
      if (info.app === 'oracle' && !info.database) {
        throw new InventoryActionError(400, 'ORACLE_DATABASE_REQUIRED');
      }
      const monitorInstance = formatMonitorInstance(info.host, info.port);
      if (monitorInstance.length > MAX_MONITOR_INSTANCE_LENGTH) {
        throw new InventoryActionError(400, 'MONITOR_INSTANCE_TOO_LONG');
      }

      // Validate Slide-side target before opening DB transaction (no DNS/IO inside SQL txn).
      let slideHost = info.host;
      let slidePort = info.port;
      let vendor: 'huawei' | 'cisco' | undefined;
      if (input.mode === 'create') {
        if (input.host !== undefined && input.host.trim()) slideHost = unbracketHost(input.host.trim());
        if (input.port !== undefined) {
          if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
            throw new InventoryActionError(400, 'RESOURCE_PORT_INVALID');
          }
          slidePort = input.port;
        }
        if (info.resourceKind === 'instance') {
          const dbType = databaseTypeForApp(info.app as 'mysql' | 'postgresql' | 'oracle' | 'dm');
          try { await authorizeDatabaseTarget({ host: slideHost, port: slidePort, dbType }); }
          catch { throw new InventoryActionError(400, 'DB_TARGET_DENIED'); }
        } else if (info.resourceKind === 'server') {
          try { await authorizeServerTarget({ host: slideHost, port: slidePort }); }
          catch { throw new InventoryActionError(400, 'SERVER_TARGET_DENIED'); }
        } else {
          if (input.vendor !== 'huawei' && input.vendor !== 'cisco') {
            throw new InventoryActionError(400, 'NETWORK_DEVICE_VENDOR_REQUIRED');
          }
          if (info.app === 'huawei_switch' && input.vendor !== 'huawei') {
            throw new InventoryActionError(400, 'NETWORK_DEVICE_VENDOR_MISMATCH');
          }
          vendor = input.vendor;
          try { slideHost = validateNetworkHost(slideHost); }
          catch { throw new InventoryActionError(400, 'NETWORK_DEVICE_HOST_INVALID'); }
        }
      }

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        if (await this.isMonitorBoundAnywhere(conn, info.monitorId)) {
          await conn.rollback();
          throw new InventoryActionError(409, 'MONITOR_ALREADY_BOUND');
        }

        let resourceId: number;
        let finalSlideHost = slideHost;
        let finalSlidePort = slidePort;

        if (input.mode === 'create') {
          const monitorHost = info.host !== slideHost ? info.host : null;
          const monitorPort = info.port !== slidePort ? info.port : null;
          const name = (input.name?.trim() || info.name).slice(0, 100);
          if (info.resourceKind === 'instance') {
            const dbType = databaseTypeForApp(info.app as 'mysql' | 'postgresql' | 'oracle' | 'dm');
            const envName = input.environment ?? 'production';
            const created = await instanceDatabaseService.createInstance({
              name,
              environment: envName,
              db_type: dbType,
              host: slideHost,
              port: slidePort,
              username: '',
              password: '',
              database_name: info.database ?? '',
              description: input.description,
              created_by: actor.userId,
            }, conn);
            if (!created.success || !created.instanceId) {
              await conn.rollback();
              throw new InventoryActionError(409, created.error || 'RESOURCE_CREATE_CONFLICT');
            }
            resourceId = created.instanceId;
            await conn.execute(
              `UPDATE database_instances
                  SET hertzbeat_monitor_id = ?, hertzbeat_app = ?, hertzbeat_sync_status = 'synced',
                      hertzbeat_owner_key = NULL, hertzbeat_monitor_host = ?, hertzbeat_monitor_port = ?,
                      hertzbeat_collection_interval = ?, hertzbeat_bound_at_ms = 1, hertzbeat_last_error = NULL
                WHERE id = ?`,
              [info.monitorId, info.app, monitorHost, monitorPort, info.intervals, resourceId],
            );
            if (!hasUnrestrictedInstanceAccess(actor)) {
              await conn.execute(
                "INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')",
                [actor.userId, resourceId],
              );
            }
          } else if (info.resourceKind === 'server') {
            // Dedicated insert bypasses normalizeServerOs so ubuntu monitors can be adopted directly.
            const osType = info.app === 'ubuntu' ? 'ubuntu' : info.app === 'centos' ? 'centos' : 'rhel';
            const [res] = await conn.execute(
              `INSERT INTO servers
                 (host, port, label, os_type, credential_type, credential_encrypted, collection_enabled, environment,
                  hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                  hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval, hertzbeat_bound_at_ms)
               VALUES (?, ?, ?, ?, 'password', '', 1, ?, ?, ?, 'synced', NULL, ?, ?, ?, 1)`,
              [slideHost, slidePort, (input.label?.trim() || name).slice(0, 128), osType, input.environment ?? null,
                info.monitorId, info.app, monitorHost, monitorPort, info.intervals],
            ) as [{ insertId: number }, unknown];
            resourceId = Number(res.insertId);
          } else {
            const [res] = await conn.execute(
              `INSERT INTO network_devices
                 (name, label, host, site, vendor, snmp_port, ssh_port, collection_enabled,
                  hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                  hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval, hertzbeat_bound_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, 22, 1, ?, ?, 'synced', NULL, ?, ?, ?, 1)`,
              [name, input.label?.trim() ?? null, slideHost, input.site?.trim() ?? null, vendor!, slidePort,
                info.monitorId, info.app, monitorHost, monitorPort, info.intervals],
            ) as [{ insertId: number }, unknown];
            resourceId = Number(res.insertId);
          }
        } else {
          resourceId = input.resourceId!;
          const table = tableForKind(info.resourceKind);
          const extra = info.resourceKind === 'instance' ? " AND lifecycle_state = 'available'" : '';
          const [[target]] = await conn.execute<RowDataPacket[]>(
            `SELECT * FROM ${table} WHERE id = ?${extra} FOR UPDATE`,
            [resourceId],
          );
          if (!target) {
            await conn.rollback();
            throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
          }
          if (target.hertzbeat_monitor_id != null || (target.hertzbeat_sync_status && target.hertzbeat_sync_status !== 'none')) {
            await conn.rollback();
            throw new InventoryActionError(409, 'RESOURCE_ALREADY_BOUND');
          }
          if (info.resourceKind === 'instance') {
            const expectedDb = databaseTypeForApp(info.app as 'mysql' | 'postgresql' | 'oracle' | 'dm');
            if (target.db_type !== expectedDb) {
              await conn.rollback();
              throw new InventoryActionError(400, 'DATABASE_TYPE_MISMATCH');
            }
          } else if (info.resourceKind === 'network-device') {
            if (info.app === 'huawei_switch' && target.vendor !== 'huawei') {
              await conn.rollback();
              throw new InventoryActionError(400, 'NETWORK_DEVICE_VENDOR_MISMATCH');
            }
          }
          finalSlideHost = String(target.host);
          finalSlidePort = Number(info.resourceKind === 'network-device' ? target.snmp_port : target.port);
          const monitorHost = info.host !== finalSlideHost ? info.host : null;
          const monitorPort = info.port !== finalSlidePort ? info.port : null;
          await conn.execute(
            `UPDATE ${table}
                SET hertzbeat_monitor_id = ?, hertzbeat_app = ?, hertzbeat_sync_status = 'synced',
                    hertzbeat_owner_key = NULL, hertzbeat_monitor_host = ?, hertzbeat_monitor_port = ?,
                    hertzbeat_collection_interval = ?, hertzbeat_bound_at_ms = 1, hertzbeat_last_error = NULL
              WHERE id = ?`,
            [info.monitorId, info.app, monitorHost, monitorPort, info.intervals, resourceId],
          );
        }

        const newBinding: HertzBeatBinding = {
          sourceId: runtime.sourceId,
          resourceKind: info.resourceKind,
          resourceId,
          resourceHost: finalSlideHost,
          resourcePort: finalSlidePort,
          app: info.app,
          monitorId: info.monitorId,
          monitorRevision: '1970-01-01T00:00:00Z',
          verifiedFromMs: 1,
          historyFromMs: 1,
          monitorHost: info.host,
          monitorPort: info.port,
          monitorInstance,
          ...(info.database && ['mysql', 'postgresql', 'oracle'].includes(info.app) ? { database: info.database } : {}),
          managed: true,
        };
        await migrateLegacyAlertBindingKeys(conn, runtime.sourceId, newBinding, this.envProvider());
        await conn.commit();

        await auditLogManager.logConfigChange({
          userId: String(actor.userId),
          username: actor.username,
          configKey: `hertzbeat.adopt.${info.resourceKind}`,
          oldValue: null,
          newValue: { mode: input.mode, resourceId, monitorId: info.monitorId, app: info.app },
          clientIp,
        }).catch(() => undefined);

        return { resourceKind: info.resourceKind, resourceId, monitorId: info.monitorId, app: info.app };
      } catch (error: any) {
        await conn.rollback().catch(() => undefined);
        if (error instanceof InventoryActionError) throw error;
        if (error?.code === 'ER_DUP_ENTRY') throw new InventoryActionError(409, 'RESOURCE_OR_MONITOR_CONFLICT');
        throw new InventoryActionError(500, 'ADOPT_FAILED');
      } finally {
        conn.release();
      }
    });
  }

  async syncResource(actor: ActorContext, kind: HertzBeatResourceKind, id: number): Promise<SyncOutcome & { taskStatus?: 'up' | 'down' | 'paused' | 'unknown' }> {
    this.assertHumanUnboundedActor(actor);
    this.assertResourceWritePermission(actor, kind, id);
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();
    const table = tableForKind(kind);
    const extra = kind === 'instance' ? " AND lifecycle_state = 'available'" : '';
    const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ?${extra} LIMIT 1`, [id]);
    if (!row) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');

    const status = (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
    const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;

    if (monitorId === null) {
      if (status === 'none') {
        const empty: MonitorOverrideInput = { hasOverrideChange: false, hostOrPortChanged: false };
        return kind === 'instance' ? this.syncInstanceCreate(id, empty)
          : kind === 'server' ? this.syncServerCreate(id, empty)
          : this.syncNetworkDeviceCreate(id, empty);
      }
      return kind === 'instance' ? this.syncInstanceUpdate(id, { monitorRelevantChanged: true })
        : kind === 'server' ? this.syncServerUpdate(id, { monitorRelevantChanged: true })
        : this.syncNetworkDeviceUpdate(id, { monitorRelevantChanged: true });
    }

    const detail = await runtime.client.getMonitor(monitorId);
    if (detail.kind === 'not_found') {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'remote_missing', lastError: 'MONITOR_NOT_FOUND' });
      return { synced: false, syncStatus: 'remote_missing', monitorId, warning: 'MONITOR_NOT_FOUND' };
    }
    if (detail.kind !== 'found') {
      return { synced: false, syncStatus: status, monitorId, warning: resultErrorCode(detail), taskStatus: 'unknown' };
    }
    const rawTask = detail.data.monitor.status;
    const taskStatus = rawTask === 1 ? 'up' : rawTask === 2 ? 'down' : rawTask === 0 ? 'paused' : 'unknown';
    if (status === 'sync_failed') {
      const updated = kind === 'instance' ? await this.syncInstanceUpdate(id, { monitorRelevantChanged: true })
        : kind === 'server' ? await this.syncServerUpdate(id, { monitorRelevantChanged: true })
        : await this.syncNetworkDeviceUpdate(id, { monitorRelevantChanged: true });
      return { ...updated, taskStatus };
    }
    if (status !== 'synced') {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'synced', lastError: null });
    }
    return { synced: true, syncStatus: 'synced', monitorId, taskStatus };
  }

  async rebuildResource(actor: ActorContext, kind: HertzBeatResourceKind, id: number): Promise<SyncOutcome> {
    this.assertHumanUnboundedActor(actor);
    this.assertResourceWritePermission(actor, kind, id);
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();
    const table = tableForKind(kind);
    const extra = kind === 'instance' ? " AND lifecycle_state = 'available'" : '';

    return this.mutex.runExclusive([`resource:${kind}:${id}`], async () => {
      const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ?${extra} LIMIT 1`, [id]);
      if (!row) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
      if (row.hertzbeat_sync_status !== 'remote_missing') {
        throw new InventoryActionError(409, 'REBUILD_REQUIRES_REMOTE_MISSING');
      }

      let built: ReturnType<typeof buildDatabaseMonitorParams>;
      let label: string;
      let effectiveHost: string;
      let effectivePort: number;
      if (kind === 'instance') {
        const pw = await instanceDatabaseService.getInstancePassword(id).catch(() => null);
        if (!row.username || !pw?.trim()) throw new InventoryActionError(400, 'CREDENTIAL_REQUIRED_FOR_REBUILD');
        effectiveHost = row.hertzbeat_monitor_host || row.host;
        effectivePort = Number(row.hertzbeat_monitor_port ?? row.port);
        label = String(row.name);
        built = buildDatabaseMonitorParams({
          dbType: row.db_type, host: effectiveHost, port: effectivePort,
          databaseName: row.database_name, username: row.username, password: pw,
        });
      } else if (kind === 'server') {
        const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
        if (!creds?.username || row.credential_type !== 'password' || !creds.password) {
          throw new InventoryActionError(400, 'CREDENTIAL_REQUIRED_FOR_REBUILD');
        }
        effectiveHost = row.hertzbeat_monitor_host || row.host;
        effectivePort = Number(row.hertzbeat_monitor_port ?? row.port);
        label = String(row.label || row.host);
        built = buildServerMonitorParams({
          osType: row.os_type, existingApp: row.hertzbeat_app, host: effectiveHost, port: effectivePort,
          credentialType: row.credential_type, username: creds.username, password: creds.password,
        });
      } else {
        const creds = await this.readSnmpCredentialsSafe(id);
        effectiveHost = row.hertzbeat_monitor_host || row.host;
        effectivePort = Number(row.hertzbeat_monitor_port ?? row.snmp_port);
        label = String(row.name || row.host);
        built = buildNetworkMonitorParams({
          vendor: row.vendor, existingApp: row.hertzbeat_app, host: effectiveHost, snmpPort: effectivePort,
          credentials: creds,
        });
        if (!built.supported) throw new InventoryActionError(400, 'CREDENTIAL_REQUIRED_FOR_REBUILD');
      }
      if (!built.supported) throw new InventoryActionError(400, built.reason);

      await this.validateMonitorHost(kind, row.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts, row.db_type);
      const freshOwner = randomUUID();
      await this.setSyncColumns(pool, kind, id, { monitorId: null, ownerKey: freshOwner, syncStatus: 'creating', lastError: null });
      return this.pushCreateOrDedup(
        pool, runtime.client, kind, id, label, freshOwner, built.value.app,
        effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL),
        built.value.params,
      );
    });
  }
}

export const managedInventoryService = new ManagedInventoryService();
