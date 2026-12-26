import type { Client } from 'ssh2';
import type { ActorContext } from './auth/actor-context.js';
import { resourceMetricRead } from './monitoring/hertzbeat/resource-metric-read.js';
import { readInvestigationAlerts } from './monitoring/hertzbeat/investigation-monitoring.js';
import { serverDatabaseService } from './server-database-service.js';
import sshSessionPool, { type ExecCommandResult } from './ssh-session-pool.js';
import { isFatalSshCommandError, parseJournalJson } from './linux-host-evidence-service.js';
import { parseProcNetDev, parseTopProcessesWithDiagnostics, type ProcessSample } from './server-metric-provider.js';
import { isSupportedServerOs, normalizeServerOs } from './server-os-profile.js';
import { redactSensitiveText } from './security/log-redaction.js';
import { dbConnection } from './db-connection.js';

export const SERVER_DIAGNOSTIC_TTL_MS = 5 * 60 * 1000;
export const SERVER_DIAGNOSTIC_MAX_OUTPUT_BYTES = 512 * 1024;
export const SERVER_DIAGNOSTIC_COMMAND_TIMEOUT_MS = 15_000;
const MAX_SECTION_OUTPUT_BYTES = 128 * 1024, MAX_SERVICE_ROWS = 256, MAX_PORT_ROWS = 256, MAX_INTERFACE_ROWS = 128, MAX_LOG_ROWS = 200;

export type DiagnosticQuality = 'good' | 'partial' | 'unknown' | 'unsupported';
export interface DiagnosticSection<T> {
  source: string[]; collectedAt: string; expiresAt: string; validForMs: number;
  quality: DiagnosticQuality; reason?: string; truncated: boolean; items: T[];
}
export interface ServiceStatus { name: string; loadState: string; activeState: string; subState: string; description: string | null; }
export interface ListeningPort { protocol: 'tcp' | 'udp' | 'unknown'; address: string; port: number; process: string | null; }
export interface InterfaceErrorSummary { interface: string; rxBytes: number; txBytes: number; rxErrors: number; txErrors: number; rxDrops: number; txDrops: number; }
export interface DiagnosticLogEntry { timestamp: string | null; severity: string; unit: string | null; identifier: string | null; message: string; }
export interface ServerDiagnostics {
  schemaVersion: 1; serverId: number; osType: string; collectedAt: string; expiresAt: string; validForMs: number;
  quality: DiagnosticQuality; truncated: boolean;
  sections: {
    services: DiagnosticSection<ServiceStatus>; listeningPorts: DiagnosticSection<ListeningPort>;
    topProcesses: DiagnosticSection<ProcessSample>; systemLogs: DiagnosticSection<DiagnosticLogEntry>;
    interfaceErrors: DiagnosticSection<InterfaceErrorSummary>;
  };
  serviceStatus: DiagnosticSection<ServiceStatus>; listeningPorts: DiagnosticSection<ListeningPort>;
  topProcesses: DiagnosticSection<ProcessSample>; recentSystemLogs: DiagnosticSection<DiagnosticLogEntry>;
  interfaceErrors: DiagnosticSection<InterfaceErrorSummary>;
  gaps: Array<{ section: string; reason: string }>;
}
export interface ServerMetricPoint { metric_name: string; metric_value: number; dimensions: Record<string, unknown> | null; recorded_at: string; }
export interface ServerDiagnosticDependencies {
  serverDatabaseService: Pick<typeof serverDatabaseService, 'getServerById' | 'getDecryptedCredentials'>;
  sshSessionPool: Pick<typeof sshSessionPool, 'getConnection' | 'execCommands' | 'releaseConnection' | 'closeConnection'>;
  now?: () => Date;
}

const COMMANDS = Object.freeze({
  uname: 'LC_ALL=C LANG=C uname -s',
  services: 'LC_ALL=C LANG=C systemctl list-units --type=service --state=running --no-legend --no-pager',
  ports: 'LC_ALL=C LANG=C ss -lntupH',
  processes: 'LC_ALL=C LANG=C ps -eo pid=,comm=,pcpu=,pmem= --sort=-pcpu | head -n 20',
  logs: 'LC_ALL=C LANG=C journalctl --no-pager --quiet --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_PID --since="-5 minutes" --priority=warning --lines=200',
  interfaces: 'LC_ALL=C LANG=C cat /proc/net/dev',
  logFallback: 'LC_ALL=C LANG=C tail -n 200 -- /var/log/messages',
});

export const diagnosticCommands = (): readonly string[] => Object.values(COMMANDS);

function stableErrorCode(error: unknown): string {
  const val = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : error instanceof Error ? error.message : String(error);
  return /^[A-Z][A-Z0-9_]{2,80}$/.test(val) ? val : 'DIAGNOSTIC_COLLECTION_FAILED';
}

function boundedText(value: unknown, max = 256): string | null {
  if (typeof value !== 'string') return null;
  const text = redactSensitiveText(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

const buildSection = <T>(source: string[], now: Date, items: T[], quality: DiagnosticQuality, reason?: string, truncated = false): DiagnosticSection<T> => ({
  source, collectedAt: now.toISOString(), expiresAt: new Date(now.getTime() + SERVER_DIAGNOSTIC_TTL_MS).toISOString(),
  validForMs: SERVER_DIAGNOSTIC_TTL_MS, quality, ...(reason ? { reason } : {}), truncated, items,
});

function parseServices(stdout: string): ServiceStatus[] {
  const rows: ServiceStatus[] = [];
  for (const line of stdout.split(/\r?\n/).slice(0, MAX_SERVICE_ROWS)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    const [nameField, loadState, activeState, subState, ...desc] = fields;
    const name = boundedText(nameField, 128);
    if (!name || !/^[A-Za-z0-9_.@:-]+(?:\.service)?$/.test(name)) continue;
    rows.push({ name, loadState: boundedText(loadState, 32) ?? 'unknown', activeState: boundedText(activeState, 32) ?? 'unknown', subState: boundedText(subState, 32) ?? 'unknown', description: boundedText(desc.join(' '), 256) });
  }
  return rows;
}

function parsePorts(stdout: string): ListeningPort[] {
  const rows: ListeningPort[] = [];
  for (const line of stdout.split(/\r?\n/).slice(0, MAX_PORT_ROWS)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    const proto = fields[0]?.toLowerCase(), local = fields.slice(3, 6).find(f => /:\d+$/.test(f));
    const m = local ? /^(.*):(\d+)$/.exec(local) : null;
    if (!m) continue;
    const port = Number(m[2]), address = boundedText(m[1].replace(/^\[(.*)\]$/, '$1'), 128);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !address) continue;
    const proc = fields.find(f => f.startsWith('users:')) ?? null;
    rows.push({ protocol: proto === 'tcp' || proto === 'udp' ? proto : 'unknown', address, port, process: proc ? boundedText(proc, 256) : null });
  }
  return rows;
}

const IFACE_FIELDS: Record<string, keyof Omit<InterfaceErrorSummary, 'interface'>> = {
  network_rx_bytes: 'rxBytes', network_tx_bytes: 'txBytes', network_rx_errors: 'rxErrors',
  network_tx_errors: 'txErrors', network_rx_drops: 'rxDrops', network_tx_drops: 'txDrops',
};

function parseInterfaceErrors(stdout: string): InterfaceErrorSummary[] {
  const grouped = new Map<string, InterfaceErrorSummary>();
  for (const row of parseProcNetDev(stdout)) {
    const iface = row.dimensions?.interface, key = IFACE_FIELDS[row.name];
    if (!iface || !key) continue;
    const cur = grouped.get(iface) ?? { interface: iface, rxBytes: 0, txBytes: 0, rxErrors: 0, txErrors: 0, rxDrops: 0, txDrops: 0 };
    cur[key] = row.value;
    grouped.set(iface, cur);
  }
  return [...grouped.values()].slice(0, MAX_INTERFACE_ROWS);
}

const parseFallbackLogs = (stdout: string): DiagnosticLogEntry[] =>
  stdout.split(/\r?\n/).filter(Boolean).slice(-MAX_LOG_ROWS).map(line => ({ timestamp: null, severity: 'unknown', unit: null, identifier: null, message: boundedText(line, 4096) ?? '' }));
const commandFailed = (res: ExecCommandResult | undefined): boolean => !res || res.exitCode !== 0;

class ServerDiagnosticService {
  private readonly deps: Required<ServerDiagnosticDependencies>;
  private readonly cache = new Map<number, ServerDiagnostics>();

  constructor(dependencies: ServerDiagnosticDependencies = { serverDatabaseService, sshSessionPool }) {
    this.deps = { ...dependencies, now: dependencies.now ?? (() => new Date()) };
  }

  async readDiagnosticsSnapshot(serverId: number): Promise<ServerDiagnostics> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) throw new Error('SERVER_ID_INVALID');
    if (!(await this.deps.serverDatabaseService.getServerById(serverId))) throw new Error('SERVER_NOT_FOUND');
    const snapshot = this.getCachedDiagnostics(serverId);
    if (!snapshot) throw new Error('DIAGNOSTIC_SNAPSHOT_NOT_FOUND');
    return snapshot;
  }

  async getDiagnostics(serverId: number, options: { refresh?: boolean } = {}): Promise<ServerDiagnostics> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) throw new Error('SERVER_ID_INVALID');
    const cached = this.cache.get(serverId), now = this.deps.now();
    if (!options.refresh && cached && new Date(cached.expiresAt).getTime() > now.getTime()) return cached;
    try { return await this.collectDiagnostics(serverId); }
    catch (error) {
      const code = stableErrorCode(error);
      if (cached && !['SERVER_ID_INVALID', 'SERVER_NOT_FOUND', 'HOST_OS_UNSUPPORTED', 'SERVER_CREDENTIALS_UNAVAILABLE'].includes(code)) return this.markStale(cached, code);
      throw error;
    }
  }

  async collectDiagnostics(serverId: number): Promise<ServerDiagnostics> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) throw new Error('SERVER_ID_INVALID');
    const server = await this.deps.serverDatabaseService.getServerById(serverId);
    if (!server) throw new Error('SERVER_NOT_FOUND');
    if (!isSupportedServerOs(server.os_type)) throw new Error('HOST_OS_UNSUPPORTED');
    const creds = await this.deps.serverDatabaseService.getDecryptedCredentials(serverId);
    const secret = creds ? (server.credential_type === 'password' ? creds.password : creds.privateKey) : undefined;
    if (!creds || !secret) throw new Error('SERVER_CREDENTIALS_UNAVAILABLE');

    let client: Client | null = null, fatal = false, outputBytes = 0;
    const now = this.deps.now(), gaps: Array<{ section: string; reason: string }> = [];
    try {
      client = await this.deps.sshSessionPool.getConnection(server.host, server.port, creds.username, server.credential_type, secret, server.host_key_fingerprint, server.ssh_trust_mode);
      const execute = async (cmd: string, maxBytes = MAX_SECTION_OUTPUT_BYTES): Promise<ExecCommandResult | undefined> => {
        const remaining = SERVER_DIAGNOSTIC_MAX_OUTPUT_BYTES - outputBytes;
        if (remaining <= 0) throw new Error('SSH_COMMAND_OUTPUT_LIMIT');
        const res = (await this.deps.sshSessionPool.execCommands(client!, [cmd], { timeoutMs: SERVER_DIAGNOSTIC_COMMAND_TIMEOUT_MS, maxOutputBytes: Math.min(maxBytes, remaining) }))[0];
        if (res && res.exitCode === null && res.signal === null) throw new Error('SSH_COMMAND_PROTOCOL_ERROR');
        if (res?.truncated) throw new Error('SSH_COMMAND_OUTPUT_LIMIT');
        outputBytes += res ? Buffer.byteLength(res.stdout) + Buffer.byteLength(res.stderr) : 0;
        if (outputBytes > SERVER_DIAGNOSTIC_MAX_OUTPUT_BYTES) throw new Error('SSH_COMMAND_OUTPUT_LIMIT');
        return res;
      };
      const execOpt = async (cmd: string, secName: string): Promise<ExecCommandResult | undefined> => {
        try { return await execute(cmd); }
        catch (err) { if (isFatalSshCommandError(err)) throw err; gaps.push({ section: secName, reason: stableErrorCode(err) }); return undefined; }
      };
      const uname = await execute(COMMANDS.uname);
      if (commandFailed(uname) || uname!.stdout.trim() !== 'Linux') throw new Error('HOST_OS_UNSUPPORTED');

      const [serviceRes, portsRes, processRes, logRes, ifaceRes] = [
        await execOpt(COMMANDS.services, 'services'), await execOpt(COMMANDS.ports, 'listeningPorts'),
        await execOpt(COMMANDS.processes, 'topProcesses'), await execOpt(COMMANDS.logs, 'systemLogs'),
        await execOpt(COMMANDS.interfaces, 'interfaceErrors'),
      ];
      const simpleSec = <T>(src: string[], res: ExecCommandResult | undefined, parse: (s: string) => T[], emptyCode: string, unavailCode: string) => {
        if (!res || commandFailed(res)) return buildSection(src, now, [] as T[], 'unknown', unavailCode, Boolean(res?.truncated));
        const items = parse(res.stdout);
        return buildSection(src, now, items, items.length ? 'good' : 'partial', items.length ? undefined : emptyCode, Boolean(res.truncated));
      };
      const serviceSection = simpleSec(['systemctl'], serviceRes, parseServices, 'SERVICE_LIST_EMPTY', 'SERVICE_STATUS_UNAVAILABLE');
      const portSection = simpleSec(['ss'], portsRes, parsePorts, 'LISTENING_PORTS_EMPTY', 'LISTENING_PORTS_UNAVAILABLE');
      const interfaceSection = simpleSec(['/proc/net/dev'], ifaceRes, parseInterfaceErrors, 'INTERFACE_STATS_EMPTY', 'INTERFACE_STATS_UNAVAILABLE');

      const parsedProc = processRes && !commandFailed(processRes) ? parseTopProcessesWithDiagnostics(processRes.stdout) : { items: [], malformedLines: 0 };
      if (parsedProc.malformedLines > 0) gaps.push({ section: 'topProcesses', reason: 'TOP_PROCESSES_MALFORMED' });
      const processSection = processRes && !commandFailed(processRes)
        ? buildSection(['ps'], now, parsedProc.items, parsedProc.items.length && !parsedProc.malformedLines ? 'good' : 'partial', parsedProc.malformedLines ? 'TOP_PROCESSES_MALFORMED' : parsedProc.items.length ? undefined : 'TOP_PROCESSES_EMPTY', Boolean(processRes.truncated))
        : buildSection(['ps'], now, [], 'unknown', 'TOP_PROCESSES_UNAVAILABLE', Boolean(processRes?.truncated));

      let logs: DiagnosticLogEntry[] = [], logsQuality: DiagnosticQuality = 'good', logsReason: string | undefined, logsTrunc = Boolean(logRes?.truncated);
      if (logRes && !commandFailed(logRes)) {
        const parsed = parseJournalJson(logRes.stdout);
        logs = parsed.entries.slice(0, MAX_LOG_ROWS).map(e => ({ ...e, message: boundedText(e.message, 4096) ?? '' }));
        logsTrunc ||= parsed.truncated;
        if (parsed.malformedLines > 0) { logsQuality = 'partial'; logsReason = 'JOURNAL_JSON_MALFORMED'; }
        else if (parsed.truncated) { logsQuality = 'partial'; logsReason = 'JOURNAL_OUTPUT_TRUNCATED'; }
        else if (!logs.length) { logsQuality = 'partial'; logsReason = 'SYSTEM_LOGS_EMPTY'; }
      } else {
        const fb = await execOpt(COMMANDS.logFallback, 'systemLogs');
        if (fb && !commandFailed(fb)) { logs = parseFallbackLogs(fb.stdout); logsQuality = 'partial'; logsReason = 'JOURNAL_UNAVAILABLE_FALLBACK_MESSAGES'; }
        else { logsQuality = 'unknown'; logsReason = 'SYSTEM_LOGS_UNAVAILABLE'; }
      }
      const logSection = buildSection(['journald', 'messages'], now, logs, logsQuality, logsReason, logsTrunc);

      const sections = { services: serviceSection, listeningPorts: portSection, topProcesses: processSection, systemLogs: logSection, interfaceErrors: interfaceSection };
      const all = Object.values(sections);
      const quality: DiagnosticQuality = all.every(i => i.quality === 'good') ? 'good' : all.some(i => i.quality === 'good' || i.quality === 'partial') ? 'partial' : 'unknown';
      for (const [name, item] of Object.entries(sections)) if (item.quality === 'unknown' && item.reason) gaps.push({ section: name, reason: item.reason });

      const diagnostics: ServerDiagnostics = {
        schemaVersion: 1, serverId, osType: normalizeServerOs(server.os_type)!, collectedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + SERVER_DIAGNOSTIC_TTL_MS).toISOString(), validForMs: SERVER_DIAGNOSTIC_TTL_MS,
        quality, truncated: all.some(i => i.truncated), sections,
        serviceStatus: serviceSection, listeningPorts: portSection, topProcesses: processSection, recentSystemLogs: logSection, interfaceErrors: interfaceSection,
        gaps: gaps.filter((g, idx) => gaps.findIndex(c => c.section === g.section && c.reason === g.reason) === idx),
      };
      this.cache.set(serverId, diagnostics);
      return diagnostics;
    } catch (error) {
      if (isFatalSshCommandError(error)) fatal = true;
      throw error;
    } finally {
      if (client) { if (fatal) this.deps.sshSessionPool.closeConnection(client); else this.deps.sshSessionPool.releaseConnection(client); }
    }
  }

  getCachedDiagnostics(serverId: number, now = this.deps.now()): ServerDiagnostics | null {
    const val = this.cache.get(serverId);
    return !val ? null : new Date(val.expiresAt).getTime() <= now.getTime() ? this.markStale(val, 'EVIDENCE_STALE') : val;
  }

  private markStale(val: ServerDiagnostics, reason: string): ServerDiagnostics {
    const stale = <T>(s: DiagnosticSection<T>): DiagnosticSection<T> => ({ ...s, quality: 'unknown', reason: 'EVIDENCE_STALE' });
    const sections = { services: stale(val.sections.services), listeningPorts: stale(val.sections.listeningPorts), topProcesses: stale(val.sections.topProcesses), systemLogs: stale(val.sections.systemLogs), interfaceErrors: stale(val.sections.interfaceErrors) };
    return {
      ...val, quality: 'unknown', sections, serviceStatus: stale(val.serviceStatus), listeningPorts: stale(val.listeningPorts),
      topProcesses: stale(val.topProcesses), recentSystemLogs: stale(val.recentSystemLogs), interfaceErrors: stale(val.interfaceErrors),
      gaps: [...val.gaps, { section: 'all', reason }],
    };
  }

  async getMetricData(serverId: number, options: { metricName?: string; range?: '1h' | '6h' | '24h' | '7d' | '30d'; maxRows?: number } = {}, userActor?: ActorContext): Promise<{ latest: ServerMetricPoint[]; history: ServerMetricPoint[]; freshness: string | null; gaps: string[] }> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) throw new Error('SERVER_ID_INVALID');
    if (!['1h', '6h', '24h', '7d', '30d', undefined].includes(options.range)) throw new Error('TIME_RANGE_INVALID');
    if (options.metricName !== undefined && !/^[a-z][a-z0-9_.]{0,127}$/.test(options.metricName)) throw new Error('METRIC_NAME_INVALID');
    const limit = Math.min(Math.max(Number.isSafeInteger(options.maxRows) ? options.maxRows! : 100, 1), 100);
    if (!(await this.deps.serverDatabaseService.getServerById(serverId))) throw new Error('SERVER_NOT_FOUND');

    const actor: ActorContext = userActor ?? { userId: 0, username: 'server-diagnostic', roles: [], permissions: ['servers:view', 'metric:view'], instanceScopes: {}, sessionVersion: 0, requestId: `server-metrics:${serverId}` };
    const hours = options.range ? ({ '1h': 1, '6h': 6, '24h': 24, '7d': 168, '30d': 720 } as Record<string, number>)[options.range] : null;
    const to = new Date().toISOString(), from = hours ? new Date(Date.parse(to) - hours * 3600_000).toISOString() : undefined;
    const res = await resourceMetricRead(actor, { type: 'server', id: serverId }, {
      ...(from ? { from, to, bucket_ms: Math.max(60_000, Math.ceil(hours! * 3600_000 / 1000)) } : {}),
      ...(options.metricName ? { metric_ids: [options.metricName] } : {}),
    });
    const history = res.metrics.filter(r => r.quality.status === 'good' && r.freshness === 'fresh' && r.value && 'value' in r.value).flatMap(r => {
      const v = r.value! as { encoding: string; value: string | number }, n = Number(v.value);
      return Number.isFinite(n) && (v.encoding === 'float64' || Number.isSafeInteger(n)) ? [{ metric_name: r.metric_id, metric_value: n, dimensions: r.dimensions, recorded_at: r.recorded_at!, unit: r.unit, quality: r.quality }] : [];
    }).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at)).slice(0, limit);
    const latestMap = new Map<string, ServerMetricPoint>();
    for (const row of history) { const k = JSON.stringify([row.metric_name, row.dimensions]); if (!latestMap.has(k)) latestMap.set(k, row); }
    const latest = [...latestMap.values()];
    const freshness = latest.length ? latest.reduce((max, r) => (r.recorded_at > max ? r.recorded_at : max), latest[0].recorded_at) : null;
    return { latest, history, freshness, gaps: latest.length ? [] : ['METRICS_UNAVAILABLE'] };
  }

  async getServerAlerts(serverId: number, options: { activeOnly?: boolean; maxRows?: number } = {}, userActor?: ActorContext): Promise<Record<string, unknown>[]> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) throw new Error('SERVER_ID_INVALID');
    if (!(await this.deps.serverDatabaseService.getServerById(serverId))) throw new Error('SERVER_NOT_FOUND');
    const limit = Math.min(Math.max(Number.isSafeInteger(options.maxRows) ? options.maxRows! : 100, 1), 100);
    const actor: ActorContext = userActor ?? { userId: 0, username: 'server-diagnostic', roles: [], permissions: ['servers:view', 'alert:view'], instanceScopes: {}, sessionVersion: 0, requestId: `server-alerts:${serverId}` };
    const result = await readInvestigationAlerts(actor, { resource: { type: 'server', id: serverId }, activeOnly: options.activeOnly !== false, limit });
    return (result.alerts ?? []).slice(0, limit).map((a: any) => ({
      id: a.id, level: a.severity ?? a.level ?? 'warning', title: a.title ?? a.summary ?? '',
      message: redactSensitiveText(String(a.content ?? a.message ?? a.summary ?? '')),
      status: a.status, created_at: a.activeAt ?? a.startAt ?? a.created_at ?? null, instance_id: null,
    }));
  }

  async listServerSummaries(maxRows = 100): Promise<Record<string, unknown>[]> {
    const pool = dbConnection.getPool();
    if (!this.deps.serverDatabaseService.getServerById || !pool) return [];
    const [rows] = await (pool as any).execute(`SELECT id, host, port, label, os_type, status, last_check_at, collection_enabled, hertzbeat_monitor_id, hertzbeat_sync_status, hertzbeat_app FROM servers WHERE lifecycle_state <> 'deleted' ORDER BY host LIMIT ${Math.min(Math.max(maxRows, 1), 100)}`);
    return (rows as any[]).map(s => ({
      id: s.id, host: s.host, port: s.port, label: s.label, os_type: normalizeServerOs(s.os_type) ?? 'unsupported',
      status: s.status, last_check_at: s.last_check_at ? new Date(s.last_check_at).toISOString() : null, collection_enabled: Boolean(s.collection_enabled),
      hertzbeat_monitor_id: s.hertzbeat_monitor_id != null ? Number(s.hertzbeat_monitor_id) : null,
      hertzbeat_sync_status: typeof s.hertzbeat_sync_status === 'string' ? s.hertzbeat_sync_status : 'none',
      hertzbeat_app: typeof s.hertzbeat_app === 'string' ? s.hertzbeat_app : null,
    }));
  }

  async analyzeHealth(serverId: number, userActor?: ActorContext): Promise<Record<string, unknown>> {
    const server = await this.deps.serverDatabaseService.getServerById(serverId);
    if (!server) throw new Error('SERVER_NOT_FOUND');
    const metrics = await this.getMetricData(serverId, { maxRows: 100 }, userActor);
    const byName = new Map(metrics.latest.map(r => [r.metric_name, r.metric_value]));
    const ageMs = metrics.freshness ? this.deps.now().getTime() - new Date(metrics.freshness).getTime() : null;
    const fresh = ageMs !== null && ageMs <= SERVER_DIAGNOSTIC_TTL_MS;
    const analyze = (name: string, warning: number, critical: number) => {
      const current = fresh && byName.has(name) ? byName.get(name)! : null;
      return { status: current === null ? 'unknown' : current >= critical ? 'critical' : current >= warning ? 'warning' : 'healthy', current_value: current, warning, critical };
    };
    const cpu = analyze('cpu_usage', 70, 85), memory = analyze('memory_usage', 70, 85), disk = analyze('disk_usage', 80, 90);
    const statuses = [cpu.status, memory.status, disk.status];
    const overall = !fresh || statuses.every(s => s === 'unknown') ? 'unknown' : statuses.includes('critical') ? 'critical' : statuses.includes('warning') ? 'warning' : 'healthy';
    const recommendations: string[] = [];
    if (!fresh) recommendations.push('指标已过期或缺失，不能判定主机健康');
    if (cpu.status === 'critical') recommendations.push('检查高 CPU 进程并评估扩容');
    if (memory.status === 'critical') recommendations.push('检查内存泄漏、交换和进程占用');
    if (disk.status === 'critical') recommendations.push('清理或扩容高使用率挂载点');
    if (server.status !== 'online') recommendations.push(`服务器状态为 ${server.status}`);
    return { overall_health: overall, cpu_analysis: cpu, memory_analysis: memory, disk_analysis: disk, freshness: metrics.freshness, gaps: metrics.gaps, recommendations };
  }
}

export const serverDiagnosticService = new ServerDiagnosticService();
export { ServerDiagnosticService, COMMANDS as SERVER_DIAGNOSTIC_COMMANDS };
export default serverDiagnosticService;
