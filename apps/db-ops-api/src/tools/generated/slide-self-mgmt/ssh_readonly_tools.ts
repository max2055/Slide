/**
 * Controlled Read-Only Server Diagnostic & Preset SSH Agent Tools (PR 4 / #1186)
 *
 * 1. `collect_server_diagnostics` (execute / never): reuses `serverDiagnosticService.collectDiagnostics`
 *    fixed 7-command read-only profile with section filtering and 16 KiB budget.
 * 2. `execute_ssh_readonly` (execute / never): strictly typed preset allowlist with zero shell
 *    metacharacters, zero arbitrary file reads, zero process argv exposure (`ps -eo comm=`,
 *    `ss -lntH`), `sshSessionPool` target/host-key verification, 32 KiB upstream cap,
 *    `redactSensitiveText`, and 16 KiB Chat budget.
 *
 * Both tools require `servers:manage`, reject `service` actors, honor `resourceBoundary.serverIds`,
 * disallow plaintext credentials/`credential_ref`, and are excluded from Cron (`effect: 'execute'`).
 */

import type { Client } from 'ssh2';
import type { ActorContext } from '../../../auth/actor-context.js';
import { hasPermission } from '../../../auth/require-permission.js';
import { isFatalSshCommandError } from '../../../linux-host-evidence-service.js';
import { redactSensitiveText } from '../../../security/log-redaction.js';
import { serverDatabaseService } from '../../../server-database-service.js';
import {
  serverDiagnosticService,
  type ServerDiagnostics,
} from '../../../server-diagnostic-service.js';
import { isSupportedServerOs } from '../../../server-os-profile.js';
import sshSessionPool from '../../../ssh-session-pool.js';
import { toolCatalog } from '../../catalog.js';
import { rejectPlaintextCredentialArgs } from '../../credential-guard.js';
import {
  buildOversizedChatToolResult,
  fitsChatToolResultBudget,
  truncateUtf8Text,
} from '../../tool-result-budget.js';
import type { AnyAgentTool, ToolExecutionContext, ToolResult } from '../../types.js';

const GROUP = 'slide_self_mgmt';
const DIAGNOSTIC_SECTIONS = ['services', 'listeningPorts', 'topProcesses', 'systemLogs', 'interfaceErrors'] as const;
type DiagnosticSectionKey = typeof DIAGNOSTIC_SECTIONS[number];

const ALLOWED_COLLECT_KEYS = new Set(['serverId', 'section', 'maxRows']);
const ALLOWED_SSH_KEYS = new Set(['serverId', 'preset', 'sort', 'unit', 'priority', 'since_minutes', 'lines', 'timeoutMs']);

export const READONLY_SSH_PRESETS = [
  'uptime',
  'uname',
  'free',
  'df',
  'vmstat',
  'ss_listen',
  'ps_top',
  'systemctl_status',
  'journalctl_tail',
] as const;
export type ReadonlySshPreset = typeof READONLY_SSH_PRESETS[number];

const PRESET_SET = new Set<string>(READONLY_SSH_PRESETS);
const JOURNAL_PRIORITIES = new Set(['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info']);
const PS_SORTS = new Set(['cpu', 'mem']);
const UNIT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9@_.-]{0,127}$/;
const DISALLOWED_UNIT_SUFFIX_RE = /\.(slice|scope|mount|automount|swap|device|path|snapshot)$/i;
const STABLE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,80}$/;

const DEFAULT_DIAGNOSTIC_MAX_ROWS = 20;
const MAX_DIAGNOSTIC_ROWS = 100;
const DEFAULT_SSH_TIMEOUT_MS = 5_000;
const MIN_SSH_TIMEOUT_MS = 1_000;
const MAX_SSH_TIMEOUT_MS = 10_000;
const SSH_UPSTREAM_MAX_BYTES = 32 * 1024;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function actorCanManageServer(actor: ActorContext, serverId: number): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.serverIds.includes(serverId)) return false;
  const isAdmin = actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin');
  if (isAdmin) return true;
  return hasPermission(new Set(actor.permissions), 'servers:manage');
}

function guardServerExecuteActor(
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  allowedKeys: ReadonlySet<string>,
): { actor: ActorContext; serverId: number } | { error: ToolResult } {
  const credentialViolation = rejectPlaintextCredentialArgs(args, {
    allowCredentialRef: false,
    message: '禁止向服务器只读诊断/SSH 工具传递任何凭据或敏感参数',
    nextActions: ['工具自动使用已纳管服务器的加密凭据和主机密钥校验，无需传递凭据'],
  });
  if (credentialViolation) return { error: credentialViolation };

  if (!context?.actor) {
    return { error: { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' } };
  }
  if (context.actor.principalKind === 'service') {
    return { error: { success: false, status: 'error', error: '服务主体禁止直接调用服务器直连诊断或 SSH 工具', errorCode: 'SERVICE_ACTOR_DENIED' } };
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      return { error: { success: false, status: 'error', error: `不支持的参数字段：${key}`, errorCode: 'INVALID_ARGUMENTS' } };
    }
  }
  if (!isPositiveSafeInt(args.serverId)) {
    return { error: { success: false, status: 'error', error: 'serverId 必须为正整数', errorCode: 'INVALID_ARGUMENTS' } };
  }
  if (!actorCanManageServer(context.actor, args.serverId)) {
    return { error: { success: false, status: 'error', error: '当前账号缺少该服务器的管理权限', errorCode: 'RESOURCE_FORBIDDEN' } };
  }
  return { actor: context.actor, serverId: args.serverId };
}

function stableErrorCode(error: unknown, fallback: string): string {
  const raw = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : error instanceof Error ? error.message : String(error);
  return STABLE_ERROR_CODE_RE.test(raw) ? raw : fallback;
}

function scrubSshOutput(raw: string): string {
  // Preserve \n, \r, \t for readability; strip other control chars and redact secrets.
  return redactSensitiveText(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
}

function isValidUnitName(value: unknown): value is string {
  return typeof value === 'string'
    && UNIT_PATTERN.test(value)
    && /[a-zA-Z]/.test(value)
    && !value.includes('..')
    && !DISALLOWED_UNIT_SUFFIX_RE.test(value);
}

export type BuiltReadonlySshCommand =
  | { ok: true; preset: ReadonlySshPreset; command: string; timeoutMs: number }
  | { ok: false; errorCode: string; message: string };

/**
 * Pure, deterministic builder for allowlisted read-only SSH commands.
 * Strictly forbids shell metacharacters, arbitrary file paths, `env`, `cat`, `find`,
 * `ps eww`/`args`, and `ss -p`.
 */
export function buildReadonlySshCommand(args: Record<string, unknown>): BuiltReadonlySshCommand {
  const preset = args.preset;
  if (typeof preset !== 'string' || !PRESET_SET.has(preset)) {
    return {
      ok: false,
      errorCode: 'SSH_PRESET_INVALID',
      message: `preset 必须为白名单之一：${READONLY_SSH_PRESETS.join(', ')}`,
    };
  }
  const typedPreset = preset as ReadonlySshPreset;

  const timeoutMs = args.timeoutMs === undefined ? DEFAULT_SSH_TIMEOUT_MS : args.timeoutMs;
  if (!isPositiveSafeInt(timeoutMs) || timeoutMs < MIN_SSH_TIMEOUT_MS || timeoutMs > MAX_SSH_TIMEOUT_MS) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGUMENTS',
      message: `timeoutMs 必须为 ${MIN_SSH_TIMEOUT_MS}-${MAX_SSH_TIMEOUT_MS} 之间的整数`,
    };
  }

  // Enforce preset-specific parameter allowlists to reject mismatched arguments early.
  const disallow = (keys: readonly string[]) => {
    for (const key of keys) {
      if (args[key] !== undefined) {
        return {
          ok: false as const,
          errorCode: 'INVALID_ARGUMENTS',
          message: `preset=${typedPreset} 不支持参数 ${key}`,
        };
      }
    }
    return null;
  };

  switch (typedPreset) {
    case 'uptime':
    case 'uname':
    case 'free':
    case 'df':
    case 'vmstat':
    case 'ss_listen': {
      const rejected = disallow(['sort', 'unit', 'priority', 'since_minutes', 'lines']);
      if (rejected) return rejected;
      const fixed: Record<typeof typedPreset, string> = {
        uptime: 'LC_ALL=C LANG=C uptime',
        uname: 'LC_ALL=C LANG=C uname -a',
        free: 'LC_ALL=C LANG=C free -m',
        df: 'LC_ALL=C LANG=C df -hP',
        vmstat: 'LC_ALL=C LANG=C vmstat 1 2',
        ss_listen: 'LC_ALL=C LANG=C ss -lntH',
      };
      return { ok: true, preset: typedPreset, command: fixed[typedPreset], timeoutMs };
    }
    case 'ps_top': {
      const rejected = disallow(['unit', 'priority', 'since_minutes']);
      if (rejected) return rejected;
      const sort = args.sort === undefined ? 'cpu' : args.sort;
      if (typeof sort !== 'string' || !PS_SORTS.has(sort)) {
        return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'ps_top 的 sort 必须为 cpu 或 mem' };
      }
      const lines = args.lines === undefined ? 15 : args.lines;
      if (!isPositiveSafeInt(lines) || lines > 30) {
        return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'ps_top 的 lines 必须为 1-30 之间的整数' };
      }
      const sortFlag = sort === 'mem' ? '-pmem' : '-pcpu';
      return {
        ok: true,
        preset: typedPreset,
        command: `LC_ALL=C LANG=C ps -eo pid=,comm=,pcpu=,pmem=,etime= --sort=${sortFlag} | head -n ${lines}`,
        timeoutMs,
      };
    }
    case 'systemctl_status': {
      const rejected = disallow(['sort', 'priority', 'since_minutes', 'lines']);
      if (rejected) return rejected;
      if (!isValidUnitName(args.unit)) {
        return {
          ok: false,
          errorCode: 'SSH_UNIT_INVALID',
          message: 'systemctl_status 的 unit 必须为合法服务单元名（含字母、禁止纯数字 PID、.slice/.scope 及 Shell 元字符）',
        };
      }
      // Use `systemctl show` with explicit safe properties rather than `systemctl status`
      // so systemd never prints the CGroup process tree / `/proc/<pid>/cmdline` argv.
      return {
        ok: true,
        preset: typedPreset,
        command: `LC_ALL=C LANG=C systemctl show --no-pager --property=Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStartTimestamp,Result,NRestarts -- '${args.unit}'`,
        timeoutMs,
      };
    }
    case 'journalctl_tail': {
      const rejected = disallow(['sort']);
      if (rejected) return rejected;
      let unitFlag = '';
      if (args.unit !== undefined) {
        if (!isValidUnitName(args.unit)) {
          return {
            ok: false,
            errorCode: 'SSH_UNIT_INVALID',
            message: 'journalctl_tail 的 unit 必须为合法服务单元名（含字母、禁止纯数字 PID、.slice/.scope 及 Shell 元字符）',
          };
        }
        unitFlag = ` --unit='${args.unit}'`;
      }
      const priority = args.priority === undefined ? 'info' : args.priority;
      if (typeof priority !== 'string' || !JOURNAL_PRIORITIES.has(priority)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGUMENTS',
          message: 'journalctl_tail 的 priority 必须为 emerg|alert|crit|err|warning|notice|info',
        };
      }
      const priorityFlag = ` --priority=${priority}`;
      const sinceMinutes = args.since_minutes === undefined ? 15 : args.since_minutes;
      if (!isPositiveSafeInt(sinceMinutes) || sinceMinutes > 60) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGUMENTS',
          message: 'journalctl_tail 的 since_minutes 必须为 1-60 之间的整数',
        };
      }
      const lines = args.lines === undefined ? 50 : args.lines;
      if (!isPositiveSafeInt(lines) || lines > 100) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGUMENTS',
          message: 'journalctl_tail 的 lines 必须为 1-100 之间的整数',
        };
      }
      return {
        ok: true,
        preset: typedPreset,
        command: `LC_ALL=C LANG=C journalctl --no-pager --quiet --since="-${sinceMinutes} minutes" --lines=${lines}${priorityFlag}${unitFlag}`,
        timeoutMs,
      };
    }
  }
}

function projectDiagnosticsSections(
  diagnostics: ServerDiagnostics,
  sectionName: DiagnosticSectionKey | undefined,
  maxRows: number,
): {
  sections: Record<string, unknown>;
  sectionCounts: Record<string, number>;
  anyTruncated: boolean;
} {
  const names: readonly DiagnosticSectionKey[] = sectionName ? [sectionName] : DIAGNOSTIC_SECTIONS;
  const sections: Record<string, unknown> = {};
  const sectionCounts: Record<string, number> = {};
  let anyTruncated = Boolean(diagnostics.truncated);

  for (const name of names) {
    const src = diagnostics.sections[name];
    const originalItems = Array.isArray(src.items) ? src.items : [];
    const sliced = originalItems.slice(0, maxRows);
    const sectionTruncated = Boolean(src.truncated) || sliced.length < originalItems.length;
    if (sectionTruncated) anyTruncated = true;
    sections[name] = {
      quality: src.quality,
      ...(src.reason ? { reason: src.reason } : {}),
      truncated: sectionTruncated,
      totalItems: originalItems.length,
      items: sliced,
    };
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
      section: {
        type: 'string',
        description: '可选：仅返回指定诊断分组（services/listeningPorts/topProcesses/systemLogs/interfaceErrors）',
        enum: [...DIAGNOSTIC_SECTIONS],
      },
      maxRows: {
        type: 'number',
        description: '每个分组最多返回条数（1-100，默认 20）',
        default: DEFAULT_DIAGNOSTIC_MAX_ROWS,
      },
    },
    required: ['serverId'],
  },
  group: GROUP,
  requiresApproval: false,
  dangerLevel: 2,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardServerExecuteActor(args, context, ALLOWED_COLLECT_KEYS);
    if ('error' in guarded) return guarded.error;

    let sectionName: DiagnosticSectionKey | undefined;
    if (args.section !== undefined) {
      if (typeof args.section !== 'string' || !(DIAGNOSTIC_SECTIONS as readonly string[]).includes(args.section)) {
        return { success: false, status: 'error', error: 'section 必须为合法诊断分组名称', errorCode: 'SECTION_INVALID' };
      }
      sectionName = args.section as DiagnosticSectionKey;
    }

    const maxRows = args.maxRows === undefined ? DEFAULT_DIAGNOSTIC_MAX_ROWS : args.maxRows;
    if (!isPositiveSafeInt(maxRows) || maxRows > MAX_DIAGNOSTIC_ROWS) {
      return { success: false, status: 'error', error: `maxRows 必须为 1-${MAX_DIAGNOSTIC_ROWS} 之间的整数`, errorCode: 'INVALID_ARGUMENTS' };
    }

    const startedAt = Date.now();
    let diagnostics: ServerDiagnostics;
    try {
      diagnostics = await serverDiagnosticService.collectDiagnostics(guarded.serverId);
    } catch (error) {
      const code = stableErrorCode(error, 'DIAGNOSTIC_COLLECTION_FAILED');
      return {
        success: false,
        status: 'error',
        error: `实时采集服务器诊断失败：${code}`,
        errorCode: code,
        details: { serverId: guarded.serverId, durationMs: Date.now() - startedAt },
        next_actions: code === 'SERVER_CREDENTIALS_UNAVAILABLE'
          ? ['请先为目标服务器补全有效 SSH 凭据后再执行实时诊断']
          : ['核对目标服务器 SSH 连通性、主机密钥信任及系统类型后重试'],
      };
    }
    const durationMs = Date.now() - startedAt;

    const buildResult = (rowCap: number, budgetTruncated: boolean): ToolResult => {
      const projected = projectDiagnosticsSections(diagnostics, sectionName, rowCap);
      const truncated = projected.anyTruncated || budgetTruncated;
      const nextActions: string[] = [];
      if (truncated && !sectionName) {
        nextActions.push('部分诊断分组已截断；可传入 section（如 systemLogs/topProcesses）单独查看明细');
      }
      return {
        success: true,
        status: diagnostics.quality === 'good' && !truncated ? 'success' : 'warning',
        data: {
          serverId: diagnostics.serverId,
          osType: diagnostics.osType,
          collectedAt: diagnostics.collectedAt,
          expiresAt: diagnostics.expiresAt,
          quality: diagnostics.quality,
          truncated,
          budgetTruncated,
          section: sectionName ?? 'all',
          sections: projected.sections,
          sectionCounts: projected.sectionCounts,
          gaps: diagnostics.gaps,
          durationMs,
        },
        summary: `已实时采集服务器 #${diagnostics.serverId} 诊断信息（quality=${diagnostics.quality}${truncated ? '，已截断' : ''}，耗时 ${durationMs}ms）`,
        details: {
          serverId: diagnostics.serverId,
          osType: diagnostics.osType,
          quality: diagnostics.quality,
          truncated,
          budgetTruncated,
          sectionCounts: projected.sectionCounts,
          gapCount: diagnostics.gaps.length,
          durationMs,
        },
        next_actions: nextActions,
      };
    };

    const rowCaps = [maxRows, 10, 5, 2, 1].filter((cap, idx, arr) => cap <= maxRows && arr.indexOf(cap) === idx);
    for (let i = 0; i < rowCaps.length; i++) {
      const candidate = buildResult(rowCaps[i]!, i > 0);
      if (fitsChatToolResultBudget('collect_server_diagnostics', candidate, context?.policyDecision)) {
        return candidate;
      }
    }

    return buildOversizedChatToolResult(
      'collect_server_diagnostics',
      'SERVER_DIAGNOSTICS_RESULT_TOO_LARGE',
      '服务器诊断结果超出 16 KiB 工具返回上限',
      ['请指定单一 section（如 services、topProcesses、systemLogs）并调小 maxRows 后重试'],
      context?.policyDecision,
    );
  },
};

export const executeSshReadonlyTool: AnyAgentTool = {
  name: 'execute_ssh_readonly',
  description: '在指定已纳管 Linux 服务器上执行严格白名单内的只读 SSH 诊断命令（仅支持 uptime/uname/free/df/vmstat/ss_listen/ps_top/systemctl_status/journalctl_tail；零自由命令与元字符，超时上限 10 秒，自动脱敏并受 16 KiB 预算约束）',
  parameters: {
    type: 'object',
    properties: {
      serverId: { type: 'number', description: '目标服务器 ID（正整数）' },
      preset: {
        type: 'string',
        description: '白名单只读命令预设',
        enum: [...READONLY_SSH_PRESETS],
      },
      sort: {
        type: 'string',
        description: '仅 preset=ps_top 可用：排序字段（cpu 或 mem，默认 cpu）',
        enum: ['cpu', 'mem'],
      },
      unit: {
        type: 'string',
        description: '仅 preset=systemctl_status（必填）或 journalctl_tail（可选）可用：systemd 服务单元名',
      },
      priority: {
        type: 'string',
        description: '仅 preset=journalctl_tail 可用：日志最低级别',
        enum: ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info'],
      },
      since_minutes: {
        type: 'number',
        description: '仅 preset=journalctl_tail 可用：回溯分钟数（1-60，默认 15）',
      },
      lines: {
        type: 'number',
        description: '仅 preset=ps_top（1-30，默认 15）或 journalctl_tail（1-100，默认 50）可用：返回行数',
      },
      timeoutMs: {
        type: 'number',
        description: '命令超时毫秒数（1000-10000，默认 5000）',
        default: DEFAULT_SSH_TIMEOUT_MS,
      },
    },
    required: ['serverId', 'preset'],
  },
  group: GROUP,
  requiresApproval: false,
  dangerLevel: 2,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardServerExecuteActor(args, context, ALLOWED_SSH_KEYS);
    if ('error' in guarded) return guarded.error;

    const built = buildReadonlySshCommand(args);
    if ('errorCode' in built) {
      return { success: false, status: 'error', error: built.message, errorCode: built.errorCode };
    }

    let server: Awaited<ReturnType<typeof serverDatabaseService.getServerById>>;
    try {
      server = await serverDatabaseService.getServerById(guarded.serverId);
    } catch {
      return { success: false, status: 'error', error: '无法读取服务器配置', errorCode: 'SERVER_LOOKUP_UNAVAILABLE' };
    }
    if (!server) {
      return { success: false, status: 'error', error: '目标服务器不存在', errorCode: 'SERVER_NOT_FOUND' };
    }
    if (!isSupportedServerOs(server.os_type)) {
      return { success: false, status: 'error', error: '目标服务器操作系统不支持 Linux 只读 SSH 预设', errorCode: 'HOST_OS_UNSUPPORTED' };
    }

    let credentials: Awaited<ReturnType<typeof serverDatabaseService.getDecryptedCredentials>>;
    try {
      credentials = await serverDatabaseService.getDecryptedCredentials(guarded.serverId);
    } catch {
      return { success: false, status: 'error', error: '无法读取服务器 SSH 凭据', errorCode: 'SERVER_CREDENTIALS_UNAVAILABLE' };
    }
    const secretValue = credentials
      ? (server.credential_type === 'password' ? credentials.password : credentials.privateKey)
      : undefined;
    if (!credentials || !secretValue) {
      return {
        success: false,
        status: 'error',
        error: '目标服务器缺少可用的 SSH 凭据',
        errorCode: 'SERVER_CREDENTIALS_UNAVAILABLE',
        next_actions: ['请先在服务器配置中补全有效 SSH 凭据'],
      };
    }

    const startedAt = Date.now();
    let client: Client | null = null;
    let fatal = false;
    try {
      client = await sshSessionPool.getConnection(
        server.host,
        server.port,
        credentials.username,
        server.credential_type,
        secretValue,
        server.host_key_fingerprint,
        server.ssh_trust_mode,
      );
      const [execResult] = await sshSessionPool.execCommands(client, [built.command], {
        timeoutMs: built.timeoutMs,
        maxOutputBytes: SSH_UPSTREAM_MAX_BYTES,
      });
      if (!execResult || (execResult.exitCode === null && execResult.signal === null)) {
        fatal = true;
        return {
          success: false,
          status: 'error',
          error: 'SSH 命令协议响应异常',
          errorCode: 'SSH_COMMAND_PROTOCOL_ERROR',
          details: { serverId: guarded.serverId, preset: built.preset, durationMs: Date.now() - startedAt },
        };
      }

      const durationMs = Date.now() - startedAt;
      const cleanStdout = scrubSshOutput(execResult.stdout);
      const cleanStderr = scrubSshOutput(execResult.stderr);
      const stdoutBytes = Buffer.byteLength(cleanStdout, 'utf8');
      const stderrBytes = Buffer.byteLength(cleanStderr, 'utf8');
      const upstreamTruncated = Boolean(execResult.truncated);

      const buildSshResult = (stdoutText: string, stderrText: string, budgetTruncated: boolean): ToolResult => {
        const outputTruncated = upstreamTruncated || budgetTruncated;
        const okExit = execResult.exitCode === 0;
        return {
          success: true,
          status: okExit && !outputTruncated ? 'success' : 'warning',
          data: {
            serverId: guarded.serverId,
            preset: built.preset,
            exitCode: execResult.exitCode,
            signal: execResult.signal,
            stdout: stdoutText,
            stderr: stderrText,
            stdoutBytes,
            stderrBytes,
            outputTruncated,
            durationMs,
          },
          summary: `服务器 #${guarded.serverId} 只读命令 ${built.preset} 执行完成（exitCode=${execResult.exitCode ?? 'null'}${outputTruncated ? '，输出已截断' : ''}，耗时 ${durationMs}ms）`,
          details: {
            serverId: guarded.serverId,
            preset: built.preset,
            exitCode: execResult.exitCode,
            signal: execResult.signal,
            outputTruncated,
            stdoutBytes,
            stderrBytes,
            durationMs,
          },
          next_actions: outputTruncated ? ['输出已按预算截断；可减少 lines 或缩小 since_minutes 后重试'] : [],
        };
      };

      const full = buildSshResult(cleanStdout, cleanStderr, false);
      if (fitsChatToolResultBudget('execute_ssh_readonly', full, context?.policyDecision)) {
        return full;
      }

      for (const totalBudget of [10 * 1024, 6 * 1024, 3 * 1024, 1024, 256]) {
        const stderrCap = Math.min(stderrBytes, Math.floor(totalBudget / 4));
        const stdoutCap = Math.max(0, totalBudget - stderrCap);
        const trimmedOut = truncateUtf8Text(cleanStdout, stdoutCap);
        const trimmedErr = truncateUtf8Text(cleanStderr, stderrCap);
        const candidate = buildSshResult(trimmedOut.text, trimmedErr.text, trimmedOut.truncated || trimmedErr.truncated);
        if (fitsChatToolResultBudget('execute_ssh_readonly', candidate, context?.policyDecision)) {
          return candidate;
        }
      }

      return buildOversizedChatToolResult(
        'execute_ssh_readonly',
        'SSH_OUTPUT_TOO_LARGE',
        'SSH 命令输出超出 16 KiB 工具返回上限',
        ['请调小 lines 或 since_minutes 后重试'],
        context?.policyDecision,
      );
    } catch (error) {
      if (isFatalSshCommandError(error)) fatal = true;
      const code = stableErrorCode(error, 'SSH_READONLY_EXECUTION_FAILED');
      return {
        success: false,
        status: 'error',
        error: `执行只读 SSH 命令失败：${code}`,
        errorCode: code,
        details: { serverId: guarded.serverId, preset: built.preset, durationMs: Date.now() - startedAt },
        next_actions: ['核对服务器 SSH 连通性、超时配置及主机密钥信任状态后重试'],
      };
    } finally {
      if (client) {
        if (fatal) sshSessionPool.closeConnection(client);
        else sshSessionPool.releaseConnection(client);
      }
    }
  },
};

export const sshReadonlyTools = [
  collectServerDiagnosticsTool,
  executeSshReadonlyTool,
];

toolCatalog.registerAll(sshReadonlyTools);
