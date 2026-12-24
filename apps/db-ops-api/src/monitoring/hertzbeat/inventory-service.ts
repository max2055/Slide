import { randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { auditLogManager } from '../../audit/audit-log.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../../auth/require-instance-access.js';
import { hasPermission } from '../../auth/require-permission.js';
import { dbConnection } from '../../db-connection.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { networkDeviceDatabaseService, type NetworkDeviceCredentials } from '../../network-devices/network-device-database-service.js';
import { validateNetworkHost } from '../../resources/network-device-types.js';
import { hasActiveServerRelations } from '../../resources/resource-service.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { authorizeNetworkDeviceTarget } from '../../security/network-device-target-policy.js';
import { authorizeServerTarget } from '../../security/server-target-policy.js';
import { revokeServerSshSessions, SERVER_HAS_HISTORICAL_REPORTS, serverDatabaseService } from '../../server-database-service.js';
import type { HertzBeatConfigExecutor } from './config-service.js';
import { alertRuleBindingsService, type AlertRuleBindingsService } from './alert-rule-bindings-service.js';
import {
  ALLOWED_HERTZBEAT_APPS, appResourceKind, buildDatabaseMonitorParams, buildNetworkMonitorParams, buildServerMonitorParams,
  databaseTypeForApp, DEFAULT_COLLECTION_INTERVAL, DEFAULT_ONLY_MONITOR_PARAM_FIELDS, extractAdoptableMonitorInfo,
  formatMonitorInstance, isAllowedHertzBeatApp, isDatabaseApp, MAX_MONITOR_INSTANCE_LENGTH, mergeMonitorParams,
  parseCollectionInterval, sanitizeMonitorName, SNMP_CREDENTIAL_PARAM_FIELDS, type AdoptableMonitorInfo,
} from './app-profiles.js';
import { unbracketHost, type HertzBeatMetricApp, type HertzBeatResourceKind } from './bindings.js';
import type { HertzBeatClient, HertzBeatMonitorParam, HertzBeatResult } from './client.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime, type HertzBeatRuntimeManager, type HertzBeatSyncStatus } from './runtime.js';

export const HERTZBEAT_OVERRIDE_FIELDS = ['hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'] as const;
export interface MonitorOverrideInput { collectionInterval?: number; monitorHost?: string | null; monitorPort?: number | null; hasOverrideChange: boolean; hostOrPortChanged: boolean; }
export interface SyncOutcome { synced: boolean; syncStatus: HertzBeatSyncStatus; monitorId?: number | null; warning?: string; bindingKeyRotated?: boolean; }
export interface DeleteOptions { deleteRemote?: boolean; forceLocal?: boolean; }
export interface DeleteOutcome { success: boolean; statusCode?: number; error?: string; state?: 'available' | 'deleting' | 'deleted'; reasons?: string[]; forceLocalAllowed?: boolean; }
export interface AdoptMonitorInput {
  monitorId: number; mode: 'create' | 'link'; resourceKind: HertzBeatResourceKind; resourceId?: number; name?: string;
  environment?: 'development' | 'testing' | 'staging' | 'production'; host?: string; port?: number; vendor?: 'huawei' | 'cisco';
  description?: string; label?: string; site?: string;
}
export interface UnclaimedMonitorItem {
  monitorId: number; app: HertzBeatMetricApp; resourceKind: HertzBeatResourceKind; name: string; instance: string;
  status: number; intervals: number; hasSlideOwner?: boolean; candidates: Array<{ id: number; name: string; host: string; port: number }>;
}
export interface UnclaimedKindCount { total: number; paused: number; }
export type UnclaimedCounts = Partial<Record<HertzBeatResourceKind, UnclaimedKindCount>>;
export interface DeleteUnclaimedOutcome { deleted: true; monitorId: number; app: HertzBeatMetricApp; resourceKind: HertzBeatResourceKind; }

type DbRuntime = ActiveHertzBeatRuntime & { client: HertzBeatClient };
type SyncRow = {
  host: string; hertzbeat_monitor_id?: number | null; hertzbeat_sync_status?: string | null; hertzbeat_owner_key?: string | null;
  hertzbeat_monitor_host?: string | null; hertzbeat_monitor_port?: number | null; hertzbeat_collection_interval?: number | null;
};

const UNCLAIMED_COUNTS_CACHE_TTL_MS = 20_000;
const ALL_RESOURCE_KINDS: readonly HertzBeatResourceKind[] = ['instance', 'server', 'network-device'] as const;
const AVAILABLE_FILTER = " AND lifecycle_state = 'available'";

export class InventoryActionError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra?: Record<string, unknown>) {
    super(code);
    this.name = 'InventoryActionError';
  }
}

/** In-process async keyed mutex acquiring `monitor:*` locks before `resource:*` locks in sorted order. */
export class AsyncKeyMutex {
  private readonly tails = new Map<string, Promise<void>>();
  async runExclusive<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const rank = (k: string) => (k.startsWith('monitor:') ? 0 : 1);
    const ordered = [...new Set(keys)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    const releases: Array<() => void> = [];
    for (const key of ordered) {
      const previous = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => { release = resolve; });
      const chained = previous.then(() => current, () => current);
      this.tails.set(key, chained);
      await previous;
      releases.push(() => { release(); if (this.tails.get(key) === chained) this.tails.delete(key); });
    }
    try { return await fn(); } finally { for (let i = releases.length - 1; i >= 0; i--) releases[i](); }
  }
}

const isRoleAdmin = (actor: ActorContext): boolean => actor.username?.toLowerCase?.() === 'admin' || actor.roles?.includes('admin') === true;
const isPositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const tableForKind = (kind: HertzBeatResourceKind): 'database_instances' | 'servers' | 'network_devices' =>
  kind === 'instance' ? 'database_instances' : kind === 'server' ? 'servers' : 'network_devices';
const sanitizeErrorCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9_]/gu, '_').slice(0, 64) || 'SYNC_FAILED';
const resultErrorCode = <T>(res: Exclude<HertzBeatResult<T>, { kind: 'found' }>): string =>
  res.kind === 'not_found' ? 'MONITOR_NOT_FOUND' : res.kind === 'auth_failed' ? 'HERTZBEAT_AUTH_FAILED' : sanitizeErrorCode(res.reason || 'HERTZBEAT_UPSTREAM_UNAVAILABLE');

function hasAnySlideOwnerLabel(labels: unknown): boolean {
  if (!labels) return false;
  if (Array.isArray(labels)) {
    return labels.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as { name?: unknown; key?: unknown; value?: unknown };
      return (rec.name === 'slide_owner' || rec.key === 'slide_owner') && typeof rec.value === 'string' && rec.value.trim().length > 0;
    });
  }
  if (typeof labels === 'object') {
    const val = (labels as Record<string, unknown>).slide_owner;
    return typeof val === 'string' && val.trim().length > 0;
  }
  return false;
}

export function extractMonitorOverrides(body: Record<string, unknown> | null | undefined): { stripped: Record<string, unknown>; overrides: MonitorOverrideInput } {
  const stripped: Record<string, unknown> = { ...(body ?? {}) };
  let hasOverrideChange = false, hostOrPortChanged = false;
  let collectionInterval: number | undefined;
  let monitorHost: string | null | undefined;
  let monitorPort: number | null | undefined;
  if (Object.hasOwn(stripped, 'hertzbeat_collection_interval')) {
    const raw = stripped.hertzbeat_collection_interval;
    delete stripped.hertzbeat_collection_interval;
    if (raw !== undefined) { collectionInterval = parseCollectionInterval(raw, DEFAULT_COLLECTION_INTERVAL); hasOverrideChange = true; }
  }
  if (Object.hasOwn(stripped, 'hertzbeat_monitor_host')) {
    const raw = stripped.hertzbeat_monitor_host;
    delete stripped.hertzbeat_monitor_host;
    if (raw !== undefined) {
      if (raw === null || raw === '') monitorHost = null;
      else if (typeof raw === 'string' && raw.trim().length <= 253 && !/[\u0000-\u001f\u007f\s/\\]/u.test(raw.trim())) {
        const bare = unbracketHost(raw.trim());
        if (!bare) throw new Error('MONITOR_HOST_INVALID');
        monitorHost = bare;
      } else throw new Error('MONITOR_HOST_INVALID');
      hasOverrideChange = hostOrPortChanged = true;
    }
  }
  if (Object.hasOwn(stripped, 'hertzbeat_monitor_port')) {
    const raw = stripped.hertzbeat_monitor_port;
    delete stripped.hertzbeat_monitor_port;
    if (raw !== undefined) {
      if (raw === null || raw === '') monitorPort = null;
      else {
        const port = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/u.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
        if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MONITOR_PORT_INVALID');
        monitorPort = port;
      }
      hasOverrideChange = hostOrPortChanged = true;
    }
  }
  return { stripped, overrides: { collectionInterval, monitorHost, monitorPort, hasOverrideChange, hostOrPortChanged } };
}

export class ManagedInventoryService {
  readonly mutex = new AsyncKeyMutex();
  private unclaimedCountsGeneration = 0;
  private unclaimedCountsSourceId: string | null = null;
  private readonly unclaimedCountsCache = new Map<HertzBeatResourceKind, { count: UnclaimedKindCount; expiresAt: number }>();

  constructor(
    private readonly runtimeManager: Pick<HertzBeatRuntimeManager, 'resolve' | 'inspectConfigState'> & Partial<Pick<HertzBeatRuntimeManager, 'onChange'>> = hertzBeatRuntime,
    private readonly poolProvider: () => Pool | null = () => dbConnection.getPool(),
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly now: () => number = Date.now,
    private readonly alertRuleBindings: Pick<AlertRuleBindingsService, 'readBoundMonitorIdsStrict'> = alertRuleBindingsService,
  ) {
    this.runtimeManager.onChange?.(() => this.invalidateUnclaimedCountsCache());
  }

  invalidateUnclaimedCountsCache(): void {
    this.unclaimedCountsGeneration += 1;
    this.unclaimedCountsSourceId = null;
    this.unclaimedCountsCache.clear();
  }

  private requirePool(errorCode = 'PLATFORM_UNAVAILABLE'): Pool {
    const pool = this.poolProvider();
    if (!pool) throw new InventoryActionError(503, errorCode);
    return pool;
  }

  private async resolveDbRuntime(): Promise<DbRuntime | null> {
    const runtime = await this.runtimeManager.resolve();
    return runtime && runtime.mode === 'db' && runtime.client ? runtime as DbRuntime : null;
  }

  private async authorizeTarget(kind: HertzBeatResourceKind, host: string, port: number, dbType?: string): Promise<void> {
    if (kind === 'instance') await authorizeDatabaseTarget({ host, port, dbType: dbType ?? 'mysql' });
    else if (kind === 'server') await authorizeServerTarget({ host, port });
    else await authorizeNetworkDeviceTarget({ host, port });
  }

  async assertMonitorHostAllowed(kind: HertzBeatResourceKind, monitorHost: string | null | undefined, effectivePort: number, dbType?: string): Promise<void> {
    if (!monitorHost) return;
    if (formatMonitorInstance(monitorHost, effectivePort).length > MAX_MONITOR_INSTANCE_LENGTH) throw new InventoryActionError(400, 'MONITOR_INSTANCE_TOO_LONG');
    const runtime = await this.resolveDbRuntime();
    await this.validateMonitorHost(kind, monitorHost, effectivePort, runtime?.allowedMonitorHosts ?? [], dbType);
  }

  private async validateMonitorHost(kind: HertzBeatResourceKind, monitorHost: string | null | undefined, effectivePort: number, allowedHosts: readonly string[], dbType?: string): Promise<void> {
    if (!monitorHost) return;
    const bare = unbracketHost(monitorHost.trim()).toLowerCase();
    if (!bare) throw new InventoryActionError(400, 'MONITOR_HOST_DENIED');
    if (allowedHosts.includes(bare)) return;
    try { await this.authorizeTarget(kind, bare, effectivePort, dbType); } catch { throw new InventoryActionError(400, 'MONITOR_HOST_DENIED'); }
  }

  private async persistOverrides(pool: Pool, kind: HertzBeatResourceKind, id: number, overrides: MonitorOverrideInput, options: { includeInterval?: boolean } = {}): Promise<void> {
    if (!overrides.hasOverrideChange) return;
    const sets: string[] = [], values: Array<string | number | null> = [];
    if (options.includeInterval !== false && overrides.collectionInterval !== undefined) { sets.push('hertzbeat_collection_interval = ?'); values.push(overrides.collectionInterval); }
    if (overrides.monitorHost !== undefined) { sets.push('hertzbeat_monitor_host = ?'); values.push(overrides.monitorHost); }
    if (overrides.monitorPort !== undefined) { sets.push('hertzbeat_monitor_port = ?'); values.push(overrides.monitorPort); }
    if (!sets.length) return;
    values.push(id);
    await pool.execute(`UPDATE ${tableForKind(kind)} SET ${sets.join(', ')} WHERE id = ? AND lifecycle_state <> 'deleted'`, values);
  }

  private async setSyncColumns(pool: Pool, kind: HertzBeatResourceKind, id: number, patch: {
    monitorId?: number | null; app?: string | null; syncStatus: HertzBeatSyncStatus; ownerKey?: string | null;
    boundAtMs?: number | null; lastError?: string | null; expectedMonitorId?: number;
  }): Promise<void> {
    const sets = ['hertzbeat_sync_status = ?'], values: Array<string | number | null> = [patch.syncStatus];
    const entries: Array<[string, string | number | null | undefined]> = [
      ['hertzbeat_monitor_id', patch.monitorId], ['hertzbeat_app', patch.app], ['hertzbeat_owner_key', patch.ownerKey],
      ['hertzbeat_bound_at_ms', patch.boundAtMs], ['hertzbeat_last_error', patch.lastError],
    ];
    for (const [col, val] of entries) if (val !== undefined) { sets.push(`${col} = ?`); values.push(val); }
    values.push(id);
    const where = patch.expectedMonitorId !== undefined ? (values.push(patch.expectedMonitorId), 'id = ? AND hertzbeat_monitor_id = ?') : 'id = ?';
    await pool.execute(`UPDATE ${tableForKind(kind)} SET ${sets.join(', ')} WHERE ${where} AND lifecycle_state <> 'deleted'`, values);
  }

  private async readSnmpCredentialsSafe(deviceId: number): Promise<NetworkDeviceCredentials | null> {
    for (const proto of ['snmpv3', 'snmpv2c'] as const) {
      try { const creds = await networkDeviceDatabaseService.getCredentials(deviceId, proto); if (creds) return creds; } catch { /* Rotated/unusable key. */ }
    }
    return null;
  }

  private async checkAlertRuleBindingError(pool: Pool, monitorId: number): Promise<string | null> {
    const bound = await this.alertRuleBindings.readBoundMonitorIdsStrict(pool as unknown as HertzBeatConfigExecutor, this.envProvider());
    if (!bound.ok) return bound.reason === 'unavailable' ? 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' : 'HERTZBEAT_ALERT_RULE_CONFIG_INVALID';
    return bound.ids.has(monitorId) ? 'HERTZBEAT_ALERT_RULE_BOUND' : null;
  }

  private async pushCreateOrDedup(
    pool: Pool, client: HertzBeatClient, kind: HertzBeatResourceKind, id: number, label: string, ownerKey: string,
    app: HertzBeatMetricApp, effectiveHost: string, effectivePort: number, interval: number, params: HertzBeatMonitorParam[],
  ): Promise<SyncOutcome> {
    const fail = async (warning: string): Promise<SyncOutcome> => {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: warning });
      return { synced: false, syncStatus: 'sync_failed', warning };
    };
    const instance = formatMonitorInstance(effectiveHost, effectivePort);
    if (instance.length > MAX_MONITOR_INSTANCE_LENGTH) return fail('MONITOR_INSTANCE_TOO_LONG');
    const prefix = kind === 'instance' ? 'slide-db' : kind === 'server' ? 'slide-srv' : 'slide-net';
    const monitorName = sanitizeMonitorName(prefix, label, ownerKey);
    await this.setSyncColumns(pool, kind, id, { app, ownerKey, syncStatus: 'creating', lastError: null });

    const existing = await client.findMonitorByOwnerKey(app, ownerKey, monitorName);
    if (existing.kind !== 'found') return fail(resultErrorCode(existing));

    let monitorId = existing.data?.id ?? null;
    if (monitorId === null) {
      const created = await client.createMonitor(app, {
        monitor: { app, name: monitorName, instance, intervals: interval, scheduleType: 'interval', type: 0, labels: { slide_owner: ownerKey } },
        params, detected: false,
      }, ownerKey, monitorName);
      if (created.kind !== 'found') return fail(resultErrorCode(created));
      monitorId = created.data;
      this.invalidateUnclaimedCountsCache();
    }
    try {
      await this.setSyncColumns(pool, kind, id, { monitorId, app, syncStatus: 'synced', boundAtMs: Math.max(1, this.now() - 60_000), lastError: null });
    } catch {
      return fail('MONITOR_ID_CONFLICT');
    }
    this.invalidateUnclaimedCountsCache();
    return { synced: true, syncStatus: 'synced', monitorId };
  }

  private async pushUpdateExisting(
    pool: Pool, client: HertzBeatClient, kind: HertzBeatResourceKind, id: number, monitorId: number,
    effectiveHost: string, effectivePort: number, desiredParams: HertzBeatMonitorParam[], updateSecrets: boolean,
    clearFields?: ReadonlySet<string>, preserveExistingFields?: ReadonlySet<string>,
  ): Promise<SyncOutcome> {
    const failCode = (code: string) => updateSecrets && !code.startsWith('CREDENTIAL_') ? `CREDENTIAL_${code}`.slice(0, 64) : code;
    const fail = async (rawCode: string, syncStatus: HertzBeatSyncStatus = 'sync_failed', warning = rawCode): Promise<SyncOutcome> => {
      await this.setSyncColumns(pool, kind, id, { syncStatus, lastError: syncStatus === 'remote_missing' ? rawCode : failCode(rawCode), expectedMonitorId: monitorId });
      return { synced: false, syncStatus, monitorId, warning };
    };
    const instance = formatMonitorInstance(effectiveHost, effectivePort);
    if (instance.length > MAX_MONITOR_INSTANCE_LENGTH) {
      await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: failCode('MONITOR_INSTANCE_TOO_LONG'), expectedMonitorId: monitorId });
      return { synced: false, syncStatus: 'sync_failed', warning: 'MONITOR_INSTANCE_TOO_LONG' };
    }
    const detailRes = await client.getMonitor(monitorId);
    if (detailRes.kind === 'not_found') return fail('MONITOR_NOT_FOUND', 'remote_missing');
    if (detailRes.kind !== 'found') { const code = failCode(resultErrorCode(detailRes)); return fail(code, 'sync_failed', code); }
    const detail = detailRes.data;
    if (!isAllowedHertzBeatApp(detail.monitor.app)) { const code = failCode('MONITOR_APP_NOT_ALLOWED'); return fail(code, 'sync_failed', code); }
    const mergedParams = mergeMonitorParams(detail.params, desiredParams, { updateSecrets, clearFields, preserveExistingFields })
      .map((param) => (param.monitorId === undefined ? { ...param, monitorId } : param));
    const instanceChanged = detail.monitor.instance !== instance;
    const updated = await client.updateMonitor({
      monitor: { ...detail.monitor, instance, labels: detail.monitor.labels ?? {}, annotations: detail.monitor.annotations ?? {} },
      params: mergedParams, ...(detail.collector !== undefined ? { collector: detail.collector } : {}),
    });
    if (updated.kind !== 'found') { const code = failCode(resultErrorCode(updated)); return fail(code, 'sync_failed', code); }
    await this.setSyncColumns(pool, kind, id, { syncStatus: 'synced', lastError: null, expectedMonitorId: monitorId });
    return { synced: true, syncStatus: 'synced', monitorId, ...(instanceChanged ? { bindingKeyRotated: true } : {}) };
  }

  private async runWithMonitorLock<R>(
    kind: HertzBeatResourceKind, id: number,
    peekMonitorIdFn: () => Promise<{ found: boolean; monitorId: number | null }>,
    fn: (peekMonitorId: number | null) => Promise<R | 'retry'>,
    onNotFound: () => R, onExhausted: () => R,
  ): Promise<R> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const peek = await peekMonitorIdFn();
      if (!peek.found) return onNotFound();
      const locks = peek.monitorId ? [`monitor:${peek.monitorId}`, `resource:${kind}:${id}`] : [`resource:${kind}:${id}`];
      const outcome = await this.mutex.runExclusive<R | 'retry'>(locks, () => fn(peek.monitorId));
      if (outcome !== 'retry') return outcome;
    }
    return onExhausted();
  }

  private async syncResourceCreate<Row extends SyncRow>(
    kind: HertzBeatResourceKind, id: number, overrides: MonitorOverrideInput,
    adapter: {
      load: () => Promise<Row | null>; basePort: (row: Row) => number; defaultPort: number; label: (row: Row) => string;
      dbType?: (row: Row) => string | undefined;
      build: (row: Row, host: string, port: number) => Promise<{ ok: true; app: HertzBeatMetricApp; params: HertzBeatMonitorParam[] } | { ok: false; warning: string }>;
    },
  ): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    if (overrides.hasOverrideChange) {
      if (overrides.monitorHost) {
        const checkRow = await adapter.load();
        const portCheck = overrides.monitorPort ?? (checkRow ? adapter.basePort(checkRow) : adapter.defaultPort);
        try { await this.validateMonitorHost(kind, overrides.monitorHost, portCheck, runtime?.allowedMonitorHosts ?? [], checkRow ? adapter.dbType?.(checkRow) : undefined); }
        catch (err) { if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code }; throw err; }
      }
      await this.persistOverrides(pool, kind, id, overrides);
    }
    if (!runtime) return { synced: false, syncStatus: 'none' };

    return this.mutex.runExclusive([`resource:${kind}:${id}`], async () => {
      const row = await adapter.load();
      if (!row) return { synced: false, syncStatus: 'none' };
      const existingMonitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
      const existingStatus = (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
      if (existingMonitorId != null || existingStatus !== 'none') return { synced: existingStatus === 'synced', syncStatus: existingStatus, monitorId: existingMonitorId };
      const effectiveHost = row.hertzbeat_monitor_host || row.host;
      const effectivePort = Number(row.hertzbeat_monitor_port ?? adapter.basePort(row));
      try { await this.validateMonitorHost(kind, row.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts, adapter.dbType?.(row)); }
      catch (err) { if (err instanceof InventoryActionError) return { synced: false, syncStatus: 'none', warning: err.code }; throw err; }
      const built = await adapter.build(row, effectiveHost, effectivePort);
      if ('warning' in built) return { synced: false, syncStatus: 'none', warning: built.warning };
      return this.pushCreateOrDedup(
        pool, runtime.client, kind, id, adapter.label(row), row.hertzbeat_owner_key || randomUUID(),
        built.app, effectiveHost, effectivePort, Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL), built.params,
      );
    });
  }

  private async syncResourceUpdate<Row extends SyncRow>(
    kind: HertzBeatResourceKind, id: number,
    opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean },
    adapter: {
      load: () => Promise<Row | null>; basePort: (row: Row) => number; dbType?: (row: Row) => string | undefined;
      push: (ctx: { pool: Pool; client: HertzBeatClient; row: Row; currentMonitorId: number | null; effectiveHost: string; effectivePort: number; effectiveInterval: number }) => Promise<SyncOutcome>;
    },
  ): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    if (!pool) return { synced: false, syncStatus: 'none' };
    const runtime = await this.resolveDbRuntime();
    return this.runWithMonitorLock<SyncOutcome>(
      kind, id,
      async () => { const before = await adapter.load(); return { found: Boolean(before), monitorId: before?.hertzbeat_monitor_id != null ? Number(before.hertzbeat_monitor_id) : null }; },
      async (peekMonitorId) => {
        const row = await adapter.load();
        if (!row) return { synced: false, syncStatus: 'none' };
        const currentMonitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (currentMonitorId !== null && currentMonitorId !== peekMonitorId) return 'retry';
        const status = (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
        const basePort = adapter.basePort(row);
        let effectiveHost = row.hertzbeat_monitor_host || row.host;
        let effectivePort = Number(row.hertzbeat_monitor_port ?? basePort);
        let effectiveInterval = Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL);
        if (opts.overrides?.hasOverrideChange) {
          const nextPort = opts.overrides.monitorPort !== undefined ? (opts.overrides.monitorPort ?? basePort) : effectivePort;
          if (opts.overrides.monitorHost) {
            try { await this.validateMonitorHost(kind, opts.overrides.monitorHost, nextPort, runtime?.allowedMonitorHosts ?? [], adapter.dbType?.(row)); }
            catch (err) { if (err instanceof InventoryActionError) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: err.code }; throw err; }
          }
          await this.persistOverrides(pool, kind, id, opts.overrides, { includeInterval: currentMonitorId === null });
          if (opts.overrides.monitorHost !== undefined) effectiveHost = opts.overrides.monitorHost || row.host;
          if (opts.overrides.monitorPort !== undefined) effectivePort = opts.overrides.monitorPort ?? basePort;
          if (currentMonitorId === null && opts.overrides.collectionInterval !== undefined) effectiveInterval = opts.overrides.collectionInterval;
        }
        if (status === 'none' || (!currentMonitorId && !row.hertzbeat_owner_key)) return { synced: false, syncStatus: 'none' };
        const relevant = Boolean(opts.monitorRelevantChanged || opts.credentialsChanged || opts.overrides?.hostOrPortChanged || (currentMonitorId === null && opts.overrides?.hasOverrideChange));
        if (!relevant) return { synced: false, syncStatus: status, monitorId: currentMonitorId };
        if (!runtime) return { synced: false, syncStatus: status, monitorId: currentMonitorId, warning: 'HERTZBEAT_DISABLED' };
        const persistedMonitorHost = opts.overrides?.monitorHost !== undefined ? opts.overrides.monitorHost : row.hertzbeat_monitor_host;
        if (persistedMonitorHost) {
          try { await this.validateMonitorHost(kind, persistedMonitorHost, effectivePort, runtime.allowedMonitorHosts, adapter.dbType?.(row)); }
          catch (err) {
            if (err instanceof InventoryActionError) {
              await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: err.code, ...(currentMonitorId ? { expectedMonitorId: currentMonitorId } : {}) });
              return { synced: false, syncStatus: 'sync_failed', monitorId: currentMonitorId, warning: err.code };
            }
            throw err;
          }
        }
        return adapter.push({ pool, client: runtime.client, row, currentMonitorId, effectiveHost, effectivePort, effectiveInterval });
      },
      () => ({ synced: false, syncStatus: 'none' }),
      () => ({ synced: false, syncStatus: 'sync_failed', warning: 'RESOURCE_STATE_CHANGED' }),
    );
  }

  private async loadAvailableInstance(id: number) {
    const inst = await instanceDatabaseService.getInstanceById(id);
    return inst && inst.lifecycle_state === 'available' ? inst : null;
  }

  private async loadActiveNetworkDevice(pool: Pool, id: number): Promise<RowDataPacket | null> {
    const [[row]] = await pool.execute<RowDataPacket[]>("SELECT * FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
    return row ?? null;
  }

  private async failUpdateBuild(pool: Pool, kind: HertzBeatResourceKind, id: number, monitorId: number | null, reason: string): Promise<SyncOutcome> {
    await this.setSyncColumns(pool, kind, id, { syncStatus: 'sync_failed', lastError: reason, ...(monitorId ? { expectedMonitorId: monitorId } : {}) });
    return { synced: false, syncStatus: 'sync_failed', monitorId, warning: reason };
  }

  syncInstanceCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    return this.syncResourceCreate('instance', id, overrides, {
      load: () => this.loadAvailableInstance(id), basePort: (i) => i.port, defaultPort: 3306, label: (i) => i.name, dbType: (i) => i.db_type,
      build: async (inst, host, port) => {
        const secret = await instanceDatabaseService.getInstancePassword(id).catch(() => null);
        if (!inst.username?.trim() || !secret?.trim()) return { ok: false, warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
        const built = buildDatabaseMonitorParams({ dbType: inst.db_type, host, port, databaseName: inst.database_name, username: inst.username, password: secret });
        return built.supported ? { ok: true, app: built.value.app, params: built.value.params } : { ok: false, warning: built.reason };
      },
    });
  }

  syncInstanceUpdate(id: number, opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean }): Promise<SyncOutcome> {
    return this.syncResourceUpdate('instance', id, opts, {
      load: () => this.loadAvailableInstance(id), basePort: (i) => i.port, dbType: (i) => i.db_type,
      push: async ({ pool, client, row: inst, currentMonitorId, effectiveHost, effectivePort, effectiveInterval }) => {
        const dbSecret = opts.credentialsChanged ? await instanceDatabaseService.getInstancePassword(id).catch(() => null) : null;
        const built = buildDatabaseMonitorParams({
          dbType: inst.db_type, host: effectiveHost, port: effectivePort, databaseName: inst.database_name,
          username: inst.username || undefined, password: dbSecret || undefined,
        });
        if (!built.supported) return this.failUpdateBuild(pool, 'instance', id, currentMonitorId, built.reason);
        if (!currentMonitorId) {
          const fullSecret = dbSecret ?? await instanceDatabaseService.getInstancePassword(id).catch(() => null);
          if (!fullSecret) return { synced: false, syncStatus: inst.hertzbeat_sync_status ?? 'sync_failed', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
          const full = buildDatabaseMonitorParams({ dbType: inst.db_type, host: effectiveHost, port: effectivePort, databaseName: inst.database_name, username: inst.username, password: fullSecret });
          if (!full.supported) return { synced: false, syncStatus: 'sync_failed', warning: full.reason };
          return this.pushCreateOrDedup(pool, client, 'instance', id, inst.name, inst.hertzbeat_owner_key || randomUUID(), full.value.app, effectiveHost, effectivePort, effectiveInterval, full.value.params);
        }
        const preserveFields = built.value.app === 'postgresql' && !(inst.database_name ?? '').trim() ? new Set([...DEFAULT_ONLY_MONITOR_PARAM_FIELDS, 'database']) : undefined;
        return this.pushUpdateExisting(pool, client, 'instance', id, currentMonitorId, effectiveHost, effectivePort, built.value.params, Boolean(opts.credentialsChanged && dbSecret), undefined, preserveFields);
      },
    });
  }

  syncServerCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    return this.syncResourceCreate('server', id, overrides, {
      load: () => serverDatabaseService.getServerById(id), basePort: (s) => s.port, defaultPort: 22, label: (s) => s.label || s.host,
      build: async (srv, host, port) => {
        if (srv.credential_type !== 'password') return { ok: false, warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' };
        const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
        if (!creds?.username?.trim() || !creds.password?.trim()) return { ok: false, warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
        const built = buildServerMonitorParams({ osType: srv.os_type, existingApp: srv.hertzbeat_app, host, port, credentialType: srv.credential_type, username: creds.username, password: creds.password });
        return built.supported ? { ok: true, app: built.value.app, params: built.value.params } : { ok: false, warning: built.reason };
      },
    });
  }

  syncServerUpdate(id: number, opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean }): Promise<SyncOutcome> {
    return this.syncResourceUpdate('server', id, opts, {
      load: () => serverDatabaseService.getServerById(id), basePort: (s) => s.port,
      push: async ({ pool, client, row: srv, currentMonitorId, effectiveHost, effectivePort, effectiveInterval }) => {
        const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
        const srvSecret = creds?.password;
        const built = buildServerMonitorParams({
          osType: srv.os_type, existingApp: srv.hertzbeat_app, host: effectiveHost, port: effectivePort,
          credentialType: srv.credential_type, username: creds?.username, password: opts.credentialsChanged ? srvSecret : undefined,
        });
        if (!built.supported) return this.failUpdateBuild(pool, 'server', id, currentMonitorId, built.reason);
        if (!currentMonitorId) {
          if (!srvSecret || !creds?.username) return { synced: false, syncStatus: srv.hertzbeat_sync_status ?? 'sync_failed', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' };
          const full = buildServerMonitorParams({ osType: srv.os_type, existingApp: srv.hertzbeat_app, host: effectiveHost, port: effectivePort, credentialType: srv.credential_type, username: creds.username, password: srvSecret });
          if (!full.supported) return { synced: false, syncStatus: 'sync_failed', warning: full.reason };
          return this.pushCreateOrDedup(pool, client, 'server', id, srv.label || srv.host, srv.hertzbeat_owner_key || randomUUID(), full.value.app, effectiveHost, effectivePort, effectiveInterval, full.value.params);
        }
        return this.pushUpdateExisting(pool, client, 'server', id, currentMonitorId, effectiveHost, effectivePort, built.value.params, Boolean(opts.credentialsChanged && srvSecret));
      },
    });
  }

  syncNetworkDeviceCreate(id: number, overrides: MonitorOverrideInput): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    return this.syncResourceCreate('network-device', id, overrides, {
      load: async () => (pool ? (await this.loadActiveNetworkDevice(pool, id)) as any : null),
      basePort: (row: any) => Number(row.snmp_port), defaultPort: 161, label: (row: any) => row.name || row.host,
      build: async (row: any, host, snmpPort) => {
        const built = buildNetworkMonitorParams({ vendor: row.vendor, existingApp: row.hertzbeat_app, host, snmpPort, credentials: await this.readSnmpCredentialsSafe(id) });
        return built.supported ? { ok: true, app: built.value.app, params: built.value.params } : { ok: false, warning: built.reason };
      },
    });
  }

  syncNetworkDeviceUpdate(id: number, opts: { overrides?: MonitorOverrideInput; credentialsChanged?: boolean; monitorRelevantChanged?: boolean }): Promise<SyncOutcome> {
    const pool = this.poolProvider();
    return this.syncResourceUpdate('network-device', id, opts, {
      load: async () => (pool ? (await this.loadActiveNetworkDevice(pool, id)) as any : null),
      basePort: (row: any) => Number(row.snmp_port),
      push: async ({ pool: p, client, row, currentMonitorId, effectiveHost, effectivePort, effectiveInterval }) => {
        const creds = await this.readSnmpCredentialsSafe(id);
        if (opts.credentialsChanged || !currentMonitorId || creds) {
          const built = buildNetworkMonitorParams({ vendor: (row as any).vendor, existingApp: (row as any).hertzbeat_app, host: effectiveHost, snmpPort: effectivePort, credentials: creds });
          if (!built.supported) return this.failUpdateBuild(p, 'network-device', id, currentMonitorId, built.reason);
          if (!currentMonitorId) {
            return this.pushCreateOrDedup(p, client, 'network-device', id, (row as any).name || row.host, row.hertzbeat_owner_key || randomUUID(), built.value.app, effectiveHost, effectivePort, effectiveInterval, built.value.params);
          }
          return this.pushUpdateExisting(p, client, 'network-device', id, currentMonitorId, effectiveHost, effectivePort, built.value.params, Boolean(opts.credentialsChanged), opts.credentialsChanged ? SNMP_CREDENTIAL_PARAM_FIELDS : undefined);
        }
        return this.pushUpdateExisting(p, client, 'network-device', id, currentMonitorId, effectiveHost, effectivePort, [
          { field: 'host', type: 1, paramValue: unbracketHost(effectiveHost) }, { field: 'port', type: 0, paramValue: String(effectivePort) },
        ], false);
      },
    });
  }

  private async removeRemoteMonitorIfNeeded(pool: Pool, monitorId: number | null, options: DeleteOptions): Promise<
    | { ok: true; deletedRemote: boolean; statusCode?: undefined; error?: undefined; forceLocalAllowed?: undefined }
    | { ok: false; deletedRemote?: false; statusCode: number; error: string; forceLocalAllowed?: boolean }
  > {
    const forceLocal = options.forceLocal === true;
    if (monitorId === null || options.deleteRemote === false) return { ok: true, deletedRemote: false };
    const bindingErr = await this.checkAlertRuleBindingError(pool, monitorId);
    if (bindingErr) return { ok: false, statusCode: 409, error: bindingErr };
    const remoteFail = () => forceLocal
      ? ({ ok: true as const, deletedRemote: false })
      : ({ ok: false as const, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true });
    const runtime = await this.resolveDbRuntime();
    if (!runtime) {
      if (forceLocal || (await this.runtimeManager.inspectConfigState()) === 'absent') return { ok: true, deletedRemote: false };
      return remoteFail();
    }
    const detail = await runtime.client.getMonitor(monitorId);
    if (detail.kind === 'not_found') return { ok: true, deletedRemote: true };
    if (detail.kind !== 'found') return remoteFail();
    if (!isAllowedHertzBeatApp(detail.data.monitor.app)) return { ok: false, statusCode: 409, error: 'HERTZBEAT_APP_NOT_DELETABLE' };
    const deleted = await runtime.client.deleteMonitors([monitorId]);
    if (deleted.kind !== 'found' && deleted.kind !== 'not_found') return remoteFail();
    this.invalidateUnclaimedCountsCache();
    return { ok: true, deletedRemote: true };
  }

  async deleteInstance(
    id: number, options: DeleteOptions = {},
    deleteLocal: (instanceId: number) => ReturnType<typeof instanceDatabaseService.deleteInstance> = (instanceId) => instanceDatabaseService.deleteInstance(instanceId),
  ): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    const toLifecycleState = (v: unknown): 'available' | 'deleting' | 'deleted' => v === 'available' || v === 'deleting' || v === 'deleted' ? v : 'deleting';
    let lastObservedState: 'available' | 'deleting' | 'deleted' = 'deleting';
    const readRow = async () => (await pool.execute<RowDataPacket[]>('SELECT id, lifecycle_state, hertzbeat_monitor_id FROM database_instances WHERE id = ? LIMIT 1', [id]))[0][0];
    return this.runWithMonitorLock<DeleteOutcome>(
      'instance', id,
      async () => { const peek = await readRow(); return { found: true, monitorId: peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null }; },
      async (peekMonitorId) => {
        const row = await readRow();
        if (row) lastObservedState = toLifecycleState(row.lifecycle_state);
        const monitorId = row?.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        if (monitorId !== null) {
          if (options.deleteRemote === false) {
            await this.setSyncColumns(pool, 'instance', id, { monitorId: null, app: null, syncStatus: 'none', ownerKey: null, boundAtMs: null, lastError: null });
            this.invalidateUnclaimedCountsCache();
          } else {
            const remote = await this.removeRemoteMonitorIfNeeded(pool, monitorId, options);
            if (!remote.ok) return { success: false, statusCode: remote.statusCode, error: remote.error, state: lastObservedState, reasons: [remote.error], forceLocalAllowed: remote.forceLocalAllowed };
          }
        }
        const res = await deleteLocal(id);
        if (res.success && monitorId !== null) this.invalidateUnclaimedCountsCache();
        return { success: res.success, statusCode: res.statusCode, error: res.error, state: res.state, reasons: res.reasons };
      },
      () => ({ success: false, statusCode: 404, error: '实例不存在' }),
      () => ({ success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED', state: lastObservedState, reasons: ['RESOURCE_STATE_CHANGED'] }),
    );
  }

  private async deleteManagedResource(kind: 'server' | 'network-device', id: number, options: DeleteOptions, spec: {
    selectSql: string; notFound: { statusCode: number; error: string }; precheck: (pool: Pool) => Promise<DeleteOutcome | null>;
    deleteLocal: () => Promise<{ success: boolean; error?: string }>; mapLocalErrorStatus: (error?: string) => number; afterSuccess?: (row: RowDataPacket) => void;
  }): Promise<DeleteOutcome> {
    const pool = this.requirePool();
    const table = tableForKind(kind);
    return this.runWithMonitorLock<DeleteOutcome>(
      kind, id,
      async () => {
        const [[peek]] = await pool.execute<RowDataPacket[]>(`SELECT id, hertzbeat_monitor_id FROM ${table} WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1`, [id]);
        return { found: true, monitorId: peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null };
      },
      async (peekMonitorId) => {
        const [[row]] = await pool.execute<RowDataPacket[]>(spec.selectSql, [id]);
        if (!row) return { success: false, ...spec.notFound };
        const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        const precheckError = await spec.precheck(pool);
        if (precheckError) return precheckError;
        const remote = await this.removeRemoteMonitorIfNeeded(pool, monitorId, options);
        if (!remote.ok) return { success: false, statusCode: remote.statusCode, error: remote.error, forceLocalAllowed: remote.forceLocalAllowed };
        const res = await spec.deleteLocal();
        if (!res.success) {
          if (remote.deletedRemote && monitorId !== null) {
            await this.setSyncColumns(pool, kind, id, { syncStatus: 'remote_missing', lastError: 'MONITOR_DELETED_LOCAL_FAILED', expectedMonitorId: monitorId }).catch(() => undefined);
          }
          return { success: false, statusCode: spec.mapLocalErrorStatus(res.error), error: res.error };
        }
        spec.afterSuccess?.(row);
        if (monitorId !== null) this.invalidateUnclaimedCountsCache();
        return { success: true };
      },
      () => ({ success: false, ...spec.notFound }),
      () => ({ success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED' }),
    );
  }

  deleteServer(id: number, options: DeleteOptions = {}, deleteLocal: (serverId: number) => ReturnType<typeof serverDatabaseService.deleteServer> = (serverId) => serverDatabaseService.deleteServer(serverId)): Promise<DeleteOutcome> {
    return this.deleteManagedResource('server', id, options, {
      selectSql: "SELECT id, hertzbeat_monitor_id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
      notFound: { statusCode: 400, error: '服务器不存在' },
      precheck: async (pool) => {
        if (await hasActiveServerRelations(pool, id)) return { success: false, statusCode: 409, error: 'SERVER_HAS_INSTANCE_RELATIONS' };
        const [reports] = await pool.execute<RowDataPacket[]>('SELECT id FROM reports WHERE server_id = ? LIMIT 1', [id]);
        return reports.length > 0 ? { success: false, statusCode: 409, error: SERVER_HAS_HISTORICAL_REPORTS } : null;
      },
      deleteLocal: () => deleteLocal(id),
      mapLocalErrorStatus: (err) => (err === 'SERVER_HAS_INSTANCE_RELATIONS' || err === SERVER_HAS_HISTORICAL_REPORTS ? 409 : 400),
      afterSuccess: (row) => revokeServerSshSessions({ host: row.host, port: row.port, credential_type: row.credential_type, host_key_fingerprint: row.host_key_fingerprint }),
    });
  }

  deleteNetworkDevice(id: number, options: DeleteOptions = {}, deleteLocal: (deviceId: number) => ReturnType<typeof networkDeviceDatabaseService.deleteDevice> = (deviceId) => networkDeviceDatabaseService.deleteDevice(deviceId)): Promise<DeleteOutcome> {
    return this.deleteManagedResource('network-device', id, options, {
      selectSql: "SELECT id, hertzbeat_monitor_id FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1",
      notFound: { statusCode: 404, error: '网络设备不存在' },
      precheck: async (pool) => {
        const [rels] = await pool.execute<RowDataPacket[]>(
          `SELECT id FROM resource_relations WHERE ((source_type = 'network_device' AND source_id = ?) OR (target_type = 'network_device' AND target_id = ?)) AND (valid_until IS NULL OR valid_until > NOW(6)) LIMIT 1`,
          [id, id],
        );
        return rels.length > 0 ? { success: false, statusCode: 409, error: 'NETWORK_DEVICE_HAS_RELATIONS' } : null;
      },
      deleteLocal: () => deleteLocal(id),
      mapLocalErrorStatus: (err) => (err === '网络设备不存在' ? 404 : err === 'NETWORK_DEVICE_HAS_RELATIONS' ? 409 : 400),
    });
  }

  private assertHumanUnboundedActor(actor: ActorContext): void {
    if (actor.principalKind === 'service' || actor.resourceBoundary) throw new InventoryActionError(403, 'FORBIDDEN');
  }

  private assertResourceWritePermission(actor: ActorContext, kind: HertzBeatResourceKind, resourceId?: number, options?: { requireManage?: boolean }): void {
    const perms = new Set(actor.permissions), isAdmin = isRoleAdmin(actor);
    if (kind === 'instance') {
      if (resourceId !== undefined) {
        const required = options?.requireManage ? 'instance:manage' : 'instance:update';
        if ((!isAdmin && !hasPermission(perms, required)) || !hasInstanceAccess(actor, resourceId, 'read-write')) throw new InventoryActionError(403, 'FORBIDDEN');
      } else if (!isAdmin && !(hasPermission(perms, 'instance:create') && hasPermission(perms, 'instance:manage'))) {
        throw new InventoryActionError(403, 'FORBIDDEN');
      }
      return;
    }
    const perm = kind === 'server' ? 'servers:manage' : 'network_devices:manage';
    if (!isAdmin && !hasPermission(perms, perm)) throw new InventoryActionError(403, 'FORBIDDEN');
  }

  private async isMonitorBoundAnywhere(executor: Pick<Pool, 'execute'>, monitorId: number): Promise<boolean> {
    const [rows] = await executor.execute<RowDataPacket[]>(
      `SELECT 1 AS hit FROM database_instances WHERE hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted'
       UNION ALL SELECT 1 AS hit FROM servers WHERE hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted'
       UNION ALL SELECT 1 AS hit FROM network_devices WHERE hertzbeat_monitor_id = ? AND lifecycle_state <> 'deleted' LIMIT 1`,
      [monitorId, monitorId, monitorId],
    );
    return rows.length > 0;
  }

  private canManageKind(actor: ActorContext, kind: HertzBeatResourceKind): boolean {
    if (isRoleAdmin(actor)) return true;
    const perms = new Set(actor.permissions);
    return hasPermission(perms, kind === 'instance' ? 'instance:manage' : kind === 'server' ? 'servers:manage' : 'network_devices:manage');
  }

  private manageableKinds(actor: ActorContext): HertzBeatResourceKind[] {
    return ALL_RESOURCE_KINDS.filter((kind) => this.canManageKind(actor, kind));
  }

  private async resolveEnabledDbRuntime(): Promise<DbRuntime> {
    let runtime: DbRuntime | null;
    try { runtime = await this.resolveDbRuntime(); } catch { this.invalidateUnclaimedCountsCache(); throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE'); }
    if (!runtime) {
      this.invalidateUnclaimedCountsCache();
      const state = await this.runtimeManager.inspectConfigState().catch(() => 'error' as const);
      throw new InventoryActionError(state === 'error' ? 503 : 409, state === 'error' ? 'HERTZBEAT_CONFIG_UNAVAILABLE' : 'HERTZBEAT_NOT_ENABLED');
    }
    return runtime;
  }

  private async listUnclaimedForKinds(
    actor: ActorContext, runtime: DbRuntime, pool: Pool, kinds: readonly HertzBeatResourceKind[],
    options: { includePaused: boolean; includeCandidates: boolean; normalizeUpstreamError: boolean },
  ): Promise<UnclaimedMonitorItem[]> {
    const kindSet = new Set(kinds);
    const apps = ALLOWED_HERTZBEAT_APPS.filter((app) => kindSet.has(appResourceKind(app)));
    const [boundRows] = await pool.execute<RowDataPacket[]>(
      `SELECT hertzbeat_monitor_id AS mid FROM database_instances WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
       UNION SELECT hertzbeat_monitor_id AS mid FROM servers WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
       UNION SELECT hertzbeat_monitor_id AS mid FROM network_devices WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'`,
    );
    const boundIds = new Set(boundRows.map((r) => Number(r.mid)));

    const candidateMap: Record<HertzBeatResourceKind, RowDataPacket[]> = { instance: [], server: [], 'network-device': [] };
    if (options.includeCandidates) {
      const queries: Array<[HertzBeatResourceKind, string]> = [
        ['instance', "SELECT id, name, host, port FROM database_instances WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL"],
        ['server', "SELECT id, COALESCE(label, host) AS name, host, port FROM servers WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL"],
        ['network-device', "SELECT id, name, host, snmp_port AS port FROM network_devices WHERE lifecycle_state = 'available' AND hertzbeat_monitor_id IS NULL"],
      ];
      await Promise.all(queries.map(async ([k, sql]) => {
        if (kindSet.has(k)) candidateMap[k] = (await pool.execute<RowDataPacket[]>(sql))[0];
      }));
    }

    const items: UnclaimedMonitorItem[] = [];
    for (const app of apps) {
      let listed: Awaited<ReturnType<HertzBeatClient['listMonitorsByApp']>>;
      try { listed = await runtime.client.listMonitorsByApp(app); }
      catch { throw new InventoryActionError(options.normalizeUpstreamError ? 503 : 502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'); }
      if (listed.kind !== 'found') {
        if (options.normalizeUpstreamError) {
          throw new InventoryActionError(listed.kind === 'auth_failed' ? 502 : 503, listed.kind === 'auth_failed' ? 'HERTZBEAT_AUTH_FAILED' : 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
        }
        throw new InventoryActionError(502, resultErrorCode(listed));
      }
      const kind = appResourceKind(app);
      for (const m of listed.data) {
        if (!m || !isPositiveInt(m.id) || boundIds.has(m.id) || (typeof m.app === 'string' && m.app !== app)) continue;
        const status = typeof m.status === 'number' ? m.status : 0;
        if (!options.includePaused && status === 0) continue;
        const instance = typeof m.instance === 'string' ? m.instance : '';
        const candidates = options.includeCandidates
          ? candidateMap[kind]
              .filter((r) => (kind !== 'instance' || hasInstanceAccess(actor, Number(r.id), 'read-write')) && formatMonitorInstance(String(r.host), Number(r.port)) === instance)
              .map((r) => ({ id: Number(r.id), name: String(r.name), host: String(r.host), port: Number(r.port) }))
          : [];
        items.push({
          monitorId: m.id, app, resourceKind: kind, name: typeof m.name === 'string' ? m.name : `${app}-${m.id}`,
          instance, status, intervals: typeof m.intervals === 'number' ? m.intervals : DEFAULT_COLLECTION_INTERVAL,
          hasSlideOwner: hasAnySlideOwnerLabel(m.labels), candidates,
        });
      }
    }
    return items.sort((a, b) => a.monitorId - b.monitorId);
  }

  async listUnclaimed(actor: ActorContext, options: { includePaused?: boolean } = {}): Promise<UnclaimedMonitorItem[]> {
    this.assertHumanUnboundedActor(actor);
    const perms = new Set(actor.permissions), isAdmin = isRoleAdmin(actor);
    const kinds: HertzBeatResourceKind[] = [
      ...(isAdmin || (hasPermission(perms, 'instance:create') && hasPermission(perms, 'instance:manage')) ? ['instance' as const] : []),
      ...(isAdmin || hasPermission(perms, 'servers:manage') ? ['server' as const] : []),
      ...(isAdmin || hasPermission(perms, 'network_devices:manage') ? ['network-device' as const] : []),
    ];
    if (!kinds.length) throw new InventoryActionError(403, 'FORBIDDEN');
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    return this.listUnclaimedForKinds(actor, runtime, this.requirePool(), kinds, { includePaused: Boolean(options.includePaused), includeCandidates: true, normalizeUpstreamError: false });
  }

  async getUnclaimedCounts(actor: ActorContext): Promise<UnclaimedCounts> {
    this.assertHumanUnboundedActor(actor);
    const kinds = this.manageableKinds(actor);
    if (!kinds.length) throw new InventoryActionError(403, 'FORBIDDEN');
    const runtime = await this.resolveEnabledDbRuntime();
    const pool = this.requirePool('HERTZBEAT_INVENTORY_UNAVAILABLE');
    const sourceId = runtime.sourceId ?? '';
    if (this.unclaimedCountsSourceId !== sourceId) { this.unclaimedCountsCache.clear(); this.unclaimedCountsSourceId = sourceId; }

    const now = this.now(), result: UnclaimedCounts = {}, missingKinds: HertzBeatResourceKind[] = [];
    for (const kind of kinds) {
      const cached = this.unclaimedCountsCache.get(kind);
      if (cached && cached.expiresAt > now) result[kind] = { ...cached.count };
      else missingKinds.push(kind);
    }
    if (!missingKinds.length) return result;

    const generation = this.unclaimedCountsGeneration;
    const items = await this.listUnclaimedForKinds(actor, runtime, pool, missingKinds, { includePaused: true, includeCandidates: false, normalizeUpstreamError: true });
    const fresh = new Map<HertzBeatResourceKind, UnclaimedKindCount>(missingKinds.map((k) => [k, { total: 0, paused: 0 }]));
    for (const item of items) {
      const entry = fresh.get(item.resourceKind);
      if (entry) { entry.total += 1; if (item.status === 0) entry.paused += 1; }
    }
    const expiresAt = this.now() + UNCLAIMED_COUNTS_CACHE_TTL_MS;
    const canStore = this.unclaimedCountsGeneration === generation && this.unclaimedCountsSourceId === sourceId;
    for (const kind of missingKinds) {
      const count = fresh.get(kind) ?? { total: 0, paused: 0 };
      if (canStore) this.unclaimedCountsCache.set(kind, { count: { ...count }, expiresAt });
      result[kind] = { ...count };
    }
    return result;
  }

  async deleteUnclaimedMonitor(actor: ActorContext, monitorId: number, clientIp = '127.0.0.1'): Promise<DeleteUnclaimedOutcome> {
    this.assertHumanUnboundedActor(actor);
    if (!isPositiveInt(monitorId)) throw new InventoryActionError(400, 'MONITOR_ID_INVALID');
    if (!this.manageableKinds(actor).length) throw new InventoryActionError(403, 'FORBIDDEN');
    const runtime = await this.resolveEnabledDbRuntime();
    const pool = this.requirePool('HERTZBEAT_INVENTORY_UNAVAILABLE');

    return this.mutex.runExclusive([`monitor:${monitorId}`], async () => {
      let detailRes: Awaited<ReturnType<HertzBeatClient['getMonitor']>>;
      try { detailRes = await runtime.client.getMonitor(monitorId); } catch { throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'); }
      if (detailRes.kind === 'not_found') throw new InventoryActionError(404, 'MONITOR_NOT_FOUND');
      if (detailRes.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (detailRes.kind !== 'found') throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');

      const monitor = detailRes.data.monitor;
      if (!isAllowedHertzBeatApp(monitor.app)) throw new InventoryActionError(409, 'HERTZBEAT_APP_NOT_DELETABLE');
      const resourceKind = appResourceKind(monitor.app);
      if (!this.canManageKind(actor, resourceKind)) throw new InventoryActionError(403, 'FORBIDDEN');
      if (await this.isMonitorBoundAnywhere(pool, monitorId)) throw new InventoryActionError(409, 'MONITOR_ALREADY_BOUND');
      const bindingErr = await this.checkAlertRuleBindingError(pool, monitorId);
      if (bindingErr) throw new InventoryActionError(409, bindingErr);

      let deleted: Awaited<ReturnType<HertzBeatClient['deleteMonitors']>>;
      try { deleted = await runtime.client.deleteMonitors([monitorId]); }
      catch { this.invalidateUnclaimedCountsCache(); throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'); }
      if (deleted.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      if (deleted.kind !== 'found') {
        this.invalidateUnclaimedCountsCache();
        throw new InventoryActionError(deleted.kind === 'not_found' ? 404 : 503, deleted.kind === 'not_found' ? 'MONITOR_NOT_FOUND' : 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      }

      this.invalidateUnclaimedCountsCache();
      await auditLogManager.logConfigChange({
        userId: String(actor.userId), username: actor.username, configKey: `hertzbeat.unclaimed.delete.${resourceKind}`,
        oldValue: null, newValue: { monitorId, app: monitor.app, name: typeof monitor.name === 'string' ? monitor.name.slice(0, 200) : '', sourceId: runtime.sourceId, resourceKind }, clientIp,
      }).catch(() => undefined);
      return { deleted: true, monitorId, app: monitor.app, resourceKind };
    });
  }

  async adoptMonitor(actor: ActorContext, input: AdoptMonitorInput, clientIp = '127.0.0.1'): Promise<{ resourceKind: HertzBeatResourceKind; resourceId: number; monitorId: number; app: HertzBeatMetricApp }> {
    this.assertHumanUnboundedActor(actor);
    if (!isPositiveInt(input.monitorId)) throw new InventoryActionError(400, 'MONITOR_ID_INVALID');
    if (input.mode !== 'create' && input.mode !== 'link') throw new InventoryActionError(400, 'ADOPT_MODE_INVALID');
    if (!ALL_RESOURCE_KINDS.includes(input.resourceKind)) throw new InventoryActionError(400, 'RESOURCE_KIND_INVALID');
    if ((['name', 'host', 'description', 'label', 'site'] as const).some((k) => input[k] !== undefined && typeof input[k] !== 'string')) throw new InventoryActionError(400, 'HERTZBEAT_ADOPT_INVALID');
    if (input.environment !== undefined && !['development', 'testing', 'staging', 'production'].includes(input.environment)) throw new InventoryActionError(400, 'HERTZBEAT_ADOPT_INVALID');
    if (input.mode === 'link') {
      if (!isPositiveInt(input.resourceId)) throw new InventoryActionError(400, 'RESOURCE_ID_INVALID');
      this.assertResourceWritePermission(actor, input.resourceKind, input.resourceId, { requireManage: true });
    } else this.assertResourceWritePermission(actor, input.resourceKind);

    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool();
    const locks = input.mode === 'link' ? [`monitor:${input.monitorId}`, `resource:${input.resourceKind}:${input.resourceId}`] : [`monitor:${input.monitorId}`];

    return this.mutex.runExclusive(locks, async () => {
      if (await this.isMonitorBoundAnywhere(pool, input.monitorId)) throw new InventoryActionError(409, 'MONITOR_ALREADY_BOUND');
      const detailRes = await runtime.client.getMonitor(input.monitorId);
      if (detailRes.kind === 'not_found') throw new InventoryActionError(404, 'MONITOR_NOT_FOUND');
      if (detailRes.kind !== 'found') throw new InventoryActionError(502, resultErrorCode(detailRes));
      const info: AdoptableMonitorInfo | null = extractAdoptableMonitorInfo(detailRes.data);
      if (!info) throw new InventoryActionError(400, 'MONITOR_UNSUPPORTED_OR_INCOMPLETE');
      if (info.resourceKind !== input.resourceKind) throw new InventoryActionError(400, 'RESOURCE_KIND_MISMATCH');
      if (info.app === 'oracle' && !info.database) throw new InventoryActionError(400, 'ORACLE_DATABASE_REQUIRED');
      if (formatMonitorInstance(info.host, info.port).length > MAX_MONITOR_INSTANCE_LENGTH) throw new InventoryActionError(400, 'MONITOR_INSTANCE_TOO_LONG');

      let slideHost = info.host, slidePort = info.port, vendor: 'huawei' | 'cisco' | undefined, peekLinkHost: string | null = null;
      const infoDbType = isDatabaseApp(info.app) ? databaseTypeForApp(info.app) : undefined;
      if (input.mode === 'create') {
        if (input.host?.trim()) {
          const parsedHost = unbracketHost(input.host.trim());
          if (!parsedHost) throw new InventoryActionError(400, 'HERTZBEAT_ADOPT_INVALID');
          slideHost = parsedHost;
        }
        if (input.port !== undefined) {
          if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) throw new InventoryActionError(400, 'RESOURCE_PORT_INVALID');
          slidePort = input.port;
        }
        if (info.resourceKind === 'network-device') {
          if (input.vendor !== 'huawei' && input.vendor !== 'cisco') throw new InventoryActionError(400, 'NETWORK_DEVICE_VENDOR_REQUIRED');
          if (info.app === 'huawei_switch' && input.vendor !== 'huawei') throw new InventoryActionError(400, 'NETWORK_DEVICE_VENDOR_MISMATCH');
          vendor = input.vendor;
          try { slideHost = validateNetworkHost(slideHost); } catch { throw new InventoryActionError(400, 'NETWORK_DEVICE_HOST_INVALID'); }
        }
        const denyCode = info.resourceKind === 'instance' ? 'DB_TARGET_DENIED' : info.resourceKind === 'server' ? 'SERVER_TARGET_DENIED' : 'NETWORK_DEVICE_TARGET_DENIED';
        try { await this.authorizeTarget(info.resourceKind, slideHost, slidePort, infoDbType); } catch { throw new InventoryActionError(400, denyCode); }
        if (unbracketHost(info.host).toLowerCase() !== unbracketHost(slideHost).toLowerCase()) {
          await this.validateMonitorHost(info.resourceKind, info.host, info.port, runtime.allowedMonitorHosts, infoDbType);
        }
      } else {
        const peekPortCol = info.resourceKind === 'network-device' ? 'snmp_port' : 'port';
        const [[peekTarget]] = await pool.execute<RowDataPacket[]>(`SELECT host, ${peekPortCol} AS port FROM ${tableForKind(info.resourceKind)} WHERE id = ?${AVAILABLE_FILTER} LIMIT 1`, [input.resourceId!]);
        if (!peekTarget) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
        peekLinkHost = String(peekTarget.host);
        const hostMatches = unbracketHost(info.host).toLowerCase() === unbracketHost(peekLinkHost).toLowerCase();
        if (info.resourceKind === 'instance' && !hasUnrestrictedInstanceAccess(actor) && (!hostMatches || info.port !== Number(peekTarget.port))) {
          throw new InventoryActionError(403, 'FORBIDDEN');
        }
        if (!hostMatches) await this.validateMonitorHost(info.resourceKind, info.host, info.port, runtime.allowedMonitorHosts, infoDbType);
      }

      const conn = await pool.getConnection();
      const bindSql = (table: string) =>
        `UPDATE ${table} SET hertzbeat_monitor_id = ?, hertzbeat_app = ?, hertzbeat_sync_status = 'synced', hertzbeat_owner_key = NULL, hertzbeat_monitor_host = ?, hertzbeat_monitor_port = ?, hertzbeat_collection_interval = ?, hertzbeat_bound_at_ms = 1, hertzbeat_last_error = NULL WHERE id = ?`;
      try {
        await conn.beginTransaction();
        if (await this.isMonitorBoundAnywhere(conn, info.monitorId)) throw new InventoryActionError(409, 'MONITOR_ALREADY_BOUND');
        const storedInterval = info.scheduleType === 'interval' && info.intervals !== null && info.intervals >= 1 && info.intervals <= 86_400 ? info.intervals : DEFAULT_COLLECTION_INTERVAL;
        let resourceId: number;
        if (input.mode === 'create') {
          const monitorHost = info.host !== slideHost ? info.host : null, monitorPort = info.port !== slidePort ? info.port : null;
          const name = (input.name?.trim() || info.name).slice(0, 100);
          if (info.resourceKind === 'instance') {
            const created = await instanceDatabaseService.createInstance({
              name, environment: input.environment ?? 'production', db_type: databaseTypeForApp(info.app as 'mysql' | 'postgresql' | 'oracle' | 'dm'),
              host: slideHost, port: slidePort, username: '', password: '', database_name: info.database ?? '', description: input.description, created_by: actor.userId,
            }, conn);
            if (!created.success || !created.instanceId) throw new InventoryActionError(409, created.error || 'RESOURCE_CREATE_CONFLICT');
            resourceId = created.instanceId;
            await conn.execute(bindSql('database_instances'), [info.monitorId, info.app, monitorHost, monitorPort, storedInterval, resourceId]);
            if (!hasUnrestrictedInstanceAccess(actor)) {
              await conn.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')", [actor.userId, resourceId]);
            }
          } else if (info.resourceKind === 'server') {
            const osType = info.app === 'ubuntu' ? 'ubuntu' : info.app === 'centos' ? 'centos' : 'rhel';
            const [res] = await conn.execute(
              `INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, collection_enabled, environment, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval, hertzbeat_bound_at_ms)
               VALUES (?, ?, ?, ?, 'password', '', 1, ?, ?, ?, 'synced', NULL, ?, ?, ?, 1)`,
              [slideHost, slidePort, (input.label?.trim() || name).slice(0, 128), osType, input.environment ?? null, info.monitorId, info.app, monitorHost, monitorPort, storedInterval],
            ) as [{ insertId: number }, unknown];
            resourceId = Number(res.insertId);
          } else {
            const [res] = await conn.execute(
              `INSERT INTO network_devices (name, label, host, site, vendor, snmp_port, ssh_port, collection_enabled, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval, hertzbeat_bound_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, 22, 1, ?, ?, 'synced', NULL, ?, ?, ?, 1)`,
              [name, input.label?.trim().slice(0, 128) || null, slideHost, input.site?.trim().slice(0, 128) || null, vendor!, slidePort, info.monitorId, info.app, monitorHost, monitorPort, storedInterval],
            ) as [{ insertId: number }, unknown];
            resourceId = Number(res.insertId);
          }
        } else {
          resourceId = input.resourceId!;
          const table = tableForKind(info.resourceKind);
          const [[target]] = await conn.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ?${AVAILABLE_FILTER} FOR UPDATE`, [resourceId]);
          if (!target) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
          if (target.hertzbeat_monitor_id != null || (target.hertzbeat_sync_status && target.hertzbeat_sync_status !== 'none')) throw new InventoryActionError(409, 'RESOURCE_ALREADY_BOUND');
          if (info.resourceKind === 'instance' && target.db_type !== databaseTypeForApp(info.app as 'mysql' | 'postgresql' | 'oracle' | 'dm')) throw new InventoryActionError(400, 'DATABASE_TYPE_MISMATCH');
          if (info.resourceKind === 'network-device' && info.app === 'huawei_switch' && target.vendor !== 'huawei') throw new InventoryActionError(400, 'NETWORK_DEVICE_VENDOR_MISMATCH');
          const finalHost = String(target.host), finalPort = Number(info.resourceKind === 'network-device' ? target.snmp_port : target.port);
          if (peekLinkHost !== null && finalHost !== peekLinkHost) throw new InventoryActionError(409, 'RESOURCE_STATE_CHANGED');
          if (info.resourceKind === 'instance' && !hasUnrestrictedInstanceAccess(actor) && (unbracketHost(info.host).toLowerCase() !== unbracketHost(finalHost).toLowerCase() || info.port !== finalPort)) {
            throw new InventoryActionError(403, 'FORBIDDEN');
          }
          await conn.execute(bindSql(table), [info.monitorId, info.app, info.host !== finalHost ? info.host : null, info.port !== finalPort ? info.port : null, storedInterval, resourceId]);
        }
        await conn.commit();
        this.invalidateUnclaimedCountsCache();
        await auditLogManager.logConfigChange({
          userId: String(actor.userId), username: actor.username, configKey: `hertzbeat.adopt.${info.resourceKind}`,
          oldValue: null, newValue: { mode: input.mode, resourceId, monitorId: info.monitorId, app: info.app }, clientIp,
        }).catch(() => undefined);
        return { resourceKind: info.resourceKind, resourceId, monitorId: info.monitorId, app: info.app };
      } catch (error: any) {
        await conn.rollback().catch(() => undefined);
        if (error instanceof InventoryActionError) throw error;
        if (error?.code === 'ER_DUP_ENTRY') throw new InventoryActionError(409, 'RESOURCE_OR_MONITOR_CONFLICT');
        throw new InventoryActionError(500, 'ADOPT_FAILED');
      } finally { conn.release(); }
    });
  }

  async syncResource(actor: ActorContext, kind: HertzBeatResourceKind, id: number): Promise<SyncOutcome & { taskStatus?: 'up' | 'down' | 'paused' | 'unknown' }> {
    this.assertHumanUnboundedActor(actor);
    this.assertResourceWritePermission(actor, kind, id);
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool(), table = tableForKind(kind);

    type ProbeDecision =
      | { action: 'done'; result: SyncOutcome & { taskStatus?: 'up' | 'down' | 'paused' | 'unknown' } }
      | { action: 'create' }
      | { action: 'update'; retryCredentials: boolean; taskStatus?: 'up' | 'down' | 'paused' | 'unknown' };

    const decision = await this.runWithMonitorLock<ProbeDecision>(
      kind, id,
      async () => {
        const [[peek]] = await pool.execute<RowDataPacket[]>(`SELECT id, hertzbeat_monitor_id FROM ${table} WHERE id = ?${AVAILABLE_FILTER} LIMIT 1`, [id]);
        return { found: Boolean(peek), monitorId: peek?.hertzbeat_monitor_id != null ? Number(peek.hertzbeat_monitor_id) : null };
      },
      async (peekMonitorId) => {
        const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ?${AVAILABLE_FILTER} LIMIT 1`, [id]);
        if (!row) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
        const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
        if (monitorId !== null && monitorId !== peekMonitorId) return 'retry';
        const status = (row.hertzbeat_sync_status ?? 'none') as HertzBeatSyncStatus;
        if (monitorId === null) return status === 'none' ? { action: 'create' } : { action: 'update', retryCredentials: true };
        const detail = await runtime.client.getMonitor(monitorId);
        if (detail.kind === 'not_found') {
          await this.setSyncColumns(pool, kind, id, { syncStatus: 'remote_missing', lastError: 'MONITOR_NOT_FOUND', expectedMonitorId: monitorId });
          return { action: 'done', result: { synced: false, syncStatus: 'remote_missing', monitorId, warning: 'MONITOR_NOT_FOUND' } };
        }
        if (detail.kind !== 'found') return { action: 'done', result: { synced: false, syncStatus: status, monitorId, warning: resultErrorCode(detail), taskStatus: 'unknown' } };
        const s = detail.data.monitor.status;
        const taskStatus: 'up' | 'down' | 'paused' | 'unknown' = s === 1 ? 'up' : s === 2 ? 'down' : s === 0 ? 'paused' : 'unknown';
        if (status === 'sync_failed') {
          return { action: 'update', retryCredentials: Boolean(row.hertzbeat_owner_key) || (typeof row.hertzbeat_last_error === 'string' && row.hertzbeat_last_error.startsWith('CREDENTIAL_')), taskStatus };
        }
        if (status !== 'synced') await this.setSyncColumns(pool, kind, id, { syncStatus: 'synced', lastError: null, expectedMonitorId: monitorId });
        return { action: 'done', result: { synced: true, syncStatus: 'synced', monitorId, taskStatus } };
      },
      () => { throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND'); },
      () => { throw new InventoryActionError(409, 'RESOURCE_STATE_CHANGED'); },
    );
    if (decision.action === 'done') return decision.result;
    if (decision.action === 'create') {
      const empty: MonitorOverrideInput = { hasOverrideChange: false, hostOrPortChanged: false };
      return kind === 'instance' ? this.syncInstanceCreate(id, empty) : kind === 'server' ? this.syncServerCreate(id, empty) : this.syncNetworkDeviceCreate(id, empty);
    }
    const updateOpts = { monitorRelevantChanged: true, credentialsChanged: decision.retryCredentials };
    const updated = kind === 'instance' ? await this.syncInstanceUpdate(id, updateOpts)
      : kind === 'server' ? await this.syncServerUpdate(id, updateOpts)
      : await this.syncNetworkDeviceUpdate(id, updateOpts);
    return { ...updated, ...(decision.taskStatus ? { taskStatus: decision.taskStatus } : {}) };
  }

  async rebuildResource(actor: ActorContext, kind: HertzBeatResourceKind, id: number): Promise<SyncOutcome> {
    this.assertHumanUnboundedActor(actor);
    this.assertResourceWritePermission(actor, kind, id);
    const runtime = await this.resolveDbRuntime();
    if (!runtime) throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    const pool = this.requirePool(), table = tableForKind(kind);

    return this.mutex.runExclusive([`resource:${kind}:${id}`], async () => {
      const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT * FROM ${table} WHERE id = ?${AVAILABLE_FILTER} LIMIT 1`, [id]);
      if (!row) throw new InventoryActionError(404, 'RESOURCE_NOT_FOUND');
      if (row.hertzbeat_sync_status !== 'remote_missing') throw new InventoryActionError(409, 'REBUILD_REQUIRES_REMOTE_MISSING');
      const effectiveHost = row.hertzbeat_monitor_host || row.host;
      const effectivePort = Number(row.hertzbeat_monitor_port ?? (kind === 'network-device' ? row.snmp_port : row.port));
      const label = String(kind === 'instance' ? row.name : kind === 'server' ? (row.label || row.host) : (row.name || row.host));
      let built: ReturnType<typeof buildDatabaseMonitorParams>;
      if (kind === 'instance') {
        const pw = await instanceDatabaseService.getInstancePassword(id).catch(() => null);
        if (!row.username || !pw?.trim()) throw new InventoryActionError(400, 'CREDENTIAL_REQUIRED_FOR_REBUILD');
        built = buildDatabaseMonitorParams({ dbType: row.db_type, host: effectiveHost, port: effectivePort, databaseName: row.database_name, username: row.username, password: pw });
      } else if (kind === 'server') {
        const creds = await serverDatabaseService.getDecryptedCredentials(id).catch(() => null);
        if (!creds?.username || row.credential_type !== 'password' || !creds.password) throw new InventoryActionError(400, 'CREDENTIAL_REQUIRED_FOR_REBUILD');
        built = buildServerMonitorParams({ osType: row.os_type, existingApp: row.hertzbeat_app, host: effectiveHost, port: effectivePort, credentialType: row.credential_type, username: creds.username, password: creds.password });
      } else {
        built = buildNetworkMonitorParams({ vendor: row.vendor, existingApp: row.hertzbeat_app, host: effectiveHost, snmpPort: effectivePort, credentials: await this.readSnmpCredentialsSafe(id) });
        if (!built.supported) throw new InventoryActionError(400, 'CREDENTIAL_REQUIRED_FOR_REBUILD');
      }
      if (!built.supported) throw new InventoryActionError(400, built.reason);
      await this.validateMonitorHost(kind, row.hertzbeat_monitor_host, effectivePort, runtime.allowedMonitorHosts, row.db_type);
      const freshOwner = randomUUID();
      await this.setSyncColumns(pool, kind, id, { monitorId: null, ownerKey: freshOwner, syncStatus: 'creating', lastError: null });
      const rawInterval = Number(row.hertzbeat_collection_interval ?? DEFAULT_COLLECTION_INTERVAL);
      const interval = Number.isInteger(rawInterval) && rawInterval >= 10 && rawInterval <= 86_400 ? rawInterval : DEFAULT_COLLECTION_INTERVAL;
      return this.pushCreateOrDedup(pool, runtime.client, kind, id, label, freshOwner, built.value.app, effectiveHost, effectivePort, interval, built.value.params);
    });
  }
}

export const managedInventoryService = new ManagedInventoryService();
