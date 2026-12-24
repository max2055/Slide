import type { Pool, RowDataPacket } from 'mysql2/promise';
import { auditLogManager } from '../../audit/audit-log.js';
import { dbConnection } from '../../db-connection.js';
import { alertRuleBindingsService } from './alert-rule-bindings-service.js';
import { formatMonitorInstance, isAllowedHertzBeatApp, MAX_MONITOR_INSTANCE_LENGTH } from './app-profiles.js';
import type { HertzBeatBinding, HertzBeatMetricApp, HertzBeatResourceKind } from './bindings.js';
import { HertzBeatClient } from './client.js';
import { hertzBeatConfigService, type HertzBeatConfigExecutor, type HertzBeatConfigService, type StoredHertzBeatConfig } from './config-service.js';
import { createDirectHertzBeatReader, createDirectHertzBeatReaderCache, type DirectHertzBeatReaderCache } from './direct-reader.js';
import { resolveAlertRuleBindings } from './events-source.js';
import { createHertzBeatPinnedFetch, type CreateHertzBeatPinnedFetchOptions, type HertzBeatPinnedFetchHandle } from './pinned-fetch.js';
import type { HertzBeatReader } from './transport.js';

export type HertzBeatSyncStatus = 'none' | 'creating' | 'synced' | 'remote_missing' | 'sync_failed';
export interface ActiveHertzBeatRuntime {
  mode: 'db'; sourceId: string; apiOrigin?: string; uiOrigin?: string; viewerOrigin?: string;
  allowedMonitorHosts: readonly string[]; client?: HertzBeatClient; readonly readCache?: DirectHertzBeatReaderCache;
  reader: HertzBeatReader; createReader(signal?: AbortSignal): HertzBeatReader;
  bindings(executor?: HertzBeatConfigExecutor): Promise<readonly HertzBeatBinding[]>;
}

const DEFAULT_MANAGED_REVISION = '1970-01-01T00:00:00Z';
interface ResourceBindingRow extends RowDataPacket {
  id: number | string; host: string; port: number | string; database_name?: string | null;
  hertzbeat_monitor_id: number | string; hertzbeat_app: string | null;
  hertzbeat_monitor_host: string | null; hertzbeat_monitor_port: number | string | null; hertzbeat_bound_at_ms: number | string | null;
}

function buildBindingFromRow(sourceId: string, resourceKind: HertzBeatResourceKind, row: ResourceBindingRow): HertzBeatBinding | null {
  const resourceId = Number(row.id), monitorId = Number(row.hertzbeat_monitor_id), resourcePort = Number(row.port);
  const monitorPort = row.hertzbeat_monitor_port != null ? Number(row.hertzbeat_monitor_port) : resourcePort;
  const resourceHost = typeof row.host === 'string' ? row.host.trim() : '';
  const monitorHost = typeof row.hertzbeat_monitor_host === 'string' && row.hertzbeat_monitor_host.trim() ? row.hertzbeat_monitor_host.trim() : resourceHost;
  const app = row.hertzbeat_app;
  if (!Number.isSafeInteger(resourceId) || resourceId <= 0 || !Number.isSafeInteger(monitorId) || monitorId <= 0
    || !resourceHost || !monitorHost || !Number.isInteger(resourcePort) || resourcePort < 1 || resourcePort > 65535
    || !Number.isInteger(monitorPort) || monitorPort < 1 || monitorPort > 65535 || !isAllowedHertzBeatApp(app)) return null;
  const monitorInstance = formatMonitorInstance(monitorHost, monitorPort);
  if (monitorInstance.length > MAX_MONITOR_INSTANCE_LENGTH) return null;
  const rawAnchor = row.hertzbeat_bound_at_ms != null ? Number(row.hertzbeat_bound_at_ms) : 1;
  const anchor = Number.isSafeInteger(rawAnchor) && rawAnchor >= 1 ? rawAnchor : 1;
  const database = resourceKind === 'instance' && ['postgresql', 'mysql', 'oracle'].includes(app) && typeof row.database_name === 'string' && row.database_name.trim() ? row.database_name.trim() : undefined;
  return Object.freeze({
    sourceId, resourceKind, resourceId, resourceHost, resourcePort, app: app as HertzBeatMetricApp, monitorId,
    monitorRevision: DEFAULT_MANAGED_REVISION, verifiedFromMs: anchor, historyFromMs: anchor,
    monitorHost, monitorPort, monitorInstance, ...(database !== undefined ? { database } : {}), managed: true as const,
  });
}

export async function loadResourceBindings(executor: HertzBeatConfigExecutor, sourceId: string): Promise<readonly HertzBeatBinding[]> {
  const specs: Array<[HertzBeatResourceKind, string, string]> = [
    ['instance', 'database_instances', 'port, database_name'],
    ['server', 'servers', 'port'],
    ['network-device', 'network_devices', 'snmp_port AS port'],
  ];
  const results = await Promise.all(specs.map(([, tbl, cols]) =>
    executor.execute(`SELECT id, host, ${cols}, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_bound_at_ms FROM ${tbl} WHERE lifecycle_state <> 'deleted' AND hertzbeat_monitor_id IS NOT NULL AND hertzbeat_sync_status <> 'none' ORDER BY id`)));
  const bindings: HertzBeatBinding[] = [], seenMonitors = new Set<number>();
  specs.forEach(([kind], i) => {
    const rows = results[i][0];
    if (!Array.isArray(rows)) return;
    for (const row of rows as ResourceBindingRow[]) {
      const binding = buildBindingFromRow(sourceId, kind, row);
      if (binding && !seenMonitors.has(binding.monitorId)) { seenMonitors.add(binding.monitorId); bindings.push(binding); }
    }
  });
  return Object.freeze(bindings);
}

const inFlightMissing = new Set<number>();

export async function lazyMarkRemoteMissing(pool: Pool | null, monitorId: number): Promise<void> {
  if (!pool || !Number.isSafeInteger(monitorId) || monitorId <= 0 || inFlightMissing.has(monitorId)) return;
  inFlightMissing.add(monitorId);
  try {
    for (const [table, kind] of [['database_instances', 'instance'], ['servers', 'server'], ['network_devices', 'network_device']] as const) {
      const [res] = await pool.execute(
        `UPDATE ${table} SET hertzbeat_sync_status = 'remote_missing', hertzbeat_last_error = 'MONITOR_NOT_FOUND' WHERE hertzbeat_monitor_id = ? AND hertzbeat_sync_status <> 'remote_missing' AND lifecycle_state <> 'deleted'`,
        [monitorId],
      ) as [{ affectedRows?: number }, unknown];
      if (Number(res?.affectedRows ?? 0) > 0) {
        await auditLogManager.logConfigChange({ userId: 'system', username: 'system', configKey: `hertzbeat.resource.${kind}`, oldValue: null, newValue: { monitorId, syncStatus: 'remote_missing' }, clientIp: '127.0.0.1' }).catch(() => undefined);
      }
    }
  } catch { /* best-effort */ } finally { inFlightMissing.delete(monitorId); }
}

const clientFingerprint = (s: StoredHertzBeatConfig): string => [s.apiOrigin, s.authMode, s.username, s.passwordEncrypted ?? '', s.tokenEncrypted ?? ''].join('|');
interface CachedHertzBeatClient { fingerprint: string; client: HertzBeatClient; readCache: DirectHertzBeatReaderCache; pinnedFetch?: HertzBeatPinnedFetchHandle; }

export class HertzBeatRuntimeManager {
  private cachedClient: CachedHertzBeatClient | null = null;
  private readonly closingDispatchers = new Set<Promise<void>>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly configService: HertzBeatConfigService = hertzBeatConfigService,
    private readonly poolProvider: () => Pool | null = () => dbConnection.getPool(),
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly request?: typeof fetch,
    private readonly pinnedFetchOptions?: Omit<CreateHertzBeatPinnedFetchOptions, 'origin' | 'env' | 'envProvider'>,
  ) {
    this.configService.onChange(() => this.invalidate());
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  private clearCachedClient(): void {
    const prev = this.cachedClient;
    this.cachedClient = null;
    if (!prev) return;
    prev.client.clearToken();
    prev.readCache.clear();
    if (prev.pinnedFetch) {
      const closing = prev.pinnedFetch.close().catch(() => undefined).finally(() => this.closingDispatchers.delete(closing));
      this.closingDispatchers.add(closing);
    }
  }

  invalidate(): void { this.clearCachedClient(); for (const l of this.listeners) { try { l(); } catch { /* isolate */ } } }
  async close(): Promise<void> { this.clearCachedClient(); await Promise.all(this.closingDispatchers); }
  isCachedDbEnabled(): boolean { return this.configService.isCachedDbEnabled(); }

  async inspectConfigState(): Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'> {
    try {
      const resolved = await this.configService.resolveStoredWithSecrets();
      if (resolved.stored === null) return 'absent';
      if (!resolved.stored.enabled || !resolved.stored.apiOrigin) return 'disabled';
      return (resolved.stored.authMode === 'password' ? Boolean(resolved.stored.username && resolved.password) : Boolean(resolved.token)) ? 'enabled' : 'unusable';
    } catch { return this.poolProvider() ? 'error' : 'absent'; }
  }

  private getOrCreateClient(stored: StoredHertzBeatConfig, secret: string | undefined, bearer: string | undefined): { client: HertzBeatClient; readCache: DirectHertzBeatReaderCache } | null {
    const auth = stored.authMode === 'password' ? (stored.username && secret ? { mode: 'password' as const, username: stored.username, password: secret } : null) : (bearer ? { mode: 'token' as const, token: bearer } : null);
    if (!auth) { this.clearCachedClient(); return null; }
    const fp = clientFingerprint(stored);
    if (this.cachedClient?.fingerprint === fp) return { client: this.cachedClient.client, readCache: this.cachedClient.readCache };
    this.clearCachedClient();
    const pinnedFetch = this.request ? undefined : createHertzBeatPinnedFetch({ origin: stored.apiOrigin, envProvider: this.envProvider, ...this.pinnedFetchOptions });
    const client = new HertzBeatClient({ origin: stored.apiOrigin, auth, request: this.request ?? pinnedFetch!.fetch });
    const readCache = createDirectHertzBeatReaderCache();
    this.cachedClient = { fingerprint: fp, client, readCache, pinnedFetch };
    return { client, readCache };
  }

  async resolve(executorOverride?: HertzBeatConfigExecutor): Promise<ActiveHertzBeatRuntime | null> {
    const env = this.envProvider();
    let resolved: Awaited<ReturnType<HertzBeatConfigService['resolveStoredWithSecrets']>>;
    try { resolved = await this.configService.resolveStoredWithSecrets(); } catch { return null; }
    const { stored } = resolved;
    if (!stored || !stored.enabled || !stored.apiOrigin) { this.clearCachedClient(); return null; }
    const entry = this.getOrCreateClient(stored, resolved.password, resolved.token);
    if (!entry) return null;
    const { client, readCache } = entry, sourceId = stored.sourceId;
    const loadBindings = async (exec?: HertzBeatConfigExecutor): Promise<readonly HertzBeatBinding[]> => {
      const target = exec ?? executorOverride ?? (this.poolProvider() as HertzBeatConfigExecutor | null);
      return target ? loadResourceBindings(target, sourceId) : [];
    };
    const createReader = (signal?: AbortSignal) => createDirectHertzBeatReader({
      client, sourceId, bindings: () => loadBindings(), signal, cache: readCache, allowMappedAlerts: true, env,
      readAlertRules: async (currentBindings) => resolveAlertRuleBindings(sourceId, currentBindings, await alertRuleBindingsService.readEffectiveEntries(executorOverride ?? (this.poolProvider() as HertzBeatConfigExecutor | null), env), env),
      onMonitorNotFound: (monitorId) => { void lazyMarkRemoteMissing(this.poolProvider(), monitorId); },
    });
    return {
      mode: 'db', sourceId, apiOrigin: stored.apiOrigin, uiOrigin: stored.uiOrigin ?? stored.apiOrigin, viewerOrigin: undefined,
      allowedMonitorHosts: Object.freeze([...stored.allowedMonitorHosts]), client, readCache, reader: createReader(), createReader, bindings: loadBindings,
    };
  }
}

export const hertzBeatRuntime = new HertzBeatRuntimeManager();
