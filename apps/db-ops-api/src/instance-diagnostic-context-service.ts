import { projectDatabaseRanking, readDatabaseSnapshot } from './monitoring/hertzbeat/database-snapshots.js';
import { actorContextService, type ActorContext } from './auth/actor-context.js';
import { PolicyError } from './resources/policy-primitives.js';
import { hasPermission } from './auth/require-permission.js';
import { dbConnection } from './db-connection.js';
import { linuxHostEvidenceService } from './linux-host-evidence-service.js';
import { redactSensitiveText } from './security/log-redaction.js';
import { instanceHostService, type InstanceHostDetail } from './resources/instance-host-service.js';
import { serverDiagnosticService, type ServerDiagnostics, type DiagnosticSection } from './server-diagnostic-service.js';
import { readInvestigationAlerts, readInvestigationMetrics } from './monitoring/hertzbeat/investigation-monitoring.js';
import { hasInstanceAccess } from './auth/require-instance-access.js';

const SAFE_INSTANCE_METADATA_FIELDS = Object.freeze([
  'id', 'name', 'environment', 'db_type', 'host', 'port', 'database_name', 'max_connections', 'connection_timeout_ms',
  'status', 'health_score', 'health_status', 'last_health_check_at', 'db_version', 'data_size_gb', 'tags', 'description', 'created_at', 'updated_at',
] as const);
const SAFE_INSTANCE_METADATA_SQL = `SELECT ${SAFE_INSTANCE_METADATA_FIELDS.join(', ')} FROM database_instances WHERE id = ? LIMIT 1`;

interface InstanceMetadataPool { execute(sql: string, values: unknown[]): Promise<unknown>; }

export class SafeInstanceMetadataProvider {
  constructor(private readonly poolProvider: () => InstanceMetadataPool | null = () => dbConnection.getPool() as unknown as InstanceMetadataPool | null) {}

  async getInstance(instanceId: number): Promise<Record<string, unknown> | null> {
    const pool = this.poolProvider();
    if (!pool) throw new Error('INSTANCE_METADATA_UNAVAILABLE');
    try {
      const res = await pool.execute(SAFE_INSTANCE_METADATA_SQL, [instanceId]);
      const rows = Array.isArray(res) ? res[0] : null;
      if (!Array.isArray(rows) || !rows.length) return null;
      const row = rows[0];
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('INSTANCE_METADATA_UNAVAILABLE');
      return Object.fromEntries(SAFE_INSTANCE_METADATA_FIELDS.flatMap(f => (Object.prototype.hasOwnProperty.call(row, f) ? [[f, (row as Record<string, unknown>)[f]]] : [])));
    } catch (error) {
      if (error instanceof Error && error.message === 'INSTANCE_METADATA_UNAVAILABLE') throw error;
      throw new Error('INSTANCE_METADATA_UNAVAILABLE');
    }
  }
}

export interface StorageDescriptor { path: string; kind: string; source: string; hostInspectable: boolean; tablespace?: string; objectName?: string; logicalBytes?: number; }
export interface StorageDiscoveryGap { code: string; source: string; }
export interface StorageDiscoveryResult { descriptors: StorageDescriptor[]; gaps: StorageDiscoveryGap[]; }
export interface HostEvidenceRequest { databaseType: string; services: string[]; paths: string[]; }
export interface DiagnosticContextDependencies {
  getInstance(instanceId: number): Promise<Record<string, unknown> | null>;
  getRealtimeMetrics(instanceId: number, actor: ActorContext): Promise<Record<string, unknown> | null>;
  getMetricHistory(instanceId: number, start: Date, end: Date, limit: number, actor: ActorContext): Promise<Array<Record<string, unknown>>>;
  getAlerts(instanceId: number, limit: number, actor: ActorContext): Promise<{ items: Array<Record<string, unknown>>; partial?: boolean } | Array<Record<string, unknown>>>;
  getLogs(instanceId: number, start: Date, end: Date, limit: number): Promise<{ logs: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>;
  getSlowQueries(instanceId: number, limit: number, actor?: ActorContext): Promise<Array<Record<string, unknown>>>;
  listHosts(actor: ActorContext, instanceId: number): Promise<InstanceHostDetail[]>;
  discoverStorage(instanceId: number): Promise<StorageDiscoveryResult>;
  collectHostEvidence(serverId: number, request: HostEvidenceRequest): Promise<Record<string, unknown>>;
  collectServerDiagnostics?(serverId: number): Promise<ServerDiagnostics>;
}
export interface DiagnosticGap {
  scope: 'instance' | 'host' | 'storage';
  section?: 'instance' | 'realtime' | 'history' | 'alerts' | 'logs' | 'slowQueries' | 'storage' | 'relations' | 'hostEvidence' | 'evidencePack';
  code: string; resource?: { type: 'instance' | 'server'; id: number }; source?: string;
}
export interface InstanceDiagnosticContext {
  schemaVersion: 1; subject: { type: 'instance'; id: number }; collectedAt: string;
  database: {
    instance: Record<string, unknown> | null; realtimeMetrics: Record<string, unknown> | null;
    metricHistory: Array<Record<string, unknown>>; alerts: Array<Record<string, unknown>>;
    logs: Array<Record<string, unknown>>; slowQueries: Array<Record<string, unknown>>;
  };
  storage: StorageDescriptor[];
  hosts: Array<{ server: Omit<InstanceHostDetail, 'status' | 'collectionEnabled'> & Partial<Pick<InstanceHostDetail, 'status' | 'collectionEnabled'>>; evidence: Record<string, unknown> | null; diagnostics?: ServerDiagnostics }>;
  gaps: DiagnosticGap[];
}
export interface InstanceDiagnosticContextOptions {
  maxBytes?: number; reloadActor?: (actor: ActorContext) => Promise<ActorContext>; useHertzBeat?: () => boolean;
}

const LIMITS = Object.freeze({ metricHistory: 288, alerts: 50, logs: 50, slowQueries: 20 });
const MAX_RELATED_HOSTS = 32, HOST_COLLECTION_CONCURRENCY = 4, MIN_EVIDENCE_PACK_MAX_BYTES = 1024;
export const EVIDENCE_PACK_MAX_BYTES = 256 * 1024;
const EVIDENCE_SENSITIVE_KEY = /password|passwd|secret|token|authorization|api[_-]?key|credential|private[_-]?key|webhook|connection[_-]?string|dsn/i;
const EVIDENCE_TEXT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|oracle):\/\/)[^@\s/]+@/gi, '$1[REDACTED]@'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]'],
]);
const DB_SERVICES: Record<string, string[]> = { mysql: ['mysqld', 'mysql'], postgresql: ['postgresql'], oracle: ['oracle'], dameng: ['dmserver'] };
const DIAGNOSTIC_ALIASES = { services: 'serviceStatus', listeningPorts: 'listeningPorts', topProcesses: 'topProcesses', systemLogs: 'recentSystemLogs', interfaceErrors: 'interfaceErrors' } as const;

function stableErrorCode(error: unknown): string {
  const coded = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : null;
  const msg = coded ?? (error instanceof Error ? error.message : String(error));
  return /^[A-Z][A-Z0-9_]{2,80}$/.test(msg) ? msg : 'COLLECTION_FAILED';
}

async function settleSection<T>(op: () => Promise<T>, fallback: T, gap: Omit<DiagnosticGap, 'code'>, fallbackCode: string): Promise<{ value: T; gap: DiagnosticGap | null }> {
  try { return { value: await op(), gap: null }; }
  catch (err) { const code = stableErrorCode(err); return { value: fallback, gap: { ...gap, code: code === 'COLLECTION_FAILED' ? fallbackCode : code } }; }
}

const settleAuthorized = <T>(ok: boolean, op: () => Promise<T>, fallback: T, gap: Omit<DiagnosticGap, 'code'>, fallbackCode: string, forbiddenCode: string) =>
  ok ? settleSection(op, fallback, gap, fallbackCode) : Promise.resolve({ value: fallback, gap: { ...gap, code: forbiddenCode } });

async function mapWithConcurrency<T, R>(values: readonly T[], concurrency: number, mapper: (v: T, i: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) { const i = next++; results[i] = await mapper(values[i], i); }
  }));
  return results;
}

const redactEvidenceText = (v: string): string => EVIDENCE_TEXT_PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), redactSensitiveText(v));

function sanitizeEvidenceValue(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactEvidenceText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value;
  if (value instanceof Error) return { name: value.name, message: redactEvidenceText(value.message) };
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[CIRCULAR]';
  ancestors.add(value);
  const out = Array.isArray(value)
    ? value.map(entry => sanitizeEvidenceValue(entry, ancestors))
    : Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, entry]) => [
        redactEvidenceText(k), EVIDENCE_SENSITIVE_KEY.test(k) ? '[REDACTED]' : sanitizeEvidenceValue(entry, ancestors),
      ]));
  ancestors.delete(value);
  return out;
}

const serializedBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

function sectionSummary(section: unknown, itemsKey: 'entries' | 'items' | 'values'): Record<string, unknown> | undefined {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return undefined;
  const src = section as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const k of ['source', 'collectedAt', 'quality', 'reason']) if (src[k] !== undefined) out[k] = src[k];
  out[itemsKey] = itemsKey === 'values' ? {} : [];
  return out;
}

function hostEvidenceSummary(ev: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['schemaVersion', 'serverId', 'collectedAt', 'expiresAt', 'quality']) if (ev[k] !== undefined) out[k] = ev[k];
  out.truncated = true;
  for (const [k, itemKey] of [['metrics', 'values'], ['filesystems', 'items'], ['systemLogs', 'entries'], ['physicalFiles', 'items']] as const) {
    const s = sectionSummary(ev[k], itemKey);
    if (s) out[k] = s;
  }
  out.gaps = Array.isArray(ev.gaps) ? ev.gaps : [];
  return out;
}

function halveArray(values: unknown[], keepNewestAtEnd = false): void {
  if (values.length <= 1) { values.length = 0; return; }
  const keep = Math.floor(values.length / 2);
  if (keepNewestAtEnd) values.splice(0, values.length - keep); else values.splice(keep);
}

function truncateLongStrings(value: unknown, maxBytes: number, ancestors = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object' || value instanceof Date || ancestors.has(value)) return;
  ancestors.add(value);
  for (const [k, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' && Buffer.byteLength(entry, 'utf8') > maxBytes) {
      (value as Record<string, unknown>)[k] = `${Buffer.from(entry, 'utf8').subarray(0, maxBytes).toString('utf8')}[TRUNCATED]`;
    } else truncateLongStrings(entry, maxBytes, ancestors);
  }
  ancestors.delete(value);
}

const summarizeDiagSection = <T>(s: DiagnosticSection<T>): DiagnosticSection<T> => ({
  source: s.source, collectedAt: s.collectedAt, expiresAt: s.expiresAt, validForMs: s.validForMs, quality: s.quality,
  ...(s.reason ? { reason: s.reason } : {}), truncated: true, items: [],
});

function hostDiagnosticsSummary(d: ServerDiagnostics): ServerDiagnostics {
  const sections = {
    services: summarizeDiagSection(d.sections.services), listeningPorts: summarizeDiagSection(d.sections.listeningPorts),
    topProcesses: summarizeDiagSection(d.sections.topProcesses), systemLogs: summarizeDiagSection(d.sections.systemLogs),
    interfaceErrors: summarizeDiagSection(d.sections.interfaceErrors),
  };
  return {
    schemaVersion: d.schemaVersion, serverId: d.serverId, osType: d.osType, collectedAt: d.collectedAt,
    expiresAt: d.expiresAt, validForMs: d.validForMs, quality: d.quality, truncated: true, sections,
    serviceStatus: sections.services, listeningPorts: sections.listeningPorts, topProcesses: sections.topProcesses,
    recentSystemLogs: sections.systemLogs, interfaceErrors: sections.interfaceErrors, gaps: d.gaps,
  };
}

function boundEvidencePack(pack: InstanceDiagnosticContext, maxBytes: number): InstanceDiagnosticContext {
  if (serializedBytes(pack) <= maxBytes) return pack;
  if (!pack.gaps.some(g => g.code === 'EVIDENCE_PACK_TRUNCATED')) {
    pack.gaps.push({ scope: 'instance', section: 'evidencePack', code: 'EVIDENCE_PACK_TRUNCATED', resource: { type: 'instance', id: pack.subject.id } });
  }
  const targets: Array<{ values: unknown[]; keepNewestAtEnd?: boolean; onTruncate?: () => void }> = [];
  const diagGap = (serverId: number, source: string) => {
    if (!pack.gaps.some(g => g.code === 'HOST_DIAGNOSTICS_TRUNCATED' && g.resource?.id === serverId && g.source === source)) {
      pack.gaps.push({ scope: 'host', section: 'hostEvidence', code: 'HOST_DIAGNOSTICS_TRUNCATED', resource: { type: 'server', id: serverId }, source });
    }
  };
  for (const host of pack.hosts) {
    const d = host.diagnostics;
    if (!d) continue;
    for (const [name, alias] of Object.entries(DIAGNOSTIC_ALIASES)) {
      const section = d.sections[name as keyof typeof DIAGNOSTIC_ALIASES];
      Object.assign(d, { [alias]: section });
      targets.push({
        values: section.items,
        onTruncate: () => { section.truncated = true; d.truncated = true; diagGap(host.server.serverId, `server-diagnostics:${name}:${section.source.join(',')}`); },
      });
    }
  }
  for (const t of targets) while (t.values.length > 0 && serializedBytes(pack) > maxBytes) { halveArray(t.values); t.onTruncate?.(); }
  for (const host of pack.hosts) {
    if (serializedBytes(pack) <= maxBytes) break;
    if (host.diagnostics) { host.diagnostics = hostDiagnosticsSummary(host.diagnostics); diagGap(host.server.serverId, 'server-diagnostics:summary'); }
  }
  targets.length = 0;
  targets.push(
    { values: pack.database.logs }, { values: pack.database.alerts }, { values: pack.database.slowQueries },
    { values: pack.database.metricHistory, keepNewestAtEnd: true }, { values: pack.storage },
  );
  for (const host of pack.hosts) {
    const ev = host.evidence as Record<string, any> | null;
    if (!ev) continue;
    if (Array.isArray(ev.systemLogs?.entries)) targets.push({ values: ev.systemLogs.entries });
    if (Array.isArray(ev.physicalFiles?.items)) targets.push({ values: ev.physicalFiles.items });
    if (Array.isArray(ev.filesystems?.items)) targets.push({ values: ev.filesystems.items });
  }
  for (const t of targets) while (t.values.length > 0 && serializedBytes(pack) > maxBytes) { halveArray(t.values, t.keepNewestAtEnd); t.onTruncate?.(); }
  for (let i = pack.hosts.length - 1; i >= 0 && serializedBytes(pack) > maxBytes; i--) {
    if (pack.hosts[i].evidence) pack.hosts[i].evidence = hostEvidenceSummary(pack.hosts[i].evidence!);
  }
  if (serializedBytes(pack) > maxBytes) truncateLongStrings(pack, 512);
  if (serializedBytes(pack) <= maxBytes) return pack;
  return {
    schemaVersion: 1, subject: pack.subject, collectedAt: pack.collectedAt,
    database: { instance: null, realtimeMetrics: null, metricHistory: [], alerts: [], logs: [], slowQueries: [] },
    storage: [], hosts: [],
    gaps: [{ scope: 'instance', section: 'evidencePack', code: 'EVIDENCE_PACK_TRUNCATED', resource: { type: 'instance', id: pack.subject.id } }],
  };
}

export class InstanceDiagnosticContextService {
  private readonly maxBytes: number;
  constructor(private readonly deps: DiagnosticContextDependencies, private readonly options: InstanceDiagnosticContextOptions = {}) {
    this.maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes! >= MIN_EVIDENCE_PACK_MAX_BYTES ? options.maxBytes! : EVIDENCE_PACK_MAX_BYTES;
  }

  async collect(actor: ActorContext, instanceId: number, now = new Date()): Promise<InstanceDiagnosticContext> {
    if (this.options.reloadActor) actor = await this.options.reloadActor(actor);
    if (!Number.isSafeInteger(instanceId) || instanceId <= 0) throw new Error('RESOURCE_REF_INVALID');
    const perms = new Set(actor.permissions);
    if (!hasPermission(perms, 'instance:view') || !hasInstanceAccess(actor, instanceId, 'read-only')) throw new Error('RESOURCE_FORBIDDEN');
    const resource = { type: 'instance' as const, id: instanceId }, useHertzBeat = this.options.useHertzBeat?.() === true, gaps: DiagnosticGap[] = [];

    const metadata = await settleSection(() => this.deps.getInstance(instanceId), null, { scope: 'instance', section: 'instance', resource }, 'INSTANCE_METADATA_FAILED');
    if (metadata.gap) gaps.push(metadata.gap);
    const instance = metadata.value;
    if (!metadata.gap && !instance) throw new Error('INSTANCE_NOT_FOUND');

    const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const canMetrics = hasPermission(perms, 'metric:view'), canAlerts = hasPermission(perms, 'alert:view'), canLogs = hasPermission(perms, 'log:view');
    const [realtime, history, alertSec, logSec, slowSec, storageSec] = await Promise.all([
      settleAuthorized(canMetrics, () => this.deps.getRealtimeMetrics(instanceId, actor), null, { scope: 'instance', section: 'realtime', resource }, 'REALTIME_METRICS_FAILED', 'METRIC_EVIDENCE_FORBIDDEN'),
      settleAuthorized(canMetrics, () => this.deps.getMetricHistory(instanceId, start, now, LIMITS.metricHistory, actor), [], { scope: 'instance', section: 'history', resource }, 'METRIC_HISTORY_FAILED', 'METRIC_EVIDENCE_FORBIDDEN'),
      settleAuthorized(canAlerts, async () => {
        const d = await this.deps.getAlerts(instanceId, LIMITS.alerts, actor);
        return { items: Array.isArray(d) ? d : Array.isArray(d.items) ? d.items : [], partial: !Array.isArray(d) && d.partial === true };
      }, { items: [] as Array<Record<string, unknown>>, partial: false }, { scope: 'instance', section: 'alerts', resource }, 'ALERTS_FAILED', 'ALERT_EVIDENCE_FORBIDDEN'),
      settleAuthorized(canLogs, async () => {
        const d = await this.deps.getLogs(instanceId, start, now, LIMITS.logs);
        return Array.isArray(d) ? d : Array.isArray(d.logs) ? d.logs : [];
      }, [], { scope: 'instance', section: 'logs', resource }, 'LOGS_FAILED', 'LOG_EVIDENCE_FORBIDDEN'),
      settleAuthorized(canMetrics, () => this.deps.getSlowQueries(instanceId, LIMITS.slowQueries, actor), [], { scope: 'instance', section: 'slowQueries', resource }, 'SLOW_QUERIES_FAILED', 'METRIC_EVIDENCE_FORBIDDEN'),
      settleSection(() => this.deps.discoverStorage(instanceId), { descriptors: [], gaps: [] }, { scope: 'storage', section: 'storage', resource }, 'STORAGE_DISCOVERY_FAILED'),
    ]);

    for (const s of [realtime, history, alertSec, logSec, slowSec, storageSec]) if (s.gap) gaps.push(s.gap);
    if (!realtime.gap && realtime.value === null) gaps.push({ scope: 'instance', section: 'realtime', code: 'REALTIME_METRICS_UNAVAILABLE', resource });
    for (const [section, ev] of [['realtime', realtime.value], ['history', history.value[0]]] as const) {
      if (ev?.source === 'hertzbeat' && ev.status !== 'available') {
        gaps.push({ scope: 'instance', section, source: 'hertzbeat', resource, code: ev.status === 'empty' ? 'HERTZBEAT_SAMPLES_EMPTY' : 'HERTZBEAT_SAMPLES_PARTIAL' });
      }
    }
    if (alertSec.value.partial) gaps.push({ scope: 'instance', section: 'alerts', source: 'hertzbeat', code: 'HERTZBEAT_ALERTS_PARTIAL', resource });
    for (const g of storageSec.value.gaps) gaps.push({ scope: 'storage', section: 'storage', code: g.code, source: g.source, resource });

    let relatedHosts: InstanceHostDetail[] = [];
    if (!hasPermission(perms, 'servers:view')) gaps.push({ scope: 'host', code: 'HOST_EVIDENCE_FORBIDDEN', resource });
    else {
      try {
        relatedHosts = await this.deps.listHosts(actor, instanceId);
        if (!relatedHosts.length) gaps.push({ scope: 'host', code: 'HOST_RELATION_MISSING', resource });
      } catch (err) { gaps.push({ scope: 'host', code: stableErrorCode(err) === 'RESOURCE_FORBIDDEN' ? 'HOST_EVIDENCE_FORBIDDEN' : 'HOST_RELATION_LOOKUP_FAILED', resource }); }
    }

    const dbType = typeof instance?.db_type === 'string' ? instance.db_type : 'unknown';
    const storage = storageSec.value.descriptors;
    if (relatedHosts.length > MAX_RELATED_HOSTS) gaps.push({ scope: 'host', section: 'relations', code: 'HOST_EVIDENCE_LIMIT_REACHED', resource });
    const inspectablePaths = [...new Set(storage.filter(d => d.hostInspectable === true).map(d => d.path))];

    const collectedHosts = await mapWithConcurrency(relatedHosts.slice(0, MAX_RELATED_HOSTS), HOST_COLLECTION_CONCURRENCY, async server => {
      const { status: _s, collectionEnabled: _c, ...inventory } = server;
      const host = useHertzBeat ? inventory : server, hostGaps: DiagnosticGap[] = [], srvRef = { type: 'server' as const, id: server.serverId };
      const mayInspect = server.role === 'primary' || server.role === 'standalone';
      if (!mayInspect) hostGaps.push({ scope: 'host', section: 'hostEvidence', code: 'PHYSICAL_PATH_ROLE_UNCERTAIN', resource: srvRef });
      try {
        const evidence = await this.deps.collectHostEvidence(server.serverId, { databaseType: dbType, services: DB_SERVICES[dbType.toLowerCase()] ?? [], paths: mayInspect ? inspectablePaths : [] });
        let diagnostics: ServerDiagnostics | undefined;
        if (this.deps.collectServerDiagnostics) {
          try { diagnostics = await this.deps.collectServerDiagnostics(server.serverId); }
          catch (err) { const c = stableErrorCode(err); hostGaps.push({ scope: 'host', section: 'hostEvidence', code: c === 'COLLECTION_FAILED' ? 'SERVER_DIAGNOSTICS_FAILED' : c, resource: srvRef }); }
        }
        return { host: { server: host, evidence, ...(diagnostics ? { diagnostics } : {}) }, gaps: hostGaps };
      } catch (err) {
        const c = stableErrorCode(err);
        hostGaps.push({ scope: 'host', section: 'hostEvidence', code: c === 'COLLECTION_FAILED' ? 'HOST_EVIDENCE_FAILED' : c, resource: srvRef });
        return { host: { server: host, evidence: null }, gaps: hostGaps };
      }
    });
    for (const r of collectedHosts) gaps.push(...r.gaps);

    const pack: InstanceDiagnosticContext = {
      schemaVersion: 1, subject: resource, collectedAt: now.toISOString(),
      database: { instance, realtimeMetrics: realtime.value, metricHistory: history.value, alerts: alertSec.value.items, logs: logSec.value, slowQueries: slowSec.value },
      storage, hosts: collectedHosts.map(r => r.host), gaps,
    };
    if (this.options.reloadActor) {
      const live = await this.options.reloadActor(actor);
      if (!hasInstanceAccess(live, instanceId, 'read-only') || actor.permissions.some(p => !hasPermission(new Set(live.permissions), p))) throw new PolicyError('POLICY_FORBIDDEN', 403);
    }
    return boundEvidencePack(sanitizeEvidenceValue(pack) as InstanceDiagnosticContext, this.maxBytes);
  }
}

export const safeInstanceMetadataProvider = new SafeInstanceMetadataProvider();
export const instanceDiagnosticContextService = new InstanceDiagnosticContextService({
  getInstance: async id => {
    const inst = await safeInstanceMetadataProvider.getInstance(id);
    if (!inst) return inst;
    const { status: _s, health_score: _hs, health_status: _hst, last_health_check_at: _lh, data_size_gb: _ds, ...inventory } = inst;
    return inventory;
  },
  getRealtimeMetrics: (id, actor) => readInvestigationMetrics(actor, { type: 'instance', id }),
  getMetricHistory: async (id, _s, _e, limit, actor) => [await readInvestigationMetrics(actor, { type: 'instance', id }, { range: '1d', limit })],
  getAlerts: async (id, limit, actor) => {
    const d = await readInvestigationAlerts(actor, { resource: { type: 'instance', id }, limit });
    return { items: d.alerts, partial: d.partial || d.truncated };
  },
  getLogs: async () => { throw new Error('SOURCE_UNAVAILABLE'); },
  getSlowQueries: async (id, limit, actor) => {
    const sample = await readDatabaseSnapshot(id, 'topsql', actor);
    return projectDatabaseRanking(sample.rows).slice(0, limit).map(r => ({ ...r, observed_at: sample.observedAt }));
  },
  listHosts: (actor, id) => instanceHostService.listHosts(actor, id),
  discoverStorage: async () => { throw new Error('SOURCE_UNAVAILABLE'); },
  collectHostEvidence: (serverId, req) => linuxHostEvidenceService.collectHostEvidence(serverId, req),
  collectServerDiagnostics: serverId => serverDiagnosticService.getDiagnostics(serverId),
}, { reloadActor: actor => actorContextService.revalidateActor(actor, actor.requestId), useHertzBeat: () => true });

export default instanceDiagnosticContextService;
