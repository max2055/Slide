/**
 * Consistency Checker — cross-table integrity checks for system health monitoring.
 * Provides the shared detailed health snapshot (HertzBeat monitoring truth + platform checks + readiness).
 */
import { dbConnection } from './db-connection';
import * as net from 'net';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { aggregateHealth, statusFromCounts, type HealthDimension, type HealthTruth } from './health-truth.js';
import { withTimeout } from './promise-timeout.js';
import { readHertzBeatBindings, type HertzBeatBinding } from './monitoring/hertzbeat/bindings.js';
import type { HertzBeatMonitoringSummaryItem } from './monitoring/hertzbeat/contract.js';
import { readHertzBeatSyncObservation } from './monitoring/hertzbeat/events-sync.js';
import { platformManagedBindings } from './monitoring/hertzbeat/managed-bindings.js';
import { createHertzBeatMetricReader } from './monitoring/hertzbeat/metrics.js';
import { hasHertzBeatResourceEndpoint } from './monitoring/hertzbeat/resource-access.js';
import { createHertzBeatReader, readHertzBeatConnection, type HertzBeatConnection } from './monitoring/hertzbeat/transport.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime } from './monitoring/hertzbeat/runtime.js';

const queryTimeoutMs = 2_000;
const queryTimeoutMessage = '数据库检查超时';
const hertzBeatSummaryBudgetMs = 5_000;
const hertzBeatConcurrency = 4;

// ── Types ────────────────────────────────────────────────

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'deferred';

export interface ConsistencyCheck {
  id: string;
  label: string;
  category: string;
  status: CheckStatus;
  severity: 'info' | 'minor' | 'major' | 'critical';
  summary: string;
  details?: unknown;
  recommendation?: string;
}

export interface ReadinessStatus {
  db_connected: boolean;
  db_reachable: boolean;
  llm_provider: boolean;
  cron_running: boolean;
  agent_engine: boolean;
}

export interface ConsistencyResponse {
  timestamp: string;
  summary: { pass: number; warn: number; fail: number; deferred: number; total: number };
  checks: ConsistencyCheck[];
  readiness: ReadinessStatus;
}

export interface HealthOverview extends ConsistencyResponse {
  truth: HealthTruth;
}

type HertzBeatSummarySnapshot = Pick<HertzBeatMonitoringSummaryItem, 'task' | 'sample' | 'sampleAt'>;
type ResourceMonitoringState = {
  type: 'instance' | 'server';
  id: number;
  task: HertzBeatSummarySnapshot['task'] | 'unbound';
  sample: HertzBeatSummarySnapshot['sample'];
  sampleAt: number | null;
};

export interface ConsistencyCheckerHertzBeatDeps {
  readConnection?: () => HertzBeatConnection | undefined;
  readStaticBindings?: () => readonly HertzBeatBinding[];
  readBindings?: (pool: Pool, sourceId: string) => Promise<readonly HertzBeatBinding[]>;
  endpointMatches?: (binding: HertzBeatBinding, pool: Pool) => Promise<boolean>;
  readMonitoringSummary?: (
    connection: HertzBeatConnection,
    binding: HertzBeatBinding,
    signal?: AbortSignal,
  ) => Promise<HertzBeatSummarySnapshot>;
  readAlertSync?: (
    pool: Pool,
    sourceId: string,
    now?: number,
  ) => Promise<Awaited<ReturnType<typeof readHertzBeatSyncObservation>>>;
  now?: () => number;
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// ── ConsistencyChecker ───────────────────────────────────

export class ConsistencyChecker {
  private overviewCache: { value: HealthOverview; expiresAt: number } | null = null;
  private overviewInFlight: Promise<HealthOverview> | null = null;
  private readonly now: () => number;
  private readonly customReadConnection: boolean;
  private readonly runtimesByConn = new WeakMap<HertzBeatConnection, ActiveHertzBeatRuntime>();
  private readonly hertzBeat: Required<Omit<ConsistencyCheckerHertzBeatDeps, 'now'>>;

  constructor(deps: ConsistencyCheckerHertzBeatDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.customReadConnection = Boolean(deps.readConnection);
    if (!this.customReadConnection) {
      hertzBeatRuntime.onChange(() => { this.overviewCache = null; });
    }
    this.hertzBeat = {
      readConnection: deps.readConnection ?? (() => readHertzBeatConnection()),
      readStaticBindings: deps.readStaticBindings ?? (() => readHertzBeatBindings()),
      readBindings: deps.readBindings ?? (async (pool, sourceId) => {
        const executor = { execute: (sql: string, values?: unknown[]) => this.execute(pool, sql, values as Array<string | number | Date> | undefined) };
        if (!this.customReadConnection) {
          const runtime = await hertzBeatRuntime.resolve(executor);
          if (!runtime) return [];
          if (runtime.mode === 'db') {
            return (await runtime.bindings(executor)).filter(binding => binding.sourceId === sourceId);
          }
        }
        const bindings = await platformManagedBindings(this.hertzBeat.readStaticBindings(), executor);
        return bindings.filter(binding => binding.sourceId === sourceId);
      }),
      endpointMatches: deps.endpointMatches ?? (async (binding, pool) => {
        const executor = { execute: (sql: string, values: [number]) => this.execute(pool, sql, values) };
        return hasHertzBeatResourceEndpoint(binding, executor);
      }),
      readMonitoringSummary: deps.readMonitoringSummary ?? (async (connection, binding, signal) => {
        const timeout = AbortSignal.timeout(hertzBeatSummaryBudgetMs);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const runtime = this.runtimesByConn.get(connection);
        const reader = runtime ? runtime.createReader(combined) : createHertzBeatReader(connection, fetch, combined);
        return createHertzBeatMetricReader(reader, this.now).monitoringSummary(binding);
      }),
      readAlertSync: deps.readAlertSync ?? (async (pool, sourceId, now) => {
        const executor = {
          execute: (sql: string, values?: Array<string | number | Date>) => this.execute(pool, sql, values),
        } as unknown as Pool;
        return readHertzBeatSyncObservation(executor, sourceId, now);
      }),
    };
  }

  private async execute(pool: Pool, sql: string, values: Array<string | number | Date> = []) {
    const expiresAt = performance.now() + queryTimeoutMs;
    const connection = await withTimeout(pool.getConnection(), queryTimeoutMs, queryTimeoutMessage, late => late.release());
    let reusable = true;
    try {
      const remainingMs = Math.floor(expiresAt - performance.now());
      if (remainingMs <= 0) throw new Error(queryTimeoutMessage);
      // Leave a little time for MySQL to report cancellation before the client
      // deadline. On a client timeout, never return a busy socket to the pool.
      const boundedSql = sql.replace(/^\s*SELECT\b/i, 'SELECT /*+ MAX_EXECUTION_TIME(1800) */');
      try {
        return await withTimeout(connection.execute<RowDataPacket[]>(boundedSql, values), remainingMs, queryTimeoutMessage);
      } catch (error) {
        if (error instanceof Error && error.message === queryTimeoutMessage) {
          reusable = false;
          connection.destroy();
        }
        throw error;
      }
    } finally {
      if (reusable) connection.release();
    }
  }

  async resourceHealthTruth(): Promise<HealthTruth> {
    const pool = dbConnection.getPool();
    try {
      if (!pool) throw new Error('database_pool_unavailable');
      return await this.collectResourceHealthTruth(pool);
    } catch {
      // Counts are unavailable, not zero healthy resources out of a known total.
      // Keep SQL/driver error text out of the response; the stable reason identifies
      // the failed observation without exposing query parameters or credentials.
      const observedAt = new Date(this.now()).toISOString();
      const unknown = (): HealthDimension => ({
        status: 'unknown', numerator: 0, denominator: 0,
        observedAt,
        reason: pool ? 'resource_health_query_failed' : 'database_pool_unavailable',
        failedRefs: [{ type: 'system', id: 'resource_health' }],
      });
      return aggregateHealth({
        controlPlane: this.controlPlaneDimension(),
        managedAvailability: unknown(),
        dataFreshness: unknown(),
        workflow: pool ? await this.workflowDimension(pool) : {
          ...unknown(), reason: 'workflow_state_unavailable',
          failedRefs: [{ type: 'system', id: 'workflow' }],
        },
      });
    }
  }

  private controlPlaneDimension(): HealthDimension {
    const connected = dbConnection.isConnected();
    return {
      status: connected ? 'healthy' : 'critical', numerator: connected ? 1 : 0, denominator: 1,
      failedRefs: connected ? [] : [{ type: 'system', id: 'mysql' }],
      observedAt: new Date(this.now()).toISOString(), reason: connected ? undefined : 'primary_database_unavailable',
    };
  }

  private async collectResourceHealthTruth(pool: NonNullable<ReturnType<typeof dbConnection.getPool>>): Promise<HealthTruth> {
    const [instances] = await this.execute(pool, `
      SELECT di.id
      FROM database_instances di
      WHERE di.status = 'active'
    `, []) as any;
    const [servers] = await this.execute(pool, `
      SELECT s.id
      FROM servers s
      WHERE s.collection_enabled = 1
    `, []) as any;

    const resources: Array<{ type: 'instance' | 'server'; id: number }> = [
      ...instances.map((row: any) => ({ type: 'instance' as const, id: Number(row.id) })),
      ...servers.map((row: any) => ({ type: 'server' as const, id: Number(row.id) })),
    ];

    const controlPlane = this.controlPlaneDimension();
    const workflow = await this.workflowDimension(pool);
    const observedAt = new Date(this.now()).toISOString();

    if (resources.length === 0) {
      const empty: HealthDimension = {
        status: 'unknown', numerator: 0, denominator: 0, failedRefs: [], observedAt,
      };
      return aggregateHealth({
        controlPlane,
        managedAvailability: empty,
        dataFreshness: { ...empty },
        workflow,
      });
    }

    const connection = await this.resolveHertzBeatConnection();
    if (!connection) {
      const failedRefs = resources.map(({ type, id }) => ({ type, id }));
      const unconfigured: HealthDimension = {
        status: 'unknown', numerator: 0, denominator: resources.length,
        failedRefs, observedAt, reason: 'hertzbeat_not_configured',
      };
      return aggregateHealth({
        controlPlane,
        managedAvailability: unconfigured,
        dataFreshness: { ...unconfigured },
        workflow,
      });
    }

    let bindings: readonly HertzBeatBinding[];
    try {
      bindings = await this.hertzBeat.readBindings(pool, connection.sourceId);
    } catch {
      const failedRefs = resources.map(({ type, id }) => ({ type, id }));
      const unavailable: HealthDimension = {
        status: 'unknown', numerator: 0, denominator: resources.length,
        failedRefs, observedAt, reason: 'hertzbeat_bindings_unavailable',
      };
      return aggregateHealth({
        controlPlane,
        managedAvailability: unavailable,
        dataFreshness: { ...unavailable },
        workflow,
      });
    }

    const bindingByResource = new Map<string, HertzBeatBinding>();
    for (const binding of bindings) {
      if (binding.resourceKind === 'instance' || binding.resourceKind === 'server') {
        bindingByResource.set(`${binding.resourceKind}:${binding.resourceId}`, binding);
      }
    }

    const budget = AbortSignal.timeout(hertzBeatSummaryBudgetMs);
    const states = await mapBounded(resources, hertzBeatConcurrency, async (resource): Promise<ResourceMonitoringState> => {
      const binding = bindingByResource.get(`${resource.type}:${resource.id}`);
      if (!binding) {
        return { ...resource, task: 'unbound', sample: 'empty', sampleAt: null };
      }
      try {
        const matched = await this.hertzBeat.endpointMatches(binding, pool);
        if (!matched) {
          return { ...resource, task: 'unbound', sample: 'empty', sampleAt: null };
        }
      } catch {
        return { ...resource, task: 'unknown', sample: 'unknown', sampleAt: null };
      }
      try {
        const snapshot = await this.hertzBeat.readMonitoringSummary(connection, binding, budget);
        return { ...resource, task: snapshot.task, sample: snapshot.sample, sampleAt: snapshot.sampleAt };
      } catch {
        return { ...resource, task: 'unknown', sample: 'unknown', sampleAt: null };
      }
    });

    const availability = this.hertzBeatAvailabilityDimension(states, observedAt);
    const freshness = this.hertzBeatFreshnessDimension(states, observedAt);
    return aggregateHealth({
      controlPlane,
      managedAvailability: availability,
      dataFreshness: freshness,
      workflow,
    });
  }

  private hertzBeatAvailabilityDimension(states: readonly ResourceMonitoringState[], observedAt: string): HealthDimension {
    const good = states.filter(state => state.task === 'up').length;
    const failedRefs = states.filter(state => state.task !== 'up').map(({ type, id }) => ({ type, id }));
    if (failedRefs.length === 0) {
      return { status: 'healthy', numerator: good, denominator: states.length, failedRefs, observedAt };
    }
    const confirmedFailure = states.some(state => state.task === 'down' || state.task === 'paused');
    const hasUnknown = states.some(state => state.task === 'unknown');
    const allUnbound = states.every(state => state.task === 'unbound');
    if (confirmedFailure) {
      return {
        status: statusFromCounts(good, states.length),
        numerator: good,
        denominator: states.length,
        failedRefs,
        observedAt,
        reason: 'managed_resource_unavailable',
      };
    }
    return {
      status: good === 0 ? 'unknown' : 'degraded',
      numerator: good,
      denominator: states.length,
      failedRefs,
      observedAt,
      reason: allUnbound ? 'hertzbeat_monitor_unbound' : hasUnknown ? 'hertzbeat_monitoring_unavailable' : 'hertzbeat_monitor_unbound',
    };
  }

  private hertzBeatFreshnessDimension(states: readonly ResourceMonitoringState[], observedAt: string): HealthDimension {
    const good = states.filter(state => state.task !== 'unbound' && state.sample === 'fresh').length;
    const failedRefs = states
      .filter(state => !(state.task !== 'unbound' && state.sample === 'fresh'))
      .map(({ type, id }) => ({ type, id }));
    if (failedRefs.length === 0) {
      return { status: 'healthy', numerator: good, denominator: states.length, failedRefs, observedAt };
    }
    const confirmedStaleOrEmpty = states.some(
      state => state.task !== 'unbound' && (state.sample === 'stale' || state.sample === 'empty'),
    );
    const hasUnknown = states.some(state => state.task !== 'unbound' && state.sample === 'unknown');
    const allUnbound = states.every(state => state.task === 'unbound');
    if (confirmedStaleOrEmpty) {
      return {
        status: statusFromCounts(good, states.length),
        numerator: good,
        denominator: states.length,
        failedRefs,
        observedAt,
        reason: 'required_metric_stale_or_missing',
      };
    }
    return {
      status: good === 0 ? 'unknown' : 'degraded',
      numerator: good,
      denominator: states.length,
      failedRefs,
      observedAt,
      reason: allUnbound ? 'hertzbeat_monitor_unbound' : hasUnknown ? 'hertzbeat_monitoring_unavailable' : 'hertzbeat_monitor_unbound',
    };
  }

  private async workflowDimension(pool: Pool): Promise<HealthDimension> {
    try {
      const [rows] = await this.execute(pool, `SELECT COUNT(*) AS failed FROM cron_job_logs WHERE status = 'error' AND started_at > NOW() - INTERVAL 15 MINUTE`);
      const failed = Number(rows[0]?.failed ?? 0);
      return {
        status: failed ? 'degraded' : 'healthy',
        numerator: failed ? 0 : 1,
        denominator: 1,
        failedRefs: failed ? [{ type: 'system', id: 'cron_jobs' }] : [],
        observedAt: new Date(this.now()).toISOString(),
        reason: failed ? 'recent_workflow_failures' : undefined,
      };
    } catch {
      return {
        status: 'unknown',
        numerator: 0,
        denominator: 1,
        failedRefs: [{ type: 'system', id: 'workflow' }],
        observedAt: new Date(this.now()).toISOString(),
        reason: 'workflow_state_unavailable',
      };
    }
  }

  // ── Safe wrapper ─────────────────────────────────────

  async _checkSafe(
    fn: () => Promise<ConsistencyCheck>,
    id: string,
    label: string,
    category: string,
  ): Promise<ConsistencyCheck> {
    try {
      return await fn();
    } catch (err: any) {
      return {
        id,
        label,
        category,
        status: 'fail',
        severity: 'critical',
        summary: `检查异常: ${err.message}`,
        recommendation: '请检查服务日志和数据库连接',
      };
    }
  }

  // ── 1. Instance count match ──────────────────────────

  async _checkInstanceCountMatch(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const [rows] = await this.execute(pool,
      'SELECT COUNT(*) as active_count FROM database_instances WHERE status = ?',
      ['active'],
    ) as any;

    const activeCount = Number(rows[0]?.active_count || 0);
    if (activeCount > 0) {
      return {
        id: 'instance_count_match',
        label: '活跃实例数量',
        category: 'instance',
        status: 'pass',
        severity: 'info',
        summary: `当前活跃实例 ${activeCount} 个`,
      };
    }
    return {
      id: 'instance_count_match',
      label: '活跃实例数量',
      category: 'instance',
      status: 'fail',
      severity: 'critical',
      summary: '无活跃实例',
      recommendation: '请添加数据库实例',
    };
  }

  // ── 2. HertzBeat binding integrity ───────────────────

  private async resolveHertzBeatConnection(): Promise<HertzBeatConnection | undefined> {
    if (this.customReadConnection) return this.hertzBeat.readConnection();
    const runtime = await hertzBeatRuntime.resolve();
    if (!runtime) return undefined;
    const conn: HertzBeatConnection = {
      sourceId: runtime.sourceId,
      origin: runtime.apiOrigin ?? '',
      ...(runtime.viewerOrigin ? { viewerOrigin: runtime.viewerOrigin } : {}),
      token: () => '',
    };
    this.runtimesByConn.set(conn, runtime);
    return conn;
  }

  async _checkHertzBeatBindingIntegrity(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const activeConnection = await this.resolveHertzBeatConnection();
    const activeRuntime = activeConnection ? this.runtimesByConn.get(activeConnection) : undefined;

    if (activeRuntime?.mode === 'db' || (!this.customReadConnection && await hertzBeatRuntime.isDbSingleSourceActive())) {
      const [instRows] = await this.execute(pool, `
        SELECT id, lifecycle_state, hertzbeat_sync_status, hertzbeat_monitor_id, hertzbeat_app
        FROM database_instances
        WHERE hertzbeat_sync_status <> 'none' OR hertzbeat_monitor_id IS NOT NULL
      `, []) as any;
      const [srvRows] = await this.execute(pool, `
        SELECT id, hertzbeat_sync_status, hertzbeat_monitor_id, hertzbeat_app
        FROM servers
        WHERE hertzbeat_sync_status <> 'none' OR hertzbeat_monitor_id IS NOT NULL
      `, []) as any;
      const [devRows] = await this.execute(pool, `
        SELECT id, hertzbeat_sync_status, hertzbeat_monitor_id, hertzbeat_app
        FROM network_devices
        WHERE hertzbeat_sync_status <> 'none' OR hertzbeat_monitor_id IS NOT NULL
      `, []) as any;

      const stuck: Array<{ kind: string; id: number; state: string }> = [];
      const brokenActive: Array<{ kind: string; id: number; monitor_id: number | null; app: string | null }> = [];
      const orphaned: Array<{ kind: string; id: number; state: string; lifecycle_state: string | null }> = [];
      const degraded: Array<{ kind: string; id: number; state: string }> = [];

      const inspect = (kind: string, rows: any[], hasLifecycle: boolean) => {
        for (const row of rows ?? []) {
          const id = Number(row.id);
          const state = String(row.hertzbeat_sync_status ?? '');
          const monitorId = row.hertzbeat_monitor_id == null ? null : Number(row.hertzbeat_monitor_id);
          const app = row.hertzbeat_app == null ? null : String(row.hertzbeat_app);
          if (state === 'creating') stuck.push({ kind, id, state });
          if (state === 'synced' && (monitorId === null || !app)) brokenActive.push({ kind, id, monitor_id: monitorId, app });
          if (state === 'remote_missing' || state === 'sync_failed') degraded.push({ kind, id, state });
          if (hasLifecycle && row.lifecycle_state !== 'available' && (state !== 'none' || monitorId !== null)) {
            orphaned.push({ kind, id, state, lifecycle_state: row.lifecycle_state ?? null });
          }
        }
      };
      inspect('instance', instRows, true);
      inspect('server', srvRows, false);
      inspect('network_device', devRows, false);

      if (!brokenActive.length && !orphaned.length && !stuck.length && !degraded.length) {
        return {
          id: 'hertzbeat_binding_integrity',
          label: 'HertzBeat 监控绑定一致性',
          category: 'platform',
          status: 'pass',
          severity: 'info',
          summary: 'HertzBeat 监控绑定状态一致，无悬空或异常记录',
        };
      }
      const parts: string[] = [];
      if (brokenActive.length) parts.push(`${brokenActive.length} 个已同步资源缺少任务 ID 或模板`);
      if (orphaned.length) parts.push(`${orphaned.length} 个已绑定实例处于非可用生命周期`);
      if (stuck.length) parts.push(`${stuck.length} 个资源处于创建同步中间态`);
      if (degraded.length) parts.push(`${degraded.length} 个资源监控缺失或同步失败`);
      const hasMajor = brokenActive.length > 0 || orphaned.length > 0;
      return {
        id: 'hertzbeat_binding_integrity',
        label: 'HertzBeat 监控绑定一致性',
        category: 'platform',
        status: hasMajor ? 'fail' : 'warn',
        severity: hasMajor ? 'major' : 'minor',
        summary: parts.join('；'),
        details: { broken_active: brokenActive, orphaned, stuck, degraded },
        recommendation: '请在资源页面执行「核对状态」「重试同步」或「重建监控」',
      };
    }

    const [managedRows] = await this.execute(pool, `
      SELECT m.instance_id, m.source_id, m.state, m.monitor_id,
             (m.binding IS NOT NULL) AS has_binding,
             di.id AS live_instance_id, di.lifecycle_state
      FROM hertzbeat_managed_monitors m
      LEFT JOIN database_instances di ON di.id = m.instance_id
    `, []) as any;

    const stuck: Array<{ instance_id: number; state: string }> = [];
    const brokenActive: Array<{ instance_id: number; monitor_id: number | null; has_binding: boolean }> = [];
    const orphaned: Array<{ instance_id: number; state: string; lifecycle_state: string | null }> = [];

    for (const row of managedRows) {
      const instanceId = Number(row.instance_id);
      const state = String(row.state ?? '');
      const hasBinding = Boolean(row.has_binding);
      const monitorId = row.monitor_id == null ? null : Number(row.monitor_id);
      if (state === 'creating' || state === 'retiring') {
        stuck.push({ instance_id: instanceId, state });
      }
      if (state === 'active' && (monitorId === null || !hasBinding)) {
        brokenActive.push({ instance_id: instanceId, monitor_id: monitorId, has_binding: hasBinding });
      }
      if (state !== 'retired' && (row.live_instance_id == null || row.lifecycle_state !== 'available')) {
        orphaned.push({ instance_id: instanceId, state, lifecycle_state: row.lifecycle_state ?? null });
      }
    }

    const mismatchedStatic: Array<{ resourceKind: string; resourceId: number; monitorId: number }> = [];
    const connection = await this.resolveHertzBeatConnection();
    if (connection) {
      const staticBindings = this.hertzBeat.readStaticBindings()
        .filter(binding => binding.sourceId === connection.sourceId);
      const checks = await mapBounded(staticBindings, hertzBeatConcurrency, async binding => {
        try {
          return { binding, matched: await this.hertzBeat.endpointMatches(binding, pool) };
        } catch {
          return { binding, matched: false };
        }
      });
      for (const { binding, matched } of checks) {
        if (!matched) {
          mismatchedStatic.push({
            resourceKind: binding.resourceKind,
            resourceId: binding.resourceId,
            monitorId: binding.monitorId,
          });
        }
      }
    }

    if (brokenActive.length === 0 && orphaned.length === 0 && mismatchedStatic.length === 0 && stuck.length === 0) {
      return {
        id: 'hertzbeat_binding_integrity',
        label: 'HertzBeat 监控绑定一致性',
        category: 'platform',
        status: 'pass',
        severity: 'info',
        summary: 'HertzBeat 监控绑定状态一致，无悬空或异常记录',
      };
    }

    const parts: string[] = [];
    if (brokenActive.length > 0) parts.push(`${brokenActive.length} 个活跃受管监控缺少任务或绑定快照`);
    if (orphaned.length > 0) parts.push(`${orphaned.length} 个受管监控关联的实例不可用`);
    if (mismatchedStatic.length > 0) parts.push(`${mismatchedStatic.length} 个静态监控绑定与资源端点不匹配`);
    if (stuck.length > 0) parts.push(`${stuck.length} 个受管监控处于创建/退役中间态`);

    const hasMajor = brokenActive.length > 0 || orphaned.length > 0 || mismatchedStatic.length > 0;
    return {
      id: 'hertzbeat_binding_integrity',
      label: 'HertzBeat 监控绑定一致性',
      category: 'platform',
      status: hasMajor ? 'fail' : 'warn',
      severity: hasMajor ? 'major' : 'minor',
      summary: parts.join('；'),
      details: {
        broken_active: brokenActive,
        orphaned,
        mismatched_static: mismatchedStatic,
        stuck,
      },
      recommendation: hasMajor
        ? '请核对 HertzBeat 受管与静态监控绑定及目标资源端点配置'
        : '请检查处于中间态的 HertzBeat 受管监控任务是否卡滞',
    };
  }

  // ── 3. HertzBeat metrics freshness ───────────────────

  async _checkMetricsFreshness(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const connection = await this.resolveHertzBeatConnection();
    if (!connection) {
      return {
        id: 'metrics_freshness',
        label: 'HertzBeat 指标采集新鲜度',
        category: 'metrics',
        status: 'warn',
        severity: 'minor',
        summary: 'HertzBeat 监控未配置，无法校验指标采集新鲜度',
        recommendation: '请配置 HertzBeat 连接和资源监控绑定',
      };
    }

    const bindings = await this.hertzBeat.readBindings(pool, connection.sourceId);
    if (bindings.length === 0) {
      return {
        id: 'metrics_freshness',
        label: 'HertzBeat 指标采集新鲜度',
        category: 'metrics',
        status: 'warn',
        severity: 'minor',
        summary: '暂无已绑定的 HertzBeat 监控任务',
        recommendation: '请为纳管资源绑定 HertzBeat 监控任务',
      };
    }

    const nowMs = this.now();
    const budget = AbortSignal.timeout(hertzBeatSummaryBudgetMs);
    const results = await mapBounded(bindings, hertzBeatConcurrency, async binding => {
      try {
        const snapshot = await this.hertzBeat.readMonitoringSummary(connection, binding, budget);
        return { binding, ...snapshot };
      } catch {
        return { binding, task: 'unknown' as const, sample: 'unknown' as const, sampleAt: null };
      }
    });

    const total = results.length;
    const fresh = results.filter(r => r.sample === 'fresh').length;
    const stale = results.filter(r => r.sample === 'stale').length;
    const empty = results.filter(r => r.sample === 'empty').length;
    const unknown = results.filter(r => r.sample === 'unknown').length;
    const newestSampleAt = results.reduce<number | null>(
      (latest, item) => item.sampleAt === null ? latest : latest === null ? item.sampleAt : Math.max(latest, item.sampleAt),
      null,
    );

    const details = results.map(r => ({
      resourceKind: r.binding.resourceKind,
      resourceId: r.binding.resourceId,
      monitorId: r.binding.monitorId,
      task: r.task,
      sample: r.sample,
      sampleAt: r.sampleAt === null ? null : new Date(r.sampleAt).toISOString(),
    }));

    if (unknown === total) {
      return {
        id: 'metrics_freshness',
        label: 'HertzBeat 指标采集新鲜度',
        category: 'metrics',
        status: 'fail',
        severity: 'major',
        summary: '无法确认 HertzBeat 监控样本新鲜度（上游不可达或状态未知）',
        details,
        recommendation: '请检查 HertzBeat 服务与监控读取代理状态',
      };
    }

    if (fresh === total) {
      const ageMin = newestSampleAt !== null ? Math.max(0, (nowMs - newestSampleAt) / 60_000) : null;
      return {
        id: 'metrics_freshness',
        label: 'HertzBeat 指标采集新鲜度',
        category: 'metrics',
        status: 'pass',
        severity: 'info',
        summary: ageMin !== null
          ? `HertzBeat 指标新鲜（${fresh}/${total} 个绑定，最新样本 ${ageMin.toFixed(1)} 分钟前）`
          : `HertzBeat 指标新鲜（${fresh}/${total} 个绑定）`,
      };
    }

    if (fresh > 0) {
      return {
        id: 'metrics_freshness',
        label: 'HertzBeat 指标采集新鲜度',
        category: 'metrics',
        status: 'warn',
        severity: 'minor',
        summary: `${fresh}/${total} 个 HertzBeat 绑定样本新鲜（过期 ${stale}、无样本 ${empty}、未知 ${unknown}）`,
        details,
        recommendation: '请检查异常或滞后的 HertzBeat 监控任务及目标连通性',
      };
    }

    return {
      id: 'metrics_freshness',
      label: 'HertzBeat 指标采集新鲜度',
      category: 'metrics',
      status: 'fail',
      severity: 'major',
      summary: `0/${total} 个 HertzBeat 绑定存在新鲜样本（过期 ${stale}、无样本 ${empty}、未知 ${unknown}）`,
      details,
      recommendation: 'HertzBeat 指标采集可能已中断，请检查监控任务和上游采集服务',
    };
  }

  // ── 4. HertzBeat alert sync status ───────────────────

  async _checkHertzBeatAlertSync(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const connection = await this.resolveHertzBeatConnection();
    if (!connection) {
      return {
        id: 'hertzbeat_alert_sync',
        label: 'HertzBeat 告警同步状态',
        category: 'alert',
        status: 'warn',
        severity: 'minor',
        summary: 'HertzBeat 告警同步未配置',
        recommendation: '请配置 HertzBeat 连接以启用告警同步',
      };
    }

    const observation = await this.hertzBeat.readAlertSync(pool, connection.sourceId, this.now());
    if (observation.upstreamStatus === 'fresh' && observation.scanStatus === 'complete') {
      const lagSec = observation.lastSuccessAt !== null
        ? Math.max(0, Math.round((observation.observedAt - observation.lastSuccessAt) / 1000))
        : null;
      return {
        id: 'hertzbeat_alert_sync',
        label: 'HertzBeat 告警同步状态',
        category: 'alert',
        status: 'pass',
        severity: 'info',
        summary: lagSec !== null
          ? `HertzBeat 告警同步正常（最近同步 ${lagSec} 秒前）`
          : 'HertzBeat 告警同步正常',
        details: observation,
      };
    }

    if (observation.upstreamStatus === 'stale') {
      return {
        id: 'hertzbeat_alert_sync',
        label: 'HertzBeat 告警同步状态',
        category: 'alert',
        status: 'warn',
        severity: 'minor',
        summary: `HertzBeat 告警同步滞后或全量扫描未完成（scan=${observation.scanStatus}）`,
        details: observation,
        recommendation: '请检查 HertzBeat 告警同步任务执行频率与上游延迟',
      };
    }

    return {
      id: 'hertzbeat_alert_sync',
      label: 'HertzBeat 告警同步状态',
      category: 'alert',
      status: 'fail',
      severity: 'major',
      summary: 'HertzBeat 告警同步异常或尚未成功同步',
      details: observation,
      recommendation: '请检查 HertzBeat 连接、读取凭据及告警同步日志',
    };
  }

  // ── 5. RBAC orphan records ───────────────────────────

  async _checkRbacOrphanRecords(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const [rolePermRows] = await this.execute(pool,
      `SELECT rp.id FROM role_permissions rp
       LEFT JOIN roles r ON rp.role_id = r.id
       WHERE r.id IS NULL`,
      [],
    ) as any;

    const [userRoleRows] = await this.execute(pool,
      `SELECT ur.id FROM user_roles ur
       LEFT JOIN users u ON ur.user_id = u.id
       WHERE u.id IS NULL`,
      [],
    ) as any;

    const totalOrphans = rolePermRows.length + userRoleRows.length;
    if (totalOrphans === 0) {
      return {
        id: 'rbac_orphan_records',
        label: 'RBAC 悬空记录',
        category: 'rbac',
        status: 'pass',
        severity: 'info',
        summary: '无悬空的 role_permissions 或 user_roles 记录',
      };
    }
    return {
      id: 'rbac_orphan_records',
      label: 'RBAC 悬空记录',
      category: 'rbac',
      status: 'warn',
      severity: 'minor',
      summary: `${totalOrphans} 条悬空记录（role_permissions: ${rolePermRows.length}, user_roles: ${userRoleRows.length}）`,
      recommendation: '请清理悬空的 role_permissions 或 user_roles 记录',
    };
  }

  // ── 6. Cron hung/stalled jobs ────────────────────────

  async _checkCronHungJobs(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const [hungRows] = await this.execute(pool,
      `SELECT cj.id, cj.name, cjl.started_at
       FROM cron_jobs cj
       JOIN cron_job_logs cjl ON cj.id = cjl.job_id AND cjl.status = ?
       WHERE cj.enabled = TRUE AND cjl.started_at < NOW() - INTERVAL 10 MINUTE`,
      ['running'],
    ) as any;

    const [stalledRows] = await this.execute(pool,
      `SELECT id, name, next_run_at
       FROM cron_jobs
       WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at < NOW()`,
      [],
    ) as any;

    const hungCount = hungRows.length;
    const stalledCount = stalledRows.length;
    if (hungCount === 0 && stalledCount === 0) {
      return {
        id: 'cron_hung_jobs',
        label: '定时任务状态检查',
        category: 'cron',
        status: 'pass',
        severity: 'info',
        summary: '所有定时任务正常运行',
      };
    }

    const parts: string[] = [];
    if (hungCount > 0) parts.push(`${hungCount} 个任务悬挂超过 10 分钟`);
    if (stalledCount > 0) parts.push(`${stalledCount} 个任务超过预定执行时间`);

    return {
      id: 'cron_hung_jobs',
      label: '定时任务状态检查',
      category: 'cron',
      status: hungCount > 0 ? 'fail' : 'warn',
      severity: hungCount > 0 ? 'major' : 'minor',
      summary: parts.join('；'),
      details: {
        hung: hungRows.map((r: any) => ({ id: r.id, name: r.name, started_at: r.started_at })),
        stalled: stalledRows.map((r: any) => ({ id: r.id, name: r.name, next_run_at: r.next_run_at })),
      },
      recommendation: hungCount > 0
        ? '请检查 cron 执行器或手动复位悬挂任务'
        : '请检查 cron 执行器调度是否正常',
    };
  }

  // ── 7. Chat session stats ────────────────────────────

  async _checkChatSessionStats(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const [rows] = await this.execute(pool,
      `SELECT cs.id, cs.session_id, cs.message_count as stored_count,
              COUNT(cm.id) as actual_count,
              cs.last_message_at as stored_last_msg,
              MAX(cm.created_at) as actual_last_msg
       FROM chat_sessions cs
       LEFT JOIN chat_messages cm ON cs.session_id = cm.session_id
       GROUP BY cs.id, cs.session_id, cs.message_count, cs.last_message_at`,
      [],
    ) as any;

    const mismatches: any[] = [];
    let deferredSessions = 0; // DirectAdapter sessions don't maintain aggregates
    let emptySessions = 0; // sessions with 0 actual messages but residual metadata
    for (const r of rows) {
      const storedCount = Number(r.stored_count || 0);
      const actualCount = Number(r.actual_count || 0);
      const storedLast = r.stored_last_msg ? new Date(r.stored_last_msg).getTime() : null;
      const actualLast = r.actual_last_msg ? new Date(r.actual_last_msg).getTime() : null;

      if (storedCount !== actualCount || storedLast?.toString() !== actualLast?.toString()) {
        // DirectAdapter sessions never update message_count — known behavior
        if (storedCount === 0 && actualCount > 0) {
          deferredSessions++;
        } else if (actualCount === 0 && storedCount === 0 && storedLast && !actualLast) {
          // Empty sessions with residual last_message_at after message deletion
          emptySessions++;
        } else {
          mismatches.push({
            session_id: r.session_id,
            stored_count: storedCount,
            actual_count: actualCount,
            stored_last_msg: r.stored_last_msg,
            actual_last_msg: r.actual_last_msg,
          });
        }
      }
    }

    if (mismatches.length === 0 && deferredSessions === 0 && emptySessions === 0) {
      return {
        id: 'chat_session_stats',
        label: 'Chat 会话统计一致性',
        category: 'chat',
        status: 'pass',
        severity: 'info',
        summary: '所有 Chat 会话的消息计数和时间戳一致',
      };
    }

    const parts: string[] = [];
    if (mismatches.length > 0) parts.push(`${mismatches.length} 个会话统计数据不一致`);
    if (deferredSessions > 0) parts.push(`${deferredSessions} 个 DirectAdapter 会话不维护计数`);
    if (emptySessions > 0) parts.push(`${emptySessions} 个空会话残留元数据`);

    return {
      id: 'chat_session_stats',
      label: 'Chat 会话统计一致性',
      category: 'chat',
      status: mismatches.length > 0 ? 'warn' : 'pass',
      severity: mismatches.length > 0 ? 'minor' : 'info',
      summary: parts.join('；'),
      details: { mismatches, deferred_sessions: deferredSessions, empty_sessions: emptySessions },
      recommendation: mismatches.length > 0 ? '会话统计数据不一致，可运行修复脚本重建计数' : '非功能性残留数据，不影响功能',
    };
  }

  // ── 8. Approval event integrity ──────────────────────

  async _checkApprovalEventIntegrity(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');

    const [orphanRows] = await this.execute(pool,
      `SELECT ar.id FROM approval_requests ar
       WHERE ar.status IN (?, ?)
       AND (NOT EXISTS (
         SELECT 1 FROM approval_events ae
         WHERE ae.request_id = ar.id AND ae.event_type = ?
       ) OR (ar.status = ? AND NOT EXISTS (
         SELECT 1 FROM approval_events ae
         WHERE ae.request_id = ar.id AND ae.event_type = ?
       )))`,
      ['approved', 'executed', 'approved', 'executed', 'executed'],
    ) as any;

    const [oldPendingRows] = await this.execute(pool,
      `SELECT id, created_at FROM approval_requests
       WHERE status = ? AND created_at < NOW() - INTERVAL 7 DAY`,
      ['pending'],
    ) as any;

    const orphanCount = orphanRows.length;
    const oldPendingCount = oldPendingRows.length;

    if (orphanCount === 0 && oldPendingCount === 0) {
      return {
        id: 'approval_event_integrity',
        label: '审批事件完整性',
        category: 'approval',
        status: 'pass',
        severity: 'info',
        summary: '所有审批请求的事件记录完整',
      };
    }

    const parts: string[] = [];
    if (orphanCount > 0) parts.push(`${orphanCount} 个已批准/执行请求缺少对应事件`);
    if (oldPendingCount > 0) parts.push(`${oldPendingCount} 个请求待处理超过 7 天`);

    return {
      id: 'approval_event_integrity',
      label: '审批事件完整性',
      category: 'approval',
      status: orphanCount > 0 ? 'fail' : 'warn',
      severity: orphanCount > 0 ? 'major' : 'minor',
      summary: parts.join('；'),
      details: {
        orphaned_approvals: orphanRows.map((r: any) => ({ id: r.id })),
        old_pending: oldPendingRows.map((r: any) => ({ id: r.id, created_at: r.created_at })),
      },
      recommendation: orphanCount > 0
        ? '请检查审批请求的事件记录是否丢失'
        : '请处理超期的待审批请求',
    };
  }

  // ── 9. Notification closure ──────────────────────────

  async _checkNotificationClosure(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('数据库未连接');
    const activeJobs = "job_type = 'report.notify'";
    const [rows] = await this.execute(pool, `
      SELECT
        (SELECT COUNT(*) FROM notification_channels WHERE enabled = TRUE) AS enabled_channels,
        0 AS invalid_channels,
        (SELECT COUNT(*) FROM workflow_jobs
          WHERE ${activeJobs}
            AND ((state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < NOW()))
              OR (state IN ('queued', 'retry') AND available_at < NOW() - INTERVAL 5 MINUTE))) AS stuck_jobs,
        (SELECT COUNT(*) FROM workflow_jobs
          WHERE ${activeJobs} AND state = 'dead_letter') AS dead_letter_jobs,
        (SELECT COUNT(*) FROM report_notification_deliveries
          WHERE status = 'started' AND finished_at IS NULL AND created_at < NOW() - INTERVAL 5 MINUTE) AS stale_attempts,
        0 AS unpersisted_sent
    `, []) as any;
    const counts = {
      enabled_channels: Number(rows[0]?.enabled_channels ?? 0),
      invalid_channels: Number(rows[0]?.invalid_channels ?? 0),
      stuck_jobs: Number(rows[0]?.stuck_jobs ?? 0),
      dead_letter_jobs: Number(rows[0]?.dead_letter_jobs ?? 0),
      stale_attempts: Number(rows[0]?.stale_attempts ?? 0),
      unpersisted_sent: Number(rows[0]?.unpersisted_sent ?? 0),
    };
    const issueCounts = [counts.invalid_channels, counts.stuck_jobs, counts.dead_letter_jobs, counts.stale_attempts];
    if (issueCounts.every((count) => count === 0)) {
      return {
        id: 'notification_closure',
        label: '业务通知闭环完成性',
        category: 'notification',
        status: 'pass',
        severity: 'info',
        summary: `通知闭环正常：${counts.enabled_channels} 个启用渠道，工作流与投递记录均已收敛`,
        details: counts,
      };
    }
    const issueSummary = [
      counts.invalid_channels ? `${counts.invalid_channels} 个渠道配置异常` : '',
      counts.stuck_jobs ? `${counts.stuck_jobs} 个超时任务` : '',
      counts.dead_letter_jobs ? `${counts.dead_letter_jobs} 个死信任务` : '',
      counts.stale_attempts ? `${counts.stale_attempts} 个超时投递尝试` : '',
    ].filter(Boolean).join('，');
    return {
      id: 'notification_closure',
      label: '业务通知闭环完成性',
      category: 'notification',
      status: 'fail',
      severity: counts.dead_letter_jobs > 0 || counts.stuck_jobs > 0 ? 'critical' : 'major',
      summary: `通知闭环异常：${issueSummary}`,
      details: counts,
      recommendation: '请处理通知死信与超时任务，并核对投递尝试和最终通知记录',
    };
  }

  async healthOverview(force = false): Promise<HealthOverview> {
    const now = this.now();
    if (!force && this.overviewCache && this.overviewCache.expiresAt > now) {
      return this.overviewCache.value;
    }
    if (this.overviewInFlight) return this.overviewInFlight;

    const request = Promise.all([this.runAllChecks(), this.resourceHealthTruth()])
      .then(([consistency, truth]) => {
        const value = { ...consistency, truth };
        this.overviewCache = { value, expiresAt: this.now() + 10_000 };
        return value;
      })
      .finally(() => {
        if (this.overviewInFlight === request) this.overviewInFlight = null;
      });
    this.overviewInFlight = request;
    return request;
  }

  // ── Readiness check ──────────────────────────────────

  async _checkReadiness(): Promise<ReadinessStatus> {
    const dbConnected = dbConnection.isConnected();

    let dbReachable = false;
    if (dbConnected) {
      try {
        const pool = dbConnection.getPool();
        if (pool) {
          await this.execute(pool, 'SELECT 1', []);
          dbReachable = true;
        }
      } catch {
        dbReachable = false;
      }
    }

    let llmProvider = false;
    if (dbConnected) {
      try {
        const pool = dbConnection.getPool();
        if (pool) {
          const [rows] = await this.execute(pool,
            'SELECT id FROM llm_providers WHERE enabled = TRUE LIMIT 1',
            [],
          ) as any;
          llmProvider = rows.length > 0;
        }
      } catch {
        llmProvider = false;
      }
    }

    let cronRunning = false;
    if (dbConnected) {
      try {
        const pool = dbConnection.getPool();
        if (pool) {
          const [rows] = await this.execute(pool,
            'SELECT id FROM cron_jobs WHERE enabled = TRUE LIMIT 1',
            [],
          ) as any;
          cronRunning = rows.length > 0;
        }
      } catch {
        cronRunning = false;
      }
    }

    let agentEngine = false;
    try {
      const wsUrl = process.env.AGENT_WS_URL || 'ws://127.0.0.1:28888/ws';
      const url = new URL(wsUrl);
      const host = url.hostname || '127.0.0.1';
      const port = parseInt(url.port || '28888', 10);

      agentEngine = await new Promise<boolean>((resolve) => {
        const socket = new net.Socket();
        const timeout = setTimeout(() => {
          socket.destroy();
          resolve(false);
        }, 2000);

        socket.connect(port, host, () => {
          clearTimeout(timeout);
          socket.destroy();
          resolve(true);
        });

        socket.on('error', () => {
          clearTimeout(timeout);
          socket.destroy();
          resolve(false);
        });
      });
    } catch {
      agentEngine = false;
    }

    return { db_connected: dbConnected, db_reachable: dbReachable, llm_provider: llmProvider, cron_running: cronRunning, agent_engine: agentEngine };
  }

  // ── Run all checks ───────────────────────────────────

  async runPlatformChecks() {
    const checks = await Promise.all([
      this._checkSafe(() => this.checkPlatformDatabase(), 'platform_db_query', '平台库查询', 'platform'),
      this._checkSafe(() => this._checkHertzBeatBindingIntegrity(), 'hertzbeat_binding_integrity', 'HertzBeat 监控绑定一致性', 'platform'),
      ...this.platformIntegrityChecks(),
    ]);
    return {
      checkedAt: new Date(this.now()).toISOString(),
      checks: checks.map(({ details: _details, ...check }) =>
        check.summary.startsWith('检查异常:') ? { ...check, summary: '检查执行失败，请核对平台日志。' } : check),
    };
  }

  private async checkPlatformDatabase(): Promise<ConsistencyCheck> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('PLATFORM_DATABASE_UNAVAILABLE');
    await this.execute(pool, 'SELECT 1');
    return {
      id: 'platform_db_query', label: '平台库查询', category: 'platform',
      status: 'pass', severity: 'info', summary: '平台库能执行查询。',
    };
  }

  private platformIntegrityChecks() {
    return [
      this._checkSafe(() => this._checkRbacOrphanRecords(), 'rbac_orphan_records', 'RBAC 悬空记录', 'rbac'),
      this._checkSafe(() => this._checkCronHungJobs(), 'cron_hung_jobs', '定时任务状态检查', 'cron'),
      this._checkSafe(() => this._checkChatSessionStats(), 'chat_session_stats', 'Chat 会话统计一致性', 'chat'),
      this._checkSafe(() => this._checkApprovalEventIntegrity(), 'approval_event_integrity', '审批事件完整性', 'approval'),
      this._checkSafe(() => this._checkNotificationClosure(), 'notification_closure', '通知闭环完成性', 'notification'),
    ];
  }

  async runAllChecks(): Promise<ConsistencyResponse> {
    const checksInFlight = Promise.all([
      this._checkSafe(() => this._checkInstanceCountMatch(), 'instance_count_match', '活跃实例数量', 'instance'),
      this._checkSafe(() => this._checkHertzBeatBindingIntegrity(), 'hertzbeat_binding_integrity', 'HertzBeat 监控绑定一致性', 'platform'),
      this._checkSafe(() => this._checkMetricsFreshness(), 'metrics_freshness', 'HertzBeat 指标采集新鲜度', 'metrics'),
      this._checkSafe(() => this._checkHertzBeatAlertSync(), 'hertzbeat_alert_sync', 'HertzBeat 告警同步状态', 'alert'),
      ...this.platformIntegrityChecks(),
    ]);
    const [checks, readiness] = await Promise.all([checksInFlight, this._checkReadiness()]);

    const pass = checks.filter(c => c.status === 'pass').length;
    const warn = checks.filter(c => c.status === 'warn').length;
    const fail = checks.filter(c => c.status === 'fail').length;
    const deferred = checks.filter(c => c.status === 'deferred').length;

    return {
      timestamp: new Date(this.now()).toISOString(),
      summary: { pass, warn, fail, deferred, total: checks.length },
      checks,
      readiness,
    };
  }
}

// ── Singleton ───────────────────────────────────────────

export const consistencyChecker = new ConsistencyChecker();
