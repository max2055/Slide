import type { Client } from 'ssh2';
import { actorContextService } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import {
  isFatalSshCommandError,
  parseFilesystemEvidence,
  parseJournalJson,
} from '../linux-host-evidence-service.js';
import { withTimeout } from '../promise-timeout.js';
import { authorizeServerTarget } from '../security/server-target-policy.js';
import {
  serverDatabaseService,
  type DecryptedCredentials,
  type ServerRow,
} from '../server-database-service.js';
import { parseProcNetDevExact } from '../server-metric-provider.js';
import { isSupportedServerOs } from '../server-os-profile.js';
import sshSessionPool, { type ExecCommandOptions, type ExecCommandResult } from '../ssh-session-pool.js';
import { rejectPlaintextCredentialArgs } from '../tools/credential-guard.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';

const denied = {
  success: false,
  errorCode: 'LINUX_INVESTIGATION_FORBIDDEN',
  error: '当前调查无权直连此 Linux 服务器',
};

export const LINUX_DIAGNOSTIC_SECTIONS = [
  'overview',
  'services',
  'listening_ports',
  'top_processes',
  'filesystems',
  'interface_errors',
  'recent_warnings',
] as const;

export type LinuxDiagnosticSection = typeof LINUX_DIAGNOSTIC_SECTIONS[number];

export const DEFAULT_LINUX_DIAGNOSTIC_SECTIONS: readonly LinuxDiagnosticSection[] = [
  'overview',
  'top_processes',
  'filesystems',
  'interface_errors',
];

const SECTION_SET = new Set<string>(LINUX_DIAGNOSTIC_SECTIONS);
const ALLOWED_ARGS = new Set(['serverId', 'sections']);

const DEFAULT_CONNECT_TIMEOUT_MS = 3_500;
const DEFAULT_PER_COMMAND_TIMEOUT_MS = 2_000;
const DEFAULT_TOTAL_DEADLINE_MS = 8_000;
const MAX_COMMAND_OUTPUT_BYTES = 32 * 1024;
const MAX_SERVICES = 30;
const MAX_PORTS = 40;
const MAX_PROCESSES = 15;
const MAX_FILESYSTEMS = 25;
const MAX_INTERFACES = 25;
const MAX_WARNINGS = 20;

/**
 * Frozen allowlist of strictly read-only, zero-argv, zero-interpolation Linux commands.
 * - Never runs `ps args/cmdline/eww`, `ss -p`, `systemctl status`, `env`, or raw `/var/log/*` reads.
 */
export const LINUX_DIAGNOSTIC_COMMANDS = Object.freeze({
  uname: 'LC_ALL=C LANG=C uname -s',
  uptime: 'LC_ALL=C LANG=C uptime',
  free: 'LC_ALL=C LANG=C free -m',
  loadavg: 'LC_ALL=C LANG=C cat /proc/loadavg',
  // Preserve upstream exit codes via POSIX sh command substitution before piping to head,
  // preventing `| head` from masking non-zero systemctl/ps failures as exit code 0.
  servicesFailed: 'LC_ALL=C LANG=C sh -c \'out=$(systemctl list-units --type=service --state=failed,activating,deactivating,reloading --no-legend --no-pager) || exit $?; [ -n "$out" ] && printf "%s\\n" "$out" | head -n 41 || true\'',
  servicesRunning: 'LC_ALL=C LANG=C sh -c \'out=$(systemctl list-units --type=service --state=running --no-legend --no-pager) || exit $?; [ -n "$out" ] && printf "%s\\n" "$out" | head -n 41 || true\'',
  listeningPorts: 'LC_ALL=C LANG=C ss -lntuH',
  topProcesses: 'LC_ALL=C LANG=C sh -c \'out=$(ps -eo pid=,comm=,pcpu=,pmem=,etime= --sort=-pcpu) || exit $?; [ -n "$out" ] && printf "%s\\n" "$out" | head -n 16 || true\'',
  dfBytes: 'LC_ALL=C LANG=C df -B1 -P',
  dfInodes: 'LC_ALL=C LANG=C df -i -P',
  netDev: 'LC_ALL=C LANG=C cat /proc/net/dev',
  recentWarnings: 'LC_ALL=C LANG=C journalctl --no-pager --quiet --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER --since="-10 minutes" --priority=warning --lines=25',
});

export interface LinuxOverviewSnapshot {
  load_1m: number | null;
  load_5m: number | null;
  load_15m: number | null;
  running_tasks: number | null;
  total_tasks: number | null;
  memory_total_mb: number | null;
  memory_used_mb: number | null;
  memory_available_mb: number | null;
  swap_total_mb: number | null;
  swap_used_mb: number | null;
  uptime_summary: string | null;
}

export interface LinuxServiceRow {
  name: string;
  load_state: string;
  active_state: string;
  sub_state: string;
  description: string | null;
}

export interface LinuxListeningPortRow {
  protocol: 'tcp' | 'udp';
  address: string;
  port: number;
}

export interface LinuxProcessRow {
  pid: number;
  comm: string;
  cpu_percent: number;
  mem_percent: number;
  elapsed: string;
}

export interface LinuxFilesystemRow {
  mount: string;
  device: string;
  size_bytes: number;
  used_bytes: number;
  available_bytes: number;
  usage_percent: number;
  inode_usage_percent: number | null;
  inode_supported?: boolean;
}

export interface LinuxInterfaceErrorRow {
  interface: string;
  rx_bytes: number | string;
  tx_bytes: number | string;
  rx_errors: number | string;
  tx_errors: number | string;
  rx_drops: number | string;
  tx_drops: number | string;
}

export interface LinuxWarningLogRow {
  timestamp: string | null;
  severity: string;
  unit: string | null;
  identifier: string | null;
  message: string;
}

export interface LinuxDiagnosticsSshPoolLike {
  getConnection(
    host: string,
    port: number,
    username: string,
    credentialType: string,
    credentialValue: string,
    hostKeyFingerprint?: string | null,
    sshTrustMode?: string | null,
  ): Promise<Client>;
  execCommands(client: Client, commands: string[], options?: ExecCommandOptions): Promise<ExecCommandResult[]>;
  releaseConnection(client: Client): void;
  closeConnection(client: Client): void;
}

export interface LinuxDiagnosticsServerStoreLike {
  getServerById(id: number): Promise<ServerRow | null>;
  getDecryptedCredentials(id: number): Promise<DecryptedCredentials | null>;
}

export interface LinuxDiagnosticsToolDependencies {
  sshPool?: LinuxDiagnosticsSshPoolLike;
  serverStore?: LinuxDiagnosticsServerStoreLike;
  authorizeTarget?: typeof authorizeServerTarget;
  connectTimeoutMs?: number;
  perCommandTimeoutMs?: number;
  totalDeadlineMs?: number;
  now?: () => number;
}

function toFiniteNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function toNonNegInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

function stableSshErrorReason(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown; reasonCode?: unknown }).code
      ?? (err as { reasonCode?: unknown }).reasonCode;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,64}$/.test(code.trim())) {
      return code.trim();
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/^[A-Z][A-Z0-9_]{2,64}$/.test(msg.trim())) return msg.trim();
  if (/timed out|timeout/i.test(msg)) return 'SSH_COMMAND_TIMEOUT';
  if (/abort/i.test(msg)) return 'INVESTIGATION_ABORTED';
  return 'SSH_COMMAND_FAILED';
}

export function parseLinuxOverview(
  uptimeStdout: string,
  freeStdout: string,
  loadavgStdout: string,
): LinuxOverviewSnapshot {
  let load1: number | null = null;
  let load5: number | null = null;
  let load15: number | null = null;
  let runningTasks: number | null = null;
  let totalTasks: number | null = null;
  const loadParts = loadavgStdout.trim().split(/\s+/);
  if (loadParts.length >= 4) {
    load1 = toFiniteNumber(loadParts[0]);
    load5 = toFiniteNumber(loadParts[1]);
    load15 = toFiniteNumber(loadParts[2]);
    const taskMatch = /^(\d+)\/(\d+)$/.exec(loadParts[3] ?? '');
    if (taskMatch) {
      runningTasks = toNonNegInt(taskMatch[1]);
      totalTasks = toNonNegInt(taskMatch[2]);
    }
  }

  let memTotal: number | null = null;
  let memUsed: number | null = null;
  let memAvail: number | null = null;
  let swapTotal: number | null = null;
  let swapUsed: number | null = null;
  let availableColIndex: number | null = null;
  let sawHeader = false;
  for (const line of freeStdout.split(/\r?\n/).slice(0, 12)) {
    const parts = line.trim().split(/\s+/);
    if (!sawHeader && parts.includes('total') && parts.includes('used')) {
      sawHeader = true;
      const idx = parts.findIndex(col => col.toLowerCase() === 'available');
      // Header omits the row-label column ("Mem:"), so shift by +1 for data rows.
      availableColIndex = idx >= 0 ? idx + 1 : null;
      continue;
    }
    if (parts[0] === 'Mem:' && parts.length >= 4) {
      memTotal = toNonNegInt(parts[1]);
      memUsed = toNonNegInt(parts[2]);
      if (sawHeader) {
        memAvail = availableColIndex !== null && parts.length > availableColIndex
          ? toNonNegInt(parts[availableColIndex])
          : null;
      } else {
        // Headerless synthetic output: standard modern procps places available at index 6.
        memAvail = parts.length >= 7 ? toNonNegInt(parts[6]) : null;
      }
    } else if (parts[0] === 'Swap:' && parts.length >= 3) {
      swapTotal = toNonNegInt(parts[1]);
      swapUsed = toNonNegInt(parts[2]);
    }
  }

  const uptimeFirstLine = uptimeStdout.split(/\r?\n/)[0] ?? '';
  return {
    load_1m: load1,
    load_5m: load5,
    load_15m: load15,
    running_tasks: runningTasks,
    total_tasks: totalTasks,
    memory_total_mb: memTotal,
    memory_used_mb: memUsed,
    memory_available_mb: memAvail,
    swap_total_mb: swapTotal,
    swap_used_mb: swapUsed,
    uptime_summary: sanitizeDiagnosticText(uptimeFirstLine, 120),
  };
}

export function parseLinuxServices(
  abnormalStdout: string,
  runningStdout: string,
): { items: LinuxServiceRow[]; truncated: boolean } {
  const seen = new Set<string>();
  const abnormal: LinuxServiceRow[] = [];
  const running: LinuxServiceRow[] = [];

  const parseBlock = (stdout: string, target: LinuxServiceRow[]) => {
    for (const rawLine of stdout.split(/\r?\n/).slice(0, 128)) {
      const trimmed = rawLine.slice(0, 512).trim();
      if (!trimmed) continue;
      let fields = trimmed.split(/\s+/);
      if (fields[0] === '●' || fields[0] === '*') fields = fields.slice(1);
      if (fields.length < 4) continue;
      const [nameField, loadState, activeState, subState, ...desc] = fields;
      const name = sanitizeDiagnosticText(nameField, 96);
      if (!name || !/^[A-Za-z0-9_.@:-]+(?:\.service)?$/.test(name) || seen.has(name)) continue;
      seen.add(name);
      target.push({
        name,
        load_state: sanitizeDiagnosticText(loadState, 32) ?? 'unknown',
        active_state: sanitizeDiagnosticText(activeState, 32) ?? 'unknown',
        sub_state: sanitizeDiagnosticText(subState, 32) ?? 'unknown',
        description: sanitizeDiagnosticText(desc.join(' '), 100),
      });
    }
  };

  parseBlock(abnormalStdout, abnormal);
  parseBlock(runningStdout, running);
  abnormal.sort((a, b) => a.name.localeCompare(b.name));
  running.sort((a, b) => a.name.localeCompare(b.name));
  const combined = [...abnormal, ...running];
  return {
    items: combined.slice(0, MAX_SERVICES),
    truncated: combined.length > MAX_SERVICES,
  };
}

export function parseLinuxListeningPorts(stdout: string): { items: LinuxListeningPortRow[]; truncated: boolean } {
  const seen = new Set<string>();
  const rows: LinuxListeningPortRow[] = [];
  const rawLines = stdout.split(/\r?\n/).filter(l => l.trim().length > 0);
  const rawLinesTruncated = rawLines.length > 256;
  for (const rawLine of rawLines.slice(0, 256)) {
    const trimmed = rawLine.slice(0, 512).trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length < 5) continue;
    const proto = fields[0]?.toLowerCase();
    if (proto !== 'tcp' && proto !== 'udp') continue;
    // With Netid present in fields[0], Local Address:Port is always fields[4] (never fields[5] peer).
    const local = fields[4];
    if (!local || !/:\d+$/.test(local)) continue;
    const match = /^(.*):(\d+)$/.exec(local);
    if (!match) continue;
    const port = toNonNegInt(match[2]);
    if (port === null || port < 1 || port > 65_535) continue;
    const rawAddr = match[1]!.replace(/^\[(.*)\]$/, '$1');
    const address = sanitizeDiagnosticText(rawAddr, 96);
    if (!address) continue;
    const key = `${proto}|${address}|${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ protocol: proto, address, port });
  }
  rows.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol) || a.address.localeCompare(b.address));
  return {
    items: rows.slice(0, MAX_PORTS),
    truncated: rawLinesTruncated || rows.length > MAX_PORTS,
  };
}

export function parseLinuxTopProcesses(stdout: string): { items: LinuxProcessRow[]; truncated: boolean } {
  const rows: LinuxProcessRow[] = [];
  for (const rawLine of stdout.split(/\r?\n/).slice(0, 64)) {
    const line = rawLine.slice(0, 512).trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.+?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+((?:\d+-)?(?:\d{1,2}:)?\d{1,2}:\d{2})$/.exec(line);
    if (!match) continue;
    const pid = toNonNegInt(match[1]);
    const comm = sanitizeDiagnosticText(match[2], 64);
    const cpu = toFiniteNumber(match[3]);
    const mem = toFiniteNumber(match[4]);
    const elapsed = match[5]!;
    if (pid === null || !comm || cpu === null || mem === null || cpu < 0 || mem < 0 || mem > 100) continue;
    rows.push({ pid, comm, cpu_percent: cpu, mem_percent: mem, elapsed });
  }
  return {
    items: rows.slice(0, MAX_PROCESSES),
    truncated: rows.length > MAX_PROCESSES,
  };
}

export function parseLinuxFilesystems(
  dfBytesStdout: string,
  dfInodesStdout: string,
): { items: LinuxFilesystemRow[]; truncated: boolean } {
  const parsed = parseFilesystemEvidence(dfBytesStdout, dfInodesStdout);
  const rows: LinuxFilesystemRow[] = [];
  for (const fs of parsed) {
    const mount = sanitizeDiagnosticText(fs.mount, 96);
    const device = sanitizeDiagnosticText(fs.device, 96);
    if (!mount || !device) continue;
    rows.push({
      mount,
      device,
      size_bytes: fs.sizeBytes,
      used_bytes: fs.usedBytes,
      available_bytes: fs.availableBytes,
      usage_percent: fs.usagePercent,
      inode_usage_percent: fs.inodeUsagePercent,
      ...(fs.inodeSupported === false ? { inode_supported: false } : {}),
    });
  }
  rows.sort((a, b) => b.usage_percent - a.usage_percent || a.mount.localeCompare(b.mount));
  return {
    items: rows.slice(0, MAX_FILESYSTEMS),
    truncated: rows.length > MAX_FILESYSTEMS,
  };
}

function toBigIntCounter(value: number | string): bigint {
  try {
    return typeof value === 'number' ? BigInt(Math.trunc(value)) : BigInt(value);
  } catch {
    return 0n;
  }
}

function exactCounterValue(raw: number | string): number | string {
  if (typeof raw === 'number') return raw;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : raw;
}

export function parseLinuxInterfaceErrors(stdout: string): { items: LinuxInterfaceErrorRow[]; truncated: boolean } {
  const exact = parseProcNetDevExact(stdout);
  const grouped = new Map<string, LinuxInterfaceErrorRow>();
  for (const sample of exact) {
    const rawIface = sample.dimensions?.interface;
    const iface = sanitizeDiagnosticText(rawIface, 48);
    if (!iface) continue;
    const row = grouped.get(iface) ?? {
      interface: iface,
      rx_bytes: 0,
      tx_bytes: 0,
      rx_errors: 0,
      tx_errors: 0,
      rx_drops: 0,
      tx_drops: 0,
    };
    const val = exactCounterValue(sample.value);
    switch (sample.name) {
      case 'network_rx_bytes': row.rx_bytes = val; break;
      case 'network_tx_bytes': row.tx_bytes = val; break;
      case 'network_rx_errors': row.rx_errors = val; break;
      case 'network_tx_errors': row.tx_errors = val; break;
      case 'network_rx_drops': row.rx_drops = val; break;
      case 'network_tx_drops': row.tx_drops = val; break;
      default: break;
    }
    grouped.set(iface, row);
  }
  const rows = [...grouped.values()].sort((a, b) => {
    const errA = toBigIntCounter(a.rx_errors) + toBigIntCounter(a.tx_errors) + toBigIntCounter(a.rx_drops) + toBigIntCounter(a.tx_drops);
    const errB = toBigIntCounter(b.rx_errors) + toBigIntCounter(b.tx_errors) + toBigIntCounter(b.rx_drops) + toBigIntCounter(b.tx_drops);
    if (errA !== errB) return errB > errA ? 1 : -1;
    return a.interface.localeCompare(b.interface);
  });
  return {
    items: rows.slice(0, MAX_INTERFACES),
    truncated: rows.length > MAX_INTERFACES,
  };
}

export function parseLinuxRecentWarnings(stdout: string): {
  items: LinuxWarningLogRow[];
  malformedLines: number;
  truncated: boolean;
} {
  const parsed = parseJournalJson(stdout);
  const items: LinuxWarningLogRow[] = [];
  // journalctl outputs oldest-first; keep the most recent MAX_WARNINGS entries.
  const recent = parsed.entries.length > MAX_WARNINGS
    ? parsed.entries.slice(-MAX_WARNINGS)
    : parsed.entries;
  for (const entry of recent) {
    const message = sanitizeDiagnosticText(entry.message, 180);
    if (!message) continue;
    items.push({
      timestamp: entry.timestamp,
      severity: entry.severity,
      unit: sanitizeDiagnosticText(entry.unit, 64),
      identifier: sanitizeDiagnosticText(entry.identifier, 64),
      message,
    });
  }
  return {
    items,
    malformedLines: parsed.malformedLines,
    truncated: parsed.truncated || parsed.entries.length > MAX_WARNINGS,
  };
}

function parseRequestedSections(raw: unknown): LinuxDiagnosticSection[] | null {
  if (raw === undefined) return [...DEFAULT_LINUX_DIAGNOSTIC_SECTIONS];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > LINUX_DIAGNOSTIC_SECTIONS.length) return null;
  const out: LinuxDiagnosticSection[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !SECTION_SET.has(item) || seen.has(item)) return null;
    seen.add(item);
    out.push(item as LinuxDiagnosticSection);
  }
  return out;
}

function serverIdentityUnchanged(initial: ServerRow, current: ServerRow | null): boolean {
  return Boolean(
    current
    && current.host === initial.host
    && current.port === initial.port
    && current.os_type === initial.os_type
    && current.credential_type === initial.credential_type
    && (current.host_key_fingerprint ?? null) === (initial.host_key_fingerprint ?? null)
    && (current.ssh_trust_mode ?? null) === (initial.ssh_trust_mode ?? null),
  );
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('INVESTIGATION_ABORTED'));
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('INVESTIGATION_ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

export function createReadLinuxDiagnosticsTool(deps: LinuxDiagnosticsToolDependencies = {}): AnyAgentTool {
  const sshPool: LinuxDiagnosticsSshPoolLike = deps.sshPool ?? sshSessionPool;
  const serverStore: LinuxDiagnosticsServerStoreLike = deps.serverStore ?? serverDatabaseService;
  const authorizeTarget = deps.authorizeTarget ?? authorizeServerTarget;
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const perCommandTimeoutMs = deps.perCommandTimeoutMs ?? DEFAULT_PER_COMMAND_TIMEOUT_MS;
  const totalDeadlineMs = deps.totalDeadlineMs ?? DEFAULT_TOTAL_DEADLINE_MS;
  const now = deps.now ?? Date.now;

  return {
    name: 'read_linux_diagnostics',
    description: '在正式运维调查中通过白名单无参数只读 SSH 读取 Linux 服务器现场诊断快照（overview/services/listening_ports/top_processes/filesystems/interface_errors/recent_warnings）。严禁自由命令、任意文件读取及进程 argv/cmdline 暴露；需具备 servers:manage 权限。',
    group: 'server_ops',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'integer', minimum: 1, description: 'Slide 已纳管 Linux 服务器 ID' },
        sections: {
          type: 'array',
          items: { type: 'string', enum: [...LINUX_DIAGNOSTIC_SECTIONS] },
          description: '需要采集的只读现场分组（默认 overview, top_processes, filesystems, interface_errors）',
        },
      },
      required: ['serverId'],
    },
    readOnly: true,
    async handler(args, context) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
      const credentialViolation = rejectPlaintextCredentialArgs(args, {
        allowCredentialRef: false,
        message: '禁止向 Linux 现场调查工具传递凭据或敏感参数',
      });
      if (credentialViolation) return credentialViolation;
      if (Object.keys(args).some(key => !ALLOWED_ARGS.has(key))) return denied;

      const serverId = args.serverId;
      const sections = parseRequestedSections(args.sections);
      const actor = context?.actor;
      if (
        !context?.sessionId
        || !context.investigationId
        || context.policyDecision?.allow !== true
        || !actor
        || actor.principalKind === 'service'
        || typeof serverId !== 'number'
        || !Number.isSafeInteger(serverId)
        || serverId <= 0
        || !sections
      ) return denied;

      if (!actor.resourceBoundary?.serverIds.includes(serverId)) return denied;

      const permitted = (current: typeof actor) => current.principalKind !== 'service'
        && hasPermission(new Set(current.permissions), 'servers:manage')
        && (!current.resourceBoundary || current.resourceBoundary.serverIds.includes(serverId));
      if (!permitted(actor)) return denied;

      let client: Client | null = null;
      let fatalSshError = false;
      let fatalSshReason = 'SSH_DEADLINE_EXCEEDED';
      let clientDisposed = false;

      const disposeClient = (close: boolean) => {
        if (!client || clientDisposed) return;
        clientDisposed = true;
        const target = client;
        client = null;
        try {
          if (close) sshPool.closeConnection(target);
          else sshPool.releaseConnection(target);
        } catch {
          // Ignore teardown errors on already-closed connections.
        }
      };

      const onAbort = () => {
        fatalSshError = true;
        fatalSshReason = 'INVESTIGATION_ABORTED';
        disposeClient(true);
      };
      context.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        context.signal?.throwIfAborted();
        const livePre = await actorContextService.revalidateActor(actor, actor.requestId);
        if (!permitted(livePre)) return denied;

        const server = await serverStore.getServerById(serverId);
        if (!server) return denied;
        if (!isSupportedServerOs(server.os_type)) {
          return {
            success: false,
            errorCode: 'HOST_OS_UNSUPPORTED',
            error: '目标服务器操作系统不支持 Linux 现场诊断',
          };
        }

        let credentials: DecryptedCredentials | null;
        try {
          credentials = await serverStore.getDecryptedCredentials(serverId);
        } catch (err) {
          if (err instanceof CredentialRotationRequiredError) {
            return {
              success: false,
              errorCode: 'CREDENTIAL_ROTATION_REQUIRED',
              error: '服务器 SSH 凭据需要轮换后才可使用',
            };
          }
          return {
            success: false,
            errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE',
            error: '无法读取服务器 SSH 凭据',
          };
        }
        const secretValue = credentials
          ? (server.credential_type === 'password' ? credentials.password : credentials.privateKey)
          : undefined;
        if (!credentials || !credentials.username || !secretValue) {
          return {
            success: false,
            errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE',
            error: '目标服务器尚未配置可用的 SSH 凭据',
          };
        }

        try {
          await authorizeTarget({ host: server.host, port: server.port });
        } catch {
          return {
            success: false,
            errorCode: 'LINUX_TARGET_DENIED',
            error: '目标服务器地址不符合安全访问策略',
          };
        }

        // TOCTOU re-check right before opening SSH session
        const currentBeforeConnect = await serverStore.getServerById(serverId);
        if (
          !serverIdentityUnchanged(server, currentBeforeConnect)
          || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
        ) return denied;

        context.signal?.throwIfAborted();
        const deadlineAt = now() + totalDeadlineMs;
        const connectBudget = Math.max(100, Math.min(connectTimeoutMs, deadlineAt - now()));
        const connectPromise = sshPool.getConnection(
          server.host,
          server.port,
          credentials.username,
          server.credential_type,
          secretValue,
          server.host_key_fingerprint,
          server.ssh_trust_mode,
        );
        let connectAbandoned = false;
        let resolvedClient: Client | null = null;
        let lateClosed = false;
        const closeLateClient = (target: Client) => {
          if (lateClosed) return;
          lateClosed = true;
          try { sshPool.closeConnection(target); } catch { /* ignore */ }
        };
        connectPromise.then(
          (c) => {
            resolvedClient = c;
            if (connectAbandoned) closeLateClient(c);
          },
          () => undefined,
        );
        let connected: Client;
        try {
          connected = await withTimeout(
            raceWithAbort(connectPromise, context.signal),
            connectBudget,
            'SSH_CONNECT_TIMEOUT',
          );
        } catch (connectErr) {
          connectAbandoned = true;
          if (resolvedClient) closeLateClient(resolvedClient);
          throw connectErr;
        }
        // Handle race where abort fired right as connectPromise resolved
        if (context.signal?.aborted) {
          fatalSshError = true;
          closeLateClient(connected);
          context.signal.throwIfAborted();
        }
        client = connected;

        const runCommand = async (command: string): Promise<ExecCommandResult> => {
          context.signal?.throwIfAborted();
          if (fatalSshError || !client) {
            throw Object.assign(new Error('SSH_COMMAND_TIMEOUT'), { code: 'SSH_COMMAND_TIMEOUT' });
          }
          const remaining = deadlineAt - now();
          if (remaining <= 50) {
            fatalSshError = true;
            fatalSshReason = 'SSH_DEADLINE_EXCEEDED';
            throw Object.assign(new Error('SSH_DEADLINE_EXCEEDED'), { code: 'SSH_DEADLINE_EXCEEDED' });
          }
          const timeoutMs = Math.min(perCommandTimeoutMs, remaining);
          const execPromise = sshPool.execCommands(client, [command], {
            timeoutMs,
            maxOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
          });
          execPromise.catch(() => undefined);
          try {
            const [res] = await withTimeout(
              raceWithAbort(execPromise, context.signal),
              timeoutMs + 150,
              'SSH_COMMAND_TIMEOUT',
            );
            if (!res) throw Object.assign(new Error('SSH_COMMAND_PROTOCOL_ERROR'), { code: 'SSH_COMMAND_PROTOCOL_ERROR' });
            return res;
          } catch (err) {
            const reason = stableSshErrorReason(err);
            if (
              context.signal?.aborted
              || isFatalSshCommandError(err)
              || reason === 'SSH_COMMAND_TIMEOUT'
              || reason === 'SSH_DEADLINE_EXCEEDED'
            ) {
              fatalSshError = true;
              fatalSshReason = context.signal?.aborted ? 'INVESTIGATION_ABORTED' : reason;
              disposeClient(true);
            }
            throw err;
          }
        };

        // 1. Verify target host kernel is Linux
        const unameRes = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.uname);
        if (unameRes.exitCode !== 0 || unameRes.stdout.trim() !== 'Linux') {
          return {
            success: false,
            errorCode: 'HOST_OS_UNSUPPORTED',
            error: '远端主机内核不是 Linux，已中止现场诊断',
          };
        }

        const degradedSections: Array<{ section: string; reason: string }> = [];
        const dataSections: Record<string, unknown> = {};
        let truncated = false;

        for (const sectionName of sections) {
          context.signal?.throwIfAborted();
          if (fatalSshError) {
            degradedSections.push({ section: sectionName, reason: fatalSshReason });
            dataSections[sectionName] = null;
            continue;
          }
          try {
            if (sectionName === 'overview') {
              const [uptimeRes, freeRes, loadRes] = [
                await runCommand(LINUX_DIAGNOSTIC_COMMANDS.uptime),
                await runCommand(LINUX_DIAGNOSTIC_COMMANDS.free),
                await runCommand(LINUX_DIAGNOSTIC_COMMANDS.loadavg),
              ];
              if (uptimeRes.exitCode !== 0 && freeRes.exitCode !== 0 && loadRes.exitCode !== 0) {
                degradedSections.push({ section: 'overview', reason: 'OVERVIEW_COMMANDS_FAILED' });
                dataSections.overview = null;
              } else {
                dataSections.overview = parseLinuxOverview(
                  uptimeRes.exitCode === 0 ? uptimeRes.stdout : '',
                  freeRes.exitCode === 0 ? freeRes.stdout : '',
                  loadRes.exitCode === 0 ? loadRes.stdout : '',
                );
                if (uptimeRes.exitCode !== 0 || freeRes.exitCode !== 0 || loadRes.exitCode !== 0) {
                  degradedSections.push({ section: 'overview_partial', reason: 'SUBCOMMAND_FAILED' });
                }
              }
            } else if (sectionName === 'services') {
              const failedRes = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.servicesFailed);
              const runningRes = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.servicesRunning);
              if (failedRes.exitCode !== 0 && runningRes.exitCode !== 0) {
                degradedSections.push({ section: 'services', reason: 'SYSTEMD_UNAVAILABLE' });
                dataSections.services = null;
              } else {
                const parsed = parseLinuxServices(
                  failedRes.exitCode === 0 ? failedRes.stdout : '',
                  runningRes.exitCode === 0 ? runningRes.stdout : '',
                );
                dataSections.services = parsed.items;
                if (parsed.truncated || failedRes.truncated || runningRes.truncated) truncated = true;
                if (failedRes.exitCode !== 0 || runningRes.exitCode !== 0) {
                  degradedSections.push({
                    section: failedRes.exitCode !== 0 ? 'services_abnormal' : 'services_running',
                    reason: 'SYSTEMD_SUBCOMMAND_FAILED',
                  });
                }
              }
            } else if (sectionName === 'listening_ports') {
              const res = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.listeningPorts);
              if (res.exitCode !== 0) {
                degradedSections.push({ section: 'listening_ports', reason: 'SS_UNAVAILABLE' });
                dataSections.listening_ports = null;
              } else {
                const parsed = parseLinuxListeningPorts(res.stdout);
                dataSections.listening_ports = parsed.items;
                if (parsed.truncated || res.truncated) truncated = true;
              }
            } else if (sectionName === 'top_processes') {
              const res = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.topProcesses);
              if (res.exitCode !== 0) {
                degradedSections.push({ section: 'top_processes', reason: 'PS_UNAVAILABLE' });
                dataSections.top_processes = null;
              } else {
                const parsed = parseLinuxTopProcesses(res.stdout);
                if (parsed.items.length === 0) {
                  degradedSections.push({ section: 'top_processes', reason: 'PS_PARSE_FAILED' });
                  dataSections.top_processes = null;
                } else {
                  dataSections.top_processes = parsed.items;
                  if (parsed.truncated || res.truncated) truncated = true;
                }
              }
            } else if (sectionName === 'filesystems') {
              const bytesRes = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.dfBytes);
              if (bytesRes.exitCode !== 0) {
                degradedSections.push({ section: 'filesystems', reason: 'DF_UNAVAILABLE' });
                dataSections.filesystems = null;
              } else {
                let inodeStdout = '';
                try {
                  const inodeRes = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.dfInodes);
                  if (inodeRes.exitCode === 0) inodeStdout = inodeRes.stdout;
                  else degradedSections.push({ section: 'filesystems_inodes', reason: 'DF_INODES_UNAVAILABLE' });
                } catch (inodeErr) {
                  context.signal?.throwIfAborted();
                  degradedSections.push({ section: 'filesystems_inodes', reason: stableSshErrorReason(inodeErr) });
                }
                const parsed = parseLinuxFilesystems(bytesRes.stdout, inodeStdout);
                dataSections.filesystems = parsed.items;
                if (parsed.truncated || bytesRes.truncated) truncated = true;
              }
            } else if (sectionName === 'interface_errors') {
              const res = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.netDev);
              if (res.exitCode !== 0) {
                degradedSections.push({ section: 'interface_errors', reason: 'PROC_NET_DEV_UNAVAILABLE' });
                dataSections.interface_errors = null;
              } else {
                const parsed = parseLinuxInterfaceErrors(res.stdout);
                dataSections.interface_errors = {
                  counter_semantics: 'cumulative_snapshot_not_rate',
                  items: parsed.items,
                };
                if (parsed.truncated || res.truncated) truncated = true;
              }
            } else if (sectionName === 'recent_warnings') {
              const res = await runCommand(LINUX_DIAGNOSTIC_COMMANDS.recentWarnings);
              if (res.exitCode !== 0) {
                degradedSections.push({ section: 'recent_warnings', reason: 'JOURNALCTL_UNAVAILABLE' });
                dataSections.recent_warnings = null;
              } else {
                const parsed = parseLinuxRecentWarnings(res.stdout);
                dataSections.recent_warnings = parsed.items;
                if (parsed.truncated || res.truncated) truncated = true;
                if (parsed.malformedLines > 0) {
                  degradedSections.push({ section: 'recent_warnings_malformed', reason: 'MALFORMED_JOURNAL_LINES' });
                }
              }
            }
          } catch (err) {
            context.signal?.throwIfAborted();
            degradedSections.push({ section: sectionName, reason: stableSshErrorReason(err) });
            dataSections[sectionName] = null;
          }
        }

        const observedAt = new Date(now()).toISOString();
        context.signal?.throwIfAborted();
        const currentAfter = await serverStore.getServerById(serverId);
        if (
          !serverIdentityUnchanged(server, currentAfter)
          || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
        ) return denied;

        return {
          success: true,
          data: {
            serverId,
            os_type: server.os_type,
            source: 'ssh_direct',
            observedAt,
            requested_sections: sections,
            ...dataSections,
            truncated,
            ...(degradedSections.length ? { degraded_sections: degradedSections } : {}),
          },
        };
      } catch (err) {
        const code = stableSshErrorReason(err);
        if (
          code === 'HOST_OS_UNSUPPORTED'
          || code === 'SSH_HOST_KEY_MISMATCH'
          || code === 'SSH_HOST_KEY_FINGERPRINT_REQUIRED'
          || code === 'SSH_TRUST_CONFIRMATION_REQUIRED'
        ) {
          return {
            success: false,
            errorCode: code,
            error: 'Linux 现场诊断前置安全校验未通过',
          };
        }
        return {
          success: false,
          errorCode: 'LINUX_INVESTIGATION_UNAVAILABLE',
          error: 'Linux 现场诊断采集失败或调查权限已变化',
        };
      } finally {
        context.signal?.removeEventListener('abort', onAbort);
        disposeClient(fatalSshError || Boolean(context.signal?.aborted));
      }
    },
  };
}

export const readLinuxDiagnosticsTool: AnyAgentTool = createReadLinuxDiagnosticsTool();
