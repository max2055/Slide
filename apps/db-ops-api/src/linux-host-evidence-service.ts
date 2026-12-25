import type { Client } from 'ssh2';
import type { HostEvidenceRequest } from './instance-diagnostic-context-service.js';
import { redactLogValue, redactSensitiveText } from './security/log-redaction.js';
import { serverDatabaseService, type DecryptedCredentials, type ServerRow } from './server-database-service.js';
import serverMetricProvider from './server-metric-provider.js';
import sshSessionPool, { type ExecCommandOptions, type ExecCommandResult } from './ssh-session-pool.js';

export type EvidenceQuality = 'good' | 'partial' | 'unknown' | 'unsupported';
export interface EvidenceGap { section: 'metrics' | 'filesystems' | 'systemLogs' | 'physicalFiles'; reason: string; }
interface EvidenceSection { source: string[]; collectedAt: string; quality: EvidenceQuality; reason?: string; }

export interface FilesystemEvidence {
  mount: string; device: string; fsType: string | null;
  sizeBytes: number; usedBytes: number; availableBytes: number; usagePercent: number;
  inodeTotal: number | null; inodeUsed: number | null; inodeAvailable: number | null; inodeUsagePercent: number | null;
  inodeSupported?: boolean;
}
export interface SystemLogEvidence {
  timestamp: string | null; severity: string; unit: string | null; identifier: string | null; pid: string | null; message: string;
}
export interface PhysicalFileEvidence {
  path: string; quality: EvidenceQuality; reason?: string; type?: string;
  sizeBytes?: number; allocatedBytes?: number; modifiedAt?: string; mode?: string; owner?: string; group?: string;
  filesystem?: FilesystemEvidence;
}
export interface LinuxHostEvidence extends Record<string, unknown> {
  schemaVersion: 1; serverId: number; collectedAt: string; expiresAt: string; quality: EvidenceQuality; truncated: boolean;
  metrics: EvidenceSection & { values: Record<string, number | string> };
  filesystems: EvidenceSection & { items: FilesystemEvidence[] };
  systemLogs: EvidenceSection & { entries: SystemLogEvidence[] };
  physicalFiles: EvidenceSection & { items: PhysicalFileEvidence[] };
  gaps: EvidenceGap[];
}
interface ServerDatabaseDependency {
  getServerById(id: number): Promise<ServerRow | null>;
  getDecryptedCredentials(id: number): Promise<DecryptedCredentials | null>;
}
interface SshPoolDependency {
  getConnection(host: string, port: number, username: string, credentialType: string, credentialValue: string, hostKeyFingerprint?: string | null, sshTrustMode?: string | null): Promise<Client>;
  execCommands(client: Client, commands: string[], options?: ExecCommandOptions): Promise<ExecCommandResult[]>;
  releaseConnection(client: Client): void;
  closeConnection(client: Client): void;
}
export interface LinuxHostEvidenceDependencies { serverDatabaseService: ServerDatabaseDependency; sshSessionPool: SshPoolDependency; now?: () => Date; }

const MAX_FILESYSTEMS = 256, MAX_LOG_LINES = 200, MAX_LOG_LINE_BYTES = 4096, MAX_LOG_BYTES = 64 * 1024, MAX_PHYSICAL_PATHS = 128, EVIDENCE_TTL_MS = 5 * 60 * 1000;
const POSIX_CONTROL = /[\x00-\x1f\x7f]/;
const FATAL_SSH_CODES = new Set(['SSH_COMMAND_TIMEOUT', 'SSH_COMMAND_OUTPUT_LIMIT', 'SSH_COMMAND_PROTOCOL_ERROR']);
const GNU_ESCAPES: Record<string, string> = { '20': ' ', '09': '\t', '0a': '\n', '5c': '\\', '040': ' ', '011': '\t', '012': '\n', '134': '\\' };
const PRIORITY_NAMES: Record<string, string> = { '0': 'emergency', '1': 'alert', '2': 'critical', '3': 'error', '4': 'warning', '5': 'notice', '6': 'info', '7': 'debug' };
const UNIT_VALIDATORS: Record<string, RegExp> = {
  mysql: /^(?:mysqld|mariadb|mysql)(?:\.service)?$/,
  postgresql: /^postgresql(?:-[A-Za-z0-9_.@-]+)?(?:\.service)?$/,
  oracle: /^oracle[A-Za-z0-9_.@-]*(?:\.service)?$/,
  dameng: /^(?:DmService|dmserver)[A-Za-z0-9_.@-]*(?:\.service)?$/,
};

export function decodeGnuPath(value: string): string {
  return value.replace(/\\(?:x(20|09|0a|5c)|(040|011|012|134))/gi, (_m, hex?: string, oct?: string) => GNU_ESCAPES[(hex ?? oct)!.toLowerCase()]);
}

function finiteInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseDfRows(stdout: string): Array<{ device: string; mount: string; nums: [number, number, number, number] }> {
  const rows: Array<{ device: string; mount: string; nums: [number, number, number, number] }> = [];
  for (const line of stdout.split(/\r?\n/).slice(1, MAX_FILESYSTEMS + 1)) {
    const m = /^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const nums = m.slice(2, 6).map(finiteInteger);
    if (nums.some(v => v === null)) continue;
    rows.push({ device: decodeGnuPath(m[1]), mount: decodeGnuPath(m[6]), nums: nums as [number, number, number, number] });
  }
  return rows;
}

function parseDfInodeGaps(stdout: string): Set<string> {
  const gaps = new Set<string>();
  for (const line of stdout.split(/\r?\n/).slice(1, MAX_FILESYSTEMS + 1)) {
    const m = /^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+-\s+(.+)$/.exec(line.trim());
    if (m && finiteInteger(m[2]) === 0 && finiteInteger(m[3]) === 0 && finiteInteger(m[4]) === 0) gaps.add(decodeGnuPath(m[5]));
  }
  return gaps;
}

function parseFindmnt(stdout: string): Map<string, { device: string; fsType: string }> {
  const rows = new Map<string, { device: string; fsType: string }>();
  for (const line of stdout.split(/\r?\n/).slice(0, MAX_FILESYSTEMS)) {
    const m = /^(\S+)\s+(\S+)\s+(\S+)$/.exec(line.trim());
    if (m) rows.set(decodeGnuPath(m[2]), { device: decodeGnuPath(m[1]), fsType: m[3] });
  }
  return rows;
}

export function parseFilesystemEvidence(bytesOutput: string, inodeOutput: string, findmntOutput = ''): FilesystemEvidence[] {
  const inodeByMount = new Map(parseDfRows(inodeOutput).map(r => [r.mount, r.nums]));
  const inodeGaps = parseDfInodeGaps(inodeOutput);
  const findmntByMount = parseFindmnt(findmntOutput);
  return parseDfRows(bytesOutput).map(r => {
    const inode = inodeByMount.get(r.mount), mounted = findmntByMount.get(r.mount);
    return {
      mount: r.mount, device: mounted?.device ?? r.device, fsType: mounted?.fsType ?? null,
      sizeBytes: r.nums[0], usedBytes: r.nums[1], availableBytes: r.nums[2], usagePercent: r.nums[3],
      inodeTotal: inode?.[0] ?? null, inodeUsed: inode?.[1] ?? null, inodeAvailable: inode?.[2] ?? null, inodeUsagePercent: inode?.[3] ?? null,
      ...(inodeGaps.has(r.mount) ? { inodeSupported: false } : {}),
    };
  });
}

function journalTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{10,20}$/.test(value)) return null;
  const ms = Number(BigInt(value) / 1000n);
  if (!Number.isFinite(ms)) return null;
  const ts = new Date(ms);
  return Number.isNaN(ts.getTime()) ? null : ts.toISOString();
}

export function parseJournalJson(stdout: string): { entries: SystemLogEvidence[]; malformedLines: number; truncated: boolean } {
  const bounded = Buffer.from(stdout).subarray(0, MAX_LOG_BYTES).toString('utf8');
  const allLines = bounded.split(/\r?\n/);
  const entries: SystemLogEvidence[] = [];
  let malformedLines = 0;
  for (const line of allLines.slice(0, MAX_LOG_LINES)) {
    if (!line) continue;
    if (Buffer.byteLength(line) > MAX_LOG_LINE_BYTES) { malformedLines++; continue; }
    let value: unknown;
    try { value = JSON.parse(line); } catch { malformedLines++; continue; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { malformedLines++; continue; }
    const p = value as Record<string, unknown>;
    if (typeof p.MESSAGE !== 'string') continue;
    const redacted = redactLogValue({
      timestamp: journalTimestamp(p.__REALTIME_TIMESTAMP),
      severity: PRIORITY_NAMES[typeof p.PRIORITY === 'string' ? p.PRIORITY : ''] ?? 'unknown',
      unit: typeof p._SYSTEMD_UNIT === 'string' ? p._SYSTEMD_UNIT : null,
      identifier: typeof p.SYSLOG_IDENTIFIER === 'string' ? p.SYSLOG_IDENTIFIER : null,
      pid: typeof p._PID === 'string' ? p._PID : null,
      message: p.MESSAGE,
    }) as SystemLogEvidence;
    entries.push({
      ...redacted, unit: redacted.unit?.slice(0, 256) ?? null, identifier: redacted.identifier?.slice(0, 256) ?? null,
      pid: redacted.pid?.slice(0, 32) ?? null, message: redacted.message.slice(0, MAX_LOG_LINE_BYTES),
    });
  }
  return { entries, malformedLines, truncated: Buffer.byteLength(stdout) > MAX_LOG_BYTES || allLines.length > MAX_LOG_LINES };
}

const normalizeUnit = (unit: string): string => (unit.endsWith('.service') ? unit : `${unit}.service`);
const unitValidator = (dbType: string): RegExp | undefined => UNIT_VALIDATORS[dbType.toLowerCase().trim()];

export function resolveJournalUnits(databaseType: string, requestedUnits: string[]): string[] {
  if (requestedUnits.length > 16) throw new Error('HOST_LOG_UNIT_LIMIT');
  const validator = unitValidator(databaseType);
  const result: string[] = [];
  for (const unit of requestedUnits) {
    if (typeof unit !== 'string' || POSIX_CONTROL.test(unit) || /[;&|`$(){}<>\\/\s]/.test(unit)) throw new Error('HOST_LOG_UNIT_INVALID');
    if (!validator || !validator.test(unit)) throw new Error('HOST_LOG_UNIT_NOT_ALLOWED');
    const normalized = normalizeUnit(unit);
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

export function discoverJournalUnits(databaseType: string, stdout: string): string[] {
  const validator = unitValidator(databaseType);
  if (!validator) return [];
  const result: string[] = [];
  const bounded = Buffer.from(stdout).subarray(0, 32 * 1024).toString('utf8');
  for (const line of bounded.split(/\r?\n/).slice(0, 256)) {
    const unit = line.trim().split(/\s+/, 1)[0];
    if (!unit || POSIX_CONTROL.test(unit) || !validator.test(unit)) continue;
    const normalized = normalizeUnit(unit);
    if (!result.includes(normalized)) result.push(normalized);
    if (result.length === 16) break;
  }
  return result;
}

export function validatePhysicalPaths(paths: string[]): { paths: string[]; rejected: Array<{ index: number; reason: string }>; truncated: boolean } {
  const accepted: string[] = [], seen = new Set<string>(), rejected: Array<{ index: number; reason: string }> = [];
  let truncated = false;
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i];
    if (typeof p !== 'string' || !p.startsWith('/')) { rejected.push({ index: i, reason: 'PHYSICAL_PATH_NOT_POSIX' }); continue; }
    if (Buffer.byteLength(p) > 4096 || POSIX_CONTROL.test(p) || p.split('/').includes('..')) { rejected.push({ index: i, reason: 'PHYSICAL_PATH_INVALID' }); continue; }
    if (seen.has(p)) continue;
    seen.add(p);
    if (accepted.length === MAX_PHYSICAL_PATHS) { truncated = true; continue; }
    accepted.push(p);
  }
  return { paths: accepted, rejected, truncated };
}

const PHYSICAL_FILE_SCRIPT = [
  'p=$(printf "%s" "$1" | base64 -d) || exit 64', '[ -e "$p" ] || exit 44', '[ -r "$p" ] || exit 45',
  'stat -Lc "STAT|%F|%s|%b|%B|%Y|%a|%U|%G" -- "$p" || exit 46',
  'printf "DF_BYTES\\n"', 'df -P -B1 -- "$p" || exit 47', 'printf "DF_INODES\\n"', 'df -Pi -- "$p" || exit 48',
].join('; ');

export function buildPhysicalFileCommand(path: string): string {
  return `LC_ALL=C LANG=C sh -c '${PHYSICAL_FILE_SCRIPT}' sh '${Buffer.from(path, 'utf8').toString('base64')}'`;
}

export function parsePhysicalFileOutput(path: string, stdout: string): PhysicalFileEvidence | null {
  const bytesMarker = stdout.indexOf('\nDF_BYTES\n'), inodeMarker = stdout.indexOf('\nDF_INODES\n');
  if (bytesMarker < 0 || inodeMarker < bytesMarker) return null;
  const stat = stdout.slice(0, bytesMarker).split('|');
  if (stat.length !== 9 || stat[0] !== 'STAT') return null;
  const [sizeBytes, blocks, blockSize, modifiedSeconds] = stat.slice(2, 6).map(finiteInteger);
  if (sizeBytes === null || blocks === null || blockSize === null || modifiedSeconds === null) return null;
  const modifiedAt = new Date(modifiedSeconds * 1000);
  if (Number.isNaN(modifiedAt.getTime())) return null;
  const filesystems = parseFilesystemEvidence(stdout.slice(bytesMarker + 10, inodeMarker), stdout.slice(inodeMarker + 11));
  return {
    path, quality: filesystems.length > 0 ? 'good' : 'partial',
    ...(filesystems.length === 0 ? { reason: 'PHYSICAL_FILESYSTEM_UNKNOWN' } : {}),
    type: stat[1], sizeBytes, allocatedBytes: blocks * blockSize, modifiedAt: modifiedAt.toISOString(),
    mode: stat[6], owner: stat[7], group: stat[8], filesystem: filesystems[0],
  };
}

function stableErrorCode(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return /^[A-Z][A-Z0-9_]{2,80}$/.test(msg) ? msg : 'SSH_COMMAND_FAILED';
}
export function isFatalSshCommandError(error: unknown): boolean { return FATAL_SSH_CODES.has(stableErrorCode(error)); }
const sectionQuality = (hasData: boolean, hasGap: boolean): EvidenceQuality => (!hasData ? 'unknown' : hasGap ? 'partial' : 'good');
const buildJournalCommand = (units: string[], since: number, until: number, dmesg: boolean): string => [
  'LC_ALL=C LANG=C journalctl', '--no-pager', '--quiet', '--output=json',
  `--since=@${since}`, `--until=@${until}`, '--priority=warning', '--lines=200',
  dmesg ? '--dmesg' : units.map(u => `--unit=${u}`).join(' '),
].filter(Boolean).join(' ');

export class LinuxHostEvidenceService {
  private readonly deps: Required<LinuxHostEvidenceDependencies>;
  constructor(dependencies: LinuxHostEvidenceDependencies = { serverDatabaseService, sshSessionPool }) {
    this.deps = { ...dependencies, now: dependencies.now ?? (() => new Date()) };
  }

  private async runOne(client: Client, cmd: string, options?: ExecCommandOptions): Promise<ExecCommandResult> {
    return (await this.deps.sshSessionPool.execCommands(client, [cmd], options))[0];
  }

  async collectHostEvidence(serverId: number, request: HostEvidenceRequest): Promise<LinuxHostEvidence> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) throw new Error('SERVER_ID_INVALID');
    const journalUnits = resolveJournalUnits(request.databaseType, request.services);
    const validatedPaths = validatePhysicalPaths(request.paths);
    const server = await this.deps.serverDatabaseService.getServerById(serverId);
    if (!server) throw new Error('SERVER_NOT_FOUND');
    const creds = await this.deps.serverDatabaseService.getDecryptedCredentials(serverId);
    const credVal = creds ? (server.credential_type === 'password' ? creds.password : creds.privateKey) : undefined;
    if (!creds || !credVal) throw new Error('SERVER_CREDENTIALS_UNAVAILABLE');

    const client = await this.deps.sshSessionPool.getConnection(server.host, server.port, creds.username, server.credential_type, credVal, server.host_key_fingerprint, server.ssh_trust_mode);
    let connectionFatal = false;
    try {
      const osRes = await this.runOne(client, 'LC_ALL=C LANG=C uname -s');
      if (osRes.exitCode !== 0 || osRes.stdout.trim() !== 'Linux') throw new Error('HOST_OS_UNSUPPORTED');

      const now = this.deps.now(), collectedAt = now.toISOString(), gaps: EvidenceGap[] = [];
      let discoveryGap = false, effectiveJournalUnits = journalUnits;
      if (unitValidator(request.databaseType)) {
        const discovery = await this.runOne(client, 'LC_ALL=C LANG=C systemctl list-unit-files --type=service --no-legend --no-pager', { maxOutputBytes: 32 * 1024 });
        if (discovery.exitCode === 0) effectiveJournalUnits = [...new Set([...journalUnits, ...discoverJournalUnits(request.databaseType, discovery.stdout)])].slice(0, 16);
        else { discoveryGap = true; gaps.push({ section: 'systemLogs', reason: 'SERVICE_DISCOVERY_UNAVAILABLE' }); }
      }
      let truncated = validatedPaths.truncated;
      if (validatedPaths.rejected.length > 0) gaps.push({ section: 'physicalFiles', reason: 'PHYSICAL_PATH_REJECTED' });
      if (validatedPaths.truncated) gaps.push({ section: 'physicalFiles', reason: 'PHYSICAL_PATH_LIMIT' });

      const metricValues: Record<string, number | string> = {};
      const metricDefs = serverMetricProvider.getDefinitions(server.os_type).filter(d => d.name !== 'disk_usage' && d.name !== 'disk_detail');
      const metricNames = new Set(metricDefs.map(d => d.name));
      let metricGap = false;
      for (const batch of serverMetricProvider.getCollectionBatches(server.os_type).filter(b => b.definitions.some(d => metricNames.has(d.name)))) {
        const res = await this.runOne(client, batch.command);
        if (res.exitCode !== 0) { metricGap = true; gaps.push({ section: 'metrics', reason: 'METRIC_COMMAND_FAILED' }); continue; }
        const activeDefs = batch.definitions.filter(d => metricNames.has(d.name));
        const samples = activeDefs[0]?.parseExactRows?.(res.stdout) ?? [];
        for (const def of activeDefs) {
          if (def.parseExactRows) {
            const vals = samples.filter(s => s.name === def.name).map(s => s.value);
            if (vals.length > 0) {
              const total = vals.reduce((sum, v) => sum + BigInt(v), 0n);
              metricValues[def.name] = total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : total.toString();
            } else { metricGap = true; gaps.push({ section: 'metrics', reason: 'METRIC_PARSE_FAILED' }); }
          } else {
            const val = def.parse(res.stdout.trim());
            if (val === null) { metricGap = true; gaps.push({ section: 'metrics', reason: 'METRIC_PARSE_FAILED' }); }
            else metricValues[def.name] = val;
          }
        }
      }
      if (!Object.keys(metricValues).length || metricDefs.some(d => metricValues[d.name] === undefined)) {
        metricGap = true; gaps.push({ section: 'metrics', reason: 'METRICS_UNAVAILABLE' });
      }

      const dfBytes = await this.runOne(client, 'LC_ALL=C LANG=C df -P -B1');
      const dfInodes = await this.runOne(client, 'LC_ALL=C LANG=C df -Pi');
      const findmnt = await this.runOne(client, 'LC_ALL=C LANG=C findmnt -rn -o SOURCE,TARGET,FSTYPE');
      let filesystemGap = dfBytes.exitCode !== 0;
      const findmntOutput = findmnt.exitCode === 0 ? findmnt.stdout : (filesystemGap = true, gaps.push({ section: 'filesystems', reason: 'FINDMNT_UNAVAILABLE' }), '');
      const filesystems = dfBytes.exitCode !== 0 ? [] : parseFilesystemEvidence(dfBytes.stdout, dfInodes.exitCode === 0 ? dfInodes.stdout : '', findmntOutput).slice(0, MAX_FILESYSTEMS);
      if (dfInodes.exitCode !== 0 || filesystems.some(fs => fs.inodeUsagePercent === null)) { filesystemGap = true; gaps.push({ section: 'filesystems', reason: 'FILESYSTEM_INODE_UNAVAILABLE' }); }
      if (filesystems.length === MAX_FILESYSTEMS) { truncated = true; gaps.push({ section: 'filesystems', reason: 'FILESYSTEM_LIMIT' }); }
      if (!filesystems.length) { filesystemGap = true; gaps.push({ section: 'filesystems', reason: 'FILESYSTEM_EVIDENCE_UNAVAILABLE' }); }

      const untilEpoch = Math.floor(now.getTime() / 1000), sinceEpoch = untilEpoch - 3600;
      const logEntries: SystemLogEvidence[] = [];
      let logEvidenceBytes = 0, logGap = discoveryGap, unavailableJournals = 0;
      const journalCmds = [...(effectiveJournalUnits.length > 0 ? [buildJournalCommand(effectiveJournalUnits, sinceEpoch, untilEpoch, false)] : []), buildJournalCommand([], sinceEpoch, untilEpoch, true)];
      const pushLog = (entry: SystemLogEvidence): boolean => {
        const bytes = Buffer.byteLength(JSON.stringify(entry));
        if (logEntries.length === MAX_LOG_LINES || logEvidenceBytes + bytes > MAX_LOG_BYTES) { truncated = true; return false; }
        logEntries.push(entry); logEvidenceBytes += bytes; return true;
      };
      for (const cmd of journalCmds) {
        const res = await this.runOne(client, cmd, { maxOutputBytes: MAX_LOG_BYTES });
        if (res.exitCode !== 0) { logGap = true; unavailableJournals++; continue; }
        const parsed = parseJournalJson(res.stdout);
        for (const entry of parsed.entries) if (!pushLog(entry)) break;
        if (parsed.malformedLines > 0) { logGap = true; gaps.push({ section: 'systemLogs', reason: 'JOURNAL_JSON_MALFORMED' }); }
        if (parsed.truncated) truncated = true;
      }
      if (unavailableJournals === journalCmds.length) {
        const fallback = await this.runOne(client, 'LC_ALL=C LANG=C tail -n 200 -- /var/log/messages', { maxOutputBytes: MAX_LOG_BYTES });
        if (fallback.exitCode === 0) {
          for (const line of fallback.stdout.split(/\r?\n/).slice(-MAX_LOG_LINES)) {
            if (!line) continue;
            if (!pushLog({ timestamp: null, severity: 'unknown', unit: null, identifier: null, pid: null, message: redactSensitiveText(Buffer.from(line).subarray(0, MAX_LOG_LINE_BYTES).toString('utf8')) })) break;
          }
          gaps.push({ section: 'systemLogs', reason: 'JOURNAL_FALLBACK_MESSAGES' });
        } else gaps.push({ section: 'systemLogs', reason: 'SYSTEM_LOGS_UNAVAILABLE' });
      }
      if (logGap && logEntries.length > 0 && !gaps.some(g => g.section === 'systemLogs')) gaps.push({ section: 'systemLogs', reason: 'SYSTEM_LOG_SOURCE_PARTIAL' });

      const physicalFiles: PhysicalFileEvidence[] = [];
      let physicalGap = validatedPaths.rejected.length > 0 || validatedPaths.truncated;
      for (const p of validatedPaths.paths) {
        try {
          const res = await this.runOne(client, buildPhysicalFileCommand(p), { maxOutputBytes: 32 * 1024 });
          if (res.exitCode !== 0) {
            physicalGap = true;
            physicalFiles.push({ path: p, quality: 'unknown', reason: res.exitCode === 44 ? 'PHYSICAL_FILE_MISSING' : res.exitCode === 45 ? 'PHYSICAL_FILE_PERMISSION_DENIED' : 'PHYSICAL_FILE_UNAVAILABLE' });
            continue;
          }
          const parsed = parsePhysicalFileOutput(p, res.stdout);
          if (!parsed) { physicalGap = true; physicalFiles.push({ path: p, quality: 'unknown', reason: 'PHYSICAL_FILE_PARSE_FAILED' }); }
          else { physicalFiles.push(parsed); if (parsed.quality !== 'good') physicalGap = true; }
        } catch (error) {
          const code = stableErrorCode(error);
          physicalGap = true;
          physicalFiles.push({ path: p, quality: 'unknown', reason: code === 'SSH_COMMAND_TIMEOUT' ? 'PHYSICAL_FILE_TIMEOUT' : 'PHYSICAL_FILE_COLLECTION_FAILED' });
          if (isFatalSshCommandError(error)) { connectionFatal = true; gaps.push({ section: 'physicalFiles', reason: code }); break; }
        }
      }

      const hasMetrics = Object.keys(metricValues).length > 0;
      const quality: EvidenceQuality = !gaps.length && !metricGap && !filesystemGap && !logGap && !physicalGap ? 'good'
        : hasMetrics || filesystems.length > 0 || logEntries.length > 0 || physicalFiles.length > 0 ? 'partial' : 'unknown';

      return {
        schemaVersion: 1, serverId, collectedAt, expiresAt: new Date(now.getTime() + EVIDENCE_TTL_MS).toISOString(), quality, truncated,
        metrics: { source: ['procfs', 'top', 'free', 'ps'], collectedAt, quality: sectionQuality(hasMetrics, metricGap), ...(!hasMetrics ? { reason: 'METRICS_UNAVAILABLE' } : {}), values: metricValues },
        filesystems: { source: ['df', 'findmnt'], collectedAt, quality: sectionQuality(filesystems.length > 0, filesystemGap), ...(!filesystems.length ? { reason: 'FILESYSTEM_EVIDENCE_UNAVAILABLE' } : {}), items: filesystems },
        systemLogs: { source: ['journald', 'messages'], collectedAt, quality: logGap ? sectionQuality(logEntries.length > 0, true) : 'good', ...(logGap && !logEntries.length ? { reason: 'SYSTEM_LOGS_UNAVAILABLE' } : {}), entries: logEntries.slice(0, MAX_LOG_LINES) },
        physicalFiles: {
          source: ['stat', 'df'], collectedAt,
          quality: !validatedPaths.paths.length && !physicalGap ? 'good' : sectionQuality(physicalFiles.some(f => f.quality !== 'unknown'), physicalGap),
          ...(physicalGap && !physicalFiles.length ? { reason: 'PHYSICAL_FILES_UNAVAILABLE' } : {}), items: physicalFiles,
        },
        gaps,
      };
    } catch (error) {
      if (isFatalSshCommandError(error)) connectionFatal = true;
      throw error;
    } finally {
      if (connectionFatal) this.deps.sshSessionPool.closeConnection(client);
      else this.deps.sshSessionPool.releaseConnection(client);
    }
  }
}

export const linuxHostEvidenceService = new LinuxHostEvidenceService();
export default linuxHostEvidenceService;
