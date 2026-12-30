import type { Client } from 'ssh2';
import { actorContextService } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { isFatalSshCommandError, parseFilesystemEvidence, parseJournalJson } from '../linux-host-evidence-service.js';
import { withTimeout } from '../promise-timeout.js';
import { authorizeServerTarget } from '../security/server-target-policy.js';
import { serverDatabaseService, type DecryptedCredentials, type ServerRow } from '../server-database-service.js';
import { parseProcNetDevExact } from '../server-metric-provider.js';
import { isSupportedServerOs } from '../server-os-profile.js';
import sshSessionPool, { type ExecCommandOptions, type ExecCommandResult } from '../ssh-session-pool.js';
import { rejectPlaintextCredentialArgs } from '../tools/credential-guard.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import { raceWithAbort } from './activity-tool-runtime.js';

const denied = { success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此 Linux 服务器' };
export const LINUX_DIAGNOSTIC_SECTIONS = ['overview', 'services', 'listening_ports', 'top_processes', 'filesystems', 'interface_errors', 'recent_warnings', 'disk_hotspots'] as const;
export type LinuxDiagnosticSection = typeof LINUX_DIAGNOSTIC_SECTIONS[number];
export const DEFAULT_LINUX_DIAGNOSTIC_SECTIONS: readonly LinuxDiagnosticSection[] = ['overview', 'top_processes', 'filesystems', 'interface_errors'];
export const DISK_HOTSPOT_THRESHOLD_PERCENT = 70;

const SECTION_SET = new Set<string>(LINUX_DIAGNOSTIC_SECTIONS);
const ALLOWED_ARGS = new Set(['serverId', 'sections']);
const LIMITS = {
  connectMs: 3_500, cmdMs: 2_000, hotspotCmdMs: 2_800, totalMs: 8_000, hotspotTotalMs: 8_500,
  outBytes: 32 * 1024, services: 30, ports: 40, procs: 15, fs: 25, ifaces: 25, warnings: 20,
  hotspotMounts: 2, hotspotDirs: 10, hotspotDeleted: 10, lsofMaxLines: 1000, lsofMaxBytes: 24 * 1024,
};
export const SAFE_MOUNT_PATH_RE = /^\/(?:[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*)?$/;
const EXCLUDED_HOTSPOT_DEVICES = new Set([
  'tmpfs', 'devtmpfs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'overlay', 'overlayfs', 'squashfs',
  'devpts', 'mqueue', 'hugetlbfs', 'debugfs', 'tracefs', 'securityfs', 'pstore', 'bpf', 'configfs',
  'fusectl', 'ramfs', 'autofs', 'nsfs', 'efivarfs', 'none', 'udev', 'shm', 'fuse.lxcfs', 'rootfs',
]);
const EXCLUDED_HOTSPOT_MOUNT_PREFIXES = ['/proc', '/sys', '/dev', '/run', '/snap', '/var/lib/docker/overlay2', '/var/lib/containerd'];

export const LINUX_DIAGNOSTIC_COMMANDS = Object.freeze({
  uname: 'LC_ALL=C LANG=C uname -s',
  uptime: 'LC_ALL=C LANG=C uptime',
  free: 'LC_ALL=C LANG=C free -m',
  loadavg: 'LC_ALL=C LANG=C cat /proc/loadavg',
  servicesFailed: 'LC_ALL=C LANG=C sh -c \'out=$(systemctl list-units --type=service --state=failed,activating,deactivating,reloading --no-legend --no-pager) || exit $?; [ -n "$out" ] && printf "%s\\n" "$out" | head -n 41 || true\'',
  servicesRunning: 'LC_ALL=C LANG=C sh -c \'out=$(systemctl list-units --type=service --state=running --no-legend --no-pager) || exit $?; [ -n "$out" ] && printf "%s\\n" "$out" | head -n 41 || true\'',
  listeningPorts: 'LC_ALL=C LANG=C ss -lntuH',
  topProcesses: 'LC_ALL=C LANG=C sh -c \'out=$(ps -eo pid=,comm=,pcpu=,pmem=,etime= --sort=-pcpu) || exit $?; [ -n "$out" ] && printf "%s\\n" "$out" | head -n 16 || true\'',
  dfBytes: 'LC_ALL=C LANG=C df -B1 -P',
  dfInodes: 'LC_ALL=C LANG=C df -i -P',
  netDev: 'LC_ALL=C LANG=C cat /proc/net/dev',
  recentWarnings: 'LC_ALL=C LANG=C journalctl --no-pager --quiet --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER --since="-10 minutes" --priority=warning --lines=25',
  deletedOpenFiles: 'LC_ALL=C LANG=C sh -c \'command -v lsof >/dev/null 2>&1 || exit 127; uid=$(id -u 2>/dev/null || printf 1); if command -v timeout >/dev/null 2>&1; then out=$(timeout 2 lsof +L1 -nP -F pcs 2>/dev/null); rc=$?; else out=$(lsof +L1 -nP -F pcs 2>/dev/null); rc=$?; fi; [ "$rc" -eq 124 ] && exit 124; [ "$rc" -gt 1 ] && exit "$rc"; printf "__LSOF_UID__=%s\\n" "$uid"; if [ -n "$out" ]; then printf "%s\\n" "$out" | head -n 1000 | head -c 24576; fi\'',
});

export interface LinuxOverviewSnapshot {
  load_1m: number | null; load_5m: number | null; load_15m: number | null; running_tasks: number | null; total_tasks: number | null;
  memory_total_mb: number | null; memory_used_mb: number | null; memory_available_mb: number | null;
  swap_total_mb: number | null; swap_used_mb: number | null; uptime_summary: string | null;
}
export interface LinuxServiceRow { name: string; load_state: string; active_state: string; sub_state: string; description: string | null; }
export interface LinuxListeningPortRow { protocol: 'tcp' | 'udp'; address: string; port: number; }
export interface LinuxProcessRow { pid: number; comm: string; cpu_percent: number; mem_percent: number; elapsed: string; }
export interface LinuxFilesystemRow {
  mount: string; device: string; size_bytes: number; used_bytes: number; available_bytes: number;
  usage_percent: number; inode_usage_percent: number | null; inode_supported?: boolean;
}
export interface LinuxInterfaceErrorRow {
  interface: string; rx_bytes: number | string; tx_bytes: number | string;
  rx_errors: number | string; tx_errors: number | string; rx_drops: number | string; tx_drops: number | string;
}
export interface LinuxWarningLogRow { timestamp: string | null; severity: string; unit: string | null; identifier: string | null; message: string; }
export interface LinuxDiskHotspotDirRow { path: string; size_bytes: number; }
export interface LinuxDiskHotspotMountReport {
  mount: string; usage_percent: number; available_bytes: number;
  top_directories: LinuxDiskHotspotDirRow[] | null; partial: boolean; truncated: boolean;
  reason?: string;
}
export interface LinuxDeletedOpenFileRow { pid: number; comm: string; deleted_bytes: number; deleted_count: number; }
export type DeletedOpenFilesScope = 'host' | 'self_only' | 'unknown';
export interface LinuxDiskHotspotsSnapshot {
  threshold_percent: number;
  max_mounts: number;
  omitted_high_usage_mounts: number;
  mounts: LinuxDiskHotspotMountReport[];
  deleted_open_files: LinuxDeletedOpenFileRow[] | null;
  deleted_open_files_scope?: DeletedOpenFilesScope;
}
export interface LinuxDiagnosticsSshPoolLike {
  getConnection(host: string, port: number, username: string, credentialType: string, credentialValue: string, hostKeyFingerprint?: string | null, sshTrustMode?: string | null): Promise<Client>;
  execCommands(client: Client, commands: string[], options?: ExecCommandOptions): Promise<ExecCommandResult[]>;
  releaseConnection(client: Client): void; closeConnection(client: Client): void;
}
export interface LinuxDiagnosticsServerStoreLike {
  getServerById(id: number): Promise<ServerRow | null>; getDecryptedCredentials(id: number): Promise<DecryptedCredentials | null>;
}
export interface LinuxDiagnosticsToolDependencies {
  sshPool?: LinuxDiagnosticsSshPoolLike; serverStore?: LinuxDiagnosticsServerStoreLike; authorizeTarget?: typeof authorizeServerTarget;
  connectTimeoutMs?: number; perCommandTimeoutMs?: number; totalDeadlineMs?: number; now?: () => number;
}

const toFinite = (raw: string | undefined): number | null => { if (!raw) return null; const n = Number(raw); return Number.isFinite(n) ? n : null; };
const toNonNegInt = (raw: string | undefined): number | null => raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;

function stableSshErrorReason(err: unknown): string {
  const code = err && typeof err === 'object' ? ((err as any).code ?? (err as any).reasonCode) : undefined;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,64}$/.test(code.trim())) return code.trim();
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /^[A-Z][A-Z0-9_]{2,64}$/.test(msg.trim()) ? msg.trim() : /timed out|timeout/i.test(msg) ? 'SSH_COMMAND_TIMEOUT' : /abort/i.test(msg) ? 'INVESTIGATION_ABORTED' : 'SSH_COMMAND_FAILED';
}

export function parseLinuxOverview(uptimeStdout: string, freeStdout: string, loadavgStdout: string): LinuxOverviewSnapshot {
  const lp = loadavgStdout.trim().split(/\s+/), tm = lp.length >= 4 ? /^(\d+)\/(\d+)$/.exec(lp[3] ?? '') : null;
  let memTotal: number | null = null, memUsed: number | null = null, memAvail: number | null = null, swapTotal: number | null = null, swapUsed: number | null = null;
  let availCol: number | null = null, sawHeader = false;
  for (const line of freeStdout.split(/\r?\n/).slice(0, 12)) {
    const p = line.trim().split(/\s+/);
    if (!sawHeader && p.includes('total') && p.includes('used')) {
      sawHeader = true;
      const idx = p.findIndex(c => c.toLowerCase() === 'available');
      availCol = idx >= 0 ? idx + 1 : null;
    } else if (p[0] === 'Mem:' && p.length >= 4) {
      memTotal = toNonNegInt(p[1]); memUsed = toNonNegInt(p[2]);
      memAvail = sawHeader ? (availCol !== null && p.length > availCol ? toNonNegInt(p[availCol]) : null) : (p.length >= 7 ? toNonNegInt(p[6]) : null);
    } else if (p[0] === 'Swap:' && p.length >= 3) { swapTotal = toNonNegInt(p[1]); swapUsed = toNonNegInt(p[2]); }
  }
  return {
    load_1m: lp.length >= 4 ? toFinite(lp[0]) : null, load_5m: lp.length >= 4 ? toFinite(lp[1]) : null, load_15m: lp.length >= 4 ? toFinite(lp[2]) : null,
    running_tasks: tm ? toNonNegInt(tm[1]) : null, total_tasks: tm ? toNonNegInt(tm[2]) : null,
    memory_total_mb: memTotal, memory_used_mb: memUsed, memory_available_mb: memAvail, swap_total_mb: swapTotal, swap_used_mb: swapUsed,
    uptime_summary: sanitizeDiagnosticText(uptimeStdout.split(/\r?\n/)[0] ?? '', 120),
  };
}

export function parseLinuxServices(abnormalStdout: string, runningStdout: string): { items: LinuxServiceRow[]; truncated: boolean } {
  const seen = new Set<string>(), abnormal: LinuxServiceRow[] = [], running: LinuxServiceRow[] = [];
  const parseBlock = (stdout: string, out: LinuxServiceRow[]) => {
    for (const raw of stdout.split(/\r?\n/).slice(0, 128)) {
      const t = raw.slice(0, 512).trim(); if (!t) continue;
      let f = t.split(/\s+/); if (f[0] === '●' || f[0] === '*') f = f.slice(1);
      if (f.length < 4) continue;
      const name = sanitizeDiagnosticText(f[0], 96);
      if (!name || !/^[A-Za-z0-9_.@:-]+(?:\.service)?$/.test(name) || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name, load_state: sanitizeDiagnosticText(f[1], 32) ?? 'unknown', active_state: sanitizeDiagnosticText(f[2], 32) ?? 'unknown',
        sub_state: sanitizeDiagnosticText(f[3], 32) ?? 'unknown', description: sanitizeDiagnosticText(f.slice(4).join(' '), 100),
      });
    }
  };
  parseBlock(abnormalStdout, abnormal); parseBlock(runningStdout, running);
  const combined = [...abnormal.sort((a, b) => a.name.localeCompare(b.name)), ...running.sort((a, b) => a.name.localeCompare(b.name))];
  return { items: combined.slice(0, LIMITS.services), truncated: combined.length > LIMITS.services };
}

export function parseLinuxListeningPorts(stdout: string): { items: LinuxListeningPortRow[]; truncated: boolean } {
  const seen = new Set<string>(), rows: LinuxListeningPortRow[] = [];
  const rawLines = stdout.split(/\r?\n/).filter(l => l.trim().length > 0);
  for (const raw of rawLines.slice(0, 256)) {
    const f = raw.slice(0, 512).trim().split(/\s+/), proto = f[0]?.toLowerCase();
    if (f.length < 5 || (proto !== 'tcp' && proto !== 'udp')) continue;
    const m = /^(.*):(\d+)$/.exec(f[4] ?? ''), port = m ? toNonNegInt(m[2]) : null;
    if (port === null || port < 1 || port > 65_535) continue;
    const address = sanitizeDiagnosticText(m![1]!.replace(/^\[(.*)\]$/, '$1'), 96), key = `${proto}|${address}|${port}`;
    if (!address || seen.has(key)) continue;
    seen.add(key); rows.push({ protocol: proto, address, port });
  }
  rows.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol) || a.address.localeCompare(b.address));
  return { items: rows.slice(0, LIMITS.ports), truncated: rawLines.length > 256 || rows.length > LIMITS.ports };
}

export function parseLinuxTopProcesses(stdout: string): { items: LinuxProcessRow[]; truncated: boolean } {
  const rows: LinuxProcessRow[] = [];
  for (const raw of stdout.split(/\r?\n/).slice(0, 64)) {
    const m = /^(\d+)\s+(.+?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+((?:\d+-)?(?:\d{1,2}:)?\d{1,2}:\d{2})$/.exec(raw.slice(0, 512).trim());
    if (!m) continue;
    const pid = toNonNegInt(m[1]), comm = sanitizeDiagnosticText(m[2], 64), cpu = toFinite(m[3]), mem = toFinite(m[4]);
    if (pid === null || !comm || cpu === null || mem === null || cpu < 0 || mem < 0 || mem > 100) continue;
    rows.push({ pid, comm, cpu_percent: cpu, mem_percent: mem, elapsed: m[5]! });
  }
  return { items: rows.slice(0, LIMITS.procs), truncated: rows.length > LIMITS.procs };
}

export function parseLinuxFilesystems(dfBytesStdout: string, dfInodesStdout: string): { items: LinuxFilesystemRow[]; truncated: boolean } {
  const rows: LinuxFilesystemRow[] = [];
  for (const fs of parseFilesystemEvidence(dfBytesStdout, dfInodesStdout)) {
    const mount = sanitizeDiagnosticText(fs.mount, 96), device = sanitizeDiagnosticText(fs.device, 96);
    if (!mount || !device) continue;
    rows.push({
      mount, device, size_bytes: fs.sizeBytes, used_bytes: fs.usedBytes, available_bytes: fs.availableBytes,
      usage_percent: fs.usagePercent, inode_usage_percent: fs.inodeUsagePercent,
      ...(fs.inodeSupported === false ? { inode_supported: false } : {}),
    });
  }
  rows.sort((a, b) => b.usage_percent - a.usage_percent || a.mount.localeCompare(b.mount));
  return { items: rows.slice(0, LIMITS.fs), truncated: rows.length > LIMITS.fs };
}

const toBigIntCounter = (v: number | string): bigint => { try { return typeof v === 'number' ? BigInt(Math.trunc(v)) : BigInt(v); } catch { return 0n; } };
const exactCounter = (v: number | string): number | string => typeof v === 'number' ? v : Number.isSafeInteger(Number(v)) ? Number(v) : v;
const IFACE_FIELD: Record<string, keyof Omit<LinuxInterfaceErrorRow, 'interface'>> = {
  network_rx_bytes: 'rx_bytes', network_tx_bytes: 'tx_bytes', network_rx_errors: 'rx_errors',
  network_tx_errors: 'tx_errors', network_rx_drops: 'rx_drops', network_tx_drops: 'tx_drops',
};

export function parseLinuxInterfaceErrors(stdout: string): { items: LinuxInterfaceErrorRow[]; truncated: boolean } {
  const grouped = new Map<string, LinuxInterfaceErrorRow>();
  for (const s of parseProcNetDevExact(stdout)) {
    const iface = sanitizeDiagnosticText(s.dimensions?.interface, 48), field = IFACE_FIELD[s.name];
    if (!iface || !field) continue;
    const row = grouped.get(iface) ?? { interface: iface, rx_bytes: 0, tx_bytes: 0, rx_errors: 0, tx_errors: 0, rx_drops: 0, tx_drops: 0 };
    row[field] = exactCounter(s.value);
    grouped.set(iface, row);
  }
  const sumErr = (r: LinuxInterfaceErrorRow) => toBigIntCounter(r.rx_errors) + toBigIntCounter(r.tx_errors) + toBigIntCounter(r.rx_drops) + toBigIntCounter(r.tx_drops);
  const rows = [...grouped.values()].sort((a, b) => { const d = sumErr(b) - sumErr(a); return d !== 0n ? (d > 0n ? 1 : -1) : a.interface.localeCompare(b.interface); });
  return { items: rows.slice(0, LIMITS.ifaces), truncated: rows.length > LIMITS.ifaces };
}

export function parseLinuxRecentWarnings(stdout: string): { items: LinuxWarningLogRow[]; malformedLines: number; truncated: boolean } {
  const parsed = parseJournalJson(stdout), recent = parsed.entries.length > LIMITS.warnings ? parsed.entries.slice(-LIMITS.warnings) : parsed.entries;
  const items = recent.flatMap(e => {
    const message = sanitizeDiagnosticText(e.message, 180);
    return message ? [{ timestamp: e.timestamp, severity: e.severity, unit: sanitizeDiagnosticText(e.unit, 64), identifier: sanitizeDiagnosticText(e.identifier, 64), message }] : [];
  });
  return { items, malformedLines: parsed.malformedLines, truncated: parsed.truncated || parsed.entries.length > LIMITS.warnings };
}

export function isSafeHotspotMountPath(mount: string): boolean {
  if (!mount || mount.length > 96 || !SAFE_MOUNT_PATH_RE.test(mount)) return false;
  if (mount === '/') return true;
  if (mount.split('/').some(seg => seg === '.' || seg === '..')) return false;
  return sanitizeDiagnosticText(mount, 96) === mount;
}

function isExcludedHotspotFilesystem(fs: Pick<LinuxFilesystemRow, 'mount' | 'device'>): boolean {
  const dev = fs.device.trim().toLowerCase();
  if (!dev || EXCLUDED_HOTSPOT_DEVICES.has(dev) || dev.startsWith('tmpfs') || dev.startsWith('devtmpfs') || dev.startsWith('overlay') || dev.startsWith('fuse.')) {
    return true;
  }
  return EXCLUDED_HOTSPOT_MOUNT_PREFIXES.some(prefix => fs.mount === prefix || fs.mount.startsWith(`${prefix}/`));
}

export interface HotspotFilesystemCandidate {
  mount: string;
  device: string;
  used_bytes: number;
  available_bytes: number;
  usage_percent: number;
}

export function selectDiskHotspotMounts<T extends HotspotFilesystemCandidate>(
  filesystems: readonly T[],
  thresholdPercent = DISK_HOTSPOT_THRESHOLD_PERCENT,
  maxMounts = LIMITS.hotspotMounts,
): { selected: T[]; skippedUnsafe: number; omittedCount: number } {
  const byMount = new Map<string, T>();
  let skippedUnsafe = 0;
  for (const fs of filesystems) {
    if (!Number.isFinite(fs.usage_percent) || fs.usage_percent < thresholdPercent) continue;
    if (isExcludedHotspotFilesystem(fs)) continue;
    if (!isSafeHotspotMountPath(fs.mount)) { skippedUnsafe++; continue; }
    const existing = byMount.get(fs.mount);
    if (!existing || fs.usage_percent > existing.usage_percent || (fs.usage_percent === existing.usage_percent && fs.used_bytes > existing.used_bytes)) {
      byMount.set(fs.mount, fs);
    }
  }
  const eligible = [...byMount.values()];
  eligible.sort((a, b) => b.usage_percent - a.usage_percent || b.used_bytes - a.used_bytes || a.mount.localeCompare(b.mount));
  return {
    selected: eligible.slice(0, maxMounts),
    skippedUnsafe,
    omittedCount: Math.max(0, eligible.length - maxMounts),
  };
}

export function buildDiskHotspotDuCommand(validatedMount: string): string {
  if (!isSafeHotspotMountPath(validatedMount)) {
    throw Object.assign(new Error('UNSAFE_MOUNT_PATH'), { code: 'UNSAFE_MOUNT_PATH' });
  }
  return `LC_ALL=C LANG=C sh -c 'if command -v timeout >/dev/null 2>&1; then out=$(timeout 2 du -x -B1 --max-depth=2 -- "$1" 2>/dev/null); rc=$?; else out=$(du -x -B1 --max-depth=2 -- "$1" 2>/dev/null); rc=$?; fi; [ "$rc" -eq 124 ] && exit 124; if [ -n "$out" ]; then printf "__DU_RC__=%d\\n" "$rc"; printf "%s\\n" "$out" | sort -rn | head -n 12 | cut -c1-512; else exit "${'${rc:-1}'}"; fi' _ '${validatedMount}'`;
}

export function parseLinuxDiskHotspotDu(mount: string, stdout: string): { items: LinuxDiskHotspotDirRow[]; partial: boolean; truncated: boolean } {
  const normMount = mount === '/' ? '/' : mount.replace(/\/+$/, '');
  const prefix = normMount === '/' ? '/' : `${normMount}/`;
  let partial = false;
  const seen = new Set<string>();
  const rows: LinuxDiskHotspotDirRow[] = [];
  for (const raw of stdout.split(/\r?\n/).slice(0, 64)) {
    const line = raw.slice(0, 512).trim();
    if (!line) continue;
    const rcMatch = /^__DU_RC__=(\d+)$/.exec(line);
    if (rcMatch) { if (rcMatch[1] !== '0') partial = true; continue; }
    const m = /^(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const bytes = toNonNegInt(m[1]);
    const cleanPath = sanitizeDiagnosticText(m[2].trim(), 128);
    if (bytes === null || !cleanPath) continue;
    const normPath = cleanPath === '/' ? '/' : cleanPath.replace(/\/+$/, '');
    if (normPath === normMount || !normPath.startsWith(prefix) || normPath.split('/').some(seg => seg === '.' || seg === '..') || seen.has(normPath)) continue;
    seen.add(normPath);
    rows.push({ path: normPath, size_bytes: bytes });
  }
  rows.sort((a, b) => b.size_bytes - a.size_bytes || a.path.localeCompare(b.path));
  return { items: rows.slice(0, LIMITS.hotspotDirs), partial, truncated: rows.length > LIMITS.hotspotDirs };
}

export function parseLinuxDeletedOpenFiles(stdout: string): { items: LinuxDeletedOpenFileRow[]; scope: DeletedOpenFilesScope; truncated: boolean } {
  const byPid = new Map<number, LinuxDeletedOpenFileRow>();
  let curPid: number | null = null;
  let curComm = 'unknown';
  let scope: DeletedOpenFilesScope = 'unknown';
  const nonEmptyLines = stdout.split(/\r?\n/).filter(l => l.length > 0);
  let dataLineCount = 0;
  for (const raw of nonEmptyLines.slice(0, LIMITS.lsofMaxLines + 1)) {
    const uidMatch = /^__LSOF_UID__=(\d+)$/.exec(raw);
    if (uidMatch) {
      if (scope === 'unknown') scope = uidMatch[1] === '0' ? 'host' : 'self_only';
      continue;
    }
    dataLineCount++;
    const tag = raw[0], val = raw.slice(1, 256).trim();
    if (tag === 'p') {
      curPid = toNonNegInt(val);
      curComm = 'unknown';
    } else if (tag === 'c' && curPid !== null) {
      curComm = sanitizeDiagnosticText(val, 64) ?? 'unknown';
      const existing = byPid.get(curPid);
      if (existing && existing.comm === 'unknown') existing.comm = curComm;
    } else if (tag === 's' && curPid !== null) {
      const size = toNonNegInt(val);
      if (size === null) continue;
      const existing = byPid.get(curPid) ?? { pid: curPid, comm: curComm, deleted_bytes: 0, deleted_count: 0 };
      existing.deleted_bytes += size;
      existing.deleted_count += 1;
      byPid.set(curPid, existing);
    }
  }
  const rows = [...byPid.values()].sort((a, b) => b.deleted_bytes - a.deleted_bytes || b.deleted_count - a.deleted_count || a.pid - b.pid);
  const hitLimit = dataLineCount >= LIMITS.lsofMaxLines || Buffer.byteLength(stdout, 'utf8') >= LIMITS.lsofMaxBytes;
  return { items: rows.slice(0, LIMITS.hotspotDeleted), scope, truncated: hitLimit || rows.length > LIMITS.hotspotDeleted };
}

function parseRequestedSections(raw: unknown): LinuxDiagnosticSection[] | null {
  if (raw === undefined) return [...DEFAULT_LINUX_DIAGNOSTIC_SECTIONS];
  if (!Array.isArray(raw) || !raw.length || raw.length > LINUX_DIAGNOSTIC_SECTIONS.length) return null;
  const seen = new Set<string>(), out: LinuxDiagnosticSection[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !SECTION_SET.has(item) || seen.has(item)) return null;
    seen.add(item); out.push(item as LinuxDiagnosticSection);
  }
  return out;
}

const serverIdentityUnchanged = (a: ServerRow, b: ServerRow | null) => Boolean(
  b && b.host === a.host && b.port === a.port && b.os_type === a.os_type && b.credential_type === a.credential_type
  && (b.host_key_fingerprint ?? null) === (a.host_key_fingerprint ?? null) && (b.ssh_trust_mode ?? null) === (a.ssh_trust_mode ?? null),
);

export function createReadLinuxDiagnosticsTool(deps: LinuxDiagnosticsToolDependencies = {}): AnyAgentTool {
  const sshPool = deps.sshPool ?? sshSessionPool, serverStore = deps.serverStore ?? serverDatabaseService;
  const authorizeTarget = deps.authorizeTarget ?? authorizeServerTarget, now = deps.now ?? Date.now;
  const connectTimeoutMs = deps.connectTimeoutMs ?? LIMITS.connectMs, perCmdMs = deps.perCommandTimeoutMs ?? LIMITS.cmdMs;
  const hasCustomPerCmd = deps.perCommandTimeoutMs !== undefined, hasCustomTotalDeadline = deps.totalDeadlineMs !== undefined;
  const baseTotalDeadlineMs = deps.totalDeadlineMs ?? LIMITS.totalMs;

  return {
    name: 'read_linux_diagnostics',
    description: '在正式运维调查中通过白名单无参数只读 SSH 读取 Linux 服务器现场诊断快照（overview/services/listening_ports/top_processes/filesystems/interface_errors/recent_warnings，以及按需勾选的 disk_hotspots 浅层高水位目录与已删未释放句柄汇总）。严禁自由命令、任意文件读取及进程 argv/cmdline 暴露；需具备 servers:manage 权限。',
    group: 'server_ops',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'integer', minimum: 1, description: 'Slide 已纳管 Linux 服务器 ID' },
        sections: { type: 'array', items: { type: 'string', enum: [...LINUX_DIAGNOSTIC_SECTIONS] }, description: '需要采集的只读现场分组（默认 overview, top_processes, filesystems, interface_errors；磁盘使用率高时可按需加入 disk_hotspots）' },
      },
      required: ['serverId'],
    },
    readOnly: true,
    async handler(args, context) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
      const violation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false, message: '禁止向 Linux 现场调查工具传递凭据或敏感参数' });
      if (violation) return violation;
      if (Object.keys(args).some(k => !ALLOWED_ARGS.has(k))) return denied;
      const serverId = args.serverId, sections = parseRequestedSections(args.sections), actor = context?.actor;
      if (!context?.sessionId || !context.investigationId || context.policyDecision?.allow !== true || !actor || actor.principalKind === 'service'
        || typeof serverId !== 'number' || !Number.isSafeInteger(serverId) || serverId <= 0 || !sections || !actor.resourceBoundary?.serverIds.includes(serverId)) return denied;
      const permitted = (cur: typeof actor) => cur.principalKind !== 'service' && hasPermission(new Set(cur.permissions), 'servers:manage')
        && (!cur.resourceBoundary || cur.resourceBoundary.serverIds.includes(serverId));
      if (!permitted(actor)) return denied;

      let client: Client | null = null, fatalSshError = false, fatalSshReason = 'SSH_DEADLINE_EXCEEDED', disposed = false;
      const disposeClient = (close: boolean) => {
        if (!client || disposed) return;
        disposed = true; const target = client; client = null;
        try { close ? sshPool.closeConnection(target) : sshPool.releaseConnection(target); } catch { /* ignore */ }
      };
      const onAbort = () => { fatalSshError = true; fatalSshReason = 'INVESTIGATION_ABORTED'; disposeClient(true); };
      context.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        context.signal?.throwIfAborted();
        if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        const server = await serverStore.getServerById(serverId);
        if (!server) return denied;
        if (!isSupportedServerOs(server.os_type)) return { success: false, errorCode: 'HOST_OS_UNSUPPORTED', error: '目标服务器操作系统不支持 Linux 现场诊断' };

        let credentials: DecryptedCredentials | null;
        try { credentials = await serverStore.getDecryptedCredentials(serverId); }
        catch (err) {
          return err instanceof CredentialRotationRequiredError
            ? { success: false, errorCode: 'CREDENTIAL_ROTATION_REQUIRED', error: '服务器 SSH 凭据需要轮换后才可使用' }
            : { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '无法读取服务器 SSH 凭据' };
        }
        const secretValue = credentials ? (server.credential_type === 'password' ? credentials.password : credentials.privateKey) : undefined;
        if (!credentials?.username || !secretValue) return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '目标服务器尚未配置可用的 SSH 凭据' };
        try { await authorizeTarget({ host: server.host, port: server.port }); }
        catch { return { success: false, errorCode: 'LINUX_TARGET_DENIED', error: '目标服务器地址不符合安全访问策略' }; }
        if (!serverIdentityUnchanged(server, await serverStore.getServerById(serverId)) || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;

        context.signal?.throwIfAborted();
        const effectiveTotalDeadlineMs = !hasCustomTotalDeadline && sections.includes('disk_hotspots') ? LIMITS.hotspotTotalMs : baseTotalDeadlineMs;
        const deadlineAt = now() + effectiveTotalDeadlineMs;
        const connectPromise = sshPool.getConnection(server.host, server.port, credentials.username, server.credential_type, secretValue, server.host_key_fingerprint, server.ssh_trust_mode);
        let abandoned = false, resolved: Client | null = null, lateClosed = false;
        const closeLate = (c: Client) => { if (!lateClosed) { lateClosed = true; try { sshPool.closeConnection(c); } catch { /* ignore */ } } };
        connectPromise.then(c => { resolved = c; if (abandoned) closeLate(c); }, () => undefined);
        let connected: Client;
        try { connected = await withTimeout(raceWithAbort(connectPromise, context.signal), Math.max(100, Math.min(connectTimeoutMs, deadlineAt - now())), 'SSH_CONNECT_TIMEOUT'); }
        catch (err) { abandoned = true; if (resolved) closeLate(resolved); throw err; }
        if (context.signal?.aborted) { fatalSshError = true; closeLate(connected); context.signal.throwIfAborted(); }
        client = connected;

        const runCmd = async (cmd: string, cmdBudgetMs = perCmdMs): Promise<ExecCommandResult> => {
          context.signal?.throwIfAborted();
          if (fatalSshError || !client) throw Object.assign(new Error('SSH_COMMAND_TIMEOUT'), { code: 'SSH_COMMAND_TIMEOUT' });
          const remaining = deadlineAt - now();
          if (remaining <= 50) { fatalSshError = true; fatalSshReason = 'SSH_DEADLINE_EXCEEDED'; throw Object.assign(new Error('SSH_DEADLINE_EXCEEDED'), { code: 'SSH_DEADLINE_EXCEEDED' }); }
          const timeoutMs = Math.min(cmdBudgetMs, remaining);
          const execP = sshPool.execCommands(client, [cmd], { timeoutMs, maxOutputBytes: LIMITS.outBytes });
          execP.catch(() => undefined);
          try {
            const [res] = await withTimeout(raceWithAbort(execP, context.signal), timeoutMs + 150, 'SSH_COMMAND_TIMEOUT');
            if (!res) throw Object.assign(new Error('SSH_COMMAND_PROTOCOL_ERROR'), { code: 'SSH_COMMAND_PROTOCOL_ERROR' });
            return res;
          } catch (err) {
            const reason = stableSshErrorReason(err);
            if (context.signal?.aborted || isFatalSshCommandError(err) || reason === 'SSH_COMMAND_TIMEOUT' || reason === 'SSH_DEADLINE_EXCEEDED') {
              fatalSshError = true; fatalSshReason = context.signal?.aborted ? 'INVESTIGATION_ABORTED' : reason; disposeClient(true);
            }
            throw err;
          }
        };

        const uname = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.uname);
        if (uname.exitCode !== 0 || uname.stdout.trim() !== 'Linux') return { success: false, errorCode: 'HOST_OS_UNSUPPORTED', error: '远端主机内核不是 Linux，已中止现场诊断' };

        const degraded: Array<{ section: string; reason: string }> = [], dataSections: Record<string, unknown> = {};
        let truncated = false;
        let cachedRawFilesystems: HotspotFilesystemCandidate[] | null = null;
        const hotspotCmdBudgetMs = hasCustomPerCmd ? perCmdMs : LIMITS.hotspotCmdMs;
        const toRawCandidates = (dfStdout: string): HotspotFilesystemCandidate[] => parseFilesystemEvidence(dfStdout, '').map(fs => ({
          mount: fs.mount, device: fs.device, used_bytes: fs.usedBytes, available_bytes: fs.availableBytes, usage_percent: fs.usagePercent,
        }));
        const failSection = (sec: string, reason: string) => { degraded.push({ section: sec, reason }); dataSections[sec] = null; };
        const singleCmd = async <T>(sec: string, cmd: string, errReason: string, parse: (s: string) => { items: T[]; truncated: boolean }, transform?: (p: { items: T[]; truncated: boolean }) => unknown, emptyReason?: string) => {
          const res = await runCmd(cmd);
          if (res.exitCode !== 0) return failSection(sec, errReason);
          const parsed = parse(res.stdout);
          if (emptyReason && !parsed.items.length) return failSection(sec, emptyReason);
          dataSections[sec] = transform ? transform(parsed) : parsed.items;
          if (parsed.truncated || res.truncated) truncated = true;
        };

        for (const sec of sections) {
          context.signal?.throwIfAborted();
          if (fatalSshError) { failSection(sec, fatalSshReason); continue; }
          try {
            if (sec === 'overview') {
              const u = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.uptime), f = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.free), l = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.loadavg);
              if (u.exitCode !== 0 && f.exitCode !== 0 && l.exitCode !== 0) failSection(sec, 'OVERVIEW_COMMANDS_FAILED');
              else {
                dataSections.overview = parseLinuxOverview(u.exitCode === 0 ? u.stdout : '', f.exitCode === 0 ? f.stdout : '', l.exitCode === 0 ? l.stdout : '');
                if (u.exitCode !== 0 || f.exitCode !== 0 || l.exitCode !== 0) degraded.push({ section: 'overview_partial', reason: 'SUBCOMMAND_FAILED' });
              }
            } else if (sec === 'services') {
              const fRes = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.servicesFailed), rRes = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.servicesRunning);
              if (fRes.exitCode !== 0 && rRes.exitCode !== 0) failSection(sec, 'SYSTEMD_UNAVAILABLE');
              else {
                const parsed = parseLinuxServices(fRes.exitCode === 0 ? fRes.stdout : '', rRes.exitCode === 0 ? rRes.stdout : '');
                dataSections.services = parsed.items;
                if (parsed.truncated || fRes.truncated || rRes.truncated) truncated = true;
                if (fRes.exitCode !== 0 || rRes.exitCode !== 0) degraded.push({ section: fRes.exitCode !== 0 ? 'services_abnormal' : 'services_running', reason: 'SYSTEMD_SUBCOMMAND_FAILED' });
              }
            } else if (sec === 'listening_ports') await singleCmd(sec, LINUX_DIAGNOSTIC_COMMANDS.listeningPorts, 'SS_UNAVAILABLE', parseLinuxListeningPorts);
            else if (sec === 'top_processes') await singleCmd(sec, LINUX_DIAGNOSTIC_COMMANDS.topProcesses, 'PS_UNAVAILABLE', parseLinuxTopProcesses, undefined, 'PS_PARSE_FAILED');
            else if (sec === 'filesystems') {
              const bRes = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.dfBytes);
              if (bRes.exitCode !== 0) failSection(sec, 'DF_UNAVAILABLE');
              else {
                let inodeOut = '';
                try {
                  const iRes = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.dfInodes);
                  if (iRes.exitCode === 0) inodeOut = iRes.stdout;
                  else degraded.push({ section: 'filesystems_inodes', reason: 'DF_INODES_UNAVAILABLE' });
                } catch (e) { context.signal?.throwIfAborted(); degraded.push({ section: 'filesystems_inodes', reason: stableSshErrorReason(e) }); }
                cachedRawFilesystems = toRawCandidates(bRes.stdout);
                const parsed = parseLinuxFilesystems(bRes.stdout, inodeOut);
                dataSections.filesystems = parsed.items;
                if (parsed.truncated || bRes.truncated) truncated = true;
              }
            } else if (sec === 'interface_errors') await singleCmd(sec, LINUX_DIAGNOSTIC_COMMANDS.netDev, 'PROC_NET_DEV_UNAVAILABLE', parseLinuxInterfaceErrors, p => ({ counter_semantics: 'cumulative_snapshot_not_rate', items: p.items }));
            else if (sec === 'recent_warnings') {
              const res = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.recentWarnings);
              if (res.exitCode !== 0) failSection(sec, 'JOURNALCTL_UNAVAILABLE');
              else {
                const parsed = parseLinuxRecentWarnings(res.stdout);
                dataSections.recent_warnings = parsed.items;
                if (parsed.truncated || res.truncated) truncated = true;
                if (parsed.malformedLines > 0) degraded.push({ section: 'recent_warnings_malformed', reason: 'MALFORMED_JOURNAL_LINES' });
              }
            } else if (sec === 'disk_hotspots') {
              let rawFsRows = cachedRawFilesystems;
              if (!rawFsRows) {
                const bRes = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.dfBytes);
                if (bRes.exitCode !== 0) { failSection(sec, 'DF_UNAVAILABLE'); continue; }
                rawFsRows = toRawCandidates(bRes.stdout);
                cachedRawFilesystems = rawFsRows;
                if (bRes.truncated) truncated = true;
              }
              const selection = selectDiskHotspotMounts(rawFsRows);
              if (selection.skippedUnsafe > 0) degraded.push({ section: 'disk_hotspots_mount_skipped', reason: 'UNSAFE_MOUNT_PATH' });
              if (selection.omittedCount > 0) truncated = true;
              const mounts: LinuxDiskHotspotMountReport[] = [];
              for (const target of selection.selected) {
                if (fatalSshError) {
                  degraded.push({ section: 'disk_hotspots_du', reason: fatalSshReason });
                  mounts.push({ mount: target.mount, usage_percent: target.usage_percent, available_bytes: target.available_bytes, top_directories: null, partial: true, truncated: false, reason: fatalSshReason });
                  continue;
                }
                const duCmd = buildDiskHotspotDuCommand(target.mount);
                try {
                  const duRes = await runCmd(duCmd, hotspotCmdBudgetMs);
                  if (duRes.exitCode === 124) {
                    degraded.push({ section: 'disk_hotspots_du', reason: 'DU_TIMEOUT' });
                    mounts.push({ mount: target.mount, usage_percent: target.usage_percent, available_bytes: target.available_bytes, top_directories: null, partial: true, truncated: false, reason: 'DU_TIMEOUT' });
                  } else if (duRes.exitCode !== 0) {
                    degraded.push({ section: 'disk_hotspots_du', reason: 'DU_UNAVAILABLE' });
                    mounts.push({ mount: target.mount, usage_percent: target.usage_percent, available_bytes: target.available_bytes, top_directories: null, partial: true, truncated: false, reason: 'DU_UNAVAILABLE' });
                  } else {
                    const parsedDu = parseLinuxDiskHotspotDu(target.mount, duRes.stdout);
                    if (parsedDu.partial) degraded.push({ section: 'disk_hotspots_du_partial', reason: 'DU_PERMISSION_PARTIAL' });
                    if (parsedDu.truncated || duRes.truncated) truncated = true;
                    mounts.push({
                      mount: target.mount, usage_percent: target.usage_percent, available_bytes: target.available_bytes,
                      top_directories: parsedDu.items, partial: parsedDu.partial, truncated: parsedDu.truncated || duRes.truncated,
                    });
                  }
                } catch (err) {
                  context.signal?.throwIfAborted();
                  const reason = stableSshErrorReason(err);
                  degraded.push({ section: 'disk_hotspots_du', reason });
                  mounts.push({ mount: target.mount, usage_percent: target.usage_percent, available_bytes: target.available_bytes, top_directories: null, partial: true, truncated: false, reason });
                }
              }
              let deletedOpenFiles: LinuxDeletedOpenFileRow[] | null = null;
              let deletedOpenFilesScope: DeletedOpenFilesScope | undefined;
              if (fatalSshError) {
                degraded.push({ section: 'disk_hotspots_deleted_files', reason: fatalSshReason });
              } else {
                try {
                  const lsofRes = await runCmd(LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles, hotspotCmdBudgetMs);
                  if (lsofRes.exitCode === 127) degraded.push({ section: 'disk_hotspots_deleted_files', reason: 'LSOF_UNAVAILABLE' });
                  else if (lsofRes.exitCode === 124) degraded.push({ section: 'disk_hotspots_deleted_files', reason: 'LSOF_TIMEOUT' });
                  else if (lsofRes.exitCode !== 0) degraded.push({ section: 'disk_hotspots_deleted_files', reason: 'LSOF_FAILED' });
                  else {
                    const parsedDeleted = parseLinuxDeletedOpenFiles(lsofRes.stdout);
                    deletedOpenFiles = parsedDeleted.items;
                    deletedOpenFilesScope = parsedDeleted.scope;
                    if (parsedDeleted.scope !== 'host') {
                      degraded.push({ section: 'disk_hotspots_deleted_files_partial', reason: 'LSOF_NON_ROOT_SCOPE' });
                    }
                    if (parsedDeleted.truncated || lsofRes.truncated) truncated = true;
                  }
                } catch (err) {
                  context.signal?.throwIfAborted();
                  degraded.push({ section: 'disk_hotspots_deleted_files', reason: stableSshErrorReason(err) });
                }
              }
              const snapshot: LinuxDiskHotspotsSnapshot = {
                threshold_percent: DISK_HOTSPOT_THRESHOLD_PERCENT,
                max_mounts: LIMITS.hotspotMounts,
                omitted_high_usage_mounts: selection.omittedCount,
                mounts,
                deleted_open_files: deletedOpenFiles,
                ...(deletedOpenFilesScope ? { deleted_open_files_scope: deletedOpenFilesScope } : {}),
              };
              dataSections.disk_hotspots = snapshot;
            }
          } catch (err) { context.signal?.throwIfAborted(); failSection(sec, stableSshErrorReason(err)); }
        }

        const observedAt = new Date(now()).toISOString();
        context.signal?.throwIfAborted();
        if (!serverIdentityUnchanged(server, await serverStore.getServerById(serverId)) || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        return { success: true, data: { serverId, os_type: server.os_type, source: 'ssh_direct', observedAt, requested_sections: sections, ...dataSections, truncated, ...(degraded.length ? { degraded_sections: degraded } : {}) } };
      } catch (err) {
        const code = stableSshErrorReason(err);
        return ['HOST_OS_UNSUPPORTED', 'SSH_HOST_KEY_MISMATCH', 'SSH_HOST_KEY_FINGERPRINT_REQUIRED', 'SSH_TRUST_CONFIRMATION_REQUIRED'].includes(code)
          ? { success: false, errorCode: code, error: 'Linux 现场诊断前置安全校验未通过' }
          : { success: false, errorCode: 'LINUX_INVESTIGATION_UNAVAILABLE', error: 'Linux 现场诊断采集失败或调查权限已变化' };
      } finally { context.signal?.removeEventListener('abort', onAbort); disposeClient(fatalSshError || Boolean(context.signal?.aborted)); }
    },
  };
}

export const readLinuxDiagnosticsTool: AnyAgentTool = createReadLinuxDiagnosticsTool();
