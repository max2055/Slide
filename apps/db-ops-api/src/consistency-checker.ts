import * as net from 'net';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { dbConnection } from './db-connection';
import { aggregateHealth, statusFromCounts, type HealthDimension, type HealthTruth } from './health-truth.js';
import { withTimeout } from './promise-timeout.js';
import type { HertzBeatBinding } from './monitoring/hertzbeat/bindings.js';
import type { HertzBeatMonitoringSummaryItem } from './monitoring/hertzbeat/contract.js';
import { readHertzBeatSyncObservation } from './monitoring/hertzbeat/events-sync.js';
import { createHertzBeatMetricReader } from './monitoring/hertzbeat/metrics.js';
import { hasHertzBeatResourceEndpoint } from './monitoring/hertzbeat/resource-access.js';
import { createHertzBeatReader, type HertzBeatConnection } from './monitoring/hertzbeat/transport.js';
import { hertzBeatRuntime, type ActiveHertzBeatRuntime } from './monitoring/hertzbeat/runtime.js';

const QUERY_TIMEOUT_MS = 2_000, QUERY_TIMEOUT_MSG = '数据库检查超时', HB_BUDGET_MS = 5_000, HB_CONCURRENCY = 4;

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'deferred';
export interface ConsistencyCheck {
  id: string; label: string; category: string; status: CheckStatus;
  severity: 'info' | 'minor' | 'major' | 'critical'; summary: string; details?: unknown; recommendation?: string;
}
export interface ReadinessStatus { db_connected: boolean; db_reachable: boolean; llm_provider: boolean; cron_running: boolean; agent_engine: boolean; }
export interface ConsistencyResponse {
  timestamp: string; summary: { pass: number; warn: number; fail: number; deferred: number; total: number };
  checks: ConsistencyCheck[]; readiness: ReadinessStatus;
}
export interface HealthOverview extends ConsistencyResponse { truth: HealthTruth; }

type HertzBeatSummarySnapshot = Pick<HertzBeatMonitoringSummaryItem, 'task' | 'sample' | 'sampleAt'>;
type ResourceMonitoringState = { type: 'instance' | 'server'; id: number; task: HertzBeatSummarySnapshot['task'] | 'unbound'; sample: HertzBeatSummarySnapshot['sample']; sampleAt: number | null };

export interface ConsistencyCheckerHertzBeatDeps {
  readConnection?: () => HertzBeatConnection | undefined;
  readStaticBindings?: () => readonly HertzBeatBinding[];
  readBindings?: (pool: Pool, sourceId: string) => Promise<readonly HertzBeatBinding[]>;
  endpointMatches?: (binding: HertzBeatBinding, pool: Pool) => Promise<boolean>;
  readMonitoringSummary?: (connection: HertzBeatConnection, binding: HertzBeatBinding, signal?: AbortSignal) => Promise<HertzBeatSummarySnapshot>;
  readAlertSync?: (pool: Pool, sourceId: string, now?: number) => Promise<Awaited<ReturnType<typeof readHertzBeatSyncObservation>>>;
  now?: () => number;
}

interface CheckMeta { id: string; label: string; category: string; }
const CHECK_META = {
  platformDb: { id: 'platform_db_query', label: '平台库查询', category: 'platform' },
  instanceCount: { id: 'instance_count_match', label: '活跃实例数量', category: 'instance' },
  hertzBeatBinding: { id: 'hertzbeat_binding_integrity', label: 'HertzBeat 监控绑定一致性', category: 'platform' },
  metricsFreshness: { id: 'metrics_freshness', label: 'HertzBeat 指标采集新鲜度', category: 'metrics' },
  hertzBeatAlertSync: { id: 'hertzbeat_alert_sync', label: 'HertzBeat 告警同步状态', category: 'alert' },
  rbacOrphans: { id: 'rbac_orphan_records', label: 'RBAC 悬空记录', category: 'rbac' },
  cronHung: { id: 'cron_hung_jobs', label: '定时任务状态检查', category: 'cron' },
  chatStats: { id: 'chat_session_stats', label: 'Chat 会话统计一致性', category: 'chat' },
  approvalIntegrity: { id: 'approval_event_integrity', label: '审批事件完整性', category: 'approval' },
  notificationClosure: { id: 'notification_closure', label: '业务通知闭环完成性', category: 'notification' },
} as const satisfies Record<string, CheckMeta>;

const BINDING_TABLES: ReadonlyArray<{ kind: string; table: string }> = [
  { kind: 'instance', table: 'database_instances' }, { kind: 'server', table: 'servers' }, { kind: 'network_device', table: 'network_devices' },
];

const buildCheck = (meta: CheckMeta, status: CheckStatus, severity: ConsistencyCheck['severity'], summary: string, extra?: { details?: unknown; recommendation?: string }): ConsistencyCheck => ({
  ...meta, status, severity, summary,
  ...(extra?.details !== undefined ? { details: extra.details } : {}),
  ...(extra?.recommendation !== undefined ? { recommendation: extra.recommendation } : {}),
});

function requirePool(message = '数据库未连接'): Pool {
  const pool = dbConnection.getPool();
  if (!pool) throw new Error(message);
  return pool;
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) { const i = cursor++; results[i] = await mapper(items[i]); }
  }));
  return results;
}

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
    if (!this.customReadConnection) hertzBeatRuntime.onChange(() => { this.overviewCache = null; });
    this.hertzBeat = {
      readConnection: deps.readConnection ?? (() => undefined),
      readStaticBindings: deps.readStaticBindings ?? (() => []),
      readBindings: deps.readBindings ?? (async (pool, sourceId) => {
        const exec = { execute: (sql: string, vals?: unknown[]) => this.execute(pool, sql, vals as Array<string | number | Date> | undefined) };
        if (!this.customReadConnection) {
          const rt = await hertzBeatRuntime.resolve(exec);
          return rt ? (await rt.bindings(exec)).filter(b => b.sourceId === sourceId) : [];
        }
        return this.hertzBeat.readStaticBindings().filter(b => b.sourceId === sourceId);
      }),
      endpointMatches: deps.endpointMatches ?? ((binding, pool) => hasHertzBeatResourceEndpoint(binding, { execute: (sql: string, vals: [number]) => this.execute(pool, sql, vals) })),
      readMonitoringSummary: deps.readMonitoringSummary ?? (async (conn, binding, signal) => {
        const timeout = AbortSignal.timeout(HB_BUDGET_MS), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const rt = this.runtimesByConn.get(conn);
        return createHertzBeatMetricReader(rt ? rt.createReader(combined) : createHertzBeatReader(conn, fetch, combined), this.now).monitoringSummary(binding);
      }),
      readAlertSync: deps.readAlertSync ?? ((pool, sourceId, now) =>
        readHertzBeatSyncObservation({ execute: (sql: string, vals?: Array<string | number | Date>) => this.execute(pool, sql, vals) } as unknown as Pool, sourceId, now)),
    };
  }

  private async execute(pool: Pool, sql: string, values: Array<string | number | Date> = []) {
    const expiresAt = performance.now() + QUERY_TIMEOUT_MS;
    const conn = await withTimeout(pool.getConnection(), QUERY_TIMEOUT_MS, QUERY_TIMEOUT_MSG, late => late.release());
    let reusable = true;
    try {
      const remainingMs = Math.floor(expiresAt - performance.now());
      if (remainingMs <= 0) throw new Error(QUERY_TIMEOUT_MSG);
      const boundedSql = sql.replace(/^\s*SELECT\b/i, 'SELECT /*+ MAX_EXECUTION_TIME(1800) */');
      try { return await withTimeout(conn.execute<RowDataPacket[]>(boundedSql, values), remainingMs, QUERY_TIMEOUT_MSG); }
      catch (error) {
        if (error instanceof Error && error.message === QUERY_TIMEOUT_MSG) { reusable = false; conn.destroy(); }
        throw error;
      }
    } finally { if (reusable) conn.release(); }
  }

  async resourceHealthTruth(): Promise<HealthTruth> {
    const pool = dbConnection.getPool();
    try {
      if (!pool) throw new Error('database_pool_unavailable');
      return await this.collectResourceHealthTruth(pool);
    } catch {
      const observedAt = new Date(this.now()).toISOString();
      const unknown = (reason = pool ? 'resource_health_query_failed' : 'database_pool_unavailable', refId = 'resource_health'): HealthDimension => ({
        status: 'unknown', numerator: 0, denominator: 0, observedAt, reason, failedRefs: [{ type: 'system', id: refId }],
      });
      return aggregateHealth({
        controlPlane: this.controlPlaneDimension(), managedAvailability: unknown(), dataFreshness: unknown(),
        workflow: pool ? await this.workflowDimension(pool) : unknown('workflow_state_unavailable', 'workflow'),
      });
    }
  }

  private controlPlaneDimension(): HealthDimension {
    const ok = dbConnection.isConnected();
    return { status: ok ? 'healthy' : 'critical', numerator: ok ? 1 : 0, denominator: 1, failedRefs: ok ? [] : [{ type: 'system', id: 'mysql' }], observedAt: new Date(this.now()).toISOString(), reason: ok ? undefined : 'primary_database_unavailable' };
  }

  private async collectResourceHealthTruth(pool: Pool): Promise<HealthTruth> {
    const [instances] = await this.execute(pool, `SELECT di.id FROM database_instances di WHERE di.status = 'active'`, []) as any;
    const [servers] = await this.execute(pool, `SELECT s.id FROM servers s WHERE s.collection_enabled = 1 AND s.lifecycle_state = 'available'`, []) as any;
    const resources: Array<{ type: 'instance' | 'server'; id: number }> = [
      ...instances.map((r: any) => ({ type: 'instance' as const, id: Number(r.id) })),
      ...servers.map((r: any) => ({ type: 'server' as const, id: Number(r.id) })),
    ];
    const controlPlane = this.controlPlaneDimension(), workflow = await this.workflowDimension(pool), observedAt = new Date(this.now()).toISOString();
    const makeAllUnknown = (reason?: string): HealthTruth => {
      const dim: HealthDimension = { status: 'unknown', numerator: 0, denominator: resources.length, failedRefs: resources.map(({ type, id }) => ({ type, id })), observedAt, ...(reason ? { reason } : {}) };
      return aggregateHealth({ controlPlane, managedAvailability: dim, dataFreshness: { ...dim }, workflow });
    };
    if (!resources.length) return makeAllUnknown();
    const conn = await this.resolveHertzBeatConnection();
    if (!conn) return makeAllUnknown('hertzbeat_not_configured');
    let bindings: readonly HertzBeatBinding[];
    try { bindings = await this.hertzBeat.readBindings(pool, conn.sourceId); } catch { return makeAllUnknown('hertzbeat_bindings_unavailable'); }
    const bindingMap = new Map<string, HertzBeatBinding>();
    for (const b of bindings) if (b.resourceKind === 'instance' || b.resourceKind === 'server') bindingMap.set(`${b.resourceKind}:${b.resourceId}`, b);

    const budget = AbortSignal.timeout(HB_BUDGET_MS);
    const states = await mapBounded(resources, HB_CONCURRENCY, async (res): Promise<ResourceMonitoringState> => {
      const b = bindingMap.get(`${res.type}:${res.id}`);
      if (!b) return { ...res, task: 'unbound', sample: 'empty', sampleAt: null };
      try {
        if (!(await this.hertzBeat.endpointMatches(b, pool))) return { ...res, task: 'unbound', sample: 'empty', sampleAt: null };
        const snap = await this.hertzBeat.readMonitoringSummary(conn, b, budget);
        return { ...res, task: snap.task, sample: snap.sample, sampleAt: snap.sampleAt };
      } catch { return { ...res, task: 'unknown', sample: 'unknown', sampleAt: null }; }
    });

    return aggregateHealth({
      controlPlane, workflow,
      managedAvailability: this.evaluateHertzBeatDimension(states, observedAt, {
        isGood: s => s.task === 'up', isConfirmedFailure: s => s.task === 'down' || s.task === 'paused',
        isUnknown: s => s.task === 'unknown', failureReason: 'managed_resource_unavailable',
      }),
      dataFreshness: this.evaluateHertzBeatDimension(states, observedAt, {
        isGood: s => s.task !== 'unbound' && s.sample === 'fresh', isConfirmedFailure: s => s.task !== 'unbound' && (s.sample === 'stale' || s.sample === 'empty'),
        isUnknown: s => s.task !== 'unbound' && s.sample === 'unknown', failureReason: 'required_metric_stale_or_missing',
      }),
    });
  }

  private evaluateHertzBeatDimension(
    states: readonly ResourceMonitoringState[], observedAt: string,
    spec: { isGood: (s: ResourceMonitoringState) => boolean; isConfirmedFailure: (s: ResourceMonitoringState) => boolean; isUnknown: (s: ResourceMonitoringState) => boolean; failureReason: string },
  ): HealthDimension {
    const good = states.filter(spec.isGood).length, failedRefs = states.filter(s => !spec.isGood(s)).map(({ type, id }) => ({ type, id }));
    if (!failedRefs.length) return { status: 'healthy', numerator: good, denominator: states.length, failedRefs, observedAt };
    if (states.some(spec.isConfirmedFailure)) return { status: statusFromCounts(good, states.length), numerator: good, denominator: states.length, failedRefs, observedAt, reason: spec.failureReason };
    return {
      status: good === 0 ? 'unknown' : 'degraded', numerator: good, denominator: states.length, failedRefs, observedAt,
      reason: !states.every(s => s.task === 'unbound') && states.some(spec.isUnknown) ? 'hertzbeat_monitoring_unavailable' : 'hertzbeat_monitor_unbound',
    };
  }

  private async workflowDimension(pool: Pool): Promise<HealthDimension> {
    try {
      const [rows] = await this.execute(pool, `SELECT COUNT(*) AS failed FROM cron_job_logs WHERE status = 'error' AND started_at > NOW() - INTERVAL 15 MINUTE`);
      const failed = Number(rows[0]?.failed ?? 0);
      return { status: failed ? 'degraded' : 'healthy', numerator: failed ? 0 : 1, denominator: 1, failedRefs: failed ? [{ type: 'system', id: 'cron_jobs' }] : [], observedAt: new Date(this.now()).toISOString(), reason: failed ? 'recent_workflow_failures' : undefined };
    } catch {
      return { status: 'unknown', numerator: 0, denominator: 1, failedRefs: [{ type: 'system', id: 'workflow' }], observedAt: new Date(this.now()).toISOString(), reason: 'workflow_state_unavailable' };
    }
  }

  async _checkSafe(fn: () => Promise<ConsistencyCheck>, id: string, label: string, category: string): Promise<ConsistencyCheck> {
    try { return await fn(); }
    catch (err: any) { return buildCheck({ id, label, category }, 'fail', 'critical', `检查异常: ${err.message}`, { recommendation: '请检查服务日志和数据库连接' }); }
  }

  private async resolveHertzBeatConnection(): Promise<HertzBeatConnection | undefined> {
    if (this.customReadConnection) return this.hertzBeat.readConnection();
    const rt = await hertzBeatRuntime.resolve();
    if (!rt) return undefined;
    const conn: HertzBeatConnection = { sourceId: rt.sourceId, origin: rt.apiOrigin ?? '', ...(rt.viewerOrigin ? { viewerOrigin: rt.viewerOrigin } : {}), token: () => '' };
    this.runtimesByConn.set(conn, rt);
    return conn;
  }

  async _checkInstanceCountMatch(): Promise<ConsistencyCheck> {
    const [rows] = await this.execute(requirePool(), 'SELECT COUNT(*) as active_count FROM database_instances WHERE status = ?', ['active']) as any;
    const n = Number(rows[0]?.active_count || 0);
    return n > 0 ? buildCheck(CHECK_META.instanceCount, 'pass', 'info', `当前活跃实例 ${n} 个`)
      : buildCheck(CHECK_META.instanceCount, 'fail', 'critical', '无活跃实例', { recommendation: '请添加数据库实例' });
  }

  async _checkHertzBeatBindingIntegrity(): Promise<ConsistencyCheck> {
    const pool = requirePool();
    const stuck: Array<{ kind: string; id: number; state: string }> = [];
    const brokenActive: Array<{ kind: string; id: number; monitor_id: number | null; app: string | null }> = [];
    const orphaned: Array<{ kind: string; id: number; state: string; lifecycle_state: string | null }> = [];
    const degraded: Array<{ kind: string; id: number; state: string }> = [];

    for (const { kind, table } of BINDING_TABLES) {
      const [rows] = await this.execute(pool, `SELECT id, lifecycle_state, hertzbeat_sync_status, hertzbeat_monitor_id, hertzbeat_app FROM ${table} WHERE hertzbeat_sync_status <> 'none' OR hertzbeat_monitor_id IS NOT NULL`, []) as any;
      for (const r of rows ?? []) {
        const id = Number(r.id), state = String(r.hertzbeat_sync_status ?? ''), monitorId = r.hertzbeat_monitor_id == null ? null : Number(r.hertzbeat_monitor_id), app = r.hertzbeat_app == null ? null : String(r.hertzbeat_app);
        if (state === 'creating') stuck.push({ kind, id, state });
        if (state === 'synced' && (monitorId === null || !app)) brokenActive.push({ kind, id, monitor_id: monitorId, app });
        if (state === 'remote_missing' || state === 'sync_failed') degraded.push({ kind, id, state });
        if (r.lifecycle_state !== 'available' && (state !== 'none' || monitorId !== null)) orphaned.push({ kind, id, state, lifecycle_state: r.lifecycle_state ?? null });
      }
    }
    if (!brokenActive.length && !orphaned.length && !stuck.length && !degraded.length) return buildCheck(CHECK_META.hertzBeatBinding, 'pass', 'info', 'HertzBeat 监控绑定状态一致，无悬空或异常记录');
    const parts = [
      brokenActive.length ? `${brokenActive.length} 个已同步资源缺少任务 ID 或模板` : '',
      orphaned.length ? `${orphaned.length} 个已绑定资源处于非可用生命周期` : '',
      stuck.length ? `${stuck.length} 个资源处于创建同步中间态` : '',
      degraded.length ? `${degraded.length} 个资源监控缺失或同步失败` : '',
    ].filter(Boolean);
    const hasMajor = brokenActive.length > 0 || orphaned.length > 0;
    return buildCheck(CHECK_META.hertzBeatBinding, hasMajor ? 'fail' : 'warn', hasMajor ? 'major' : 'minor', parts.join('；'), {
      details: { broken_active: brokenActive, orphaned, stuck, degraded }, recommendation: '请在资源页面执行「核对状态」「重试同步」或「重建监控」',
    });
  }

  async _checkMetricsFreshness(): Promise<ConsistencyCheck> {
    const pool = requirePool(), conn = await this.resolveHertzBeatConnection();
    if (!conn) return buildCheck(CHECK_META.metricsFreshness, 'warn', 'minor', 'HertzBeat 监控未配置，无法校验指标采集新鲜度', { recommendation: '请配置 HertzBeat 连接和资源监控绑定' });
    const bindings = await this.hertzBeat.readBindings(pool, conn.sourceId);
    if (!bindings.length) return buildCheck(CHECK_META.metricsFreshness, 'warn', 'minor', '暂无已绑定的 HertzBeat 监控任务', { recommendation: '请为纳管资源绑定 HertzBeat 监控任务' });

    const nowMs = this.now(), budget = AbortSignal.timeout(HB_BUDGET_MS);
    const results = await mapBounded(bindings, HB_CONCURRENCY, async binding => {
      try { return { binding, ...(await this.hertzBeat.readMonitoringSummary(conn, binding, budget)) }; }
      catch { return { binding, task: 'unknown' as const, sample: 'unknown' as const, sampleAt: null }; }
    });
    const total = results.length, countSample = (s: string) => results.filter(r => r.sample === s).length;
    const fresh = countSample('fresh'), stale = countSample('stale'), empty = countSample('empty'), unknown = countSample('unknown');
    const newest = results.reduce<number | null>((max, r) => (r.sampleAt === null ? max : max === null ? r.sampleAt : Math.max(max, r.sampleAt)), null);
    const details = results.map(r => ({ resourceKind: r.binding.resourceKind, resourceId: r.binding.resourceId, monitorId: r.binding.monitorId, task: r.task, sample: r.sample, sampleAt: r.sampleAt === null ? null : new Date(r.sampleAt).toISOString() }));

    if (unknown === total) return buildCheck(CHECK_META.metricsFreshness, 'fail', 'major', '无法确认 HertzBeat 监控样本新鲜度（上游不可达或状态未知）', { details, recommendation: '请检查 HertzBeat 服务与监控读取代理状态' });
    if (fresh === total) {
      const ageMin = newest !== null ? Math.max(0, (nowMs - newest) / 60_000) : null;
      return buildCheck(CHECK_META.metricsFreshness, 'pass', 'info', ageMin !== null ? `HertzBeat 指标新鲜（${fresh}/${total} 个绑定，最新样本 ${ageMin.toFixed(1)} 分钟前）` : `HertzBeat 指标新鲜（${fresh}/${total} 个绑定）`);
    }
    const breakdown = `（过期 ${stale}、无样本 ${empty}、未知 ${unknown}）`;
    return fresh > 0
      ? buildCheck(CHECK_META.metricsFreshness, 'warn', 'minor', `${fresh}/${total} 个 HertzBeat 绑定样本新鲜${breakdown}`, { details, recommendation: '请检查异常或滞后的 HertzBeat 监控任务及目标连通性' })
      : buildCheck(CHECK_META.metricsFreshness, 'fail', 'major', `0/${total} 个 HertzBeat 绑定存在新鲜样本${breakdown}`, { details, recommendation: 'HertzBeat 指标采集可能已中断，请检查监控任务和上游采集服务' });
  }

  async _checkHertzBeatAlertSync(): Promise<ConsistencyCheck> {
    const pool = requirePool(), conn = await this.resolveHertzBeatConnection();
    if (!conn) return buildCheck(CHECK_META.hertzBeatAlertSync, 'warn', 'minor', 'HertzBeat 告警同步未配置', { recommendation: '请配置 HertzBeat 连接以启用告警同步' });
    const obs = await this.hertzBeat.readAlertSync(pool, conn.sourceId, this.now());
    if (obs.upstreamStatus === 'fresh' && obs.scanStatus === 'complete') {
      const lag = obs.lastSuccessAt !== null ? Math.max(0, Math.round((obs.observedAt - obs.lastSuccessAt) / 1000)) : null;
      return buildCheck(CHECK_META.hertzBeatAlertSync, 'pass', 'info', lag !== null ? `HertzBeat 告警同步正常（最近同步 ${lag} 秒前）` : 'HertzBeat 告警同步正常', { details: obs });
    }
    if (obs.upstreamStatus === 'stale') return buildCheck(CHECK_META.hertzBeatAlertSync, 'warn', 'minor', `HertzBeat 告警同步滞后或全量扫描未完成（scan=${obs.scanStatus}）`, { details: obs, recommendation: '请检查 HertzBeat 告警同步任务执行频率与上游延迟' });
    return buildCheck(CHECK_META.hertzBeatAlertSync, 'fail', 'major', 'HertzBeat 告警同步异常或尚未成功同步', { details: obs, recommendation: '请检查 HertzBeat 连接、读取凭据及告警同步日志' });
  }

  async _checkRbacOrphanRecords(): Promise<ConsistencyCheck> {
    const pool = requirePool();
    const [rp] = await this.execute(pool, 'SELECT rp.id FROM role_permissions rp LEFT JOIN roles r ON rp.role_id = r.id WHERE r.id IS NULL', []) as any;
    const [ur] = await this.execute(pool, 'SELECT ur.id FROM user_roles ur LEFT JOIN users u ON ur.user_id = u.id WHERE u.id IS NULL', []) as any;
    const total = rp.length + ur.length;
    return total === 0 ? buildCheck(CHECK_META.rbacOrphans, 'pass', 'info', '无悬空的 role_permissions 或 user_roles 记录')
      : buildCheck(CHECK_META.rbacOrphans, 'warn', 'minor', `${total} 条悬空记录（role_permissions: ${rp.length}, user_roles: ${ur.length}）`, { recommendation: '请清理悬空的 role_permissions 或 user_roles 记录' });
  }

  async _checkCronHungJobs(): Promise<ConsistencyCheck> {
    const pool = requirePool();
    const [hung] = await this.execute(pool, `SELECT cj.id, cj.name, cjl.started_at FROM cron_jobs cj JOIN cron_job_logs cjl ON cj.id = cjl.job_id AND cjl.status = ? WHERE cj.enabled = TRUE AND cjl.started_at < NOW() - INTERVAL 10 MINUTE`, ['running']) as any;
    const [stalled] = await this.execute(pool, `SELECT id, name, next_run_at FROM cron_jobs WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at < NOW()`, []) as any;
    if (!hung.length && !stalled.length) return buildCheck(CHECK_META.cronHung, 'pass', 'info', '所有定时任务正常运行');
    const parts = [hung.length ? `${hung.length} 个任务悬挂超过 10 分钟` : '', stalled.length ? `${stalled.length} 个任务超过预定执行时间` : ''].filter(Boolean);
    return buildCheck(CHECK_META.cronHung, hung.length ? 'fail' : 'warn', hung.length ? 'major' : 'minor', parts.join('；'), {
      details: { hung: hung.map((r: any) => ({ id: r.id, name: r.name, started_at: r.started_at })), stalled: stalled.map((r: any) => ({ id: r.id, name: r.name, next_run_at: r.next_run_at })) },
      recommendation: hung.length ? '请检查 cron 执行器或手动复位悬挂任务' : '请检查 cron 执行器调度是否正常',
    });
  }

  async _checkChatSessionStats(): Promise<ConsistencyCheck> {
    const [rows] = await this.execute(requirePool(),
      `SELECT cs.id, cs.session_id, cs.message_count as stored_count, COUNT(cm.id) as actual_count, cs.last_message_at as stored_last_msg, MAX(cm.created_at) as actual_last_msg
       FROM chat_sessions cs LEFT JOIN chat_messages cm ON cs.session_id = cm.session_id GROUP BY cs.id, cs.session_id, cs.message_count, cs.last_message_at`, [],
    ) as any;
    const mismatches: any[] = [];
    let deferred = 0, empty = 0;
    for (const r of rows) {
      const sc = Number(r.stored_count || 0), ac = Number(r.actual_count || 0);
      const sl = r.stored_last_msg ? new Date(r.stored_last_msg).getTime() : null, al = r.actual_last_msg ? new Date(r.actual_last_msg).getTime() : null;
      if (sc !== ac || sl?.toString() !== al?.toString()) {
        if (sc === 0 && ac > 0) deferred++;
        else if (ac === 0 && sc === 0 && sl && !al) empty++;
        else mismatches.push({ session_id: r.session_id, stored_count: sc, actual_count: ac, stored_last_msg: r.stored_last_msg, actual_last_msg: r.actual_last_msg });
      }
    }
    if (!mismatches.length && !deferred && !empty) return buildCheck(CHECK_META.chatStats, 'pass', 'info', '所有 Chat 会话的消息计数和时间戳一致');
    const parts = [mismatches.length ? `${mismatches.length} 个会话统计数据不一致` : '', deferred ? `${deferred} 个 DirectAdapter 会话不维护计数` : '', empty ? `${empty} 个空会话残留元数据` : ''].filter(Boolean);
    return buildCheck(CHECK_META.chatStats, mismatches.length ? 'warn' : 'pass', mismatches.length ? 'minor' : 'info', parts.join('；'), {
      details: { mismatches, deferred_sessions: deferred, empty_sessions: empty },
      recommendation: mismatches.length ? '会话统计数据不一致，可运行修复脚本重建计数' : '非功能性残留数据，不影响功能',
    });
  }

  async _checkApprovalEventIntegrity(): Promise<ConsistencyCheck> {
    const pool = requirePool();
    const [orphans] = await this.execute(pool,
      `SELECT ar.id FROM approval_requests ar WHERE ar.status IN (?, ?) AND (NOT EXISTS (SELECT 1 FROM approval_events ae WHERE ae.request_id = ar.id AND ae.event_type = ?) OR (ar.status = ? AND NOT EXISTS (SELECT 1 FROM approval_events ae WHERE ae.request_id = ar.id AND ae.event_type = ?)))`,
      ['approved', 'executed', 'approved', 'executed', 'executed'],
    ) as any;
    const [oldPending] = await this.execute(pool, `SELECT id, created_at FROM approval_requests WHERE status = ? AND created_at < NOW() - INTERVAL 7 DAY`, ['pending']) as any;
    if (!orphans.length && !oldPending.length) return buildCheck(CHECK_META.approvalIntegrity, 'pass', 'info', '所有审批请求的事件记录完整');
    const parts = [orphans.length ? `${orphans.length} 个已批准/执行请求缺少对应事件` : '', oldPending.length ? `${oldPending.length} 个请求待处理超过 7 天` : ''].filter(Boolean);
    return buildCheck(CHECK_META.approvalIntegrity, orphans.length ? 'fail' : 'warn', orphans.length ? 'major' : 'minor', parts.join('；'), {
      details: { orphaned_approvals: orphans.map((r: any) => ({ id: r.id })), old_pending: oldPending.map((r: any) => ({ id: r.id, created_at: r.created_at })) },
      recommendation: orphans.length ? '请检查审批请求的事件记录是否丢失' : '请处理超期的待审批请求',
    });
  }

  async _checkNotificationClosure(): Promise<ConsistencyCheck> {
    const activeJobs = "job_type = 'report.notify'";
    const [rows] = await this.execute(requirePool(), `
      SELECT (SELECT COUNT(*) FROM notification_channels WHERE enabled = TRUE) AS enabled_channels, 0 AS invalid_channels,
        (SELECT COUNT(*) FROM workflow_jobs WHERE ${activeJobs} AND ((state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < NOW())) OR (state IN ('queued', 'retry') AND available_at < NOW() - INTERVAL 5 MINUTE))) AS stuck_jobs,
        (SELECT COUNT(*) FROM workflow_jobs WHERE ${activeJobs} AND state = 'dead_letter') AS dead_letter_jobs,
        (SELECT COUNT(*) FROM report_notification_deliveries WHERE status = 'started' AND finished_at IS NULL AND created_at < NOW() - INTERVAL 5 MINUTE) AS stale_attempts,
        0 AS unpersisted_sent`, []) as any;
    const r = rows[0] ?? {};
    const counts = { enabled_channels: Number(r.enabled_channels ?? 0), invalid_channels: Number(r.invalid_channels ?? 0), stuck_jobs: Number(r.stuck_jobs ?? 0), dead_letter_jobs: Number(r.dead_letter_jobs ?? 0), stale_attempts: Number(r.stale_attempts ?? 0), unpersisted_sent: Number(r.unpersisted_sent ?? 0) };
    const issue = [
      counts.invalid_channels ? `${counts.invalid_channels} 个渠道配置异常` : '', counts.stuck_jobs ? `${counts.stuck_jobs} 个超时任务` : '',
      counts.dead_letter_jobs ? `${counts.dead_letter_jobs} 个死信任务` : '', counts.stale_attempts ? `${counts.stale_attempts} 个超时投递尝试` : '',
    ].filter(Boolean).join('，');
    return !issue
      ? buildCheck(CHECK_META.notificationClosure, 'pass', 'info', `通知闭环正常：${counts.enabled_channels} 个启用渠道，工作流与投递记录均已收敛`, { details: counts })
      : buildCheck(CHECK_META.notificationClosure, 'fail', counts.dead_letter_jobs > 0 || counts.stuck_jobs > 0 ? 'critical' : 'major', `通知闭环异常：${issue}`, { details: counts, recommendation: '请处理通知死信与超时任务，并核对投递尝试和最终通知记录' });
  }

  async healthOverview(force = false): Promise<HealthOverview> {
    if (!force && this.overviewCache && this.overviewCache.expiresAt > this.now()) return this.overviewCache.value;
    if (this.overviewInFlight) return this.overviewInFlight;
    const req = Promise.all([this.runAllChecks(), this.resourceHealthTruth()])
      .then(([consistency, truth]) => { const value = { ...consistency, truth }; this.overviewCache = { value, expiresAt: this.now() + 10_000 }; return value; })
      .finally(() => { if (this.overviewInFlight === req) this.overviewInFlight = null; });
    this.overviewInFlight = req;
    return req;
  }

  private async probeDb(dbConnected: boolean, sql: string, requireRows = false): Promise<boolean> {
    if (!dbConnected) return false;
    try {
      const pool = dbConnection.getPool();
      if (!pool) return false;
      const [rows] = await this.execute(pool, sql, []) as any;
      return requireRows ? rows.length > 0 : true;
    } catch { return false; }
  }

  async _checkReadiness(): Promise<ReadinessStatus> {
    const dbConnected = dbConnection.isConnected();
    const dbReachable = await this.probeDb(dbConnected, 'SELECT 1');
    const llmProvider = await this.probeDb(dbConnected, 'SELECT id FROM llm_providers WHERE enabled = TRUE LIMIT 1', true);
    const cronRunning = await this.probeDb(dbConnected, 'SELECT id FROM cron_jobs WHERE enabled = TRUE LIMIT 1', true);
    let agentEngine = false;
    try {
      const url = new URL(process.env.AGENT_WS_URL || 'ws://127.0.0.1:28888/ws');
      agentEngine = await new Promise<boolean>(resolve => {
        const socket = new net.Socket();
        const done = (ok: boolean) => { clearTimeout(t); socket.destroy(); resolve(ok); };
        const t = setTimeout(() => done(false), 2000);
        socket.connect(parseInt(url.port || '28888', 10), url.hostname || '127.0.0.1', () => done(true));
        socket.on('error', () => done(false));
      });
    } catch { agentEngine = false; }
    return { db_connected: dbConnected, db_reachable: dbReachable, llm_provider: llmProvider, cron_running: cronRunning, agent_engine: agentEngine };
  }

  private runCheck(meta: CheckMeta, fn: () => Promise<ConsistencyCheck>): Promise<ConsistencyCheck> { return this._checkSafe(fn, meta.id, meta.label, meta.category); }
  private platformIntegrityChecks(): Promise<ConsistencyCheck>[] {
    return [
      this.runCheck(CHECK_META.rbacOrphans, () => this._checkRbacOrphanRecords()),
      this.runCheck(CHECK_META.cronHung, () => this._checkCronHungJobs()),
      this.runCheck(CHECK_META.chatStats, () => this._checkChatSessionStats()),
      this.runCheck(CHECK_META.approvalIntegrity, () => this._checkApprovalEventIntegrity()),
      this._checkSafe(() => this._checkNotificationClosure(), 'notification_closure', '通知闭环完成性', 'notification'),
    ];
  }

  async runPlatformChecks() {
    const checks = await Promise.all([
      this.runCheck(CHECK_META.platformDb, async () => { await this.execute(requirePool('PLATFORM_DATABASE_UNAVAILABLE'), 'SELECT 1'); return buildCheck(CHECK_META.platformDb, 'pass', 'info', '平台库能执行查询。'); }),
      this.runCheck(CHECK_META.hertzBeatBinding, () => this._checkHertzBeatBindingIntegrity()),
      ...this.platformIntegrityChecks(),
    ]);
    return {
      checkedAt: new Date(this.now()).toISOString(),
      checks: checks.map(({ details: _d, ...c }) => (c.summary.startsWith('检查异常:') ? { ...c, summary: '检查执行失败，请核对平台日志。' } : c)),
    };
  }

  async runAllChecks(): Promise<ConsistencyResponse> {
    const [checks, readiness] = await Promise.all([
      Promise.all([
        this.runCheck(CHECK_META.instanceCount, () => this._checkInstanceCountMatch()),
        this.runCheck(CHECK_META.hertzBeatBinding, () => this._checkHertzBeatBindingIntegrity()),
        this.runCheck(CHECK_META.metricsFreshness, () => this._checkMetricsFreshness()),
        this.runCheck(CHECK_META.hertzBeatAlertSync, () => this._checkHertzBeatAlertSync()),
        ...this.platformIntegrityChecks(),
      ]),
      this._checkReadiness(),
    ]);
    const count = (s: CheckStatus) => checks.filter(c => c.status === s).length;
    return { timestamp: new Date(this.now()).toISOString(), summary: { pass: count('pass'), warn: count('warn'), fail: count('fail'), deferred: count('deferred'), total: checks.length }, checks, readiness };
  }
}

export const consistencyChecker = new ConsistencyChecker();
