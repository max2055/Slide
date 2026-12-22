import { randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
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
import { hasActiveServerRelations } from '../../resources/resource-service.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { authorizeNetworkDeviceTarget } from '../../security/network-device-target-policy.js';
import { authorizeServerTarget } from '../../security/server-target-policy.js';
import {
  revokeServerSshSessions,
  SERVER_HAS_HISTORICAL_REPORTS,
  serverDatabaseService,
} from '../../server-database-service.js';
import type { HertzBeatConfigExecutor } from './config-service.js';
import {
  alertRuleBindingsService,
  type AlertRuleBindingsService,
} from './alert-rule-bindings-service.js';
import {
  ALLOWED_HERTZBEAT_APPS,
  appResourceKind,
  buildDatabaseMonitorParams,
  buildNetworkMonitorParams,
  buildServerMonitorParams,
  databaseTypeForApp,
  DEFAULT_COLLECTION_INTERVAL,
  DEFAULT_ONLY_MONITOR_PARAM_FIELDS,
  extractAdoptableMonitorInfo,
  formatMonitorInstance,
  isAllowedHertzBeatApp,
  isDatabaseApp,
  MAX_MONITOR_INSTANCE_LENGTH,
  mergeMonitorParams,
  parseCollectionInterval,
  sanitizeMonitorName,
  SNMP_CREDENTIAL_PARAM_FIELDS,
  type AdoptableMonitorInfo,
} from './app-profiles.js';
import {
  unbracketHost,
  type HertzBeatMetricApp,
  type HertzBeatResourceKind,
} from './bindings.js';
import type { HertzBeatClient, HertzBeatMonitorParam, HertzBeatResult } from './client.js';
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
  state?: 'available' | 'deleting' | 'deleted';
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
  hasSlideOwner?: boolean;
  candidates: Array<{ id: number; name: string; host: string; port: number }>;
}

export interface UnclaimedKindCount {
  total: number;
  paused: number;
}

export type UnclaimedCounts = Partial<Record<HertzBeatResourceKind, UnclaimedKindCount>>;

export interface DeleteUnclaimedOutcome {
  deleted: true;
  monitorId: number;
  app: HertzBeatMetricApp;
  resourceKind: HertzBeatResourceKind;
}

const UNCLAIMED_COUNTS_CACHE_TTL_MS = 20_000;
const ALL_RESOURCE_KINDS: readonly HertzBeatResourceKind[] = ['instance', 'server', 'network-device'] as const;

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

function isRoleAdmin(actor: ActorContext): boolean {
  return actor.username?.toLowerCase?.() === 'admin' || actor.roles?.includes('admin') === true;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function hasAnySlideOwnerLabel(labels: unknown): boolean {
  if (!labels) return false;
  if (Array.isArray(labels)) {
    return labels.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as { name?: unknown; key?: unknown; value?: unknown };
      const isOwner = rec.name === 'slide_owner' || rec.key === 'slide_owner';
      return isOwner && typeof rec.value === 'string' && rec.value.trim().length > 0;
    });
  }
  if (typeof labels === 'object') {
    const val = (labels as Record<string, unknown>).slide_owner;
    return typeof val === 'string' && val.trim().length > 0;
  }
  return false;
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
        const bare = unbracketHost(raw.trim());
        if (!bare) throw new Error('MONITOR_HOST_INVALID');
        monitorHost = bare;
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
        const port = typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/u.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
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

export class ManagedInventoryService {
  readonly mutex = new AsyncKeyMutex();
  private unclaimedCountsGeneration = 0;
  private unclaimedCountsSourceId: string | null = null;
  private readonly unclaimedCountsCache = new Map<HertzBeatResourceKind, { count: UnclaimedKindCount; expiresAt: number }>();

  constructor(
    private readonly runtimeManager: Pick<HertzBeatRuntimeManager, 'resolve' | 'inspectConfigState'>
      & Partial<Pick<HertzBeatRuntimeManager, 'onChange'>> = hertzBeatRuntime,
    private readonly poolProvider: () => Pool | null = () => dbConnection.getPool(),
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly now: () => number = Date.now,
    private readonly alertRuleBindings: Pick<AlertRuleBindingsService, 'readBoundMonitorIdsStrict'> = alertRuleBindingsService,
  ) {
    this.runtimeManager.onChange?.(() => {
      this.invalidateUnclaimedCountsCache();
    });
  }

  invalidateUnclaimedCountsCache(): void {
    this.unclaimedCountsGeneration += 1;
    this.unclaimedCountsSourceId = null;
    this.unclaimedCountsCache.clear();
  }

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
    if (formatMonitorInstance(monitorHost, effectivePort).length > MAX_MONITOR_INSTANCE_LENGTH) {
      throw new InventoryActionError(400, 'MONITOR_INSTANCE_TOO_LONG');
    }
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
    if (!bare) throw new InventoryActionError(400, 'MONITOR_HOST_DENIED');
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
    options: { includeInterval?: boolean } = {},
  ): Promise<void> {
    if (!overrides.hasOverrideChange) return;
    const includeInterval = options.includeInterval !== false;
    const table = tableForKind(kind);
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (includeInterval && overrides.collectionInterval !== undefined) {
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
    await pool.execute(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ? AND lifecycle_state <> 'deleted'`, values);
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
      expectedMonitorId?: number;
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
    if (patch.expectedMonitorId !== undefined) {
      values.push(patch.expectedMonitorId);
      await pool.execute(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ? AND hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted'`, values);
      return;
    }
    await pool.execute(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ? AND lifecycle_state <> 'deleted'`, values);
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
        detected: false,
      }, ownerKey, monitorName);
      if (created.kind !== 'found') {
        const code = resultErrorCode(created);
        await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code });
        return { synced: false, syncStatus: 'sync_failed', warning: code };
      }
      monitorId = created.data;
      this.invalidateUnclaimedCountsCache();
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
    this.invalidateUnclaimedCountsCache();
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
    desiredParams: HertzBeatMonitorParam[],
    updateSecrets: boolean,
    clearFields?: ReadonlySet<string>,
    preserveExistingFields?: ReadonlySet<string>,
  ): Promise<SyncOutcome> {
    const failCode = (code: string) =>
      updateSecrets && !code.startsWith('CREDENTIAL_') ? `CREDENTIAL_${code}`.slice(0, 64) : code;
    const instance = formatMonitorInstance(effectiveHost, effectivePort);
    if (instance.length > MAX_MONITOR_INSTANCE_LENGTH) {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: failCode('MONITOR_INSTANCE_TOO_LONG'), expectedMonitorId: monitorId });
      return { synced: false, syncStatus: 'sync_failed', warning: 'MONITOR_INSTANCE_TOO_LONG' };
    }
    const detailRes = await client.getMonitor(monitorId);
    if (detailRes.kind === 'not_found') {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'remote_missing', lastError: 'MONITOR_NOT_FOUND', expectedMonitorId: monitorId });
      return { synced: false, syncStatus: 'remote_missing', monitorId, warning: 'MONITOR_NOT_FOUND' };
    }
    if (detailRes.kind !== 'found') {
      const code = failCode(resultErrorCode(detailRes));
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code, expectedMonitorId: monitorId });
      return { synced: false, syncStatus: 'sync_failed', monitorId, warning: code };
    }
    const detail = detailRes.data;
    if (!isAllowedHertzBeatApp(detail.monitor.app)) {
      const code = failCode('MONITOR_APP_NOT_ALLOWED');
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code, expectedMonitorId: monitorId });
      return { synced: false, syncStatus: 'sync_failed', monitorId, warning: code };
    }
    const mergedParams = mergeMonitorParams(detail.params, desiredParams, {
      updateSecrets,
      clearFields,
      preserveExistingFields,
    }).map((param) => (param.monitorId === undefined ? { ...param, monitorId } : param));
    const instanceChanged = detail.monitor.instance !== instance;
    // Schedule (intervals / scheduleType / cronExpression) is owned by HertzBeat once bound;
    // preserve detail.monitor schedule fields verbatim instead of overwriting from Slide.
    const updated = await client.updateMonitor({
      monitor: {
        ...detail.monitor,
        instance,
        labels: detail.monitor.labels ?? {},
        annotations: detail.monitor.annotations ?? {},
      },
      params: mergedParams,
      ...(detail.collector !== undefined ? { collector: detail.collector } : {}),
    });
    if (updated.kind !== 'found') {
      const code = failCode(resultErrorCode(updated));
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: code, expectedMonitorId: monitorId });
      return { synced: false, syncStatus: 'sync_failed', monitorId, warning: code };
    }
    await this.setSyncColumns(pool, kind, id, { syncStatus: 'synced', lastError: null, expectedMonitorId: monitorId });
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
      if (inst.hertzbeat_monitor_id != null || (inst.hertzbeat_sync_status && inst.hertzbeat_sync_status !== 'none')) {
        return { synced: inst.hertzbeat_sync_status === 'synced', syncStatus: inst.hertzbeat_sync_status ?? 'none', monitorId: inst.hertzbeat_monitor_id ?? null };
      }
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
    const runtime = await this.resolveDbRuntime();
    for (let attempt = 0; attempt < 2; attempt++) {
      const instBefore = await instanceDatabaseService.getInstanceById(id);
      if (!instBefore || instBefore.lifecycle_state !== 'available') return { synced: false, syncStatus: 'none' };
      const peekMonitorId = instBefore.hertzbeat_monitor_id ?? null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:instance:${id}`] : [`resource:instance:${id}`];
      const outcome = await this.mutex.runExclusive<SyncOutcome | 'retry'>(locks, async () => {
        const inst = await instanceDatabaseService.getInstanceById(id);
        if (!inst || inst.lifecycle_state !== 'available') return { synced: false, syncStatus: 'none' };
        const currentMonitorId = inst.hertzbeat_monitor_id ?? null;
        if (currentMonitorId !== null && currentMonitorId !== peekMonitorId) return 'retry';
        const status = inst.hertzbeat_sync_status ?? 'none';
        let effectiveHost = inst.hertzbeat_monitor_host || inst.host;
        let effectivePort = inst.hertzbeat_monitor_port ?? inst.port;
        let effectiveInterval = inst.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL;
        if (opts.overrides?.hasOverrideChange) {
          const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? inst.port) : (inst.hertzbeat_monitor_port ?? inst.port);
          if (opts.overrides.monitorHost) {
            try {
              await this.validateMonitorHost('instance', opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? [], inst.db_type);
            } catch (err) {
              if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: err.code };
              throw err;
            }
          }
          await this.persistOverrides(pool, 'instance', id, opts.overrides, { includeInterval: currentMonitorId === null });
          if (opts.overrides.monitorHost !== undefined) effectiveHost = opts.overrides.monitorHost || inst.host;
          if (opts.overrides.monitorPort !== undefined) effectivePort = opts.overrides.monitorPort ?? inst.port;
          if (currentMonitorId === null && opts.overrides.collectionInterval !== undefined) {
            effectiveInterval = opts.overrides.collectionInterval;
          }
        }
        if (status === 'none' || (!currentMonitorId && !inst.hertzbeat_owner_key)) {
          return { synced: false, syncStatus: 'none' };
        }
        const relevant = Boolean(
          opts.monitorRelevantChanged
          || opts.credentialsChanged
          || opts.overrides?.hostOrPortChanged
          || (currentMonitorId === null && opts.overrides?.hasOverrideChange),
        );
        if (!relevant) return { synced: false, syncStatus: status, monitorId: currentMonitorId };
        if (!runtime) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: 'HERTZBEAT_DISABLED' };
        const persistedMonitorHost = opts.overrides?.monitorHost !== undefined ? opts.overrides.monitorHost : inst.hertzbeat_monitor_host;
        if (persistedMonitorHost) {
          try {
            await this.validateMonitorHost('instance', persistedMonitorHost, effectivePort, runtime.allowedMonitorHosts, inst.db_type);
          } catch (err) {
            if (err instanceof InventoryActionError) {
              await this.setSyncColumns(pool, 'instance', id, { syncStatus: 'sync_failed', lastError: err.code, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
              return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: err.code };
            }
            throw err;
          }
        }
        const dbSecret = opts.credentialsChanged
          ? (await instanceDatabaseService.getInstancePassword(id).catch(() => null))
          : null;
        const built = buildDatabaseMonitorParams({
          dbType: inst.db_type,
          host: effectiveHost,
          port: effectivePort,
          databaseName: inst.database_name,
          username: inst.username || undefined,
          password: dbSecret || undefined,
        });
        if (!built.supported) {
          await this.setSyncColumns(pool, 'instance', id, { syncStatus: 'sync_failed', lastError: built.reason, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
          return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: built.reason };
        }
        if (!currentMonitorId) {
          const fullSecret = dbSecret ?? (await instanceDatabaseService.getInstancePassword(id).catch(() => null));
          if (!fullSecret) {
            return { synced: false, syncStatus: inst.hertzbeat_sync_status ?? 'sync_failed', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
          }
          const fullBuilt = buildDatabaseMonitorParams({
            dbType: inst.db_type, host: effectiveHost, port: effectivePort, databaseName: inst.database_name,
            username: inst.username, password: fullSecret,
          });
          if (!fullBuilt.supported) return { synced: false, syncStatus: 'sync_failed', warning: fullBuilt.reason };
          return this.pushCreateOrDedup(
            pool, runtime.client, 'instance', id, inst.name, inst.hertzbeat_owner_key || randomUUID(),
            fullBuilt.value.app, effectiveHost, effectivePort, effectiveInterval,
            fullBuilt.value.params,
          );
        }
        const preserveFields = built.value.app === 'postgresql' && !(inst.database_name ?? '').trim()
          ? new Set([...DEFAULT_ONLY_MONITOR_PARAM_FIELDS, 'database'])
          : undefined;
        return this.pushUpdateExisting(
          pool, runtime.client, 'instance', id, currentMonitorId,
          effectiveHost, effectivePort,
          built.value.params, Boolean(opts.credentialsChanged && dbSecret),
          undefined, preserveFields,
        );
      });
      if (outcome !== 'retry') return outcome;
    }
    return { synced: false, syncStatus: 'sync_failed', warning: 'RESOURCE_STATE_CHANGED' };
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
      if (srv.hertzbeat_monitor_id != null || (srv.hertzbeat_sync_status && srv.hertzbeat_sync_status !== 'none')) {
        return { synced: srv.hertzbeat_sync_status === 'synced', syncStatus: srv.hertzbeat_sync_status ?? 'none', monitorId: srv.hertzbeat_monitor_id ?? null };
      }
      const effectiveHost = srv.hertzbeat_monitor_host || srv.host;
      const effectivePort = srv.hertzbeat_monitor_port ?? srv.port;
      try {
        await this.validateMonitorHost('server', srv.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts);
      } catch (err) {
        if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code };
        throw err;
      }
      if (srv.credential_type !== 'password') {
        return { synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' };
      }
      const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
      if (!creds?.username?.trim() || !creds.password?.trim()) {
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
    const runtime = await this.resolveDbRuntime();
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await serverDatabaseService.getServerById(id);
      if (!before) return { synced: false, syncStatus: 'none' };
      const peekMonitorId = before.hertzbeat_monitor_id ?? null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:server:${id}`] : [`resource:server:${id}`];
      const outcome = await this.mutex.runExclusive<SyncOutcome | 'retry'>(locks, async () => {
        const srv = await serverDatabaseService.getServerById(id);
        if (!srv) return { synced: false, syncStatus: 'none' };
        const currentMonitorId = srv.hertzbeat_monitor_id ?? null;
        if (currentMonitorId !== null && currentMonitorId !== peekMonitorId) return 'retry';
        const status = srv.hertzbeat_sync_status ?? 'none';
        let effectiveHost = srv.hertzbeat_monitor_host || srv.host;
        let effectivePort = srv.hertzbeat_monitor_port ?? srv.port;
        let effectiveInterval = srv.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL;
        if (opts.overrides?.hasOverrideChange) {
          const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? srv.port) : (srv.hertzbeat_monitor_port ?? srv.port);
          if (opts.overrides.monitorHost) {
            try {
              await this.validateMonitorHost('server', opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? []);
            } catch (err) {
              if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: err.code };
              throw err;
            }
          }
          await this.persistOverrides(pool, 'server', id, opts.overrides, { includeInterval: currentMonitorId === null });
          if (opts.overrides.monitorHost !== undefined) effectiveHost = opts.overrides.monitorHost || srv.host;
          if (opts.overrides.monitorPort !== undefined) effectivePort = opts.overrides.monitorPort ?? srv.port;
          if (currentMonitorId === null && opts.overrides.collectionInterval !== undefined) {
            effectiveInterval = opts.overrides.collectionInterval;
          }
        }
        if (status === 'none' || (!currentMonitorId && !srv.hertzbeat_owner_key)) {
          return { synced: false, syncStatus: 'none' };
        }
        const relevant = Boolean(
          opts.monitorRelevantChanged
          || opts.credentialsChanged
          || opts.overrides?.hostOrPortChanged
          || (currentMonitorId === null && opts.overrides?.hasOverrideChange),
        );
        if (!relevant) return { synced: false, syncStatus: status, monitorId: currentMonitorId };
        if (!runtime) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: 'HERTZBEAT_DISABLED' };
        const persistedMonitorHost = opts.overrides?.monitorHost !== undefined ? opts.overrides.monitorHost : srv.hertzbeat_monitor_host;
        if (persistedMonitorHost) {
          try {
            await this.validateMonitorHost('server', persistedMonitorHost, effectivePort, runtime.allowedMonitorHosts);
          } catch (err) {
            if (err instanceof InventoryActionError) {
              await this.setSyncColumns(pool, 'server', id, { syncStatus: 'sync_failed', lastError: err.code, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
              return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: err.code };
            }
            throw err;
          }
        }
        const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
        const srvSecret = creds ? creds.password : undefined;
        const nextCred = opts.credentialsChanged ? srvSecret : undefined;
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
          await this.setSyncColumns(pool, 'server', id, { syncStatus: 'sync_failed', lastError: built.reason, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
          return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: built.reason };
        }
        if (!currentMonitorId) {
          if (!srvSecret || !creds?.username) {
            return { synced: false, syncStatus: srv.hertzbeat_sync_status ?? 'sync_failed', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
          }
          const full = buildServerMonitorParams({
            osType: srv.os_type, existingApp: srv.hertzbeat_app, host: effectiveHost, port: effectivePort,
            credentialType: srv.credential_type, username: creds.username, password: srvSecret,
          });
          if (!full.supported) return { synced: false, syncStatus: 'sync_failed', warning: full.reason };
          return this.pushCreateOrDedup(
            pool, runtime.client, 'server', id, srv.label || srv.host, srv.hertzbeat_owner_key || randomUUID(),
            full.value.app, effectiveHost, effectivePort, effectiveInterval,
            full.value.params,
          );
        }
        return this.pushUpdateExisting(
          pool, runtime.client, 'server', id, currentMonitorId,
          effectiveHost, effectivePort,
          built.value.params, Boolean(opts.credentialsChanged && srvSecret),
        );
      });
      if (outcome !== 'retry') return outcome;
    }
    return { synced: false, syncStatus: 'sync_failed', warning: 'RESOURCE_STATE_CHANGED' };
  }

  async syncNetworkDeviceCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    if (overrides.hasOverrideChange) {
      if (overrides.monitorHost) {
        const [[devCheck]] = await pool.execute<RowDataPacket[]>("SELECT snmp_port FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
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
      const [[row]] = await pool.execute<RowDataPacket[]>("SELECT * FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
      if (!row) return { synced: false, syncStatus: 'none' };
      if (row.hertzbeat_monitor_id != null || (row.hertzbeat_sync_status && row.hertzbeat_sync_status !== 'none')) {
        return {
          synced: row.hertzbeat_sync_status === 'synced',
          syncStatus: (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus,
          monitorId: row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null,
        };
      }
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
    const runtime = await this.resolveDbRuntime();
    for (let attempt = 0; attempt < 2; attempt++) {
      const [[before]] = await pool.execute<RowDataPacket[]>("SELECT * FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
      if (!before) return { synced: false, syncStatus: 'none' };
      const peekMonitorId = before.hertzbeat_monitor_id != null ? Number(before.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:network-device:${id}`] : [`resource:network-device:${id}`];
      const outcome = await this.mutex.runExclusive<SyncOutcome | 'retry'>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>("SELECT * FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
        if (!row) return { synced: false, syncStatus: 'none' };
        const currentMonitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (currentMonitorId !== null && currentMonitorId !== peekMonitorId) return 'retry';
        const status = (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
        let effectiveHost = row.hertzbeat_monitor_host || row.host;
        let effectivePort = Number(row.hertzbeat_monitor_port ?? row.snmp_port);
        let effectiveInterval = Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL);
        if (opts.overrides?.hasOverrideChange) {
          const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? Number(row.snmp_port)) : Number(row.hertzbeat_monitor_port ?? row.snmp_port);
          if (opts.overrides.monitorHost) {
            try {
              await this.validateMonitorHost('network-device', opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? []);
            } catch (err) {
              if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: err.code };
              throw err;
            }
          }
          await this.persistOverrides(pool, 'network-device', id, opts.overrides, { includeInterval: currentMonitorId === null });
          if (opts.overrides.monitorHost !== undefined) effectiveHost = opts.overrides.monitorHost || row.host;
          if (opts.overrides.monitorPort !== undefined) effectivePort = opts.overrides.monitorPort ?? Number(row.snmp_port);
          if (currentMonitorId === null && opts.overrides.collectionInterval !== undefined) {
            effectiveInterval = opts.overrides.collectionInterval;
          }
        }
        if (status === 'none' || (!currentMonitorId && !row.hertzbeat_owner_key)) {
          return { synced: false, syncStatus: 'none' };
        }
        const relevant = Boolean(
          opts.monitorRelevantChanged
          || opts.credentialsChanged
          || opts.overrides?.hostOrPortChanged
          || (currentMonitorId === null && opts.overrides?.hasOverrideChange),
        );
        if (!relevant) return { synced: false, syncStatus: status, monitorId: currentMonitorId };
        if (!runtime) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: 'HERTZBEAT_DISABLED' };
        const persistedMonitorHost = opts.overrides?.monitorHost !== undefined ? opts.overrides.monitorHost : row.hertzbeat_monitor_host;
        if (persistedMonitorHost) {
          try {
            await this.validateMonitorHost('network-device', persistedMonitorHost, effectivePort, runtime.allowedMonitorHosts);
          } catch (err) {
            if (err instanceof InventoryActionError) {
              await this.setSyncColumns(pool, 'network-device', id, { syncStatus: 'sync_failed', lastError: err.code, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
              return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: err.code };
            }
            throw err;
          }
        }
        const creds = await this.readSnmpCredentialsSafe(id);
        if (opts.credentialsChanged || !currentMonitorId || creds) {
          const built = buildNetworkMonitorParams({
            vendor: row.vendor,
            existingApp: row.hertzbeat_app,
            host: effectiveHost,
            snmpPort: effectivePort,
            credentials: creds,
          });
          if (!built.supported) {
            await this.setSyncColumns(pool, 'network-device', id, { syncStatus: 'sync_failed', lastError: built.reason, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
            return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: built.reason };
          }
          if (!currentMonitorId) {
            return this.pushCreateOrDedup(
              pool, runtime.client, 'network-device', id, row.name || row.host, row.hertzbeat_owner_key || randomUUID(),
              built.value.app, effectiveHost, effectivePort, effectiveInterval,
              built.value.params,
            );
          }
          return this.pushUpdateExisting(
            pool, runtime.client, 'network-device', id, currentMonitorId,
            effectiveHost, effectivePort,
            built.value.params, Boolean(opts.credentialsChanged),
            opts.credentialsChanged ? SNMP_CREDENTIAL_PARAM_FIELDS : undefined,
          );
        }
        return this.pushUpdateExisting(
          pool, runtime.client, 'network-device', id, currentMonitorId,
          effectiveHost, effectivePort,
          [
            { field: 'host', type: 1, paramValue: unbracketHost(effectiveHost) },
            { field: 'port', type: 0, paramValue: String(effectivePort) },
          ],
          false,
        );
      });
      if (outcome !== 'retry') return outcome;
    }
    return { synced: false, syncStatus: 'sync_failed', warning: 'RESOURCE_STATE_CHANGED' };
  }

  private async removeRemoteMonitorIfNeeded(
    pool: Pool,
    monitorId: number | null,
    options: DeleteOptions,
  ): Promise<
    | { ok: true; deletedRemote: boolean; statusCode?: undefined; error?: undefined; forceLocalAllowed?: undefined }
    | { ok: false; deletedRemote?: false; statusCode: number; error: string; forceLocalAllowed?: boolean }
  > {
    const deleteRemote = options.deleteRemote !== false;
    const forceLocal = options.forceLocal === true;
    if (monitorId === null || !deleteRemote) return { ok: true, deletedRemote: false };

    const boundRuleMonitors = await this.alertRuleBindings.readBoundMonitorIdsStrict(
      pool as unknown as HertzBeatConfigExecutor,
      this.envProvider(),
    );
    if (!boundRuleMonitors.ok) {
      if (boundRuleMonitors.reason === 'unavailable') {
        // Keep 409 to match all other removeRemoteMonitorIfNeeded precheck denials
        // and preserve lifecycle_state/reasons outside http-security's 5xx { error } contract.
        return { ok: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' };
      }
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_CONFIG_INVALID' };
    }
    if (boundRuleMonitors.ids.has(monitorId)) {
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' };
    }

    const runtime = await this.resolveDbRuntime();
    if (!runtime) {
      if (forceLocal) return { ok: true, deletedRemote: false };
      const state = await this.runtimeManager.inspectConfigState();
      if (state === 'absent') return { ok: true, deletedRemote: false };
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true };
    }

    // Verify monitor app is within the 9-app whitelist before deleting (never delete `website`!).
    const detail = await runtime.client.getMonitor(monitorId);
    if (detail.kind === 'not_found') return { ok: true, deletedRemote: true };
    if (detail.kind !== 'found') {
      if (forceLocal) return { ok: true, deletedRemote: false };
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true };
    }
    if (!isAllowedHertzBeatApp(detail.data.monitor.app)) {
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_APP_NOT_DELETABLE' };
    }
    const deleted = await runtime.client.deleteMonitors([monitorId]);
    if (deleted.kind !== 'found' && deleted.kind !== 'not_found') {
      if (forceLocal) return { ok: true, deletedRemote: false };
      return { ok: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true };
    }
    this.invalidateUnclaimedCountsCache();
    return { ok: true, deletedRemote: true };
  }

  async deleteInstance(
    id: number,
    options: DeleteOptions = {},
    deleteLocal: (instanceId: number) => ReturnType<typeof instanceDatabaseService.deleteInstance> = (instanceId) => instanceDatabaseService.deleteInstance(instanceId),
  ): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    const toLifecycleState = (value: unknown): 'available' | 'deleting' | 'deleted' =>
      value === 'available' || value === 'deleting' || value === 'deleted' ? value : 'deleting';
    let lastObservedState: 'available' | 'deleting' | 'deleted' = 'deleting';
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
        if (row) lastObservedState = toLifecycleState(row.lifecycle_state);
        const monitorId = row?.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        if (monitorId !== null) {
          if (options.deleteRemote === false) {
            // Clear binding BEFORE instanceRemovalService.begin() so crash recovery never deletes remote.
            await this.setSyncColumns(pool, 'instance', id, {
              monitorId: null, app: null, syncStatus: 'none', ownerKey: null, boundAtMs: null, lastError: null,
            });
            this.invalidateUnclaimedCountsCache();
          } else {
            // Run remote delete OUTSIDE instanceRemovalService's 5000ms cleanupDeadline.
            const remote = await this.removeRemoteMonitorIfNeeded(pool, monitorId, options);
            if (!remote.ok) {
              return {
                success: false,
                statusCode: remote.statusCode,
                error: remote.error,
                state: lastObservedState,
                reasons: [remote.error],
                forceLocalAllowed: remote.forceLocalAllowed,
              };
            }
          }
        }
        const res = await deleteLocal(id);
        if (res.success && monitorId !== null) {
          this.invalidateUnclaimedCountsCache();
        }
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
    return { success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED', state: lastObservedState, reasons: ['RESOURCE_STATE_CHANGED'] };
  }

  async deleteServer(
    id: number,
    options: DeleteOptions = {},
    deleteLocal: (serverId: number) => ReturnType<typeof serverDatabaseService.deleteServer> = (serverId) => serverDatabaseService.deleteServer(serverId),
  ): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    for (let attempt = 0; attempt < 2; attempt++) {
      const [[peek]] = await pool.execute<RowDataPacket[]>(
        "SELECT id, hertzbeat_monitor_id FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
        [id],
      );
      const peekMonitorId = peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:server:${id}`] : [`resource:server:${id}`];
      const outcome = await this.mutex.runExclusive<DeleteOutcome | 'retry'>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>(
          "SELECT id, hertzbeat_monitor_id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
          [id],
        );
        if (!row) return { success: false, statusCode: 400, error: '服务器不存在' };
        const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        // Read-only 409 precheck BEFORE calling HertzBeat HTTP (no DB transaction held across HTTP).
        if (await hasActiveServerRelations(pool, id)) return { success: false, statusCode: 409, error: 'SERVER_HAS_INSTANCE_RELATIONS' };
        const [reports] = await pool.execute<RowDataPacket[]>(
          'SELECT id FROM reports WHERE server_id = ? LIMIT 1',
          [id],
        );
        if (reports.length > 0) return { success: false, statusCode: 409, error: SERVER_HAS_HISTORICAL_REPORTS };

        const remote = await this.removeRemoteMonitorIfNeeded(pool, monitorId, options);
        if (!remote.ok) {
          return { success: false, statusCode: remote.statusCode, error: remote.error, forceLocalAllowed: remote.forceLocalAllowed };
        }
        const res = await deleteLocal(id);
        if (!res.success) {
          if (remote.deletedRemote && monitorId !== null) {
            await this.setSyncColumns(pool, 'server', id, { syncStatus: 'remote_missing', lastError: 'MONITOR_DELETED_LOCAL_FAILED', expectedMonitorId: monitorId }).catch(() => undefined);
          }
          const statusCode = res.error === 'SERVER_HAS_INSTANCE_RELATIONS' || res.error === SERVER_HAS_HISTORICAL_REPORTS ? 409 : 400;
          return { success: false, statusCode, error: res.error };
        }
        revokeServerSshSessions({
          host: row.host,
          port: row.port,
          credential_type: row.credential_type,
          host_key_fingerprint: row.host_key_fingerprint,
        });
        if (monitorId !== null) {
          this.invalidateUnclaimedCountsCache();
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
        "SELECT id, hertzbeat_monitor_id FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
        [id],
      );
      const peekMonitorId = peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:network-device:${id}`] : [`resource:network-device:${id}`];
      const outcome = await this.mutex.runExclusive<DeleteOutcome | 'retry'>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>(
          "SELECT id, hertzbeat_monitor_id FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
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

        const remote = await this.removeRemoteMonitorIfNeeded(pool, monitorId, options);
        if (!remote.ok) {
          return { success: false, statusCode: remote.statusCode, error: remote.error, forceLocalAllowed: remote.forceLocalAllowed };
        }
        const res = await deleteLocal(id);
        if (!res.success) {
          if (remote.deletedRemote && monitorId !== null) {
            await this.setSyncColumns(pool, 'network-device', id, { syncStatus: 'remote_missing', lastError: 'MONITOR_DELETED_LOCAL_FAILED', expectedMonitorId: monitorId }).catch(() => undefined);
          }
          const statusCode = res.error === '网络设备不存在' ? 404 : res.error === 'NETWORK_DEVICE_HAS_RELATIONS' ? 409 : 400;
          return { success: false, statusCode, error: res.error };
        }
        if (monitorId !== null) {
          this.invalidateUnclaimedCountsCache();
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

  private assertResourceWritePermission(
    actor: ActorContext,
    kind: HertzBeatResourceKind,
    resourceId?: number,
    options?: { requireManage?: boolean },
  ): void {
    const perms = new Set(actor.permissions);
    const isAdmin = isRoleAdmin(actor);
    if (kind === 'instance') {
      if (resourceId !== undefined) {
        const required = options?.requireManage ? 'instance:manage' : 'instance:update';
        if ((!isAdmin && !hasPermission(perms, required)) || !hasInstanceAccess(actor, resourceId, 'read-write')) {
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
       SELECT 1 AS hit FROM servers WHERE hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted'
       UNION ALL
       SELECT 1 AS hit FROM network_devices WHERE hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted'
       LIMIT 1`,
      [monitorId, monitorId, monitorId],
    );
    return rows.length > 0;
  }

  private canManageKind(actor: ActorContext, kind: HertzBeatResourceKind): boolean {
    if (isRoleAdmin(actor)) return true;
    const perms = new Set(actor.permissions);
    if (kind === 'instance') return hasPermission(perms, 'instance:manage');
    if (kind === 'server') return hasPermission(perms, 'servers:manage');
    return hasPermission(perms, 'network_devices:manage');
  }

  private manageableKinds(actor: ActorContext): HertzBeatResourceKind[] {
    return ALL_RESOURCE_KINDS.filter((kind) => this.canManageKind(actor, kind));
  }

  private async resolveEnabledDbRuntime(): Promise<ActiveHertzBeatRuntime & { client: HertzBeatClient }> {
    let runtime: (ActiveHertzBeatRuntime & { client: HertzBeatClient }) | null;
    try {
      runtime = await this.resolveDbRuntime();
    } catch {
      this.invalidateUnclaimedCountsCache();
      throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
    }
    if (!runtime) {
      this.invalidateUnclaimedCountsCache();
      const state = await this.runtimeManager.inspectConfigState().catch(() => 'error' as const);
      if (state === 'error') throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
      throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    }
    return runtime;
  }

  private async listUnclaimedForKinds(
    actor: ActorContext,
    runtime: ActiveHertzBeatRuntime & { client: HertzBeatClient },
    pool: Pool,
    kinds: readonly HertzBeatResourceKind[],
    options: { includePaused: boolean; includeCandidates: boolean; normalizeUpstreamError: boolean },
  ): Promise<UnclaimedMonitorItem[]> {
    const kindSet = new Set(kinds);
    const allowDb = kindSet.has('instance');
    const allowSrv = kindSet.has('server');
    const allowNet = kindSet.has('network-device');
    const apps = ALLOWED_HERTZBEAT_APPS.filter((app) => kindSet.has(appResourceKind(app)));

    const [boundRows] = await pool.execute<RowDataPacket[]>(
      `SELECT hertzbeat_monitor_id AS mid FROM database_instances WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
       UNION
       SELECT hertzbeat_monitor_id AS mid FROM servers WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
       UNION
       SELECT hertzbeat_monitor_id AS mid FROM network_devices WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'`,
    );
    const boundIds = new Set(boundRows.map((r) => Number(r.mid)));

    const [dbRows, srvRows, netRows] = options.includeCandidates
      ? await Promise.all([
          allowDb ? pool.execute<RowDataPacket[]>(
            "SELECT id, name, host, port FROM database_instances WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL",
          ).then(([r]) => r) : Promise.resolve([]),
          allowSrv ? pool.execute<RowDataPacket[]>(
            "SELECT id, COALESCE(label, host) AS name, host, port FROM servers WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL",
          ).then(([r]) => r) : Promise.resolve([]),
          allowNet ? pool.execute<RowDataPacket[]>(
            "SELECT id, name, host, snmp_port AS port FROM network_devices WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL",
          ).then(([r]) => r) : Promise.resolve([]),
        ])
      : [[], [], []] as [RowDataPacket[], RowDataPacket[], RowDataPacket[]];

    const items: UnclaimedMonitorItem[] = [];
    for (const app of apps) {
      let listed: Awaited<ReturnType<HertzBeatClient['listMonitorsByApp']>>;
      try {
        listed = await runtime.client.listMonitorsByApp(app);
      } catch {
        if (options.normalizeUpstreamError) {
          throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        }
        throw new InventoryActionError(502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }
      if (listed.kind !== 'found') {
        if (options.normalizeUpstreamError) {
          if (listed.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
          throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        }
        throw new InventoryActionError(502, resultErrorCode(listed));
      }
      const kind = appResourceKind(app);
      for (const m of listed.data) {
        if (!m || !isPositiveInt(m.id) || boundIds.has(m.id)) continue;
        if (typeof m.app === 'string' && m.app !== app) continue;
        const status = typeof m.status === 'number' ? m.status : 0;
        if (!options.includePaused && status === 0) continue;
        const instance = typeof m.instance === 'string' ? m.instance : '';
        const candidates = options.includeCandidates
          ? (kind === 'instance' ? dbRows : kind === 'server' ? srvRows : netRows)
              .filter((r) => {
                if (kind === 'instance' && !hasInstanceAccess(actor, Number(r.id), 'read-write')) return false;
                return formatMonitorInstance(String(r.host), Number(r.port)) === instance;
              })
              .map((r) => ({ id: Number(r.id), name: String(r.name), host: String(r.host), port: Number(r.port) }))
          : [];
        items.push({
          monitorId: m.id,
          app,
          resourceKind: kind,
          name: typeof m.name === 'string' ? m.name : `${app}-${m.id}`,
          instance,
          status,
          intervals: typeof m.intervals === 'number' ? m.intervals : DEFAULT_COLLECTION_INTERVAL,
          hasSlideOwner: hasAnySlideOwnerLabel(m.labels),
          candidates,
        });
      }
    }
    return items.sort((a, b) => a.monitorId - b.monitorId);
  }

  async listUnclaimed(actor: ActorContext, options: { includePaused?: boolean } = {}): Promise<UnclaimedMonitorItem[]> {
    this.assertHumanUnboundedActor(actor);
    const perms = new Set(actor.permissions);
    const isAdmin = isRoleAdmin(actor);
    const kinds: HertzBeatResourceKind[] = [];
    if (isAdmin || (hasPermission(perms, 'instance:create') && hasPermission(perms, 'instance:manage'))) {
      kinds.push('instance');
    }
    if (isAdmin || hasPermission(perms, 'servers:manage')) kinds.push('server');
    if (isAdmin || hasPermission(perms, 'network_devices:manage')) kinds.push('network-device');
    if (!kinds.length) throw new InventoryActionError(403, 'FORBIDDEN');

    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();

    return this.listUnclaimedForKinds(actor, runtime, pool, kinds, {
      includePaused: Boolean(options.includePaused),
      includeCandidates: true,
      normalizeUpstreamError: false,
    });
  }

  async getUnclaimedCounts(actor: ActorContext): Promise<UnclaimedCounts> {
    this.assertHumanUnboundedActor(actor);
    const kinds = this.manageableKinds(actor);
    if (!kinds.length) throw new InventoryActionError(403, 'FORBIDDEN');

    const runtime = await this.resolveEnabledDbRuntime();
    const pool = this.poolProvider();
    if (!pool) throw new InventoryActionError(503, 'HERTZBEAT_INVENTORY_UNAVAILABLE');

    const sourceId = runtime.sourceId ?? '';
    if (this.unclaimedCountsSourceId !== sourceId) {
      this.unclaimedCountsCache.clear();
      this.unclaimedCountsSourceId = sourceId;
    }

    const now = this.now();
    const result: UnclaimedCounts = {};
    const missingKinds: HertzBeatResourceKind[] = [];
    for (const kind of kinds) {
      const cached = this.unclaimedCountsCache.get(kind);
      if (cached && cached.expiresAt > now) {
        result[kind] = { ...cached.count };
      } else {
        missingKinds.push(kind);
      }
    }
    if (!missingKinds.length) return result;

    const generation = this.unclaimedCountsGeneration;
    const items = await this.listUnclaimedForKinds(actor, runtime, pool, missingKinds, {
      includePaused: true,
      includeCandidates: false,
      normalizeUpstreamError: true,
    });
    const fresh = new Map<HertzBeatResourceKind, UnclaimedKindCount>();
    for (const kind of missingKinds) {
      fresh.set(kind, { total: 0, paused: 0 });
    }
    for (const item of items) {
      const entry = fresh.get(item.resourceKind);
      if (!entry) continue;
      entry.total += 1;
      if (item.status === 0) entry.paused += 1;
    }

    const expiresAt = this.now() + UNCLAIMED_COUNTS_CACHE_TTL_MS;
    const canStore = this.unclaimedCountsGeneration === generation && this.unclaimedCountsSourceId === sourceId;
    for (const kind of missingKinds) {
      const count = fresh.get(kind) ?? { total: 0, paused: 0 };
      if (canStore) {
        this.unclaimedCountsCache.set(kind, { count: { ...count }, expiresAt });
      }
      result[kind] = { ...count };
    }
    return result;
  }

  async deleteUnclaimedMonitor(
    actor: ActorContext,
    monitorId: number,
    clientIp = '127.0.0.1',
  ): Promise<DeleteUnclaimedOutcome> {
    this.assertHumanUnboundedActor(actor);
    if (!isPositiveInt(monitorId)) throw new InventoryActionError(400, 'MONITOR_ID_INVALID');
    if (this.manageableKinds(actor).length === 0) {
      throw new InventoryActionError(403, 'FORBIDDEN');
    }

    const runtime = await this.resolveEnabledDbRuntime();
    const pool = this.poolProvider();
    if (!pool) throw new InventoryActionError(503, 'HERTZBEAT_INVENTORY_UNAVAILABLE');

    return this.mutex.runExclusive([`monitor:${monitorId}`], async () => {
      let detailRes: Awaited<ReturnType<HertzBeatClient['getMonitor']>>;
      try {
        detailRes = await runtime.client.getMonitor(monitorId);
      } catch {
        throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }
      if (detailRes.kind === 'not_found') throw new InventoryActionError(404, 'MONITOR_NOT_FOUND');
      if (detailRes.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (detailRes.kind !== 'found') throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');

      const monitor = detailRes.data.monitor;
      if (!isAllowedHertzBeatApp(monitor.app)) {
        throw new InventoryActionError(409, 'HERTZBEAT_APP_NOT_DELETABLE');
      }
      const resourceKind = appResourceKind(monitor.app);
      if (!this.canManageKind(actor, resourceKind)) {
        throw new InventoryActionError(403, 'FORBIDDEN');
      }

      if (await this.isMonitorBoundAnywhere(pool, monitorId)) {
        throw new InventoryActionError(409, 'MONITOR_ALREADY_BOUND');
      }

      const boundRuleMonitors = await this.alertRuleBindings.readBoundMonitorIdsStrict(
        pool as unknown as HertzBeatConfigExecutor,
        this.envProvider(),
      );
      if (!boundRuleMonitors.ok) {
        if (boundRuleMonitors.reason === 'unavailable') {
          throw new InventoryActionError(409, 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE');
        }
        throw new InventoryActionError(409, 'HERTZBEAT_ALERT_RULE_CONFIG_INVALID');
      }
      if (boundRuleMonitors.ids.has(monitorId)) {
        throw new InventoryActionError(409, 'HERTZBEAT_ALERT_RULE_BOUND');
      }

      let deleted: Awaited<ReturnType<HertzBeatClient['deleteMonitors']>>;
      try {
        deleted = await runtime.client.deleteMonitors([monitorId]);
      } catch {
        this.invalidateUnclaimedCountsCache();
        throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }
      if (deleted.kind === 'auth_failed') {
        throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      }
      if (deleted.kind === 'not_found') {
        this.invalidateUnclaimedCountsCache();
        throw new InventoryActionError(404, 'MONITOR_NOT_FOUND');
      }
      if (deleted.kind !== 'found') {
        this.invalidateUnclaimedCountsCache();
        throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }

      this.invalidateUnclaimedCountsCache();
      const monitorName = typeof monitor.name === 'string' ? monitor.name.slice(0, 200) : '';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId),
        username: actor.username,
        configKey: `hertzbeat.unclaimed.delete.${resourceKind}`,
        oldValue: null,
        newValue: {
          monitorId,
          app: monitor.app,
          name: monitorName,
          sourceId: runtime.sourceId,
          resourceKind,
        },
        clientIp,
      }).catch(() => undefined);

      return {
        deleted: true,
        monitorId,
        app: monitor.app,
        resourceKind,
      };
    });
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
      this.assertResourceWritePermission(actor, input.resourceKind, input.resourceId, { requireManage: true });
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

      // Validate Slide-side target and monitorHost before opening DB transaction (no DNS/IO inside SQL txn).
      let slideHost = info.host;
      let slidePort = info.port;
      let vendor: 'huawei' | 'cisco' | undefined;
      let peekLinkHost: string | null = null;
      const infoDbType = isDatabaseApp(info.app) ? databaseTypeForApp(info.app) : undefined;
      if (input.mode === 'create') {
        if (input.host !== undefined && input.host.trim()) {
          const parsedHost = unbracketHost(input.host.trim());
          if (!parsedHost) throw new InventoryActionError(400, 'HERTZBEAT_ADOPT_INVALID');
          slideHost = parsedHost;
        }
        if (input.port !== undefined) {
          if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
            throw new InventoryActionError(400, 'RESOURCE_PORT_INVALID');
          }
          slidePort = input.port;
        }
        if (info.resourceKind === 'instance') {
          try { await authorizeDatabaseTarget({ host: slideHost, port: slidePort, dbType: infoDbType! }); }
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
          try { await authorizeNetworkDeviceTarget({ host: slideHost, port: slidePort }); }
          catch { throw new InventoryActionError(400, 'NETWORK_DEVICE_TARGET_DENIED'); }
        }
        if (unbracketHost(info.host).toLowerCase() !== unbracketHost(slideHost).toLowerCase()) {
          await this.validateMonitorHost(info.resourceKind, info.host, info.port, runtime.allowedMonitorHosts, infoDbType);
        }
      } else {
        const peekTable = tableForKind(info.resourceKind);
        const peekExtra = " AND lifecycle_state = 'available'";
        const peekPortCol = info.resourceKind === 'network-device' ? 'snmp_port' : 'port';
        const [[peekTarget]] = await pool.execute<RowDataPacket[]>(
          `SELECT host, ${peekPortCol} AS port FROM ${peekTable} WHERE id = ?${peekExtra} LIMIT 1`,
          [input.resourceId!],
        );
        if (!peekTarget) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
        peekLinkHost = String(peekTarget.host);
        if (info.resourceKind === 'instance' && !hasUnrestrictedInstanceAccess(actor)) {
          const hostMatches = unbracketHost(info.host).toLowerCase() === unbracketHost(peekLinkHost).toLowerCase();
          const portMatches = info.port === Number(peekTarget.port);
          if (!hostMatches || !portMatches) {
            throw new InventoryActionError(403, 'FORBIDDEN');
          }
        }
        if (unbracketHost(info.host).toLowerCase() !== unbracketHost(peekLinkHost).toLowerCase()) {
          await this.validateMonitorHost(info.resourceKind, info.host, info.port, runtime.allowedMonitorHosts, infoDbType);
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
        // hertzbeat_collection_interval is NOT NULL in MySQL and is never written back on
        // update (schedule is owned by HertzBeat). Store remote interval without [30, 3600]
        // clamping when within DTO bounds, or DEFAULT_COLLECTION_INTERVAL for cron/out-of-range.
        const storedFallbackInterval = info.scheduleType === 'interval'
          && info.intervals !== null
          && info.intervals >= 1
          && info.intervals <= 86_400
          ? info.intervals
          : DEFAULT_COLLECTION_INTERVAL;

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
              [info.monitorId, info.app, monitorHost, monitorPort, storedFallbackInterval, resourceId],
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
                info.monitorId, info.app, monitorHost, monitorPort, storedFallbackInterval],
            ) as [{ insertId: number }, unknown];
            resourceId = Number(res.insertId);
          } else {
            const [res] = await conn.execute(
              `INSERT INTO network_devices
                 (name, label, host, site, vendor, snmp_port, ssh_port, collection_enabled,
                  hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                  hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval, hertzbeat_bound_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, 22, 1, ?, ?, 'synced', NULL, ?, ?, ?, 1)`,
              [name, input.label?.trim().slice(0, 128) || null, slideHost, input.site?.trim().slice(0, 128) || null, vendor!, slidePort,
                info.monitorId, info.app, monitorHost, monitorPort, storedFallbackInterval],
            ) as [{ insertId: number }, unknown];
            resourceId = Number(res.insertId);
          }
        } else {
          resourceId = input.resourceId!;
          const table = tableForKind(info.resourceKind);
          const extra = " AND lifecycle_state = 'available'";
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
          if (peekLinkHost !== null && finalSlideHost !== peekLinkHost) {
            await conn.rollback();
            throw new InventoryActionError(409, 'RESOURCE_STATE_CHANGED');
          }
          if (info.resourceKind === 'instance' && !hasUnrestrictedInstanceAccess(actor)) {
            const hostMatches = unbracketHost(info.host).toLowerCase() === unbracketHost(finalSlideHost).toLowerCase();
            if (!hostMatches || info.port !== finalSlidePort) {
              await conn.rollback();
              throw new InventoryActionError(403, 'FORBIDDEN');
            }
          }
          const monitorHost = info.host !== finalSlideHost ? info.host : null;
          const monitorPort = info.port !== finalSlidePort ? info.port : null;
          await conn.execute(
            `UPDATE ${table}
                SET hertzbeat_monitor_id = ?, hertzbeat_app = ?, hertzbeat_sync_status = 'synced',
                    hertzbeat_owner_key = NULL, hertzbeat_monitor_host = ?, hertzbeat_monitor_port = ?,
                    hertzbeat_collection_interval = ?, hertzbeat_bound_at_ms = 1, hertzbeat_last_error = NULL
              WHERE id = ?`,
            [info.monitorId, info.app, monitorHost, monitorPort, storedFallbackInterval, resourceId],
          );
        }

        await conn.commit();
        this.invalidateUnclaimedCountsCache();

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
    const extra = " AND lifecycle_state = 'available'";

    type ProbeDecision =
      | { action: 'done'; result: SyncOutcome & { taskStatus?: 'up' | 'down' | 'paused' | 'unknown' } }
      | { action: 'create' }
      | { action: 'update'; retryCredentials: boolean; taskStatus?: 'up' | 'down' | 'paused' | 'unknown' }
      | { action: 'retry' };

    let decision: ProbeDecision = { action: 'retry' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const [[peek]] = await pool.execute<RowDataPacket[]>(`SELECT id, hertzbeat_monitor_id FROM ${table} WHERE id = ?${extra} LIMIT 1`, [id]);
      if (!peek) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
      const peekMonitorId = peek.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null;
      const locks = peekMonitorId ? [`monitor:${peekMonitorId}`, `resource:${kind}:${id}`] : [`resource:${kind}:${id}`];
      decision = await this.mutex.runExclusive<ProbeDecision>(locks, async () => {
        const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ?${extra} LIMIT 1`, [id]);
        if (!row) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
        const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return { action: 'retry' };
        const status = (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
        if (monitorId === null) {
          return status === 'none' ? { action: 'create' } : { action: 'update', retryCredentials: true };
        }
        const detail = await runtime.client.getMonitor(monitorId);
        if (detail.kind === 'not_found') {
          await this.setSyncColumns(pool, kind, id, { syncStatus: 'remote_missing', lastError: 'MONITOR_NOT_FOUND', expectedMonitorId: monitorId });
          return { action: 'done', result: { synced: false, syncStatus: 'remote_missing', monitorId, warning: 'MONITOR_NOT_FOUND' } };
        }
        if (detail.kind !== 'found') {
          return { action: 'done', result: { synced: false, syncStatus: status, monitorId, warning: resultErrorCode(detail), taskStatus: 'unknown' } };
        }
        const rawTask = detail.data.monitor.status;
        const taskStatus: 'up' | 'down' | 'paused' | 'unknown' = rawTask === 1 ? 'up' : rawTask === 2 ? 'down' : rawTask === 0 ? 'paused' : 'unknown';
        if (status === 'sync_failed') {
          const retryCredentials = Boolean(row.hertzbeat_owner_key)
            || (typeof row.hertzbeat_last_error === 'string' && row.hertzbeat_last_error.startsWith('CREDENTIAL_'));
          return { action: 'update', retryCredentials, taskStatus };
        }
        if (status !== 'synced') {
          await this.setSyncColumns(pool, kind, id, { syncStatus: 'synced', lastError: null, expectedMonitorId: monitorId });
        }
        return { action: 'done', result: { synced: true, syncStatus: 'synced', monitorId, taskStatus } };
      });
      if (decision.action !== 'retry') break;
    }

    if (decision.action === 'done') return decision.result;
    if (decision.action === 'retry') throw new InventoryActionError(409, 'RESOURCE_STATE_CHANGED');
    if (decision.action === 'create') {
      const empty: MonitorOverrideInput = { hasOverrideChange: false, hostOrPortChanged: false };
      return kind === 'instance' ? this.syncInstanceCreate(id, empty)
        : kind === 'server' ? this.syncServerCreate(id, empty)
        : this.syncNetworkDeviceCreate(id, empty);
    }
    const updated = kind === 'instance'
      ? await this.syncInstanceUpdate(id, { monitorRelevantChanged: true, credentialsChanged: decision.retryCredentials })
      : kind === 'server'
        ? await this.syncServerUpdate(id, { monitorRelevantChanged: true, credentialsChanged: decision.retryCredentials })
        : await this.syncNetworkDeviceUpdate(id, { monitorRelevantChanged: true, credentialsChanged: decision.retryCredentials });
    return { ...updated, ...(decision.taskStatus ? { taskStatus: decision.taskStatus } : {}) };
  }

  async rebuildResource(actor: ActorContext, kind: HertzBeatResourceKind, id: number): Promise<SyncOutcome> {
    this.assertHumanUnboundedActor(actor);
    this.assertResourceWritePermission(actor, kind, id);
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();
    const table = tableForKind(kind);
    const extra = " AND lifecycle_state = 'available'";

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
      const rawRebuildInterval = Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL);
      const rebuildInterval = Number.isInteger(rawRebuildInterval) && rawRebuildInterval >= 10 && rawRebuildInterval <= 86_400
        ? rawRebuildInterval
        : DEFAULT_COLLECTION_INTERVAL;
      return this.pushCreateOrDedup(
        pool, runtime.client, kind, id, label, freshOwner, built.value.app,
        effectiveHost, effectivePort, rebuildInterval,
        built.value.params,
      );
    });
  }
}

export const managedInventoryService = new ManagedInventoryService();
