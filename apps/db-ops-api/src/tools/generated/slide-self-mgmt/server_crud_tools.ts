/**
 * Tier 1 Server CRUD Agent Tools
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
import type { AnyAgentTool, ToolParameterProperty, ToolResult } from '../../types.js';
import {
  MONITOR_OVERRIDE_SCHEMA_PROPS,
  STANDARD_ENVIRONMENTS,
  createDeleteResourceTool,
  guardCrudActor,
  invalidArg,
  isIntInRange,
  isPositiveInt,
  mapCredentialRefOutcome,
  optionalNonEmptyString,
  toolError,
  validateMonitorOverrideArgs,
} from './crud-tool-helpers.js';

const AUTH_TYPES = new Set(['password', 'key']);
const SSH_TRUST_MODES = new Set(['pinned', 'insecure', 'pending']);

const SAFE_SERVER_ERROR_CODES = new Set([
  'HOST_OS_UNSUPPORTED', 'SERVER_ENVIRONMENT_INVALID', 'SSH_CREDENTIAL_TYPE_INVALID',
  'SSH_TRUST_MODE_INVALID', 'SSH_HOST_KEY_FINGERPRINT_REQUIRED', 'SSH_TRUST_CONFIRMATION_REQUIRED',
  'MANAGED_MONITOR_IDENTITY_LOCKED', 'MONITOR_HOST_DENIED', 'MONITOR_HOST_INVALID',
  'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID', 'MONITOR_INSTANCE_TOO_LONG',
  'SERVER_CREDENTIALS_INVALID', 'CREDENTIAL_ROTATION_REQUIRED', 'EMPTY_CREDENTIAL',
]);

const SAFE_SERVER_BUSINESS_MESSAGES = new Set([
  '服务器不存在',
  '更换认证方式时必须提供新的凭据值',
  '重新录入凭据时必须提供 SSH 用户名',
  '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥',
  SERVER_ADDRESS_ALREADY_MANAGED,
]);

const SAFE_DELETE_SERVER_CODES = new Set(['SERVER_HAS_INSTANCE_RELATIONS', SERVER_HAS_HISTORICAL_REPORTS, 'RESOURCE_STATE_CHANGED']);

function normalizeSafeServerCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.startsWith('CREDENTIAL_ROTATION_REQUIRED')) return 'CREDENTIAL_ROTATION_REQUIRED';
  return SAFE_SERVER_ERROR_CODES.has(value) || /^SERVER_TARGET_[A-Z0-9_]+$/.test(value) ? value : undefined;
}

function normalizeSafeDeleteServerError(value: string | undefined): { errorCode: string; error: string } {
  if (value === SERVER_HAS_HISTORICAL_REPORTS) return { errorCode: SERVER_HAS_HISTORICAL_REPORTS, error: SERVER_HISTORICAL_REPORT_DELETE_ERROR };
  if (value === '服务器不存在') return { errorCode: 'SERVER_NOT_FOUND', error: '删除服务器失败：服务器不存在' };
  if (value === '数据库未连接') return { errorCode: 'PLATFORM_UNAVAILABLE', error: '删除服务器失败：数据库未连接' };
  if (value && (SAFE_DELETE_SERVER_CODES.has(value) || /^HERTZBEAT_[A-Z0-9_]+$/.test(value))) {
    return { errorCode: value, error: `删除服务器失败：${value}` };
  }
  return { errorCode: 'DELETE_SERVER_FAILED', error: '删除服务器失败' };
}

function validateCommonServerArgs(args: Record<string, unknown>, opts: { requireNonEmptyUsername?: boolean }): string | null {
  if (args.environment !== undefined && (typeof args.environment !== 'string' || !STANDARD_ENVIRONMENTS.has(args.environment))) {
    return 'environment 必须为 development、testing、staging 或 production';
  }
  if (args.label !== undefined && typeof args.label !== 'string') return 'label 必须为字符串';
  if (args.username !== undefined && (typeof args.username !== 'string' || (opts.requireNonEmptyUsername && !args.username.trim()))) {
    return opts.requireNonEmptyUsername ? 'username 不能为空' : 'username 必须为字符串';
  }
  if (args.credential_ref !== undefined && (typeof args.credential_ref !== 'string' || !args.credential_ref.trim())) {
    return 'credential_ref 不能为空';
  }
  if (args.host_key_fingerprint !== undefined && typeof args.host_key_fingerprint !== 'string') {
    return 'host_key_fingerprint 必须为字符串';
  }
  if (args.ssh_trust_mode !== undefined && (typeof args.ssh_trust_mode !== 'string' || !SSH_TRUST_MODES.has(args.ssh_trust_mode))) {
    return 'ssh_trust_mode 必须为 pinned、insecure 或 pending';
  }
  return validateMonitorOverrideArgs(args);
}

const SERVER_COMMON_PROPS: Record<string, ToolParameterProperty> = {
  label: { type: 'string', description: '可选：显示名称 / 标签' },
  environment: { type: 'string', description: '可选：所属环境', enum: ['development', 'testing', 'staging', 'production'] },
  credential_ref: { type: 'string', description: '可选：通过 POST /api/agent/credentials 签发的一次性 SSH 密码或私钥引用' },
  host_key_fingerprint: { type: 'string', description: '可选：SHA256:... SSH 主机公钥指纹' },
  ssh_trust_mode: { type: 'string', description: '可选：SSH 主机密钥信任模式', enum: ['pinned', 'insecure', 'pending'] },
  ...MONITOR_OVERRIDE_SCHEMA_PROPS,
};

export const addServerTool: AnyAgentTool = {
  name: 'slide_add_server',
  description: '新增纳管 Linux 服务器（支持 kylin、rhel、centos）。默认以无凭据模式登记，或通过服务端签发的一次性 credential_ref 同事务写入 SSH 密码/私钥；严禁传递明文密码或私钥',
  parameters: {
    type: 'object',
    properties: {
      host: { type: 'string', description: '服务器 IP 地址或主机名' },
      port: { type: 'number', description: 'SSH 端口，默认 22', default: 22 },
      os_type: { type: 'string', description: '操作系统类型（支持 kylin、rhel、centos 及对应版本后缀）' },
      auth_type: { type: 'string', description: 'SSH 认证方式，默认 password（注意：key 方式不会自动创建 HertzBeat 密码监控任务）', enum: ['password', 'key'], default: 'password' },
      username: { type: 'string', description: 'SSH 登录用户名（提供 credential_ref 时必填；无凭据登记时留空）' },
      ...SERVER_COMMON_PROPS,
    },
    required: ['host', 'os_type'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: true,
      serviceDeniedMessage: '服务主体禁止直接纳管服务器',
      boundaryDeniedMessage: '受限委派会话禁止新建服务器',
    });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;

    const host = typeof args.host === 'string' ? args.host.trim() : '';
    const osType = typeof args.os_type === 'string' ? args.os_type.trim() : '';
    const port = args.port === undefined ? 22 : args.port;
    const authType = args.auth_type === undefined ? 'password' : args.auth_type;
    if (!host) return invalidArg('host 不能为空');
    if (!osType) return invalidArg('os_type 不能为空');
    if (!isIntInRange(port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    if (typeof authType !== 'string' || !AUTH_TYPES.has(authType)) return invalidArg('auth_type 必须为 password 或 key');
    const commonErr = validateCommonServerArgs(args, {});
    if (commonErr) return invalidArg(commonErr);

    const credentialRefValue = optionalNonEmptyString(args.credential_ref);
    const username = typeof args.username === 'string' ? args.username.trim() : '';
    if (credentialRefValue && !username) return invalidArg('通过 credential_ref 写入 SSH 凭据时必须提供非空 username');
    if (!credentialRefValue && username) return invalidArg('提供 username 时必须同时提供 credential_ref，或留空以无凭据模式登记服务器');

    const body: Record<string, unknown> = {
      host, port, os_type: osType, credential_type: authType,
      ...(username ? { credential_username: username } : {}),
      ...(typeof args.label === 'string' ? { label: args.label.trim() || undefined } : {}),
      ...(args.environment !== undefined ? { environment: args.environment } : {}),
      ...(args.host_key_fingerprint !== undefined ? { host_key_fingerprint: args.host_key_fingerprint } : {}),
      ...(args.ssh_trust_mode !== undefined ? { ssh_trust_mode: args.ssh_trust_mode } : {}),
      ...(args.hertzbeat_collection_interval !== undefined ? { hertzbeat_collection_interval: args.hertzbeat_collection_interval } : {}),
      ...(args.hertzbeat_monitor_host !== undefined ? { hertzbeat_monitor_host: args.hertzbeat_monitor_host } : {}),
      ...(args.hertzbeat_monitor_port !== undefined ? { hertzbeat_monitor_port: args.hertzbeat_monitor_port } : {}),
      created_by: actor.userId,
    };

    try {
      const mutation = await inventoryMutations.createServer({
        body,
        allowPendingCredentials: !credentialRefValue,
        credentialRef: credentialRefValue ? { ref: credentialRefValue, ownerId: actor.userId, toolName: addServerTool.name } : undefined,
        actorUserId: actor.userId,
      });

      if (!mutation.success || !mutation.serverId) {
        const credErr = mapCredentialRefOutcome(mutation.credentialOutcome, {
          unknownCode: 'CREATE_OUTCOME_UNKNOWN',
          unknownError: '创建服务器提交结果未知，必须先对账，不要重放写请求',
          invalidNextAction: '不要复用该引用；先核对服务器列表后再重新签发 credential_ref',
          unknownNextAction: '先调用 list_server_instances 核对是否已创建成功；未确认前不要重试',
        });
        if (credErr) return credErr;

        const rolledBack = mutation.credentialOutcome === 'rolled_back';
        if (mutation.errorCode === 'SERVER_EXISTS') {
          return {
            success: false,
            status: 'warning',
            error: mutation.existingServerId ? `该地址和端口已被服务器 (ID: ${mutation.existingServerId}) 纳管` : SERVER_ADDRESS_ALREADY_MANAGED,
            errorCode: 'SERVER_EXISTS',
            data: { ...(mutation.existingServerId ? { serverId: mutation.existingServerId } : {}), credentialStatus: 'existing' },
            ...(mutation.existingServerId ? { artifacts: { serverId: mutation.existingServerId } } : {}),
            details: { ...(mutation.existingServerId ? { serverId: mutation.existingServerId } : {}), retryable: false, ...(rolledBack ? { credentialConsumed: false } : {}) },
            next_actions: [mutation.existingServerId ? `复用已有服务器 ID ${mutation.existingServerId}，不要重复纳管` : '调用 list_server_instances 确认已有服务器，不要重复纳管'],
          };
        }

        const safeCode = normalizeSafeServerCode(mutation.error);
        const safeMsg = mutation.error && SAFE_SERVER_BUSINESS_MESSAGES.has(mutation.error) ? mutation.error : undefined;
        return toolError(
          safeCode ? `新增服务器失败：${safeCode}` : safeMsg ?? (rolledBack ? '新增服务器未提交，事务已回滚，凭据引用未消费' : '新增服务器失败'),
          safeCode ?? 'CREATE_SERVER_FAILED',
          {
            details: { retryable: rolledBack, ...(rolledBack ? { credentialConsumed: false } : {}) },
            next_actions: rolledBack ? ['修复参数或信任配置后可使用原 credential_ref 重试'] : ['检查服务器地址、操作系统类型与目标策略后重试'],
          },
        );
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
        data: { serverId: mutation.serverId, host, port, os_type: osType, auth_type: authType, credentialStatus, hertzbeat },
        artifacts: { serverId: mutation.serverId },
        summary: credentialStatus === 'configured'
          ? `✅ 已纳管服务器 ${host}:${port} (ID: ${mutation.serverId})，HertzBeat 同步状态：${hertzbeat.syncStatus}${hertzbeat.warning ? `（${hertzbeat.warning}）` : ''}`
          : `✅ 已登记服务器 ${host}:${port} (ID: ${mutation.serverId})，等待配置 SSH 凭据`,
        details: { serverId: mutation.serverId, credentialStatus, hertzbeat },
        next_actions: nextActions,
      };
    } catch {
      return toolError('新增服务器失败', 'CREATE_SERVER_FAILED', {
        details: { retryable: false },
        next_actions: ['请先调用 list_server_instances 核对服务器状态'],
      });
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
      os_type: { type: 'string', description: '可选：操作系统类型（kylin、rhel、centos）' },
      collection_enabled: { type: 'boolean', description: '可选：是否启用采集' },
      auth_type: { type: 'string', description: '可选：SSH 认证方式（更换认证方式时须同时提供 credential_ref）', enum: ['password', 'key'] },
      username: { type: 'string', description: '可选：SSH 登录用户名' },
      ...SERVER_COMMON_PROPS,
    },
    required: ['server_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: true,
      serviceDeniedMessage: '服务主体禁止直接修改服务器配置',
    });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;
    if (!isPositiveInt(args.server_id)) return invalidArg('server_id 必须为正整数');
    const serverId = args.server_id;
    if (actor.resourceBoundary && !actor.resourceBoundary.serverIds.includes(serverId)) {
      return toolError('目标服务器超出当前会话资源边界', 'RESOURCE_FORBIDDEN');
    }

    if (args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim())) return invalidArg('host 不能为空');
    if (args.port !== undefined && !isIntInRange(args.port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    if (args.os_type !== undefined && (typeof args.os_type !== 'string' || !args.os_type.trim())) return invalidArg('os_type 不能为空');
    if (args.collection_enabled !== undefined && typeof args.collection_enabled !== 'boolean') return invalidArg('collection_enabled 必须为布尔值');
    if (args.auth_type !== undefined && (typeof args.auth_type !== 'string' || !AUTH_TYPES.has(args.auth_type))) return invalidArg('auth_type 必须为 password 或 key');
    const commonErr = validateCommonServerArgs(args, { requireNonEmptyUsername: true });
    if (commonErr) return invalidArg(commonErr);

    const body: Record<string, unknown> = {};
    const updatedFields: string[] = [];
    const copyField = (argKey: string, bodyKey = argKey, transform?: (v: any) => unknown) => {
      if (args[argKey] !== undefined) {
        body[bodyKey] = transform ? transform(args[argKey]) : args[argKey];
        updatedFields.push(argKey);
      }
    };
    copyField('host', 'host', (v: string) => v.trim());
    copyField('port');
    copyField('label');
    copyField('environment');
    copyField('os_type', 'os_type', (v: string) => v.trim());
    copyField('collection_enabled', 'collection_enabled', (v: boolean) => (v ? 1 : 0));
    copyField('auth_type', 'credential_type');
    copyField('username', 'credential_username', (v: string) => v.trim());
    copyField('host_key_fingerprint');
    copyField('ssh_trust_mode');
    copyField('hertzbeat_collection_interval');
    copyField('hertzbeat_monitor_host');
    copyField('hertzbeat_monitor_port');

    const credentialRefValue = optionalNonEmptyString(args.credential_ref);
    if (credentialRefValue) updatedFields.push('credential');
    if (updatedFields.length === 0) return toolError('请提供至少一个要更新的字段', 'NO_UPDATE_FIELDS');

    try {
      const mutation = await inventoryMutations.updateServer({
        id: serverId,
        body,
        credentialRef: credentialRefValue ? { ref: credentialRefValue, ownerId: actor.userId, toolName: updateServerTool.name } : undefined,
        actorUserId: actor.userId,
      });

      if (!mutation.success) {
        const credErr = mapCredentialRefOutcome(mutation.credentialOutcome, {
          unknownCode: 'UPDATE_OUTCOME_UNKNOWN',
          unknownError: '更新服务器提交结果未知，必须先对账，不要重放写请求',
          invalidNextAction: '不要复用该引用；先核对服务器状态',
          unknownNextAction: '先核对服务器配置及凭据引用状态；未确认结果前不要重试',
          extraDetails: { serverId },
        });
        if (credErr) return credErr;

        const rolledBack = mutation.credentialOutcome === 'rolled_back';
        const safeCode = normalizeSafeServerCode(mutation.error);
        const safeMsg = mutation.error && SAFE_SERVER_BUSINESS_MESSAGES.has(mutation.error) ? mutation.error : undefined;
        return toolError(
          safeCode ? `更新服务器配置失败：${safeCode}` : safeMsg ?? (rolledBack ? '更新未提交，事务已回滚，凭据引用未消费' : '更新服务器配置失败'),
          safeCode ?? (mutation.error === '服务器不存在' ? 'SERVER_NOT_FOUND' : 'UPDATE_SERVER_FAILED'),
          {
            details: { serverId, retryable: rolledBack, ...(rolledBack ? { credentialConsumed: false } : {}) },
            next_actions: rolledBack ? ['修复失败原因后可使用原 credential_ref 重试'] : ['核对服务器配置与目标策略后再操作'],
          },
        );
      }

      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const nextActions = hertzbeat.warning === 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED'
        ? ['当前服务器为 SSH 私钥认证，HertzBeat 暂不支持自动同步私钥监控任务']
        : hertzbeat.warning
          ? [`配置已更新，但 HertzBeat 同步提示 ${hertzbeat.warning}`]
          : [];
      return {
        success: true,
        status: 'success',
        data: { serverId, updatedFields, hertzbeat },
        summary: `✅ 成功更新服务器 ID ${serverId} 配置：${updatedFields.join(', ')}`,
        details: { serverId, updatedFields, hertzbeat },
        next_actions: nextActions,
      };
    } catch (error) {
      const writeSubmitted = Boolean(error && typeof error === 'object' && (error as { writeSubmitted?: unknown }).writeSubmitted);
      return toolError(
        writeSubmitted ? '更新服务器结果未知，必须先对账' : '更新服务器失败，尚未提交配置',
        writeSubmitted ? 'UPDATE_OUTCOME_UNKNOWN' : 'UPDATE_SERVER_FAILED',
        {
          details: { serverId, configCommitted: writeSubmitted ? 'unknown' : false, retryable: false },
          next_actions: ['先核对服务器状态及凭据引用状态，确认前不要重放写请求'],
        },
      );
    }
  },
};

export const deleteServerTool: AnyAgentTool = createDeleteResourceTool({
  name: 'slide_delete_server',
  description: '不可逆删除已纳管服务器（强制人工单次审批），复用受控删除、关联关系与历史报表保护及 HertzBeat 远端清理流程',
  permission: 'servers:manage',
  idArg: 'server_id',
  idArgDescription: '待删除的服务器 ID',
  idResultKey: 'serverId',
  resourceLabel: '服务器',
  boundaryKey: 'serverIds',
  defaultErrorCode: 'DELETE_SERVER_FAILED',
  catchError: '删除服务器失败或平台暂不可用，请先核对服务器状态',
  catchNextAction: '调用 list_server_instances 核对服务器状态，确认结果前不要盲目重放',
  deleteResource: (id, opts, actor) => managedInventoryService.deleteServer(id, opts, (targetId) => serverDatabaseService.deleteServer(targetId, actor.userId)),
  mapFailure: (serverId, outcome) => {
    const safeDelete = normalizeSafeDeleteServerError(outcome.error);
    const nextActions = outcome.forceLocalAllowed
      ? ['HertzBeat 远端监控删除失败；若确认远端不可达且可接受手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录']
      : outcome.error === 'SERVER_HAS_INSTANCE_RELATIONS'
        ? ['该服务器存在有效资源关联关系（如数据库实例运行宿主机），请先解除关联后再删除']
        : outcome.error === SERVER_HAS_HISTORICAL_REPORTS
          ? ['该服务器仍有历史巡检报表，按保留策略禁止删除']
          : outcome.error === 'HERTZBEAT_ALERT_RULE_BOUND'
            ? ['该监控任务仍绑定了告警规则，请先解绑对应告警规则后再删除']
            : ['核对服务器状态及关联资源后再操作'];
    return toolError(safeDelete.error, safeDelete.errorCode, {
      data: { serverId, ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}) },
      details: { serverId, statusCode: outcome.statusCode, forceLocalAllowed: Boolean(outcome.forceLocalAllowed) },
      next_actions: nextActions,
    });
  },
});

export const serverCrudTools = [addServerTool, updateServerTool, deleteServerTool];
toolCatalog.registerAll(serverCrudTools);
