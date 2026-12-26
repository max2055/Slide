import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { dbConnection } from '../../db-connection.js';
import { canReadResource } from '../../resources/resource-service.js';
import {
  ALLOWED_HERTZBEAT_APPS,
  DEFAULT_COLLECTION_INTERVAL,
  appResourceKind,
  formatMonitorInstance,
} from './app-profiles.js';
import type { HertzBeatResourceKind } from './bindings.js';
import type { HertzBeatClient, HertzBeatMonitorRecord, HertzBeatSummaryEntry } from './client.js';
import { hertzBeatConfigService, type PublicHertzBeatConfig } from './config-service.js';
import { readHertzBeatEventStatus } from './events-sync.js';
import { InventoryActionError } from './inventory-service.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime } from './runtime.js';

export type MonitorTaskStatus = 'up' | 'down' | 'paused' | 'unknown';

export interface HertzBeatHealthReport {
  enabled: boolean;
  sourceId: string | null;
  apiOrigin: string | null;
  authMode: 'password' | 'token' | null;
  configStatus: 'ready' | 'disabled' | 'unusable' | 'absent' | 'unavailable';
  apiReachable: boolean;
  authOk: boolean;
  warehouseAvailable: boolean | null;
  overallStatus: 'healthy' | 'degraded' | 'disabled' | 'unavailable';
  summaryByApp: Array<{
    app: string;
    category: string | null;
    total: number;
    available: number;
    unavailable: number;
    unManaged: number;
  }>;
  totals: {
    total: number;
    available: number;
    unavailable: number;
    unManaged: number;
  } | null;
  eventSync: {
    upstreamStatus: string;
    scanStatus: string;
    lastSuccessAt: string | null;
    lastCompleteAt: string | null;
  } | null;
  issues: string[];
  checkedAt: string;
}

export interface ReconciledMatchedItem {
  resourceKind: HertzBeatResourceKind;
  resourceId: number;
  name: string;
  host: string;
  port: number;
  monitorId: number;
  app: string;
  monitorStatus: MonitorTaskStatus;
  syncStatus: string;
  expectedInstance: string;
  remoteInstance: string | null;
  drifts: string[];
  lastError: string | null;
}

export interface ReconciledSlideOnlyItem {
  resourceKind: HertzBeatResourceKind;
  resourceId: number;
  name: string;
  host: string;
  port: number;
  reason: 'UNBOUND' | 'REMOTE_MISSING';
  monitorId: number | null;
  syncStatus: string;
  lastError: string | null;
  suggestedAction: 'slide_sync_monitor' | 'slide_adopt_monitor' | 'slide_rebuild_monitor';
}

export interface ReconciledHertzBeatOnlyItem {
  monitorId: number;
  app: string;
  resourceKind: HertzBeatResourceKind;
  name: string;
  instance: string;
  monitorStatus: MonitorTaskStatus;
  intervals: number;
  hasSlideOwner: boolean;
  candidates: Array<{ id: number; name: string; host: string; port: number }>;
  suggestedAction: 'slide_adopt_monitor' | 'slide_delete_unclaimed_monitor';
}

export interface HertzBeatInventoryReconcileResult {
  sourceId: string;
  checkedAt: string;
  resourceKindFilter: HertzBeatResourceKind | null;
  includePaused: boolean;
  onlyDrift: boolean;
  inSync: boolean;
  counts: {
    slideTotal: number;
    hertzbeatTotal: number;
    matchedHealthy: number;
    matchedUnhealthy: number;
    slideOnly: number;
    hertzbeatOnly: number;
    skippedPausedUnclaimed: number;
  };
  matchedHealthy: ReconciledMatchedItem[];
  matchedUnhealthy: ReconciledMatchedItem[];
  slideOnly: ReconciledSlideOnlyItem[];
  hertzbeatOnly: ReconciledHertzBeatOnlyItem[];
  truncated: {
    matchedHealthy: boolean;
    matchedUnhealthy: boolean;
    slideOnly: boolean;
    hertzbeatOnly: boolean;
  };
  nextActions: string[];
}

export interface HertzBeatDiagnosticsDeps {
  getPublicConfig?: () => Promise<PublicHertzBeatConfig>;
  resolveRuntime?: () => Promise<ActiveHertzBeatRuntime | null>;
  inspectConfigState?: () => Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'>;
  poolProvider?: () => Pool | null;
  readEventStatus?: typeof readHertzBeatEventStatus;
  now?: () => number;
}

interface SlideInventoryRow extends RowDataPacket {
  id: number | string;
  name: string;
  host: string;
  port: number | string;
  hertzbeat_monitor_id: number | string | null;
  hertzbeat_app: string | null;
  hertzbeat_sync_status: string | null;
  hertzbeat_monitor_host: string | null;
  hertzbeat_monitor_port: number | string | null;
  hertzbeat_last_error: string | null;
}

function isRoleAdmin(actor: ActorContext): boolean {
  return actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin') || actor.permissions.includes('*') || actor.permissions.includes('admin:*');
}

export function reconcilableResourceKinds(actor: ActorContext): HertzBeatResourceKind[] {
  if (isRoleAdmin(actor)) return ['instance', 'server', 'network-device'];
  const perms = new Set(actor.permissions);
  const kinds: HertzBeatResourceKind[] = [];
  if (hasPermission(perms, 'instance:manage')) kinds.push('instance');
  if (hasPermission(perms, 'servers:manage')) kinds.push('server');
  if (hasPermission(perms, 'network_devices:manage')) kinds.push('network-device');
  return kinds;
}

function mapMonitorStatus(status: unknown): MonitorTaskStatus {
  if (status === 1) return 'up';
  if (status === 2) return 'down';
  if (status === 0) return 'paused';
  return 'unknown';
}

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

function normalizeSummaryEntry(entry: HertzBeatSummaryEntry) {
  const total = Number.isFinite(Number(entry.size)) ? Number(entry.size) : 0;
  const available = Number.isFinite(Number(entry.availableSize)) ? Number(entry.availableSize) : 0;
  const unavailable = Number.isFinite(Number(entry.unAvailableSize)) ? Number(entry.unAvailableSize) : 0;
  const unManaged = Number.isFinite(Number(entry.unManageSize)) ? Number(entry.unManageSize) : 0;
  return {
    app: String(entry.app ?? 'unknown'),
    category: typeof entry.category === 'string' ? entry.category : null,
    total,
    available,
    unavailable,
    unManaged,
  };
}

export async function checkHertzBeatHealth(deps: HertzBeatDiagnosticsDeps = {}): Promise<HertzBeatHealthReport> {
  const nowMs = (deps.now ?? Date.now)();
  const checkedAt = new Date(nowMs).toISOString();
  const getPublicConfig = deps.getPublicConfig ?? (() => hertzBeatConfigService.getPublic());
  const resolveRuntime = deps.resolveRuntime ?? (() => hertzBeatRuntime.resolve());
  const inspectConfigState = deps.inspectConfigState ?? (() => hertzBeatRuntime.inspectConfigState());
  const poolProvider = deps.poolProvider ?? (() => dbConnection.getPool());
  const readEventStatus = deps.readEventStatus ?? readHertzBeatEventStatus;

  let publicConfig: PublicHertzBeatConfig;
  try {
    publicConfig = await getPublicConfig();
  } catch {
    return {
      enabled: false,
      sourceId: null,
      apiOrigin: null,
      authMode: null,
      configStatus: 'unavailable',
      apiReachable: false,
      authOk: false,
      warehouseAvailable: null,
      overallStatus: 'unavailable',
      summaryByApp: [],
      totals: null,
      eventSync: null,
      issues: ['HERTZBEAT_CONFIG_UNAVAILABLE'],
      checkedAt,
    };
  }

  if (!publicConfig.enabled) {
    return {
      enabled: false,
      sourceId: publicConfig.sourceId || null,
      apiOrigin: publicConfig.apiOrigin || null,
      authMode: publicConfig.authMode,
      configStatus: 'disabled',
      apiReachable: false,
      authOk: false,
      warehouseAvailable: null,
      overallStatus: 'disabled',
      summaryByApp: [],
      totals: null,
      eventSync: null,
      issues: ['HERTZBEAT_NOT_ENABLED'],
      checkedAt,
    };
  }

  const runtime = await resolveRuntime().catch(() => null);
  if (!runtime?.client) {
    const state = await inspectConfigState().catch(() => 'error' as const);
    const configStatus = state === 'unusable' ? 'unusable' : state === 'absent' ? 'absent' : state === 'disabled' ? 'disabled' : 'unavailable';
    const issue = state === 'unusable'
      ? 'HERTZBEAT_CREDENTIALS_UNUSABLE'
      : state === 'disabled' || state === 'absent'
        ? 'HERTZBEAT_NOT_ENABLED'
        : 'HERTZBEAT_RUNTIME_UNAVAILABLE';
    return {
      enabled: true,
      sourceId: publicConfig.sourceId || null,
      apiOrigin: publicConfig.apiOrigin || null,
      authMode: publicConfig.authMode,
      configStatus,
      apiReachable: false,
      authOk: false,
      warehouseAvailable: null,
      overallStatus: configStatus === 'disabled' ? 'disabled' : 'unavailable',
      summaryByApp: [],
      totals: null,
      eventSync: null,
      issues: [issue],
      checkedAt,
    };
  }

  const client: HertzBeatClient = runtime.client;
  const issues: string[] = [];
  const summaryRes = await client.summary().catch(() => ({ kind: 'upstream_unavailable' as const, reason: 'REQUEST_FAILED' }));

  if (summaryRes.kind === 'auth_failed') {
    return {
      enabled: true,
      sourceId: runtime.sourceId,
      apiOrigin: publicConfig.apiOrigin || null,
      authMode: publicConfig.authMode,
      configStatus: 'ready',
      apiReachable: true,
      authOk: false,
      warehouseAvailable: null,
      overallStatus: 'unavailable',
      summaryByApp: [],
      totals: null,
      eventSync: null,
      issues: ['HERTZBEAT_AUTH_FAILED'],
      checkedAt,
    };
  }

  if (summaryRes.kind !== 'found') {
    return {
      enabled: true,
      sourceId: runtime.sourceId,
      apiOrigin: publicConfig.apiOrigin || null,
      authMode: publicConfig.authMode,
      configStatus: 'ready',
      apiReachable: false,
      authOk: false,
      warehouseAvailable: null,
      overallStatus: 'unavailable',
      summaryByApp: [],
      totals: null,
      eventSync: null,
      issues: [summaryRes.kind === 'upstream_unavailable' ? `HERTZBEAT_UPSTREAM_UNAVAILABLE:${summaryRes.reason}` : 'HERTZBEAT_UPSTREAM_UNAVAILABLE'],
      checkedAt,
    };
  }

  const summaryByApp = summaryRes.data.apps.map(normalizeSummaryEntry);
  const totals = summaryByApp.reduce(
    (acc, item) => {
      acc.total += item.total;
      acc.available += item.available;
      acc.unavailable += item.unavailable;
      acc.unManaged += item.unManaged;
      return acc;
    },
    { total: 0, available: 0, unavailable: 0, unManaged: 0 },
  );

  let warehouseAvailable: boolean | null = null;
  const warehouseRes = await client.warehouseStatus().catch(() => ({ kind: 'upstream_unavailable' as const, reason: 'WAREHOUSE_CHECK_FAILED' }));
  if (warehouseRes.kind === 'found') {
    warehouseAvailable = warehouseRes.data.available;
    if (!warehouseAvailable) issues.push('HERTZBEAT_WAREHOUSE_UNAVAILABLE');
  } else {
    issues.push('HERTZBEAT_WAREHOUSE_STATUS_UNKNOWN');
  }

  if (totals.unavailable > 0) {
    issues.push(`HERTZBEAT_MONITORS_UNAVAILABLE:${totals.unavailable}`);
  }

  let eventSync: HertzBeatHealthReport['eventSync'] = null;
  const pool = poolProvider();
  if (pool) {
    try {
      const status = await readEventStatus(pool, runtime.sourceId, nowMs);
      eventSync = {
        upstreamStatus: status.upstreamStatus,
        scanStatus: status.scanStatus,
        lastSuccessAt: status.lastSuccessAt !== null ? new Date(status.lastSuccessAt).toISOString() : null,
        lastCompleteAt: status.lastCompleteAt !== null ? new Date(status.lastCompleteAt).toISOString() : null,
      };
      if (status.upstreamStatus !== 'fresh') {
        issues.push(`HERTZBEAT_EVENT_SYNC_${status.upstreamStatus.toUpperCase()}`);
      }
    } catch {
      issues.push('HERTZBEAT_EVENT_SYNC_UNKNOWN');
    }
  } else {
    issues.push('PLATFORM_DB_UNAVAILABLE');
  }

  return {
    enabled: true,
    sourceId: runtime.sourceId,
    apiOrigin: publicConfig.apiOrigin || null,
    authMode: publicConfig.authMode,
    configStatus: 'ready',
    apiReachable: true,
    authOk: true,
    warehouseAvailable,
    overallStatus: issues.length === 0 ? 'healthy' : 'degraded',
    summaryByApp,
    totals,
    eventSync,
    issues,
    checkedAt,
  };
}

export async function reconcileHertzBeatInventory(
  actor: ActorContext,
  options: {
    resourceKind?: HertzBeatResourceKind;
    includePaused?: boolean;
    onlyDrift?: boolean;
    limit?: number;
  } = {},
  deps: HertzBeatDiagnosticsDeps = {},
): Promise<HertzBeatInventoryReconcileResult> {
  const allowedKinds = reconcilableResourceKinds(actor);
  if (options.resourceKind && !allowedKinds.includes(options.resourceKind)) {
    throw new InventoryActionError(403, 'FORBIDDEN');
  }
  const targetKinds = options.resourceKind ? [options.resourceKind] : allowedKinds;
  if (targetKinds.length === 0) {
    throw new InventoryActionError(403, 'FORBIDDEN');
  }

  const resolveRuntime = deps.resolveRuntime ?? (() => hertzBeatRuntime.resolve());
  const inspectConfigState = deps.inspectConfigState ?? (() => hertzBeatRuntime.inspectConfigState());
  const poolProvider = deps.poolProvider ?? (() => dbConnection.getPool());
  const nowMs = (deps.now ?? Date.now)();

  const runtime = await resolveRuntime().catch(() => {
    throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
  });
  if (!runtime?.client) {
    const state = await inspectConfigState().catch(() => 'error' as const);
    if (state === 'disabled' || state === 'absent') {
      throw new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED');
    }
    throw new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE');
  }

  const pool = poolProvider();
  if (!pool) {
    throw new InventoryActionError(503, 'HERTZBEAT_INVENTORY_UNAVAILABLE');
  }

  const includePaused = options.includePaused !== false;
  const onlyDrift = options.onlyDrift === true;
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const kindSet = new Set(targetKinds);

  // Load ALL bound monitor IDs across active resources so scoped operators never
  // see another tenant's bound monitor misclassified as unclaimed.
  const [allBoundRows] = await pool.execute<RowDataPacket[]>(
    `SELECT hertzbeat_monitor_id AS mid FROM database_instances WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
     UNION
     SELECT hertzbeat_monitor_id AS mid FROM servers WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'
     UNION
     SELECT hertzbeat_monitor_id AS mid FROM network_devices WHERE hertzbeat_monitor_id IS NOT NULL AND lifecycle_state <> 'deleted'`,
  );
  const allBoundIds = new Set(
    allBoundRows
      .map((row) => Number(row.mid))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  );

  const [dbRows, srvRows, netRows] = await Promise.all([
    kindSet.has('instance')
      ? pool.execute<SlideInventoryRow[]>(
          `SELECT id, name, host, port, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status,
                  hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_last_error
             FROM database_instances
            WHERE lifecycle_state <> 'deleted'
            ORDER BY id`,
        ).then(([rows]) => rows.filter((row) => canReadResource(actor, { type: 'instance', id: Number(row.id) })))
      : Promise.resolve([] as SlideInventoryRow[]),
    kindSet.has('server')
      ? pool.execute<SlideInventoryRow[]>(
          `SELECT id, COALESCE(label, host) AS name, host, port, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status,
                  hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_last_error
             FROM servers
            WHERE lifecycle_state <> 'deleted'
            ORDER BY id`,
        ).then(([rows]) => rows)
      : Promise.resolve([] as SlideInventoryRow[]),
    kindSet.has('network-device')
      ? pool.execute<SlideInventoryRow[]>(
          `SELECT id, name, host, snmp_port AS port, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status,
                  hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_last_error
             FROM network_devices
            WHERE lifecycle_state <> 'deleted'
            ORDER BY id`,
        ).then(([rows]) => rows)
      : Promise.resolve([] as SlideInventoryRow[]),
  ]);

  const apps = ALLOWED_HERTZBEAT_APPS.filter((app) => kindSet.has(appResourceKind(app)));
  const remoteById = new Map<number, { app: (typeof ALLOWED_HERTZBEAT_APPS)[number]; record: HertzBeatMonitorRecord }>();
  for (const app of apps) {
    const listed = await runtime.client.listMonitorsByApp(app).catch(() => ({
      kind: 'upstream_unavailable' as const,
      reason: 'REQUEST_FAILED',
    }));
    if (listed.kind !== 'found') {
      if (listed.kind === 'auth_failed') throw new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED');
      throw new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    for (const record of listed.data) {
      if (!record || !Number.isSafeInteger(record.id) || record.id <= 0) continue;
      if (typeof record.app === 'string' && record.app !== app) continue;
      remoteById.set(record.id, { app, record });
    }
  }

  const unboundByKind: Record<HertzBeatResourceKind, Array<{ id: number; name: string; host: string; port: number }>> = {
    instance: [],
    server: [],
    'network-device': [],
  };

  const slideRowsByKind: Array<{ kind: HertzBeatResourceKind; rows: SlideInventoryRow[] }> = [
    { kind: 'instance', rows: dbRows },
    { kind: 'server', rows: srvRows },
    { kind: 'network-device', rows: netRows },
  ];

  // Track unclaimed instances by endpoint to refine suggestedAction for unbound Slide items.
  const unclaimedEndpoints = new Set<string>();
  const hertzbeatOnlyAll: ReconciledHertzBeatOnlyItem[] = [];
  let skippedPausedUnclaimed = 0;

  for (const { kind, rows } of slideRowsByKind) {
    for (const row of rows) {
      const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
      if (monitorId === null) {
        unboundByKind[kind].push({
          id: Number(row.id),
          name: String(row.name ?? ''),
          host: String(row.host ?? '').trim(),
          port: Number(row.port),
        });
      }
    }
  }

  for (const [monitorId, { app, record }] of remoteById.entries()) {
    if (allBoundIds.has(monitorId)) continue;
    const monitorStatus = mapMonitorStatus(record.status);
    if (!includePaused && monitorStatus === 'paused') {
      skippedPausedUnclaimed += 1;
      continue;
    }
    const kind = appResourceKind(app);
    const instance = typeof record.instance === 'string' ? record.instance : '';
    if (instance) unclaimedEndpoints.add(`${kind}|${instance}`);
    const candidates = unboundByKind[kind].filter(
      (entry) => formatMonitorInstance(entry.host, entry.port) === instance,
    );
    const hasOwner = hasAnySlideOwnerLabel(record.labels);
    hertzbeatOnlyAll.push({
      monitorId,
      app,
      resourceKind: kind,
      name: typeof record.name === 'string' ? record.name : `${app}-${monitorId}`,
      instance,
      monitorStatus,
      intervals: typeof record.intervals === 'number' ? record.intervals : DEFAULT_COLLECTION_INTERVAL,
      hasSlideOwner: hasOwner,
      candidates,
      suggestedAction: hasOwner && candidates.length === 0 ? 'slide_delete_unclaimed_monitor' : 'slide_adopt_monitor',
    });
  }
  hertzbeatOnlyAll.sort((a, b) => a.monitorId - b.monitorId);

  const matchedHealthyAll: ReconciledMatchedItem[] = [];
  const matchedUnhealthyAll: ReconciledMatchedItem[] = [];
  const slideOnlyAll: ReconciledSlideOnlyItem[] = [];
  let slideTotal = 0;

  for (const { kind, rows } of slideRowsByKind) {
    for (const row of rows) {
      slideTotal += 1;
      const resourceId = Number(row.id);
      const name = String(row.name ?? '');
      const host = String(row.host ?? '').trim();
      const port = Number(row.port);
      const monitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
      const syncStatus = typeof row.hertzbeat_sync_status === 'string' && row.hertzbeat_sync_status
        ? row.hertzbeat_sync_status
        : 'none';
      const lastError = typeof row.hertzbeat_last_error === 'string' && row.hertzbeat_last_error
        ? row.hertzbeat_last_error
        : null;
      const expectedHost = typeof row.hertzbeat_monitor_host === 'string' && row.hertzbeat_monitor_host.trim()
        ? row.hertzbeat_monitor_host.trim()
        : host;
      const expectedPort = row.hertzbeat_monitor_port != null ? Number(row.hertzbeat_monitor_port) : port;
      const expectedInstance = formatMonitorInstance(expectedHost, expectedPort);

      if (monitorId === null) {
        const hasUnclaimedMatch = unclaimedEndpoints.has(`${kind}|${expectedInstance}`);
        slideOnlyAll.push({
          resourceKind: kind,
          resourceId,
          name,
          host,
          port,
          reason: 'UNBOUND',
          monitorId: null,
          syncStatus,
          lastError,
          suggestedAction: hasUnclaimedMatch ? 'slide_adopt_monitor' : 'slide_sync_monitor',
        });
        continue;
      }

      const remoteEntry = remoteById.get(monitorId);
      if (!remoteEntry) {
        slideOnlyAll.push({
          resourceKind: kind,
          resourceId,
          name,
          host,
          port,
          reason: 'REMOTE_MISSING',
          monitorId,
          syncStatus,
          lastError,
          suggestedAction: syncStatus === 'remote_missing' ? 'slide_rebuild_monitor' : 'slide_sync_monitor',
        });
        continue;
      }

      const monitorStatus = mapMonitorStatus(remoteEntry.record.status);
      const remoteInstance = typeof remoteEntry.record.instance === 'string' ? remoteEntry.record.instance : null;
      const drifts: string[] = [];
      if (monitorStatus !== 'up') drifts.push(`MONITOR_${monitorStatus.toUpperCase()}`);
      if (syncStatus !== 'synced') drifts.push(`SYNC_STATUS_${syncStatus.toUpperCase()}`);
      if (remoteInstance && remoteInstance !== expectedInstance) drifts.push('ENDPOINT_DRIFT');

      const item: ReconciledMatchedItem = {
        resourceKind: kind,
        resourceId,
        name,
        host,
        port,
        monitorId,
        app: remoteEntry.app,
        monitorStatus,
        syncStatus,
        expectedInstance,
        remoteInstance,
        drifts,
        lastError,
      };
      if (drifts.length === 0) matchedHealthyAll.push(item);
      else matchedUnhealthyAll.push(item);
    }
  }

  const inSync = matchedUnhealthyAll.length === 0 && slideOnlyAll.length === 0 && hertzbeatOnlyAll.length === 0;
  const nextActions: string[] = [];
  if (hertzbeatOnlyAll.length > 0) {
    nextActions.push(`发现 ${hertzbeatOnlyAll.length} 个未认领的 HertzBeat 监控任务，可通过 slide_adopt_monitor 认领或 slide_delete_unclaimed_monitor 清理`);
  }
  if (slideOnlyAll.some((item) => item.reason === 'REMOTE_MISSING')) {
    nextActions.push('存在远端缺失的监控任务，可先调用 slide_sync_monitor 核对再通过 slide_rebuild_monitor 重建');
  }
  if (slideOnlyAll.some((item) => item.reason === 'UNBOUND')) {
    nextActions.push('存在未绑定监控的 Slide 资源，可通过 slide_sync_monitor 推送创建或 slide_adopt_monitor 关联');
  }
  if (matchedUnhealthyAll.length > 0) {
    nextActions.push(`存在 ${matchedUnhealthyAll.length} 个状态异常或地址漂移的已绑定任务，请核对目标连通性、凭据并按需调用 slide_sync_monitor`);
  }

  const matchedHealthy = onlyDrift ? [] : matchedHealthyAll.slice(0, limit);
  const matchedUnhealthy = matchedUnhealthyAll.slice(0, limit);
  const slideOnly = slideOnlyAll.slice(0, limit);
  const hertzbeatOnly = hertzbeatOnlyAll.slice(0, limit);

  return {
    sourceId: runtime.sourceId,
    checkedAt: new Date(nowMs).toISOString(),
    resourceKindFilter: options.resourceKind ?? null,
    includePaused,
    onlyDrift,
    inSync,
    counts: {
      slideTotal,
      hertzbeatTotal: remoteById.size,
      matchedHealthy: matchedHealthyAll.length,
      matchedUnhealthy: matchedUnhealthyAll.length,
      slideOnly: slideOnlyAll.length,
      hertzbeatOnly: hertzbeatOnlyAll.length,
      skippedPausedUnclaimed,
    },
    matchedHealthy,
    matchedUnhealthy,
    slideOnly,
    hertzbeatOnly,
    truncated: {
      matchedHealthy: !onlyDrift && matchedHealthyAll.length > matchedHealthy.length,
      matchedUnhealthy: matchedUnhealthyAll.length > matchedUnhealthy.length,
      slideOnly: slideOnlyAll.length > slideOnly.length,
      hertzbeatOnly: hertzbeatOnlyAll.length > hertzbeatOnly.length,
    },
    nextActions,
  };
}
