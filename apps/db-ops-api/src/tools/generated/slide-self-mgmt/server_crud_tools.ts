/**
 * Tier 1 Server CRUD Agent Tools
 *
 * - `slide_add_server`: registers a server via shared `inventoryMutations`
 *   (default pending-credentials, or single-use `credential_ref` in transaction;
 *   SSH key trust audited via `recordSshTrustRequest`, transparently surfacing
 *   `SSH_KEY_AUTO_MONITOR_UNSUPPORTED`).
 * - `slide_update_server`: updates metadata, HertzBeat overrides, and optional
 *   `credential_ref` (auto-promotes `syncStatus === 'none'` to `syncServerCreate`
 *   when password credentials are added).
 * - `slide_delete_server`: irreversible removal gated by `approval: 'mandatory'`,
 *   reusing `managedInventoryService.deleteServer`.
 */

import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { managedInventoryService } from '../../../monitoring/hertzbeat/inventory-service.js';
import {
  SERVER_ADDRESS_ALREADY_MANAGED,
  SERVER_HAS_HISTORICAL_REPORTS,
  SERVER_HISTORICAL_REPORT_DELETE_ERROR,
  serverDatabaseService,
} from '../../../server-database-service.js';
import { toolCatalog } from '../../catalog.js';
import { rejectPlaintextCredentialArgs } from '../../credential-guard.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';

const SERVER_ENVIRONMENTS = new Set(['development', 'testing', 'staging', 'production']);
const AUTH_TYPES = new Set(['password', 'key']);
const SSH_TRUST_MODES = new Set(['pinned', 'insecure', 'pending']);

const SAFE_SERVER_ERROR_CODES = new Set([
  'HOST_OS_UNSUPPORTED',
  'SERVER_ENVIRONMENT_INVALID',
  'SSH_CREDENTIAL_TYPE_INVALID',
  'SSH_TRUST_MODE_INVALID',
  'SSH_HOST_KEY_FINGERPRINT_REQUIRED',
  'SSH_TRUST_CONFIRMATION_REQUIRED',
  'MANAGED_MONITOR_IDENTITY_LOCKED',
  'MONITOR_HOST_DENIED',
  'MONITOR_HOST_INVALID',
  'MONITOR_PORT_INVALID',
  'MONITOR_INTERVAL_INVALID',
  'MONITOR_INSTANCE_TOO_LONG',
  'SERVER_CREDENTIALS_INVALID',
  'CREDENTIAL_ROTATION_REQUIRED',
  'EMPTY_CREDENTIAL',
]);

const SAFE_SERVER_BUSINESS_MESSAGES = new Set([
  '服务器不存在',
  '更换认证方式时必须提供新的凭据值',
  '重新录入凭据时必须提供 SSH 用户名',
  '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥',
  SERVER_ADDRESS_ALREADY_MANAGED,
]);

const SAFE_DELETE_SERVER_CODES = new Set([
  'SERVER_HAS_INSTANCE_RELATIONS',
  SERVER_HAS_HISTORICAL_REPORTS,
  'RESOURCE_STATE_CHANGED',
]);

function isSafeServerCode(value: string | undefined): value is string {
  if (!value) return false;
  if (value.startsWith('CREDENTIAL_ROTATION_REQUIRED')) return true;
  return SAFE_SERVER_ERROR_CODES.has(value) || /^SERVER_TARGET_[A-Z0-9_]+$/.test(value);
}

function normalizeSafeServerCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.startsWith('CREDENTIAL_ROTATION_REQUIRED')) return 'CREDENTIAL_ROTATION_REQUIRED';
  return isSafeServerCode(value) ? value : undefined;
}

function normalizeSafeDeleteServerError(value: string | undefined): { errorCode: string; error: string } {
  if (value === SERVER_HAS_HISTORICAL_REPORTS) {
    return { errorCode: SERVER_HAS_HISTORICAL_REPORTS, error: SERVER_HISTORICAL_REPORT_DELETE_ERROR };
  }
  if (value === '服务器不存在') {
    return { errorCode: 'SERVER_NOT_FOUND', error: '删除服务器失败：服务器不存在' };
  }
  if (value === '数据库未连接') {
    return { errorCode: 'PLATFORM_UNAVAILABLE', error: '删除服务器失败：数据库未连接' };
  }
  if (value && (SAFE_DELETE_SERVER_CODES.has(value) || /^HERTZBEAT_[A-Z0-9_]+$/.test(value))) {
    return { errorCode: value, error: `删除服务器失败：${value}` };
  }
  return { errorCode: 'DELETE_SERVER_FAILED', error: '删除服务器失败' };
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validateMonitorOverrideArgs(args: Record<string, unknown>): string | null {
  if (args.hertzbeat_collection_interval !== undefined) {
    const val = args.hertzbeat_collection_interval;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 30 || val > 3600) {
      return 'hertzbeat_collection_interval 必须是 30-3600 之间的整数';
    }
  }
  if (args.hertzbeat_monitor_host !== undefined && args.hertzbeat_monitor_host !== null) {
    if (typeof args.hertzbeat_monitor_host !== 'string' || args.hertzbeat_monitor_host.trim().length > 253) {
      return 'hertzbeat_monitor_host 必须为有效主机名或 IP（空字符串可清除覆盖）';
    }
  }
  if (args.hertzbeat_monitor_port !== undefined && args.hertzbeat_monitor_port !== null) {
    const port = args.hertzbeat_monitor_port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return 'hertzbeat_monitor_port 必须是 1-65535 之间的整数';
    }
  }
  return null;
}

export const addServerTool: AnyAgentTool = {
  name: 'slide_add_server',
  description: '新增纳管 Linux 服务器（支持 kylin、rhel、centos）。默认以无凭据模式登记，或通过服务端签发的一次性 credential_ref 同事务写入 SSH 密码/私钥；严禁传递明文密码或私钥',
  parameters: {
    type: 'object',
    properties: {
      host: { type: 'string', description: '服务器 IP 地址或主机名' },
      port: { type: 'number', description: 'SSH 端口，默认 22', default: 22 },
      os_type: { type: 'string', description: '操作系统类型（支持 kylin、rhel、centos 及对应版本后缀）' },
      label: { type: 'string', description: '可选：显示名称 / 标签' },
      environment: {
        type: 'string',
        description: '可选：所属环境',
        enum: ['development', 'testing', 'staging', 'production'],
      },
      auth_type: {
        type: 'string',
        description: 'SSH 认证方式，默认 password（注意：key 方式不会自动创建 HertzBeat 密码监控任务）',
        enum: ['password', 'key'],
        default: 'password',
      },
      username: { type: 'string', description: 'SSH 登录用户名（提供 credential_ref 时必填；无凭据登记时留空）' },
      credential_ref: { type: 'string', description: '可选：通过 POST /api/agent/credentials 签发的一次性 SSH 密码或私钥引用' },
      host_key_fingerprint: { type: 'string', description: '可选：SHA256:... SSH 主机公钥指纹' },
      ssh_trust_mode: {
        type: 'string',
        description: '可选：SSH 主机密钥信任模式（auth_type=key 时使用）',
        enum: ['pinned', 'insecure', 'pending'],
      },
      hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
      hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机' },
      hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['host', 'os_type'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: true });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止直接纳管服务器', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (context.actor.resourceBoundary) {
      return { success: false, status: 'error', error: '受限委派会话禁止新建服务器', errorCode: 'RESOURCE_BOUNDARY_DENIED' };
    }

    const host = typeof args.host === 'string' ? args.host.trim() : '';
    const osType = typeof args.os_type === 'string' ? args.os_type.trim() : '';
    const port = args.port === undefined ? 22 : args.port;
    const authType = args.auth_type === undefined ? 'password' : args.auth_type;

    if (!host) {
      return { success: false, status: 'error', error: 'host 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (!osType) {
      return { success: false, status: 'error', error: 'os_type 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { success: false, status: 'error', error: 'port 必须为 1-65535 的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typeof authType !== 'string' || !AUTH_TYPES.has(authType)) {
      return { success: false, status: 'error', error: 'auth_type 必须为 password 或 key', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.environment !== undefined && (typeof args.environment !== 'string' || !SERVER_ENVIRONMENTS.has(args.environment))) {
      return { success: false, status: 'error', error: 'environment 必须为 development、testing、staging 或 production', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.label !== undefined && typeof args.label !== 'string') {
      return { success: false, status: 'error', error: 'label 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.username !== undefined && typeof args.username !== 'string') {
      return { success: false, status: 'error', error: 'username 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.credential_ref !== undefined && (typeof args.credential_ref !== 'string' || !args.credential_ref.trim())) {
      return { success: false, status: 'error', error: 'credential_ref 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.host_key_fingerprint !== undefined && typeof args.host_key_fingerprint !== 'string') {
      return { success: false, status: 'error', error: 'host_key_fingerprint 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.ssh_trust_mode !== undefined && (typeof args.ssh_trust_mode !== 'string' || !SSH_TRUST_MODES.has(args.ssh_trust_mode))) {
      return { success: false, status: 'error', error: 'ssh_trust_mode 必须为 pinned、insecure 或 pending', errorCode: 'INVALID_ARGUMENTS' };
    }
    const overrideErr = validateMonitorOverrideArgs(args);
    if (overrideErr) {
      return { success: false, status: 'error', error: overrideErr, errorCode: 'INVALID_ARGUMENTS' };
    }

    const credentialRefValue = typeof args.credential_ref === 'string' && args.credential_ref.trim()
      ? args.credential_ref.trim()
      : undefined;
    const username = typeof args.username === 'string' ? args.username.trim() : '';

    if (credentialRefValue && !username) {
      return {
        success: false,
        status: 'error',
        error: '通过 credential_ref 写入 SSH 凭据时必须提供非空 username',
        errorCode: 'INVALID_ARGUMENTS',
      };
    }
    if (!credentialRefValue && username) {
      return {
        success: false,
        status: 'error',
        error: '提供 username 时必须同时提供 credential_ref，或留空以无凭据模式登记服务器',
        errorCode: 'INVALID_ARGUMENTS',
      };
    }

    const body: Record<string, unknown> = {
      host,
      port,
      os_type: osType,
      credential_type: authType,
      ...(username ? { credential_username: username } : {}),
      ...(typeof args.label === 'string' ? { label: args.label.trim() || undefined } : {}),
      ...(args.environment !== undefined ? { environment: args.environment } : {}),
      ...(args.host_key_fingerprint !== undefined ? { host_key_fingerprint: args.host_key_fingerprint } : {}),
      ...(args.ssh_trust_mode !== undefined ? { ssh_trust_mode: args.ssh_trust_mode } : {}),
      ...(args.hertzbeat_collection_interval !== undefined ? { hertzbeat_collection_interval: args.hertzbeat_collection_interval } : {}),
      ...(args.hertzbeat_monitor_host !== undefined ? { hertzbeat_monitor_host: args.hertzbeat_monitor_host } : {}),
      ...(args.hertzbeat_monitor_port !== undefined ? { hertzbeat_monitor_port: args.hertzbeat_monitor_port } : {}),
      created_by: context.actor.userId,
    };

    try {
      const mutation = await inventoryMutations.createServer({
        body,
        allowPendingCredentials: !credentialRefValue,
        credentialRef: credentialRefValue
          ? { ref: credentialRefValue, ownerId: context.actor.userId, toolName: addServerTool.name }
          : undefined,
        actorUserId: context.actor.userId,
      });

      if (!mutation.success || !mutation.serverId) {
        if (mutation.credentialOutcome === 'invalid') {
          return {
            success: false,
            status: 'error',
            error: '凭据引用无效、已过期或已消费',
            errorCode: 'INVALID_CREDENTIAL_REF',
            details: { retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['不要复用该引用；先核对服务器列表后再重新签发 credential_ref'],
          };
        }
        if (mutation.credentialOutcome === 'unknown') {
          return {
            success: false,
            status: 'error',
            error: '创建服务器提交结果未知，必须先对账，不要重放写请求',
            errorCode: 'CREATE_OUTCOME_UNKNOWN',
            details: { retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['先调用 list_server_instances 核对是否已创建成功；未确认前不要重试'],
          };
        }
        const rolledBack = mutation.credentialOutcome === 'rolled_back';
        if (mutation.errorCode === 'SERVER_EXISTS') {
          return {
            success: false,
            status: 'warning',
            error: mutation.existingServerId
              ? `该地址和端口已被服务器 (ID: ${mutation.existingServerId}) 纳管`
              : SERVER_ADDRESS_ALREADY_MANAGED,
            errorCode: 'SERVER_EXISTS',
            data: {
              ...(mutation.existingServerId ? { serverId: mutation.existingServerId } : {}),
              credentialStatus: 'existing',
            },
            ...(mutation.existingServerId ? { artifacts: { serverId: mutation.existingServerId } } : {}),
            details: {
              ...(mutation.existingServerId ? { serverId: mutation.existingServerId } : {}),
              retryable: false,
              ...(rolledBack ? { credentialConsumed: false } : {}),
            },
            next_actions: [
              mutation.existingServerId
                ? `复用已有服务器 ID ${mutation.existingServerId}，不要重复纳管`
                : '调用 list_server_instances 确认已有服务器，不要重复纳管',
            ],
          };
        }

        const safeCode = normalizeSafeServerCode(mutation.error);
        const safeMsg = mutation.error && SAFE_SERVER_BUSINESS_MESSAGES.has(mutation.error) ? mutation.error : undefined;
        return {
          success: false,
          status: 'error',
          error: safeCode
            ? `新增服务器失败：${safeCode}`
            : safeMsg ?? (rolledBack ? '新增服务器未提交，事务已回滚，凭据引用未消费' : '新增服务器失败'),
          errorCode: safeCode ?? 'CREATE_SERVER_FAILED',
          details: {
            retryable: rolledBack,
            ...(rolledBack ? { credentialConsumed: false } : {}),
          },
          next_actions: rolledBack
            ? ['修复参数或信任配置后可使用原 credential_ref 重试']
            : ['检查服务器地址、操作系统类型与目标策略后重试'],
        };
      }

      const credentialStatus = credentialRefValue ? 'configured' : 'pending_credentials';
      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const nextActions: string[] = [];
      if (credentialStatus === 'pending_credentials') {
        nextActions.push('如需启用监控采集或 SSH 诊断，请通过 slide_update_server（携带 username + credential_ref）或在服务器页面补充凭据');
      } else if (hertzbeat.warning === 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED') {
        nextActions.push('当前服务器采用 SSH 私钥认证，HertzBeat 暂不支持自动创建私钥监控任务；本地 SSH 诊断可用，如需监控采集请在 HertzBeat 手工配置或改用密码凭据');
      } else if (hertzbeat.warning) {
        nextActions.push(`服务器已创建，但 HertzBeat 同步提示 ${hertzbeat.warning}；请核对监控配置`);
      }

      return {
        success: true,
        status: 'success',
        data: {
          serverId: mutation.serverId,
          host,
          port,
          os_type: osType,
          auth_type: authType,
          credentialStatus,
          hertzbeat,
        },
        artifacts: { serverId: mutation.serverId },
        summary: credentialStatus === 'configured'
          ? `✅ 已纳管服务器 ${host}:${port} (ID: ${mutation.serverId})，HertzBeat 同步状态：${hertzbeat.syncStatus}${hertzbeat.warning ? `（${hertzbeat.warning}）` : ''}`
          : `✅ 已登记服务器 ${host}:${port} (ID: ${mutation.serverId})，等待配置 SSH 凭据`,
        details: {
          serverId: mutation.serverId,
          credentialStatus,
          hertzbeat,
        },
        next_actions: nextActions,
      };
    } catch {
      return {
        success: false,
        status: 'error',
        error: '新增服务器失败',
        errorCode: 'CREATE_SERVER_FAILED',
        details: { retryable: false },
        next_actions: ['请先调用 list_server_instances 核对服务器状态'],
      };
    }
  },
};

export const updateServerTool: AnyAgentTool = {
  name: 'slide_update_server',
  description: '更新已纳管服务器配置，支持修改标签、环境、操作系统、采集开关、主机/端口、HertzBeat 覆盖项及 SSH 凭据（必须通过 credential_ref，严禁明文）',
  parameters: {
    type: 'object',
    properties: {
      server_id: { type: 'number', description: '服务器 ID' },
      host: { type: 'string', description: '可选：新主机地址' },
      port: { type: 'number', description: '可选：新 SSH 端口（1-65535）' },
      label: { type: 'string', description: '可选：新显示标签' },
      environment: {
        type: 'string',
        description: '可选：新环境',
        enum: ['development', 'testing', 'staging', 'production'],
      },
      os_type: { type: 'string', description: '可选：操作系统类型（kylin、rhel、centos）' },
      collection_enabled: { type: 'boolean', description: '可选：是否启用采集' },
      auth_type: {
        type: 'string',
        description: '可选：SSH 认证方式（更换认证方式时须同时提供 credential_ref）',
        enum: ['password', 'key'],
      },
      username: { type: 'string', description: '可选：SSH 登录用户名' },
      credential_ref: { type: 'string', description: '可选：通过 POST /api/agent/credentials 签发的一次性 SSH 密码或私钥引用' },
      host_key_fingerprint: { type: 'string', description: '可选：SHA256:... 主机公钥指纹' },
      ssh_trust_mode: {
        type: 'string',
        description: '可选：SSH 主机密钥信任模式',
        enum: ['pinned', 'insecure', 'pending'],
      },
      hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
      hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机（空字符串清除覆盖）' },
      hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['server_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: true });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止直接修改服务器配置', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (!isPositiveInt(args.server_id)) {
      return { success: false, status: 'error', error: 'server_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    const serverId = args.server_id;
    if (context.actor.resourceBoundary && !context.actor.resourceBoundary.serverIds.includes(serverId)) {
      return { success: false, status: 'error', error: '目标服务器超出当前会话资源边界', errorCode: 'RESOURCE_FORBIDDEN' };
    }

    if (args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim())) {
      return { success: false, status: 'error', error: 'host 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.port !== undefined && (typeof args.port !== 'number' || !Number.isInteger(args.port) || args.port < 1 || args.port > 65535)) {
      return { success: false, status: 'error', error: 'port 必须为 1-65535 的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.label !== undefined && typeof args.label !== 'string') {
      return { success: false, status: 'error', error: 'label 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.environment !== undefined && (typeof args.environment !== 'string' || !SERVER_ENVIRONMENTS.has(args.environment))) {
      return { success: false, status: 'error', error: 'environment 必须为 development、testing、staging 或 production', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.os_type !== undefined && (typeof args.os_type !== 'string' || !args.os_type.trim())) {
      return { success: false, status: 'error', error: 'os_type 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.collection_enabled !== undefined && typeof args.collection_enabled !== 'boolean') {
      return { success: false, status: 'error', error: 'collection_enabled 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.auth_type !== undefined && (typeof args.auth_type !== 'string' || !AUTH_TYPES.has(args.auth_type))) {
      return { success: false, status: 'error', error: 'auth_type 必须为 password 或 key', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.username !== undefined && (typeof args.username !== 'string' || !args.username.trim())) {
      return { success: false, status: 'error', error: 'username 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.credential_ref !== undefined && (typeof args.credential_ref !== 'string' || !args.credential_ref.trim())) {
      return { success: false, status: 'error', error: 'credential_ref 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.host_key_fingerprint !== undefined && typeof args.host_key_fingerprint !== 'string') {
      return { success: false, status: 'error', error: 'host_key_fingerprint 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.ssh_trust_mode !== undefined && (typeof args.ssh_trust_mode !== 'string' || !SSH_TRUST_MODES.has(args.ssh_trust_mode))) {
      return { success: false, status: 'error', error: 'ssh_trust_mode 必须为 pinned、insecure 或 pending', errorCode: 'INVALID_ARGUMENTS' };
    }
    const overrideErr = validateMonitorOverrideArgs(args);
    if (overrideErr) {
      return { success: false, status: 'error', error: overrideErr, errorCode: 'INVALID_ARGUMENTS' };
    }

    const body: Record<string, unknown> = {};
    const updatedFields: string[] = [];
    if (typeof args.host === 'string') { body.host = args.host.trim(); updatedFields.push('host'); }
    if (args.port !== undefined) { body.port = args.port; updatedFields.push('port'); }
    if (args.label !== undefined) { body.label = args.label; updatedFields.push('label'); }
    if (args.environment !== undefined) { body.environment = args.environment; updatedFields.push('environment'); }
    if (typeof args.os_type === 'string') { body.os_type = args.os_type.trim(); updatedFields.push('os_type'); }
    if (args.collection_enabled !== undefined) { body.collection_enabled = args.collection_enabled ? 1 : 0; updatedFields.push('collection_enabled'); }
    if (args.auth_type !== undefined) { body.credential_type = args.auth_type; updatedFields.push('auth_type'); }
    if (typeof args.username === 'string') { body.credential_username = args.username.trim(); updatedFields.push('username'); }
    if (args.host_key_fingerprint !== undefined) { body.host_key_fingerprint = args.host_key_fingerprint; updatedFields.push('host_key_fingerprint'); }
    if (args.ssh_trust_mode !== undefined) { body.ssh_trust_mode = args.ssh_trust_mode; updatedFields.push('ssh_trust_mode'); }
    if (args.hertzbeat_collection_interval !== undefined) { body.hertzbeat_collection_interval = args.hertzbeat_collection_interval; updatedFields.push('hertzbeat_collection_interval'); }
    if (args.hertzbeat_monitor_host !== undefined) { body.hertzbeat_monitor_host = args.hertzbeat_monitor_host; updatedFields.push('hertzbeat_monitor_host'); }
    if (args.hertzbeat_monitor_port !== undefined) { body.hertzbeat_monitor_port = args.hertzbeat_monitor_port; updatedFields.push('hertzbeat_monitor_port'); }

    const credentialRefValue = typeof args.credential_ref === 'string' && args.credential_ref.trim()
      ? args.credential_ref.trim()
      : undefined;
    if (credentialRefValue) updatedFields.push('credential');

    if (updatedFields.length === 0) {
      return {
        success: false,
        status: 'error',
        error: '请提供至少一个要更新的字段',
        errorCode: 'NO_UPDATE_FIELDS',
      };
    }

    try {
      const mutation = await inventoryMutations.updateServer({
        id: serverId,
        body,
        credentialRef: credentialRefValue
          ? { ref: credentialRefValue, ownerId: context.actor.userId, toolName: updateServerTool.name }
          : undefined,
        actorUserId: context.actor.userId,
      });

      if (!mutation.success) {
        if (mutation.credentialOutcome === 'invalid') {
          return {
            success: false,
            status: 'error',
            error: '凭据引用无效、已过期或已消费',
            errorCode: 'INVALID_CREDENTIAL_REF',
            details: { serverId, retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['不要复用该引用；先核对服务器状态'],
          };
        }
        if (mutation.credentialOutcome === 'unknown') {
          return {
            success: false,
            status: 'error',
            error: '更新服务器提交结果未知，必须先对账，不要重放写请求',
            errorCode: 'UPDATE_OUTCOME_UNKNOWN',
            details: { serverId, retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['先核对服务器配置及凭据引用状态；未确认结果前不要重试'],
          };
        }
        const rolledBack = mutation.credentialOutcome === 'rolled_back';
        const safeCode = normalizeSafeServerCode(mutation.error);
        const safeMsg = mutation.error && SAFE_SERVER_BUSINESS_MESSAGES.has(mutation.error) ? mutation.error : undefined;
        return {
          success: false,
          status: 'error',
          error: safeCode
            ? `更新服务器配置失败：${safeCode}`
            : safeMsg ?? (rolledBack ? '更新未提交，事务已回滚，凭据引用未消费' : '更新服务器配置失败'),
          errorCode: safeCode ?? (mutation.error === '服务器不存在' ? 'SERVER_NOT_FOUND' : 'UPDATE_SERVER_FAILED'),
          details: {
            serverId,
            retryable: rolledBack,
            ...(rolledBack ? { credentialConsumed: false } : {}),
          },
          next_actions: rolledBack
            ? ['修复失败原因后可使用原 credential_ref 重试']
            : ['核对服务器配置与目标策略后再操作'],
        };
      }

      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const nextActions: string[] = [];
      if (hertzbeat.warning === 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED') {
        nextActions.push('当前服务器为 SSH 私钥认证，HertzBeat 暂不支持自动同步私钥监控任务');
      } else if (hertzbeat.warning) {
        nextActions.push(`配置已更新，但 HertzBeat 同步提示 ${hertzbeat.warning}`);
      }

      return {
        success: true,
        status: 'success',
        data: {
          serverId,
          updatedFields,
          hertzbeat,
        },
        summary: `✅ 成功更新服务器 ID ${serverId} 配置：${updatedFields.join(', ')}`,
        details: { serverId, updatedFields, hertzbeat },
        next_actions: nextActions,
      };
    } catch (error) {
      const writeSubmitted = Boolean(error && typeof error === 'object' && (error as { writeSubmitted?: unknown }).writeSubmitted);
      return {
        success: false,
        status: 'error',
        error: writeSubmitted ? '更新服务器结果未知，必须先对账' : '更新服务器失败，尚未提交配置',
        errorCode: writeSubmitted ? 'UPDATE_OUTCOME_UNKNOWN' : 'UPDATE_SERVER_FAILED',
        details: { serverId, configCommitted: writeSubmitted ? 'unknown' : false, retryable: false },
        next_actions: ['先核对服务器状态及凭据引用状态，确认前不要重放写请求'],
      };
    }
  },
};

export const deleteServerTool: AnyAgentTool = {
  name: 'slide_delete_server',
  description: '不可逆删除已纳管服务器（强制人工单次审批），复用受控删除、关联关系与历史报表保护及 HertzBeat 远端清理流程',
  parameters: {
    type: 'object',
    properties: {
      server_id: { type: 'number', description: '待删除的服务器 ID' },
      delete_remote: {
        type: 'boolean',
        description: '是否同步删除 HertzBeat 远端监控任务，默认 true',
        default: true,
      },
      force_local: {
        type: 'boolean',
        description: '默认 false。仅在远端监控删除失败且返回 forceLocalAllowed=true 后，经人工二次确认方可显式设为 true',
        default: false,
      },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['server_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 4,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止删除服务器', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (!isPositiveInt(args.server_id)) {
      return { success: false, status: 'error', error: 'server_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.delete_remote !== undefined && typeof args.delete_remote !== 'boolean') {
      return { success: false, status: 'error', error: 'delete_remote 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.force_local !== undefined && typeof args.force_local !== 'boolean') {
      return { success: false, status: 'error', error: 'force_local 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }

    const serverId = args.server_id;
    if (context.actor.resourceBoundary && !context.actor.resourceBoundary.serverIds.includes(serverId)) {
      return { success: false, status: 'error', error: '目标服务器超出当前会话资源边界', errorCode: 'RESOURCE_FORBIDDEN' };
    }

    const deleteRemote = args.delete_remote !== false;
    const forceLocal = args.force_local === true;

    try {
      const outcome = await managedInventoryService.deleteServer(
        serverId,
        { deleteRemote, forceLocal },
        (targetId) => serverDatabaseService.deleteServer(targetId, context.actor!.userId),
      );

      if (!outcome.success) {
        const safeDelete = normalizeSafeDeleteServerError(outcome.error);
        const isReportBlocked = outcome.error === SERVER_HAS_HISTORICAL_REPORTS;
        const nextActions: string[] = [];
        if (outcome.forceLocalAllowed) {
          nextActions.push('HertzBeat 远端监控删除失败；若确认远端不可达且可接受手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录');
        } else if (outcome.error === 'SERVER_HAS_INSTANCE_RELATIONS') {
          nextActions.push('该服务器存在有效资源关联关系（如数据库实例运行宿主机），请先解除关联后再删除');
        } else if (isReportBlocked) {
          nextActions.push('该服务器仍有历史巡检报表，按保留策略禁止删除');
        } else if (outcome.error === 'HERTZBEAT_ALERT_RULE_BOUND') {
          nextActions.push('该监控任务仍绑定了告警规则，请先解绑对应告警规则后再删除');
        } else {
          nextActions.push('核对服务器状态及关联资源后再操作');
        }
        return {
          success: false,
          status: 'error',
          error: safeDelete.error,
          errorCode: safeDelete.errorCode,
          data: {
            serverId,
            ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}),
          },
          details: {
            serverId,
            statusCode: outcome.statusCode,
            forceLocalAllowed: Boolean(outcome.forceLocalAllowed),
          },
          next_actions: nextActions,
        };
      }

      return {
        success: true,
        status: 'success',
        data: {
          serverId,
          deleted: true,
          deleteRemote,
          forceLocal,
        },
        artifacts: { serverId },
        summary: `✅ 已删除服务器 ID ${serverId}（delete_remote=${deleteRemote}）`,
        details: { serverId, deleteRemote, forceLocal },
        next_actions: [],
      };
    } catch {
      return {
        success: false,
        status: 'error',
        error: '删除服务器失败或平台暂不可用，请先核对服务器状态',
        errorCode: 'DELETE_SERVER_FAILED',
        details: { serverId, retryable: false },
        next_actions: ['调用 list_server_instances 核对服务器状态，确认结果前不要盲目重放'],
      };
    }
  },
};

export const serverCrudTools = [
  addServerTool,
  updateServerTool,
  deleteServerTool,
];

toolCatalog.registerAll(serverCrudTools);
