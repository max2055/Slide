import { databaseMonitoringOnly, projectDatabaseRanking, readDatabaseSnapshot } from './monitoring/hertzbeat/database-snapshots.js';
import { actorContextService } from './auth/actor-context.js';
import { PolicyError } from './metrics/policy/model.js';
import type { ActorContext } from './auth/actor-context.js';
import { hasPermission } from './auth/require-permission.js';
import { alertDatabaseService } from './alert-database-service.js';
import { databaseLogService } from './database-log-service.js';
import { databaseStorageDiscoveryService } from './database-storage-discovery-service.js';
import { dbConnection } from './db-connection.js';
import { linuxHostEvidenceService } from './linux-host-evidence-service.js';
import { metricsDatabaseService } from './metrics-database-service.js';
import { internalMetricConsumerService as metricConsumerService } from './metrics/consumers/runtime.js';
import { redactSensitiveText } from './security/log-redaction.js';
import { instanceHostService, type InstanceHostDetail } from './resources/instance-host-service.js';
import { serverDiagnosticService, type ServerDiagnostics, type DiagnosticSection } from './server-diagnostic-service.js';
import { investigationMonitoringEnabled, readInvestigationAlerts, readInvestigationMetrics } from './monitoring/hertzbeat/investigation-monitoring.js';
import { hasInstanceAccess } from './auth/require-instance-access.js';

const SAFE_INSTANCE_METADATA_SQL = `
  SELECT id, name, environment, db_type, host, port, database_name,
         max_connections, connection_timeout_ms, status, health_score,
         health_status, last_health_check_at, db_version, data_size_gb,
         tags, description, created_at, updated_at
  FROM database_instances
  WHERE id = ?
  LIMIT 1
`;

const SAFE_INSTANCE_METADATA_FIELDS = Object.freeze([
  'id', 'name', 'environment', 'db_type', 'host', 'port', 'database_name',
  'max_connections', 'connection_timeout_ms', 'status', 'health_score',
  'health_status', 'last_health_check_at', 'db_version', 'data_size_gb',
  'tags', 'description', 'created_at', 'updated_at',
] as const);

function hasReadOnlyInstanceAccess(actor: ActorContext, instanceId: number): boolean {
  return hasInstanceAccess(actor, instanceId, 'read-only');
}

interface InstanceMetadataPool {
  execute(sql: string, values: unknown[]): Promise<unknown>;
}

export class SafeInstanceMetadataProvider {
  constructor(
    private readonly poolProvider: () => InstanceMetadataPool | null = () => (
      dbConnection.getPool() as unknown as InstanceMetadataPool | null
    ),
  ) {}

  async getInstance(instanceId: number): Promise<Record<string, unknown> | null> {
    const pool = this.poolProvider();
    if (!pool) throw new Error('INSTANCE_METADATA_UNAVAILABLE');

    try {
      const result = await pool.execute(SAFE_INSTANCE_METADATA_SQL, [instanceId]);
      const rows = Array.isArray(result) ? result[0] : null;
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const row = rows[0];
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error('INSTANCE_METADATA_UNAVAILABLE');
      }
      return Object.fromEntries(SAFE_INSTANCE_METADATA_FIELDS.flatMap((field) => (
        Object.prototype.hasOwnProperty.call(row, field)
          ? [[field, (row as Record<string, unknown>)[field]]]
          : []
      )));
    } catch (error) {
      if (error instanceof Error && error.message === 'INSTANCE_METADATA_UNAVAILABLE') throw error;
      throw new Error('INSTANCE_METADATA_UNAVAILABLE');
    }
  }
}

export interface StorageDescriptor {
  path: string;
  kind: string;
  source: string;
  hostInspectable: boolean;
  tablespace?: string;
  objectName?: string;
  logicalBytes?: number;
}

export interface StorageDiscoveryGap {
  code: string;
  source: string;
}

export interface StorageDiscoveryResult {
  descriptors: StorageDescriptor[];
  gaps: StorageDiscoveryGap[];
}

export interface HostEvidenceRequest {
  databaseType: string;
  services: string[];
  paths: string[];
}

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
  /** Optional richer fixed-profile server diagnostics (kept optional for old integrations). */
  collectServerDiagnostics?(serverId: number): Promise<ServerDiagnostics>;
}

export interface DiagnosticGap {
  scope: 'instance' | 'host' | 'storage';
  section?: 'instance' | 'realtime' | 'history' | 'alerts' | 'logs' | 'slowQueries' | 'storage' | 'relations' | 'hostEvidence' | 'evidencePack';
  code: string;
  resource?: { type: 'instance' | 'server'; id: number };
  source?: string;
}

export interface InstanceDiagnosticContext {
  schemaVersion: 1;
  subject: { type: 'instance'; id: number };
  collectedAt: string;
  database: {
    instance: Record<string, unknown> | null;
    realtimeMetrics: Record<string, unknown> | null;
    metricHistory: Array<Record<string, unknown>>;
    alerts: Array<Record<string, unknown>>;
    logs: Array<Record<string, unknown>>;
    slowQueries: Array<Record<string, unknown>>;
  };
  storage: StorageDescriptor[];
  hosts: Array<{ server: Omit<InstanceHostDetail, 'status' | 'collectionEnabled'> & Partial<Pick<InstanceHostDetail, 'status' | 'collectionEnabled'>>;
    evidence: Record<string, unknown> | null; diagnostics?: ServerDiagnostics }>;
  gaps: DiagnosticGap[];
}

const limits = Object.freeze({ metricHistory: 288, alerts: 50, logs: 50, slowQueries: 20 });
const MAX_RELATED_HOSTS = 32;
const HOST_COLLECTION_CONCURRENCY = 4;
export const EVIDENCE_PACK_MAX_BYTES = 256 * 1024;
const MIN_EVIDENCE_PACK_MAX_BYTES = 1024;
const EVIDENCE_SENSITIVE_KEY = /password|passwd|secret|token|authorization|api[_-]?key|credential|private[_-]?key|webhook|connection[_-]?string|dsn/i;
const EVIDENCE_TEXT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|oracle):\/\/)[^@\s/]+@/gi, '$1[REDACTED]@'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bASIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]'],
]);

export interface InstanceDiagnosticContextOptions {
  maxBytes?: number;
  reloadActor?: (actor: ActorContext) => Promise<ActorContext>;
  useHertzBeat?: () => boolean;
}

function servicesForDatabaseType(databaseType: string): string[] {
  switch (databaseType.toLowerCase()) {
    case 'mysql': return ['mysqld', 'mysql'];
    case 'postgresql': return ['postgresql'];
    case 'oracle': return ['oracle'];
    case 'dameng': return ['dmserver'];
    default: return [];
  }
}

function stableErrorCode(error: unknown): string {
  const coded = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : null;
  const message = coded ?? (error instanceof Error ? error.message : String(error));
  return /^[A-Z][A-Z0-9_]{2,80}$/.test(message) ? message : 'COLLECTION_FAILED';
}

interface SettledSection<T> {
  value: T;
  gap: DiagnosticGap | null;
}

async function settleSection<T>(
  operation: () => Promise<T>,
  fallback: T,
  gap: Omit<DiagnosticGap, 'code'>,
  fallbackCode: string,
): Promise<SettledSection<T>> {
  try {
    return { value: await operation(), gap: null };
  } catch (error) {
    const stable = stableErrorCode(error);
    return { value: fallback, gap: { ...gap, code: stable === 'COLLECTION_FAILED' ? fallbackCode : stable } };
  }
}

function settleAuthorizedSection<T>(
  authorized: boolean,
  operation: () => Promise<T>,
  fallback: T,
  gap: Omit<DiagnosticGap, 'code'>,
  fallbackCode: string,
  forbiddenCode: string,
): Promise<SettledSection<T>> {
  return authorized
    ? settleSection(operation, fallback, gap, fallbackCode)
    : Promise.resolve({ value: fallback, gap: { ...gap, code: forbiddenCode } });
}

function alertItems(result: { items: Array<Record<string, unknown>> } | Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return Array.isArray(result) ? result : Array.isArray(result.items) ? result.items : [];
}

function logItems(result: { logs: Array<Record<string, unknown>> } | Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return Array.isArray(result) ? result : Array.isArray(result.logs) ? result.logs : [];
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await mapper(values[index], index);
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(concurrency, values.length) },
    () => worker(),
  ));
  return results;
}

function redactEvidenceText(value: string): string {
  return EVIDENCE_TEXT_PATTERNS.reduce(
    (redacted, [pattern, replacement]) => redacted.replace(pattern, replacement),
    redactSensitiveText(value),
  );
}

function sanitizeEvidenceValue(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactEvidenceText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value;
  if (value instanceof Error) return { name: value.name, message: redactEvidenceText(value.message) };
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[CIRCULAR]';
  ancestors.add(value);
  let sanitized: unknown;
  if (Array.isArray(value)) {
    sanitized = value.map((entry) => sanitizeEvidenceValue(entry, ancestors));
  } else {
    sanitized = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      redactEvidenceText(key),
      EVIDENCE_SENSITIVE_KEY.test(key) ? '[REDACTED]' : sanitizeEvidenceValue(entry, ancestors),
    ]));
  }
  ancestors.delete(value);
  return sanitized;
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function sectionSummary(section: unknown, itemsKey: 'entries' | 'items' | 'values'): Record<string, unknown> | undefined {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return undefined;
  const source = section as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of ['source', 'collectedAt', 'quality', 'reason']) {
    if (source[key] !== undefined) summary[key] = source[key];
  }
  summary[itemsKey] = itemsKey === 'values' ? {} : [];
  return summary;
}

function hostEvidenceSummary(evidence: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const key of ['schemaVersion', 'serverId', 'collectedAt', 'expiresAt', 'quality']) {
    if (evidence[key] !== undefined) summary[key] = evidence[key];
  }
  summary.truncated = true;
  const metrics = sectionSummary(evidence.metrics, 'values');
  const filesystems = sectionSummary(evidence.filesystems, 'items');
  const systemLogs = sectionSummary(evidence.systemLogs, 'entries');
  const physicalFiles = sectionSummary(evidence.physicalFiles, 'items');
  if (metrics) summary.metrics = metrics;
  if (filesystems) summary.filesystems = filesystems;
  if (systemLogs) summary.systemLogs = systemLogs;
  if (physicalFiles) summary.physicalFiles = physicalFiles;
  summary.gaps = Array.isArray(evidence.gaps) ? evidence.gaps : [];
  return summary;
}

function halveArray(values: unknown[], keepNewestAtEnd = false): void {
  if (values.length <= 1) {
    values.length = 0;
    return;
  }
  const keep = Math.floor(values.length / 2);
  if (keepNewestAtEnd) values.splice(0, values.length - keep);
  else values.splice(keep);
}

function truncateLongStrings(value: unknown, maxBytes: number, ancestors = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object' || value instanceof Date || ancestors.has(value)) return;
  ancestors.add(value);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' && Buffer.byteLength(entry, 'utf8') > maxBytes) {
      const bytes = Buffer.from(entry, 'utf8');
      (value as Record<string, unknown>)[key] = `${bytes.subarray(0, maxBytes).toString('utf8')}[TRUNCATED]`;
    } else {
      truncateLongStrings(entry, maxBytes, ancestors);
    }
  }
  ancestors.delete(value);
}

const DIAGNOSTIC_ALIASES = {
  services: 'serviceStatus', listeningPorts: 'listeningPorts',
  topProcesses: 'topProcesses', systemLogs: 'recentSystemLogs',
  interfaceErrors: 'interfaceErrors',
} as const;

function summarizeDiagnosticSection<T>(section: DiagnosticSection<T>): DiagnosticSection<T> {
  return {
    source: section.source, collectedAt: section.collectedAt, expiresAt: section.expiresAt,
    validForMs: section.validForMs, quality: section.quality,
    ...(section.reason ? { reason: section.reason } : {}),
    truncated: true, items: [],
  };
}

function hostDiagnosticsSummary(diagnostics: ServerDiagnostics): ServerDiagnostics {
  const sections = {
    services: summarizeDiagnosticSection(diagnostics.sections.services),
    listeningPorts: summarizeDiagnosticSection(diagnostics.sections.listeningPorts),
    topProcesses: summarizeDiagnosticSection(diagnostics.sections.topProcesses),
    systemLogs: summarizeDiagnosticSection(diagnostics.sections.systemLogs),
    interfaceErrors: summarizeDiagnosticSection(diagnostics.sections.interfaceErrors),
  };
  return {
    schemaVersion: diagnostics.schemaVersion, serverId: diagnostics.serverId,
    osType: diagnostics.osType, collectedAt: diagnostics.collectedAt,
    expiresAt: diagnostics.expiresAt, validForMs: diagnostics.validForMs,
    quality: diagnostics.quality, truncated: true, sections,
    serviceStatus: sections.services, listeningPorts: sections.listeningPorts,
    topProcesses: sections.topProcesses, recentSystemLogs: sections.systemLogs,
    interfaceErrors: sections.interfaceErrors, gaps: diagnostics.gaps,
  };
}

function boundEvidencePack(pack: InstanceDiagnosticContext, maxBytes: number): InstanceDiagnosticContext {
  if (serializedBytes(pack) <= maxBytes) return pack;
  if (!pack.gaps.some((gap) => gap.code === 'EVIDENCE_PACK_TRUNCATED')) {
    pack.gaps.push({
      scope: 'instance', section: 'evidencePack', code: 'EVIDENCE_PACK_TRUNCATED',
      resource: { type: 'instance', id: pack.subject.id },
    });
  }

  const targets: Array<{ values: unknown[]; keepNewestAtEnd?: boolean; onTruncate?: () => void }> = [];
  const diagnosticGap = (serverId: number, source: string) => {
    if (!pack.gaps.some(gap => gap.code === 'HOST_DIAGNOSTICS_TRUNCATED'
      && gap.resource?.id === serverId && gap.source === source)) {
      pack.gaps.push({
        scope: 'host', section: 'hostEvidence', code: 'HOST_DIAGNOSTICS_TRUNCATED',
        resource: { type: 'server', id: serverId }, source,
      });
    }
  };
  // Sanitization clones aliases. Reconnect them before trimming so serialized
  // aliases cannot retain a second, unbounded copy of the same diagnostic rows.
  for (const host of pack.hosts) {
    const diagnostics = host.diagnostics;
    if (!diagnostics) continue;
    for (const [name, alias] of Object.entries(DIAGNOSTIC_ALIASES)) {
      const section = diagnostics.sections[name as keyof typeof DIAGNOSTIC_ALIASES];
      Object.assign(diagnostics, { [alias]: section });
      targets.push({
        values: section.items,
        onTruncate: () => {
          section.truncated = true;
          diagnostics.truncated = true;
          diagnosticGap(host.server.serverId, `server-diagnostics:${name}:${section.source.join(',')}`);
        },
      });
    }
  }
  for (const target of targets) {
    while (target.values.length > 0 && serializedBytes(pack) > maxBytes) {
      halveArray(target.values);
      target.onTruncate?.();
    }
  }
  // Unknown or future payload fields must not consume the database budget.
  for (const host of pack.hosts) {
    if (serializedBytes(pack) <= maxBytes) break;
    if (host.diagnostics) {
      host.diagnostics = hostDiagnosticsSummary(host.diagnostics);
      diagnosticGap(host.server.serverId, 'server-diagnostics:summary');
    }
  }
  targets.length = 0;
  targets.push(
    { values: pack.database.logs },
    { values: pack.database.alerts },
    { values: pack.database.slowQueries },
    { values: pack.database.metricHistory, keepNewestAtEnd: true },
    { values: pack.storage },
  );
  for (const host of pack.hosts) {
    const evidence = host.evidence as Record<string, any> | null;
    if (!evidence) continue;
    if (Array.isArray(evidence.systemLogs?.entries)) targets.push({ values: evidence.systemLogs.entries });
    if (Array.isArray(evidence.physicalFiles?.items)) targets.push({ values: evidence.physicalFiles.items });
    if (Array.isArray(evidence.filesystems?.items)) targets.push({ values: evidence.filesystems.items });
  }
  for (const target of targets) {
    while (target.values.length > 0 && serializedBytes(pack) > maxBytes) {
      halveArray(target.values, target.keepNewestAtEnd);
      target.onTruncate?.();
    }
  }

  if (serializedBytes(pack) > maxBytes) {
    for (let index = pack.hosts.length - 1; index >= 0 && serializedBytes(pack) > maxBytes; index--) {
      const host = pack.hosts[index];
      const evidence = host.evidence;
      if (evidence) pack.hosts[index].evidence = hostEvidenceSummary(evidence);
    }
  }
  if (serializedBytes(pack) > maxBytes) truncateLongStrings(pack, 512);
  if (serializedBytes(pack) <= maxBytes) return pack;

  return {
    schemaVersion: 1,
    subject: pack.subject,
    collectedAt: pack.collectedAt,
    database: {
      instance: null,
      realtimeMetrics: null,
      metricHistory: [],
      alerts: [],
      logs: [],
      slowQueries: [],
    },
    storage: [],
    hosts: [],
    gaps: [{
      scope: 'instance', section: 'evidencePack', code: 'EVIDENCE_PACK_TRUNCATED',
      resource: { type: 'instance', id: pack.subject.id },
    }],
  };
}

export class InstanceDiagnosticContextService {
  private readonly maxBytes: number;

  constructor(
    private readonly dependencies: DiagnosticContextDependencies,
    private readonly options: InstanceDiagnosticContextOptions = {},
  ) {
    this.maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes! >= MIN_EVIDENCE_PACK_MAX_BYTES
      ? options.maxBytes!
      : EVIDENCE_PACK_MAX_BYTES;
  }

  async collect(actor: ActorContext, instanceId: number, now = new Date()): Promise<InstanceDiagnosticContext> {
    if (this.options.reloadActor) actor = await this.options.reloadActor(actor);
    if (!Number.isSafeInteger(instanceId) || instanceId <= 0) throw new Error('RESOURCE_REF_INVALID');
    const actorPermissions = new Set(actor.permissions);
    if (!hasPermission(actorPermissions, 'instance:view')) throw new Error('RESOURCE_FORBIDDEN');
    if (!hasReadOnlyInstanceAccess(actor, instanceId)) throw new Error('RESOURCE_FORBIDDEN');
    const resource = { type: 'instance' as const, id: instanceId };
    const useHertzBeat = this.options.useHertzBeat?.() === true;
    const gaps: DiagnosticGap[] = [];
    const metadata = await settleSection(
      () => this.dependencies.getInstance(instanceId),
      null,
      { scope: 'instance', section: 'instance', resource },
      'INSTANCE_METADATA_FAILED',
    );
    if (metadata.gap) gaps.push(metadata.gap);
    const instance = metadata.value;
    if (!metadata.gap && !instance) throw new Error('INSTANCE_NOT_FOUND');

    const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const canViewMetrics = hasPermission(actorPermissions, 'metric:view');
    const canViewAlerts = hasPermission(actorPermissions, 'alert:view');
    const canViewLogs = hasPermission(actorPermissions, 'log:view');
    const [realtime, history, alertSection, logSection, slowQuerySection, storageSection] = await Promise.all([
      settleAuthorizedSection(
        canViewMetrics,
        () => this.dependencies.getRealtimeMetrics(instanceId, actor), null,
        { scope: 'instance', section: 'realtime', resource },
        'REALTIME_METRICS_FAILED', 'METRIC_EVIDENCE_FORBIDDEN',
      ),
      settleAuthorizedSection(
        canViewMetrics,
        () => this.dependencies.getMetricHistory(instanceId, start, now, limits.metricHistory, actor), [],
        { scope: 'instance', section: 'history', resource },
        'METRIC_HISTORY_FAILED', 'METRIC_EVIDENCE_FORBIDDEN',
      ),
      settleAuthorizedSection(
        canViewAlerts,
        async () => {
          const data = await this.dependencies.getAlerts(instanceId, limits.alerts, actor);
          return { items: alertItems(data), partial: !Array.isArray(data) && data.partial === true };
        }, { items: [] as Array<Record<string, unknown>>, partial: false },
        { scope: 'instance', section: 'alerts', resource },
        'ALERTS_FAILED', 'ALERT_EVIDENCE_FORBIDDEN',
      ),
      settleAuthorizedSection(
        canViewLogs,
        async () => logItems(await this.dependencies.getLogs(instanceId, start, now, limits.logs)), [],
        { scope: 'instance', section: 'logs', resource },
        'LOGS_FAILED', 'LOG_EVIDENCE_FORBIDDEN',
      ),
      settleAuthorizedSection(
        canViewMetrics,
        () => this.dependencies.getSlowQueries(instanceId, limits.slowQueries, actor), [],
        { scope: 'instance', section: 'slowQueries', resource },
        'SLOW_QUERIES_FAILED', 'METRIC_EVIDENCE_FORBIDDEN',
      ),
      settleSection(
        () => this.dependencies.discoverStorage(instanceId), { descriptors: [], gaps: [] },
        { scope: 'storage', section: 'storage', resource }, 'STORAGE_DISCOVERY_FAILED',
      ),
    ]);

    for (const section of [realtime, history, alertSection, logSection, slowQuerySection, storageSection]) {
      if (section.gap) gaps.push(section.gap);
    }
    if (!realtime.gap && realtime.value === null) {
      gaps.push({ scope: 'instance', section: 'realtime', code: 'REALTIME_METRICS_UNAVAILABLE', resource });
    }
    for (const [section, evidence] of [['realtime', realtime.value], ['history', history.value[0]]] as const) {
      if (evidence?.source === 'hertzbeat' && evidence.status !== 'available') {
        gaps.push({ scope: 'instance', section, source: 'hertzbeat', resource,
          code: evidence.status === 'empty' ? 'HERTZBEAT_SAMPLES_EMPTY' : 'HERTZBEAT_SAMPLES_PARTIAL' });
      }
    }
    if (alertSection.value.partial) {
      gaps.push({ scope: 'instance', section: 'alerts', source: 'hertzbeat', code: 'HERTZBEAT_ALERTS_PARTIAL', resource });
    }
    for (const gap of storageSection.value.gaps) {
      gaps.push({ scope: 'storage', section: 'storage', code: gap.code, source: gap.source, resource });
    }

    let relatedHosts: InstanceHostDetail[] = [];
    if (!hasPermission(actorPermissions, 'servers:view')) {
      gaps.push({ scope: 'host', code: 'HOST_EVIDENCE_FORBIDDEN', resource });
    } else {
      try {
        relatedHosts = await this.dependencies.listHosts(actor, instanceId);
        if (relatedHosts.length === 0) {
          gaps.push({ scope: 'host', code: 'HOST_RELATION_MISSING', resource });
        }
      } catch (error) {
        const code = stableErrorCode(error) === 'RESOURCE_FORBIDDEN' ? 'HOST_EVIDENCE_FORBIDDEN' : 'HOST_RELATION_LOOKUP_FAILED';
        gaps.push({ scope: 'host', code, resource });
      }
    }

    const databaseType = typeof instance?.db_type === 'string' ? instance.db_type : 'unknown';
    const storage = storageSection.value.descriptors;
    if (relatedHosts.length > MAX_RELATED_HOSTS) {
      gaps.push({
        scope: 'host', section: 'relations', code: 'HOST_EVIDENCE_LIMIT_REACHED', resource,
      });
    }
    const boundedHosts = relatedHosts.slice(0, MAX_RELATED_HOSTS);
    const inspectablePaths = [...new Set(storage
      .filter((descriptor) => descriptor.hostInspectable === true)
      .map((descriptor) => descriptor.path))];
    const collectedHosts = await mapWithConcurrency(
      boundedHosts,
      HOST_COLLECTION_CONCURRENCY,
      async (server) => {
        const { status: _status, collectionEnabled: _collection, ...inventory } = server;
        const host = useHertzBeat ? inventory : server;
        const hostGaps: DiagnosticGap[] = [];
        const mayInspectPhysicalPaths = server.role === 'primary' || server.role === 'standalone';
        if (!mayInspectPhysicalPaths) {
          hostGaps.push({
            scope: 'host', section: 'hostEvidence', code: 'PHYSICAL_PATH_ROLE_UNCERTAIN',
            resource: { type: 'server', id: server.serverId },
          });
        }
        try {
          const evidence = await this.dependencies.collectHostEvidence(server.serverId, {
            databaseType,
            services: servicesForDatabaseType(databaseType),
            paths: mayInspectPhysicalPaths ? inspectablePaths : [],
          });
          let diagnostics: ServerDiagnostics | undefined;
          if (this.dependencies.collectServerDiagnostics) {
            try {
              diagnostics = await this.dependencies.collectServerDiagnostics(server.serverId);
            } catch (diagnosticError) {
              hostGaps.push({
                scope: 'host', section: 'hostEvidence',
                code: stableErrorCode(diagnosticError) === 'COLLECTION_FAILED' ? 'SERVER_DIAGNOSTICS_FAILED' : stableErrorCode(diagnosticError),
                resource: { type: 'server', id: server.serverId },
              });
            }
          }
          return {
            host: { server: host, evidence, ...(diagnostics ? { diagnostics } : {}) },
            gaps: hostGaps,
          };
        } catch (error) {
          const code = stableErrorCode(error);
          hostGaps.push({
            scope: 'host',
            section: 'hostEvidence',
            code: code === 'COLLECTION_FAILED' ? 'HOST_EVIDENCE_FAILED' : code,
            resource: { type: 'server', id: server.serverId },
          });
          return { host: { server: host, evidence: null }, gaps: hostGaps };
        }
      },
    );
    const hosts = collectedHosts.map((result) => result.host);
    for (const result of collectedHosts) gaps.push(...result.gaps);

    const pack = {
      schemaVersion: 1,
      subject: { type: 'instance', id: instanceId },
      collectedAt: now.toISOString(),
      database: {
        instance,
        realtimeMetrics: realtime.value,
        metricHistory: history.value,
        alerts: alertSection.value.items,
        logs: logSection.value,
        slowQueries: slowQuerySection.value,
      },
      storage,
      hosts,
      gaps,
    } satisfies InstanceDiagnosticContext;
    if (this.options.reloadActor) {
      const live = await this.options.reloadActor(actor);
      if (!hasReadOnlyInstanceAccess(live, instanceId) || actor.permissions.some(p => !hasPermission(new Set(live.permissions), p))) {
        throw new PolicyError('POLICY_FORBIDDEN', 403);
      }
    }
    const sanitized = sanitizeEvidenceValue(pack) as InstanceDiagnosticContext;
    return boundEvidencePack(sanitized, this.maxBytes);
  }
}

export const safeInstanceMetadataProvider = new SafeInstanceMetadataProvider();

const instanceServerDiagnostic = (serverId: number): Promise<ServerDiagnostics> => (
  serverDiagnosticService.getDiagnostics(serverId)
);
const metricEvidenceActor = (id: number): ActorContext => ({userId:0,username:'instance-evidence',roles:[],permissions:['instance:view'],
  instanceScopes:{[id]:'read-only'},sessionVersion:0,requestId:`instance-evidence:${id}`});

export const instanceDiagnosticContextService = new InstanceDiagnosticContextService({
  getInstance: async (instanceId) => {
    const instance = await safeInstanceMetadataProvider.getInstance(instanceId);
    if (!instance || !investigationMonitoringEnabled()) return instance;
    const { status, health_score, health_status, last_health_check_at, data_size_gb, ...inventory } = instance;
    return inventory;
  },
  getRealtimeMetrics: async (instanceId, actor) => {
    const resource = { type: 'instance' as const, id: instanceId };
    if (investigationMonitoringEnabled()) return readInvestigationMetrics(actor, resource);
    return await metricConsumerService.query(metricEvidenceActor(instanceId), { resource, view: 'all' }) as unknown as Record<string, unknown>;
  },
  getMetricHistory: async (instanceId, start, end, limit, actor) => {
    if (investigationMonitoringEnabled()) return [await readInvestigationMetrics(actor, { type: 'instance', id: instanceId },
      { range: '1d', limit })];
    return [await metricConsumerService.query(metricEvidenceActor(instanceId), {resource:{type:'instance',id:instanceId},view:'all',
      from:start.toISOString(),to:end.toISOString(),bucket_ms:Math.max(1000,Math.ceil((end.getTime()-start.getTime())/Math.max(1,limit)))}) as unknown as Record<string,unknown>];
  },
  getAlerts: async (instanceId, limit, actor) => {
    if (investigationMonitoringEnabled()) {
      const data = await readInvestigationAlerts(actor, { resource: { type: 'instance', id: instanceId }, limit });
      return { items: data.alerts, partial: data.partial || data.truncated };
    }
    return alertDatabaseService.getAlerts({ instance_id: instanceId, limit, offset: 0, strict: true });
  },
  getLogs: async (instanceId, start, end, limit) => {
    if (investigationMonitoringEnabled() || await databaseMonitoringOnly(instanceId)) throw new Error('SOURCE_UNAVAILABLE');
    return await databaseLogService.getLogs(instanceId, {
      startTime: start.toISOString(),
      endTime: end.toISOString(),
      limit,
      offset: 0,
      strict: true,
    }) as unknown as { logs: Array<Record<string, unknown>> }
  },
  getSlowQueries: async (instanceId, limit, actor) => {
    if (investigationMonitoringEnabled() || await databaseMonitoringOnly(instanceId)) {
      const sample = await readDatabaseSnapshot(instanceId, 'topsql', actor);
      return projectDatabaseRanking(sample.rows).slice(0, limit).map(row => ({ ...row, observed_at: sample.observedAt }));
    }
    return await metricsDatabaseService.getSlowQueries(instanceId, limit, { strict: true }) as unknown as Array<Record<string, unknown>>;
  },
  listHosts: (actor, instanceId) => instanceHostService.listHosts(actor, instanceId),
  discoverStorage: async (instanceId) => {
    if (investigationMonitoringEnabled() || await databaseMonitoringOnly(instanceId)) throw new Error('SOURCE_UNAVAILABLE');
    return databaseStorageDiscoveryService.discover(instanceId);
  },
  collectHostEvidence: (serverId, request) => linuxHostEvidenceService.collectHostEvidence(serverId, request),
  collectServerDiagnostics: (serverId) => instanceServerDiagnostic(serverId),
}, { reloadActor: actor => actorContextService.revalidateActor(actor, actor.requestId), useHertzBeat: investigationMonitoringEnabled });

export default instanceDiagnosticContextService;
