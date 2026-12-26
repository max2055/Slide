/** Controlled Read-Only Server Diagnostic & Preset SSH Agent Tools */
import type { Client } from 'ssh2';
import type { ActorContext } from '../../../auth/actor-context.js';
import { hasPermission } from '../../../auth/require-permission.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { isFatalSshCommandError } from '../../../linux-host-evidence-service.js';
import { canReadResource } from '../../../resources/resource-service.js';
import { redactSensitiveText } from '../../../security/log-redaction.js';
import { serverDatabaseService } from '../../../server-database-service.js';
import { serverDiagnosticService, type ServerDiagnostics } from '../../../server-diagnostic-service.js';
import { isSupportedServerOs } from '../../../server-os-profile.js';
import sshSessionPool from '../../../ssh-session-pool.js';
import { toolCatalog } from '../../catalog.js';
import { buildOversizedChatToolResult, fitsChatToolResultBudget, truncateUtf8Text } from '../../tool-result-budget.js';
import type { AnyAgentTool, ToolExecutionContext, ToolResult } from '../../types.js';
import { guardCrudActor, invalidArg, isPositiveInt, toolError } from './crud-tool-helpers.js';

const GROUP = 'slide_self_mgmt';
const DIAGNOSTIC_SECTIONS = ['services', 'listeningPorts', 'topProcesses', 'systemLogs', 'interfaceErrors'] as const;
type DiagnosticSectionKey = typeof DIAGNOSTIC_SECTIONS[number];
const ALLOWED_COLLECT_KEYS = new Set(['serverId', 'section', 'maxRows']);
const ALLOWED_SSH_KEYS = new Set(['serverId', 'preset', 'sort', 'unit', 'priority', 'since_minutes', 'lines', 'timeoutMs']);
const ALLOWED_DISCOVER_HOST_DB_KEYS = new Set(['serverId', 'timeoutMs']);
const DB_PROCESS_PATTERNS: ReadonlyArray<{ pattern: RegExp; dbType: string; defaultPort: number }> = [
  { pattern: /^(?:mysqld|mariadbd)$/i, dbType: 'mysql', defaultPort: 3306 },
  { pattern: /^(?:postgres|postmaster)$/i, dbType: 'postgresql', defaultPort: 5432 },
  { pattern: /^(?:ora_pmon_([a-zA-Z0-9_$#-]+)|tnslsnr)$/i, dbType: 'oracle', defaultPort: 1521 },
  { pattern: /^dmserver$/i, dbType: 'dameng', defaultPort: 5236 },
  { pattern: /^redis-server$/i, dbType: 'redis', defaultPort: 6379 },
  { pattern: /^mongod$/i, dbType: 'mongodb', defaultPort: 27017 },
];
const DEFAULT_PORT_TO_DB_TYPE: Readonly<Record<number, string>> = Object.freeze({
  3306: 'mysql', 5432: 'postgresql', 1521: 'oracle', 5236: 'dameng', 6379: 'redis', 27017: 'mongodb', 9200: 'elasticsearch', 1433: 'mssql',
});

export function parseHostDatabaseDiscoveryOutput(ssStdout: string, psStdout: string): {
  activeProcesses: Array<{ pid: number; comm: string; dbType: string; oracleSid?: string }>;
  listeningPorts: Array<{ address: string; port: number; inferredDbType: string | null }>;
} {
  const activeProcesses: Array<{ pid: number; comm: string; dbType: string; oracleSid?: string }> = [];
  for (const line of psStdout.split(/\r?\n/)) {
    const match = /^(\d+)\s+(\S+)$/.exec(line.trim());
    if (!match) continue;
    const pid = Number(match[1]), comm = match[2];
    for (const rule of DB_PROCESS_PATTERNS) {
      const procMatch = rule.pattern.exec(comm);
      if (!procMatch) continue;
      activeProcesses.push({ pid, comm, dbType: rule.dbType, ...(procMatch[1] ? { oracleSid: procMatch[1] } : {}) });
      break;
    }
  }
  const seenPorts = new Map<number, { address: string; port: number; inferredDbType: string | null }>();
  for (const line of ssStdout.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const portMatch = /:(\d+)$/.exec(cols[3]);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const address = cols[3].slice(0, cols[3].length - portMatch[0].length) || '*';
    const isLoopback = (addr: string) => addr.startsWith('127.') || addr === '[::1]' || addr === '::1';
    if (!seenPorts.has(port) || (isLoopback(seenPorts.get(port)!.address) && !isLoopback(address))) {
      seenPorts.set(port, { address, port, inferredDbType: DEFAULT_PORT_TO_DB_TYPE[port] ?? null });
    }
  }
  return { activeProcesses, listeningPorts: [...seenPorts.values()].sort((a, b) => a.port - b.port) };
}

export const READONLY_SSH_PRESETS = ['uptime', 'uname', 'free', 'df', 'vmstat', 'ss_listen', 'ps_top', 'systemctl_status', 'journalctl_tail'] as const;
export type ReadonlySshPreset = typeof READONLY_SSH_PRESETS[number];

const FIXED_SSH_COMMANDS: Partial<Record<ReadonlySshPreset, string>> = {
  uptime: 'LC_ALL=C LANG=C uptime', uname: 'LC_ALL=C LANG=C uname -a', free: 'LC_ALL=C LANG=C free -m',
  df: 'LC_ALL=C LANG=C df -hP', vmstat: 'LC_ALL=C LANG=C vmstat 1 2', ss_listen: 'LC_ALL=C LANG=C ss -lntH',
};
const PRESET_SET = new Set<string>(READONLY_SSH_PRESETS);
const JOURNAL_PRIORITIES = new Set(['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info']);
const PS_SORTS = new Set(['cpu', 'mem']);
const UNIT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9@_.-]{0,127}$/;
const DISALLOWED_UNIT_SUFFIX_RE = /\.(slice|scope|mount|automount|swap|device|path|snapshot)$/i;
const STABLE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,80}$/;
const DEFAULT_DIAGNOSTIC_MAX_ROWS = 20, MAX_DIAGNOSTIC_ROWS = 100;
const DEFAULT_SSH_TIMEOUT_MS = 5_000, MIN_SSH_TIMEOUT_MS = 1_000, MAX_SSH_TIMEOUT_MS = 10_000, SSH_UPSTREAM_MAX_BYTES = 32 * 1024;

function actorCanManageServer(actor: ActorContext, serverId: number): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.serverIds.includes(serverId)) return false;
  return actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin') || hasPermission(new Set(actor.permissions), 'servers:manage');
}

function guardServerExecuteActor(args: Record<string, unknown>, context: ToolExecutionContext | undefined, allowedKeys: ReadonlySet<string>): { actor: ActorContext; serverId: number } | { error: ToolResult } {
  const guarded = guardCrudActor(args, context, {
    allowCredentialRef: false,
    credentialMessage: '禁止向服务器只读诊断/SSH 工具传递任何凭据或敏感参数',
    credentialNextActions: ['工具自动使用已纳管服务器的加密凭据和主机密钥校验，无需传递凭据'],
    serviceDeniedMessage: '服务主体禁止直接调用服务器直连诊断或 SSH 工具',
  });
  if ('error' in guarded) return guarded;
  for (const key of Object.keys(args)) if (!allowedKeys.has(key)) return { error: invalidArg(`不支持的参数字段：${key}`) };
  if (!isPositiveInt(args.serverId)) return { error: invalidArg('serverId 必须为正整数') };
  if (!actorCanManageServer(guarded.actor, args.serverId)) return { error: toolError('当前账号缺少该服务器的管理权限', 'RESOURCE_FORBIDDEN') };
  return { actor: guarded.actor, serverId: args.serverId };
}

function stableErrorCode(error: unknown, fallback: string): string {
  const raw = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : error instanceof Error ? error.message : String(error);
  return STABLE_ERROR_CODE_RE.test(raw) ? raw : fallback;
}

const scrubSshOutput = (raw: string): string => redactSensitiveText(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
const isValidUnitName = (v: unknown): v is string => typeof v === 'string' && UNIT_PATTERN.test(v) && /[a-zA-Z]/.test(v) && !v.includes('..') && !DISALLOWED_UNIT_SUFFIX_RE.test(v);

export type BuiltReadonlySshCommand =
  | { ok: true; preset: ReadonlySshPreset; command: string; timeoutMs: number }
  | { ok: false; errorCode: string; message: string };

export function buildReadonlySshCommand(args: Record<string, unknown>): BuiltReadonlySshCommand {
  const preset = args.preset;
  if (typeof preset !== 'string' || !PRESET_SET.has(preset)) {
    return { ok: false, errorCode: 'SSH_PRESET_INVALID', message: `preset 必须为白名单之一：${READONLY_SSH_PRESETS.join(', ')}` };
  }
  const typedPreset = preset as ReadonlySshPreset;
  const timeoutMs = args.timeoutMs === undefined ? DEFAULT_SSH_TIMEOUT_MS : args.timeoutMs;
  if (!isPositiveInt(timeoutMs) || timeoutMs < MIN_SSH_TIMEOUT_MS || timeoutMs > MAX_SSH_TIMEOUT_MS) {
    return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: `timeoutMs 必须为 ${MIN_SSH_TIMEOUT_MS}-${MAX_SSH_TIMEOUT_MS} 之间的整数` };
  }
  const disallow = (keys: readonly string[]) => {
    const bad = keys.find((k) => args[k] !== undefined);
    return bad ? { ok: false as const, errorCode: 'INVALID_ARGUMENTS', message: `preset=${typedPreset} 不支持参数 ${bad}` } : null;
  };
  if (FIXED_SSH_COMMANDS[typedPreset]) {
    return disallow(['sort', 'unit', 'priority', 'since_minutes', 'lines']) ?? { ok: true, preset: typedPreset, command: FIXED_SSH_COMMANDS[typedPreset]!, timeoutMs };
  }
  if (typedPreset === 'ps_top') {
    const rej = disallow(['unit', 'priority', 'since_minutes']);
    if (rej) return rej;
    const sort = args.sort === undefined ? 'cpu' : args.sort;
    if (typeof sort !== 'string' || !PS_SORTS.has(sort)) return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'ps_top 的 sort 必须为 cpu 或 mem' };
    const lines = args.lines === undefined ? 15 : args.lines;
    if (!isPositiveInt(lines) || lines > 30) return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'ps_top 的 lines 必须为 1-30 之间的整数' };
    return { ok: true, preset: typedPreset, command: `LC_ALL=C LANG=C ps -eo pid=,comm=,pcpu=,pmem=,etime= --sort=${sort === 'mem' ? '-pmem' : '-pcpu'} | head -n ${lines}`, timeoutMs };
  }
  if (typedPreset === 'systemctl_status') {
    const rej = disallow(['sort', 'priority', 'since_minutes', 'lines']);
    if (rej) return rej;
    if (!isValidUnitName(args.unit)) return { ok: false, errorCode: 'SSH_UNIT_INVALID', message: 'systemctl_status 的 unit 必须为合法服务单元名（含字母、禁止纯数字 PID、.slice/.scope 及 Shell 元字符）' };
    return { ok: true, preset: typedPreset, command: `LC_ALL=C LANG=C systemctl show --no-pager --property=Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStartTimestamp,Result,NRestarts -- '${args.unit}'`, timeoutMs };
  }
  const rej = disallow(['sort']);
  if (rej) return rej;
  let unitFlag = '';
  if (args.unit !== undefined) {
    if (!isValidUnitName(args.unit)) return { ok: false, errorCode: 'SSH_UNIT_INVALID', message: 'journalctl_tail 的 unit 必须为合法服务单元名（含字母、禁止纯数字 PID、.slice/.scope 及 Shell 元字符）' };
    unitFlag = ` --unit='${args.unit}'`;
  }
  const priority = args.priority === undefined ? 'info' : args.priority;
  if (typeof priority !== 'string' || !JOURNAL_PRIORITIES.has(priority)) return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'journalctl_tail 的 priority 必须为 emerg|alert|crit|err|warning|notice|info' };
  const sinceMinutes = args.since_minutes === undefined ? 15 : args.since_minutes;
  if (!isPositiveInt(sinceMinutes) || sinceMinutes > 60) return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'journalctl_tail 的 since_minutes 必须为 1-60 之间的整数' };
  const lines = args.lines === undefined ? 50 : args.lines;
  if (!isPositiveInt(lines) || lines > 100) return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'journalctl_tail 的 lines 必须为 1-100 之间的整数' };
  return { ok: true, preset: typedPreset, command: `LC_ALL=C LANG=C journalctl --no-pager --quiet --since="-${sinceMinutes} minutes" --lines=${lines} --priority=${priority}${unitFlag}`, timeoutMs };
}

function projectDiagnosticsSections(diagnostics: ServerDiagnostics, sectionName: DiagnosticSectionKey | undefined, maxRows: number) {
  const sections: Record<string, unknown> = {}, sectionCounts: Record<string, number> = {};
  let anyTruncated = Boolean(diagnostics.truncated);
  for (const name of (sectionName ? [sectionName] : DIAGNOSTIC_SECTIONS)) {
    const src = diagnostics.sections[name], orig = Array.isArray(src.items) ? src.items : [], sliced = orig.slice(0, maxRows);
    const truncated = Boolean(src.truncated) || sliced.length < orig.length;
    if (truncated) anyTruncated = true;
    sections[name] = { quality: src.quality, ...(src.reason ? { reason: src.reason } : {}), truncated, totalItems: orig.length, items: sliced };
    sectionCounts[name] = sliced.length;
  }
  return { sections, sectionCounts, anyTruncated };
}

export const collectServerDiagnosticsTool: AnyAgentTool = {
  name: 'collect_server_diagnostics',
  description: '通过固定 7 条只读命令实时采集指定 Linux 服务器的运行诊断快照（服务状态、监听端口、Top 进程、近期告警日志、网卡错包；无自由命令入参，受 16 KiB 结果预算约束）',
  parameters: {
    type: 'object',
    properties: {
      serverId: { type: 'number', description: '目标服务器 ID（正整数）' },
      section: { type: 'string', description: '可选：仅返回指定诊断分组（services/listeningPorts/topProcesses/systemLogs/interfaceErrors）', enum: [...DIAGNOSTIC_SECTIONS] },
      maxRows: { type: 'number', description: '每个分组最多返回条数（1-100，默认 20）', default: DEFAULT_DIAGNOSTIC_MAX_ROWS },
    },
    required: ['serverId'],
  },
  group: GROUP, requiresApproval: false, dangerLevel: 2, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardServerExecuteActor(args, context, ALLOWED_COLLECT_KEYS);
    if ('error' in guarded) return guarded.error;
    let sectionName: DiagnosticSectionKey | undefined;
    if (args.section !== undefined) {
      if (typeof args.section !== 'string' || !(DIAGNOSTIC_SECTIONS as readonly string[]).includes(args.section)) return toolError('section 必须为合法诊断分组名称', 'SECTION_INVALID');
      sectionName = args.section as DiagnosticSectionKey;
    }
    const maxRows = args.maxRows === undefined ? DEFAULT_DIAGNOSTIC_MAX_ROWS : args.maxRows;
    if (!isPositiveInt(maxRows) || maxRows > MAX_DIAGNOSTIC_ROWS) return invalidArg(`maxRows 必须为 1-${MAX_DIAGNOSTIC_ROWS} 之间的整数`);

    const startedAt = Date.now();
    let diagnostics: ServerDiagnostics;
    try { diagnostics = await serverDiagnosticService.collectDiagnostics(guarded.serverId); }
    catch (error) {
      const code = stableErrorCode(error, 'DIAGNOSTIC_COLLECTION_FAILED');
      return toolError(`实时采集服务器诊断失败：${code}`, code, {
        details: { serverId: guarded.serverId, durationMs: Date.now() - startedAt },
        next_actions: [code === 'SERVER_CREDENTIALS_UNAVAILABLE' ? '请先为目标服务器补全有效 SSH 凭据后再执行实时诊断' : '核对目标服务器 SSH 连通性、主机密钥信任及系统类型后重试'],
      });
    }
    const durationMs = Date.now() - startedAt;
    const rowCaps = [maxRows, 10, 5, 2, 1].filter((c, i, arr) => c <= maxRows && arr.indexOf(c) === i);
    for (let i = 0; i < rowCaps.length; i++) {
      const proj = projectDiagnosticsSections(diagnostics, sectionName, rowCaps[i]!), truncated = proj.anyTruncated || i > 0;
      const candidate: ToolResult = {
        success: true, status: diagnostics.quality === 'good' && !truncated ? 'success' : 'warning',
        data: { serverId: diagnostics.serverId, osType: diagnostics.osType, collectedAt: diagnostics.collectedAt, expiresAt: diagnostics.expiresAt, quality: diagnostics.quality, truncated, budgetTruncated: i > 0, section: sectionName ?? 'all', sections: proj.sections, sectionCounts: proj.sectionCounts, gaps: diagnostics.gaps, durationMs },
        summary: `已实时采集服务器 #${diagnostics.serverId} 诊断信息（quality=${diagnostics.quality}${truncated ? '，已截断' : ''}，耗时 ${durationMs}ms）`,
        details: { serverId: diagnostics.serverId, osType: diagnostics.osType, quality: diagnostics.quality, truncated, budgetTruncated: i > 0, sectionCounts: proj.sectionCounts, gapCount: diagnostics.gaps.length, durationMs },
        next_actions: truncated && !sectionName ? ['部分诊断分组已截断；可传入 section（如 systemLogs/topProcesses）单独查看明细'] : [],
      };
      if (fitsChatToolResultBudget('collect_server_diagnostics', candidate, context?.policyDecision)) return candidate;
    }
    return buildOversizedChatToolResult('collect_server_diagnostics', 'SERVER_DIAGNOSTICS_RESULT_TOO_LARGE', '服务器诊断结果超出 16 KiB 工具返回上限', ['请指定单一 section（如 services、topProcesses、systemLogs）并调小 maxRows 后重试'], context?.policyDecision);
  },
};

export const executeSshReadonlyTool: AnyAgentTool = {
  name: 'execute_ssh_readonly',
  description: '在指定已纳管 Linux 服务器上执行严格白名单内的只读 SSH 诊断命令（仅支持 uptime/uname/free/df/vmstat/ss_listen/ps_top/systemctl_status/journalctl_tail；零自由命令与元字符，超时上限 10 秒，自动脱敏并受 16 KiB 预算约束）',
  parameters: {
    type: 'object',
    properties: {
      serverId: { type: 'number', description: '目标服务器 ID（正整数）' },
      preset: { type: 'string', description: '白名单只读命令预设', enum: [...READONLY_SSH_PRESETS] },
      sort: { type: 'string', description: '仅 preset=ps_top 可用：排序字段（cpu 或 mem，默认 cpu）', enum: ['cpu', 'mem'] },
      unit: { type: 'string', description: '仅 preset=systemctl_status（必填）或 journalctl_tail（可选）可用：systemd 服务单元名' },
      priority: { type: 'string', description: '仅 preset=journalctl_tail 可用：日志最低级别', enum: ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info'] },
      since_minutes: { type: 'number', description: '仅 preset=journalctl_tail 可用：回溯分钟数（1-60，默认 15）' },
      lines: { type: 'number', description: '仅 preset=ps_top（1-30，默认 15）或 journalctl_tail（1-100，默认 50）可用：返回行数' },
      timeoutMs: { type: 'number', description: '命令超时毫秒数（1000-10000，默认 5000）', default: DEFAULT_SSH_TIMEOUT_MS },
    },
    required: ['serverId', 'preset'],
  },
  group: GROUP, requiresApproval: false, dangerLevel: 2, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardServerExecuteActor(args, context, ALLOWED_SSH_KEYS);
    if ('error' in guarded) return guarded.error;
    const built = buildReadonlySshCommand(args);
    if ('errorCode' in built) return toolError(built.message, built.errorCode);

    let server: Awaited<ReturnType<typeof serverDatabaseService.getServerById>>;
    try { server = await serverDatabaseService.getServerById(guarded.serverId); }
    catch { return toolError('无法读取服务器配置', 'SERVER_LOOKUP_UNAVAILABLE'); }
    if (!server) return toolError('目标服务器不存在', 'SERVER_NOT_FOUND');
    if (!isSupportedServerOs(server.os_type)) return toolError('目标服务器操作系统不支持 Linux 只读 SSH 预设', 'HOST_OS_UNSUPPORTED');

    let credentials: Awaited<ReturnType<typeof serverDatabaseService.getDecryptedCredentials>>;
    try { credentials = await serverDatabaseService.getDecryptedCredentials(guarded.serverId); }
    catch { return toolError('无法读取服务器 SSH 凭据', 'SERVER_CREDENTIALS_UNAVAILABLE'); }
    const secretValue = credentials ? (server.credential_type === 'password' ? credentials.password : credentials.privateKey) : undefined;
    if (!credentials || !secretValue) {
      return toolError('目标服务器缺少可用的 SSH 凭据', 'SERVER_CREDENTIALS_UNAVAILABLE', { next_actions: ['请先在服务器配置中补全有效 SSH 凭据'] });
    }

    const startedAt = Date.now();
    let client: Client | null = null, fatal = false;
    try {
      client = await sshSessionPool.getConnection(server.host, server.port, credentials.username, server.credential_type, secretValue, server.host_key_fingerprint, server.ssh_trust_mode);
      const [execResult] = await sshSessionPool.execCommands(client, [built.command], { timeoutMs: built.timeoutMs, maxOutputBytes: SSH_UPSTREAM_MAX_BYTES });
      if (!execResult || (execResult.exitCode === null && execResult.signal === null)) {
        fatal = true;
        return toolError('SSH 命令协议响应异常', 'SSH_COMMAND_PROTOCOL_ERROR', { details: { serverId: guarded.serverId, preset: built.preset, durationMs: Date.now() - startedAt } });
      }
      const durationMs = Date.now() - startedAt, cleanStdout = scrubSshOutput(execResult.stdout), cleanStderr = scrubSshOutput(execResult.stderr);
      const stdoutBytes = Buffer.byteLength(cleanStdout, 'utf8'), stderrBytes = Buffer.byteLength(cleanStderr, 'utf8'), upstreamTruncated = Boolean(execResult.truncated);
      const buildSshResult = (stdoutText: string, stderrText: string, budgetTruncated: boolean): ToolResult => {
        const outputTruncated = upstreamTruncated || budgetTruncated;
        return {
          success: true, status: execResult.exitCode === 0 && !outputTruncated ? 'success' : 'warning',
          data: { serverId: guarded.serverId, preset: built.preset, exitCode: execResult.exitCode, signal: execResult.signal, stdout: stdoutText, stderr: stderrText, stdoutBytes, stderrBytes, outputTruncated, durationMs },
          summary: `服务器 #${guarded.serverId} 只读命令 ${built.preset} 执行完成（exitCode=${execResult.exitCode ?? 'null'}${outputTruncated ? '，输出已截断' : ''}，耗时 ${durationMs}ms）`,
          details: { serverId: guarded.serverId, preset: built.preset, exitCode: execResult.exitCode, signal: execResult.signal, outputTruncated, stdoutBytes, stderrBytes, durationMs },
          next_actions: outputTruncated ? ['输出已按预算截断；可减少 lines 或缩小 since_minutes 后重试'] : [],
        };
      };
      const full = buildSshResult(cleanStdout, cleanStderr, false);
      if (fitsChatToolResultBudget('execute_ssh_readonly', full, context?.policyDecision)) return full;
      for (const totalBudget of [10 * 1024, 6 * 1024, 3 * 1024, 1024, 256]) {
        const stderrCap = Math.min(stderrBytes, Math.floor(totalBudget / 4));
        const out = truncateUtf8Text(cleanStdout, Math.max(0, totalBudget - stderrCap)), err = truncateUtf8Text(cleanStderr, stderrCap);
        const candidate = buildSshResult(out.text, err.text, out.truncated || err.truncated);
        if (fitsChatToolResultBudget('execute_ssh_readonly', candidate, context?.policyDecision)) return candidate;
      }
      return buildOversizedChatToolResult('execute_ssh_readonly', 'SSH_OUTPUT_TOO_LARGE', 'SSH 命令输出超出 16 KiB 工具返回上限', ['请调小 lines 或 since_minutes 后重试'], context?.policyDecision);
    } catch (error) {
      if (isFatalSshCommandError(error)) fatal = true;
      const code = stableErrorCode(error, 'SSH_READONLY_EXECUTION_FAILED');
      return toolError(`执行只读 SSH 命令失败：${code}`, code, {
        details: { serverId: guarded.serverId, preset: built.preset, durationMs: Date.now() - startedAt },
        next_actions: ['核对服务器 SSH 连通性、超时配置及主机密钥信任状态后重试'],
      });
    } finally {
      if (client) (fatal ? sshSessionPool.closeConnection(client) : sshSessionPool.releaseConnection(client));
    }
  },
};

export const discoverHostDatabasesTool: AnyAgentTool = {
  name: 'slide_discover_host_databases',
  description: '在指定已纳管 Linux 服务器上执行只读白名单命令（ss -lntH 与 ps -eo pid=,comm=，零配置文件读取与 argv 暴露），识别本机运行的数据库进程（MySQL/PostgreSQL/Oracle/达梦/Redis/MongoDB）、Oracle SID 与监听端口，并标注是否已被 Slide 纳管',
  parameters: {
    type: 'object',
    properties: {
      serverId: { type: 'number', description: '目标已纳管服务器 ID（正整数）' },
      timeoutMs: { type: 'number', description: '命令超时毫秒数（1000-10000，默认 5000）', default: DEFAULT_SSH_TIMEOUT_MS },
    },
    required: ['serverId'],
  },
  group: GROUP, requiresApproval: false, dangerLevel: 2, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardServerExecuteActor(args, context, ALLOWED_DISCOVER_HOST_DB_KEYS);
    if ('error' in guarded) return guarded.error;
    const timeoutMs = args.timeoutMs === undefined ? DEFAULT_SSH_TIMEOUT_MS : args.timeoutMs;
    if (!isPositiveInt(timeoutMs) || timeoutMs < MIN_SSH_TIMEOUT_MS || timeoutMs > MAX_SSH_TIMEOUT_MS) {
      return invalidArg(`timeoutMs 必须为 ${MIN_SSH_TIMEOUT_MS}-${MAX_SSH_TIMEOUT_MS} 之间的整数`);
    }
    let server: Awaited<ReturnType<typeof serverDatabaseService.getServerById>>;
    try { server = await serverDatabaseService.getServerById(guarded.serverId); }
    catch { return toolError('无法读取服务器配置', 'SERVER_LOOKUP_UNAVAILABLE'); }
    if (!server) return toolError('目标服务器不存在', 'SERVER_NOT_FOUND');
    if (!isSupportedServerOs(server.os_type)) return toolError('目标服务器操作系统不支持 Linux 只读数据库盘点', 'HOST_OS_UNSUPPORTED');
    let credentials: Awaited<ReturnType<typeof serverDatabaseService.getDecryptedCredentials>>;
    try { credentials = await serverDatabaseService.getDecryptedCredentials(guarded.serverId); }
    catch { return toolError('无法读取服务器 SSH 凭据', 'SERVER_CREDENTIALS_UNAVAILABLE'); }
    const secretValue = credentials ? (server.credential_type === 'password' ? credentials.password : credentials.privateKey) : undefined;
    if (!credentials || !secretValue) {
      return toolError('目标服务器缺少可用的 SSH 凭据', 'SERVER_CREDENTIALS_UNAVAILABLE', { next_actions: ['请先在服务器配置中补全有效 SSH 凭据'] });
    }
    let client: Client | null = null, fatal = false;
    try {
      client = await sshSessionPool.getConnection(server.host, server.port, credentials.username, server.credential_type, secretValue, server.host_key_fingerprint, server.ssh_trust_mode);
      const [ssRes, psRes] = await sshSessionPool.execCommands(client, ['LC_ALL=C LANG=C ss -lntH', 'LC_ALL=C LANG=C ps -eo pid=,comm='], { timeoutMs, maxOutputBytes: SSH_UPSTREAM_MAX_BYTES });
      if (!ssRes || !psRes || (ssRes.exitCode === null && ssRes.signal === null) || (psRes.exitCode === null && psRes.signal === null)) {
        fatal = true;
        return toolError('SSH 命令协议响应异常', 'SSH_COMMAND_PROTOCOL_ERROR', { details: { serverId: guarded.serverId } });
      }
      if (ssRes.exitCode !== 0 || psRes.exitCode !== 0) {
        return toolError(
          `主机数据库盘点命令执行失败（ss exit=${ssRes.exitCode ?? 'null'}, ps exit=${psRes.exitCode ?? 'null'}）`,
          'HOST_DB_DISCOVERY_COMMAND_FAILED',
          {
            details: { serverId: guarded.serverId, ssExitCode: ssRes.exitCode, psExitCode: psRes.exitCode },
            next_actions: ['确认目标 Linux 主机已安装 iproute2（ss）与 procps（ps）且当前只读账号具备执行权限'],
          },
        );
      }
      const parsed = parseHostDatabaseDiscoveryOutput(scrubSshOutput(ssRes.stdout), scrubSshOutput(psRes.stdout));
      const activeDbTypes = new Set(parsed.activeProcesses.map((p) => p.dbType));
      const oracleSids = [...new Set(parsed.activeProcesses.map((p) => p.oracleSid).filter((s): s is string => Boolean(s)))];
      let existingInstances: Awaited<ReturnType<typeof instanceDatabaseService.getManagedInstances>> = [];
      let inventoryCorrelationUnavailable = false;
      try { existingInstances = await instanceDatabaseService.getManagedInstances(); }
      catch { inventoryCorrelationUnavailable = true; }
      const visibleByPort = new Map<number, { id: number; name: string; dbType: string }>();
      const serverHostLower = server.host.trim().toLowerCase();
      for (const inst of existingInstances) {
        if (!canReadResource(guarded.actor, { type: 'instance', id: inst.id })) continue;
        if (inst.host.trim().toLowerCase() === serverHostLower) visibleByPort.set(inst.port, { id: inst.id, name: inst.name, dbType: inst.db_type });
      }
      const candidates = parsed.listeningPorts
        .filter((entry) => entry.inferredDbType !== null || (activeDbTypes.size > 0 && entry.port >= 1024 && entry.port !== server.port))
        .slice(0, 64)
        .map((entry) => {
          const managed = visibleByPort.get(entry.port);
          const dbType = entry.inferredDbType ?? (activeDbTypes.size === 1 ? [...activeDbTypes][0]! : 'unknown');
          return {
            host: server.host, port: entry.port, listenAddress: entry.address, databaseType: dbType,
            confirmedByProcess: dbType !== 'unknown' && activeDbTypes.has(dbType),
            ...(dbType === 'oracle' && oracleSids.length === 1 ? { databaseName: oracleSids[0] } : {}),
            alreadyManaged: Boolean(managed),
            ...(managed ? { managedInstanceId: managed.id, managedInstanceName: managed.name } : {}),
          };
        });
      const knownCandidates = candidates.filter((c) => c.databaseType !== 'unknown' || c.alreadyManaged);
      const unmanaged = knownCandidates.filter((c) => !c.alreadyManaged);
      const otherListening = candidates.filter((c) => c.databaseType === 'unknown' && !c.alreadyManaged).slice(0, 20);
      const buildDiscoveryResult = (procCap: number, candCap: number, otherCap: number): ToolResult => {
        const processesTruncated = parsed.activeProcesses.length > procCap;
        const candidatesTruncated = knownCandidates.length > candCap;
        return {
          success: true,
          status: inventoryCorrelationUnavailable || processesTruncated || candidatesTruncated ? 'warning' : 'success',
          data: {
            serverId: guarded.serverId, host: server.host,
            activeDatabaseProcesses: parsed.activeProcesses.slice(0, procCap),
            ...(processesTruncated ? { totalActiveDatabaseProcesses: parsed.activeProcesses.length, processesTruncated: true } : {}),
            oracleSids,
            discoveredDatabases: knownCandidates.slice(0, candCap),
            otherListeningPorts: otherListening.slice(0, otherCap),
            ...(inventoryCorrelationUnavailable ? { inventoryCorrelation: 'unavailable' } : {}),
          },
          summary: `服务器 ${server.host} (#${guarded.serverId}) 盘点完成：检测到 ${parsed.activeProcesses.length} 个数据库进程、${knownCandidates.length} 个数据库候选端口（${inventoryCorrelationUnavailable ? '资产库核对不可用' : `其中 ${unmanaged.length} 个未纳管`}）`,
          details: { serverId: guarded.serverId, processCount: parsed.activeProcesses.length, candidateCount: knownCandidates.length, unmanagedCount: unmanaged.length, ...(inventoryCorrelationUnavailable ? { inventoryCorrelationUnavailable: true } : {}) },
          next_actions: unmanaged.length > 0 ? ['可使用 slide_batch_add_databases 批量纳管未纳管的数据库实例（通过 Chat 锁形按钮安全签发一次性 credential_ref）'] : [],
        };
      };
      for (const [procCap, candCap, otherCap] of [[64, 64, 20], [32, 32, 10], [16, 16, 0], [8, 8, 0]] as const) {
        const candidate = buildDiscoveryResult(procCap, candCap, otherCap);
        if (fitsChatToolResultBudget('slide_discover_host_databases', candidate, context?.policyDecision)) return candidate;
      }
      return buildOversizedChatToolResult('slide_discover_host_databases', 'HOST_DB_DISCOVERY_RESULT_TOO_LARGE', '主机数据库盘点结果超出 16 KiB 工具返回上限', ['请通过 execute_ssh_readonly 的 ss_listen 预设分段核对端口'], context?.policyDecision);
    } catch (error) {
      if (isFatalSshCommandError(error)) fatal = true;
      const code = stableErrorCode(error, 'HOST_DB_DISCOVERY_FAILED');
      return toolError(`主机数据库盘点失败：${code}`, code, {
        details: { serverId: guarded.serverId },
        next_actions: ['核对服务器 SSH 连通性、超时配置及主机密钥信任状态后重试'],
      });
    } finally {
      if (client) (fatal ? sshSessionPool.closeConnection(client) : sshSessionPool.releaseConnection(client));
    }
  },
};

export const sshReadonlyTools = [collectServerDiagnosticsTool, executeSshReadonlyTool, discoverHostDatabasesTool];
toolCatalog.registerAll(sshReadonlyTools);
