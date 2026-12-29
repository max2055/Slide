/** Tier 1 Server CRUD Agent Tools */
import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { managedInventoryService } from '../../../monitoring/hertzbeat/inventory-service.js';
import { credentialReferenceService } from '../../../security/credential-reference-service.js';
import { DEFAULT_AGENT_ID } from '../../../security/agent-security-policy-service.js';
import { bootstrapServerReadonlyUser, prevalidateBootstrapTarget, validateBootstrapUsername, validateReadonlyUsername } from '../../../server-bootstrap-service.js';
import { SERVER_ADDRESS_ALREADY_MANAGED, SERVER_HAS_HISTORICAL_REPORTS, SERVER_HISTORICAL_REPORT_DELETE_ERROR, serverDatabaseService } from '../../../server-database-service.js';
import { toolCatalog } from '../../catalog.js';
import { executeToolWithPolicy } from '../../policy.js';
import type { AnyAgentTool, ToolParameterProperty, ToolResult } from '../../types.js';
import {
  MONITOR_OVERRIDE_SCHEMA_PROPS, STANDARD_ENVIRONMENTS, createDeleteResourceTool, extractCredentialInput, guardCrudActor,
  invalidArg, isIntInRange, isPositiveInt, mapCredentialRefOutcome, toolError, validateMonitorOverrideArgs,
} from './crud-tool-helpers.js';
import { discoverHostDatabasesTool } from './ssh_readonly_tools.js';

const MAX_BATCH_BOOTSTRAP_TARGETS = 32;

const AUTH_TYPES = new Set(['password', 'key']);
const SSH_TRUST_MODES = new Set(['pinned', 'insecure', 'pending']);
const SAFE_SERVER_ERROR_CODES = new Set([
  'HOST_OS_UNSUPPORTED', 'SERVER_ENVIRONMENT_INVALID', 'SSH_CREDENTIAL_TYPE_INVALID', 'SSH_TRUST_MODE_INVALID',
  'SSH_HOST_KEY_FINGERPRINT_REQUIRED', 'SSH_TRUST_CONFIRMATION_REQUIRED', 'MANAGED_MONITOR_IDENTITY_LOCKED',
  'MONITOR_HOST_DENIED', 'MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID',
  'MONITOR_INSTANCE_TOO_LONG', 'SERVER_CREDENTIALS_INVALID', 'CREDENTIAL_ROTATION_REQUIRED', 'EMPTY_CREDENTIAL',
]);
const SAFE_SERVER_BUSINESS_MESSAGES = new Set([
  '服务器不存在', '更换认证方式时必须提供新的凭据值', '重新录入凭据时必须提供 SSH 用户名',
  '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥', SERVER_ADDRESS_ALREADY_MANAGED,
]);
const SAFE_DELETE_SERVER_CODES = new Set(['SERVER_HAS_INSTANCE_RELATIONS', SERVER_HAS_HISTORICAL_REPORTS, 'RESOURCE_STATE_CHANGED']);

const normalizeSafeServerCode = (v: string | undefined): string | undefined =>
  !v ? undefined : v.startsWith('CREDENTIAL_ROTATION_REQUIRED') ? 'CREDENTIAL_ROTATION_REQUIRED'
    : SAFE_SERVER_ERROR_CODES.has(v) || /^SERVER_TARGET_[A-Z0-9_]+$/.test(v) ? v : undefined;

function normalizeSafeDeleteServerError(v: string | undefined): { errorCode: string; error: string } {
  if (v === SERVER_HAS_HISTORICAL_REPORTS) return { errorCode: SERVER_HAS_HISTORICAL_REPORTS, error: SERVER_HISTORICAL_REPORT_DELETE_ERROR };
  if (v === '服务器不存在') return { errorCode: 'SERVER_NOT_FOUND', error: '删除服务器失败：服务器不存在' };
  if (v === '数据库未连接') return { errorCode: 'PLATFORM_UNAVAILABLE', error: '删除服务器失败：数据库未连接' };
  if (v && (SAFE_DELETE_SERVER_CODES.has(v) || /^HERTZBEAT_[A-Z0-9_]+$/.test(v))) return { errorCode: v, error: `删除服务器失败：${v}` };
  return { errorCode: 'DELETE_SERVER_FAILED', error: '删除服务器失败' };
}

function validateCommonServerArgs(args: Record<string, unknown>, requireNonEmptyUsername = false): string | null {
  if (args.environment !== undefined && (typeof args.environment !== 'string' || !STANDARD_ENVIRONMENTS.has(args.environment))) return 'environment 必须为 development、testing、staging 或 production';
  if (args.label !== undefined && typeof args.label !== 'string') return 'label 必须为字符串';
  if (args.username !== undefined && (typeof args.username !== 'string' || (requireNonEmptyUsername && !args.username.trim()))) return requireNonEmptyUsername ? 'username 不能为空' : 'username 必须为字符串';
  if (args.credential_ref !== undefined && (typeof args.credential_ref !== 'string' || !args.credential_ref.trim())) return 'credential_ref 不能为空';
  if (args.host_key_fingerprint !== undefined && typeof args.host_key_fingerprint !== 'string') return 'host_key_fingerprint 必须为字符串';
  if (args.ssh_trust_mode !== undefined && (typeof args.ssh_trust_mode !== 'string' || !SSH_TRUST_MODES.has(args.ssh_trust_mode))) return 'ssh_trust_mode 必须为 pinned、insecure 或 pending';
  return validateMonitorOverrideArgs(args);
}

const SERVER_COMMON_PROPS: Record<string, ToolParameterProperty> = {
  label: { type: 'string', description: '可选：显示名称 / 标签' },
  environment: { type: 'string', description: '可选：所属环境', enum: ['development', 'testing', 'staging', 'production'] },
  credential_ref: { type: 'string', description: '可选：通过 Chat 输入框锁形按钮安全弹窗（POST /api/agent/credentials）签发的一次性 SSH 密码或私钥引用；严禁传明文' },
  host_key_fingerprint: { type: 'string', description: '可选：SHA256:... SSH 主机公钥指纹' },
  ssh_trust_mode: { type: 'string', description: '可选：SSH 主机密钥信任模式', enum: ['pinned', 'insecure', 'pending'] },
  ...MONITOR_OVERRIDE_SCHEMA_PROPS,
};

export const addServerTool: AnyAgentTool = {
  name: 'slide_add_server',
  description: '新增纳管 Linux 服务器（支持 kylin、rhel、centos、ubuntu、debian、rocky、almalinux、openeuler、anolis）。默认以无凭据模式登记，或通过服务端签发的一次性 credential_ref 同事务写入 SSH 密码/私钥',
  parameters: {
    type: 'object',
    properties: {
      host: { type: 'string', description: '服务器 IP 地址或主机名' },
      port: { type: 'number', description: 'SSH 端口，默认 22', default: 22 },
      os_type: { type: 'string', description: '操作系统类型（支持 kylin、rhel、centos、ubuntu、debian、rocky、almalinux、openeuler、anolis 及对应版本后缀）' },
      auth_type: { type: 'string', description: 'SSH 认证方式，默认 password（注意：key 方式不会自动创建 HertzBeat 密码监控任务）', enum: ['password', 'key'], default: 'password' },
      username: { type: 'string', description: 'SSH 登录用户名（提供 credential_ref 时必填；无凭据登记时留空）' },
      ...SERVER_COMMON_PROPS,
    },
    required: ['host', 'os_type'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 3, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, { allowCredentialRef: true, serviceDeniedMessage: '服务主体禁止直接纳管服务器', boundaryDeniedMessage: '受限委派会话禁止新建服务器' });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;
    const host = typeof args.host === 'string' ? args.host.trim() : '', osType = typeof args.os_type === 'string' ? args.os_type.trim() : '';
    const port = args.port === undefined ? 22 : args.port, authType = args.auth_type === undefined ? 'password' : args.auth_type;
    if (!host) return invalidArg('host 不能为空');
    if (!osType) return invalidArg('os_type 不能为空');
    if (!isIntInRange(port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    if (typeof authType !== 'string' || !AUTH_TYPES.has(authType)) return invalidArg('auth_type 必须为 password 或 key');
    const commonErr = validateCommonServerArgs(args);
    if (commonErr) return invalidArg(commonErr);
    const cred = extractCredentialInput(args, context, { allowPrivateKey: true });
    if ('error' in cred) return cred.error;
    const credentialRefValue = cred.kind === 'ref' ? cred.ref : undefined;
    const plaintextSecret = cred.kind === 'plaintext' ? cred.secret : undefined;
    const effectiveAuthType = args.auth_type === undefined && cred.kind === 'plaintext' && cred.field === 'private_key' ? 'key' : authType;
    const username = typeof args.username === 'string' ? args.username.trim() : '';
    if ((credentialRefValue || plaintextSecret) && !username) return invalidArg('写入 SSH 凭据时必须提供非空 username');
    if (!credentialRefValue && !plaintextSecret && username) return invalidArg('提供 username 时必须同时提供 credential_ref（或在直传模式下提供 password/private_key），或留空以无凭据模式登记服务器');

    const body: Record<string, unknown> = {
      host, port, os_type: osType, credential_type: effectiveAuthType, created_by: actor.userId,
      ...(username ? { credential_username: username } : {}),
      ...(plaintextSecret !== undefined ? { credential_value: plaintextSecret } : {}),
      ...(typeof args.label === 'string' ? { label: args.label.trim() || undefined } : {}),
      ...Object.fromEntries((['environment', 'host_key_fingerprint', 'ssh_trust_mode', 'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'] as const)
        .filter((k) => args[k] !== undefined).map((k) => [k, args[k]])),
    };
    try {
      const mutation = await inventoryMutations.createServer({
        body, allowPendingCredentials: !credentialRefValue && !plaintextSecret, actorUserId: actor.userId,
        credentialRef: credentialRefValue ? { ref: credentialRefValue, ownerId: actor.userId, toolName: addServerTool.name } : undefined,
      });
      if (!mutation.success || !mutation.serverId) {
        const credErr = mapCredentialRefOutcome(mutation.credentialOutcome, {
          unknownCode: 'CREATE_OUTCOME_UNKNOWN', unknownError: '创建服务器提交结果未知，必须先对账，不要重放写请求',
          invalidNextAction: '不要复用该引用；先核对服务器列表后再重新签发 credential_ref',
          unknownNextAction: '先调用 list_server_instances 核对是否已创建成功；未确认前不要重试',
        });
        if (credErr) return credErr;
        const rolledBack = mutation.credentialOutcome === 'rolled_back';
        if (mutation.errorCode === 'SERVER_EXISTS') {
          const sid = mutation.existingServerId;
          return {
            success: false, status: 'warning', errorCode: 'SERVER_EXISTS',
            error: sid ? `该地址和端口已被服务器 (ID: ${sid}) 纳管` : SERVER_ADDRESS_ALREADY_MANAGED,
            data: { ...(sid ? { serverId: sid } : {}), credentialStatus: 'existing' }, ...(sid ? { artifacts: { serverId: sid } } : {}),
            details: { ...(sid ? { serverId: sid } : {}), retryable: false, ...(rolledBack ? { credentialConsumed: false } : {}) },
            next_actions: [sid ? `复用已有服务器 ID ${sid}，不要重复纳管` : '调用 list_server_instances 确认已有服务器，不要重复纳管'],
          };
        }
        const safeCode = normalizeSafeServerCode(mutation.error);
        const safeMsg = mutation.error && SAFE_SERVER_BUSINESS_MESSAGES.has(mutation.error) ? mutation.error : undefined;
        return toolError(safeCode ? `新增服务器失败：${safeCode}` : safeMsg ?? (rolledBack ? '新增服务器未提交，事务已回滚，凭据引用未消费' : '新增服务器失败'), safeCode ?? 'CREATE_SERVER_FAILED', {
          details: { retryable: rolledBack, ...(rolledBack ? { credentialConsumed: false } : {}) },
          next_actions: [rolledBack ? '修复参数或信任配置后可使用原 credential_ref 重试' : '检查服务器地址、操作系统类型与目标策略后重试'],
        });
      }
      const credentialStatus = (credentialRefValue || plaintextSecret) ? 'configured' : 'pending_credentials', hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const next_actions = credentialStatus === 'pending_credentials' ? ['如需启用监控采集或 SSH 诊断，请通过 slide_update_server（携带 username 与凭据）或在服务器页面补充凭据']
        : hertzbeat.warning === 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' ? ['当前服务器采用 SSH 私钥认证，HertzBeat 暂不支持自动创建私钥监控任务；本地 SSH 诊断可用，如需监控采集请在 HertzBeat 手工配置或改用密码凭据']
          : hertzbeat.warning ? [`服务器已创建，但 HertzBeat 同步提示 ${hertzbeat.warning}；请核对监控配置`] : [];
      return {
        success: true, status: 'success', data: { serverId: mutation.serverId, host, port, os_type: osType, auth_type: effectiveAuthType, credentialStatus, hertzbeat },
        artifacts: { serverId: mutation.serverId }, details: { serverId: mutation.serverId, credentialStatus, hertzbeat }, next_actions,
        summary: credentialStatus === 'configured'
          ? `✅ 已纳管服务器 ${host}:${port} (ID: ${mutation.serverId})，HertzBeat 同步状态：${hertzbeat.syncStatus}${hertzbeat.warning ? `（${hertzbeat.warning}）` : ''}`
          : `✅ 已登记服务器 ${host}:${port} (ID: ${mutation.serverId})，等待配置 SSH 凭据`,
      };
    } catch { return toolError('新增服务器失败', 'CREATE_SERVER_FAILED', { details: { retryable: false }, next_actions: ['请先调用 list_server_instances 核对服务器状态'] }); }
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
  group: 'db_ops', requiresApproval: true, dangerLevel: 3, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, { allowCredentialRef: true, serviceDeniedMessage: '服务主体禁止直接修改服务器配置' });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;
    if (!isPositiveInt(args.server_id)) return invalidArg('server_id 必须为正整数');
    const serverId = args.server_id;
    if (actor.resourceBoundary && !actor.resourceBoundary.serverIds.includes(serverId)) return toolError('目标服务器超出当前会话资源边界', 'RESOURCE_FORBIDDEN');
    if (args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim())) return invalidArg('host 不能为空');
    if (args.port !== undefined && !isIntInRange(args.port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    if (args.os_type !== undefined && (typeof args.os_type !== 'string' || !args.os_type.trim())) return invalidArg('os_type 不能为空');
    if (args.collection_enabled !== undefined && typeof args.collection_enabled !== 'boolean') return invalidArg('collection_enabled 必须为布尔值');
    if (args.auth_type !== undefined && (typeof args.auth_type !== 'string' || !AUTH_TYPES.has(args.auth_type))) return invalidArg('auth_type 必须为 password 或 key');
    const commonErr = validateCommonServerArgs(args, true);
    if (commonErr) return invalidArg(commonErr);

    const body: Record<string, unknown> = {}, updatedFields: string[] = [];
    const fieldSpecs: ReadonlyArray<[string, string?, ((v: any) => unknown)?]> = [
      ['host', 'host', (v: string) => v.trim()], ['port'], ['label'], ['environment'], ['os_type', 'os_type', (v: string) => v.trim()],
      ['collection_enabled', 'collection_enabled', (v: boolean) => (v ? 1 : 0)], ['auth_type', 'credential_type'],
      ['username', 'credential_username', (v: string) => v.trim()], ['host_key_fingerprint'], ['ssh_trust_mode'],
      ['hertzbeat_collection_interval'], ['hertzbeat_monitor_host'], ['hertzbeat_monitor_port'],
    ];
    for (const [argKey, bodyKey = argKey, tx] of fieldSpecs) {
      if (args[argKey] !== undefined) { body[bodyKey] = tx ? tx(args[argKey]) : args[argKey]; updatedFields.push(argKey); }
    }
    const cred = extractCredentialInput(args, context, { allowPrivateKey: true });
    if ('error' in cred) return cred.error;
    const credentialRefValue = cred.kind === 'ref' ? cred.ref : undefined;
    if (cred.kind === 'plaintext') {
      body.credential_value = cred.secret;
      if (body.credential_type === undefined && cred.field === 'private_key') body.credential_type = 'key';
      updatedFields.push('credential');
    } else if (credentialRefValue) {
      updatedFields.push('credential');
    }
    if (!updatedFields.length) return toolError('请提供至少一个要更新的字段', 'NO_UPDATE_FIELDS');

    try {
      const mutation = await inventoryMutations.updateServer({
        id: serverId, body, actorUserId: actor.userId,
        credentialRef: credentialRefValue ? { ref: credentialRefValue, ownerId: actor.userId, toolName: updateServerTool.name } : undefined,
      });
      if (!mutation.success) {
        const credErr = mapCredentialRefOutcome(mutation.credentialOutcome, {
          unknownCode: 'UPDATE_OUTCOME_UNKNOWN', unknownError: '更新服务器提交结果未知，必须先对账，不要重放写请求',
          invalidNextAction: '不要复用该引用；先核对服务器状态', unknownNextAction: '先核对服务器配置及凭据引用状态；未确认结果前不要重试', extraDetails: { serverId },
        });
        if (credErr) return credErr;
        const rolledBack = mutation.credentialOutcome === 'rolled_back', safeCode = normalizeSafeServerCode(mutation.error);
        const safeMsg = mutation.error && SAFE_SERVER_BUSINESS_MESSAGES.has(mutation.error) ? mutation.error : undefined;
        return toolError(
          safeCode ? `更新服务器配置失败：${safeCode}` : safeMsg ?? (rolledBack ? '更新未提交，事务已回滚，凭据引用未消费' : '更新服务器配置失败'),
          safeCode ?? (mutation.error === '服务器不存在' ? 'SERVER_NOT_FOUND' : 'UPDATE_SERVER_FAILED'),
          { details: { serverId, retryable: rolledBack, ...(rolledBack ? { credentialConsumed: false } : {}) }, next_actions: [rolledBack ? '修复失败原因后可使用原 credential_ref 重试' : '核对服务器配置与目标策略后再操作'] },
        );
      }
      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      return {
        success: true, status: 'success', data: { serverId, updatedFields, hertzbeat },
        summary: `✅ 成功更新服务器 ID ${serverId} 配置：${updatedFields.join(', ')}`, details: { serverId, updatedFields, hertzbeat },
        next_actions: hertzbeat.warning === 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' ? ['当前服务器为 SSH 私钥认证，HertzBeat 暂不支持自动同步私钥监控任务'] : hertzbeat.warning ? [`配置已更新，但 HertzBeat 同步提示 ${hertzbeat.warning}`] : [],
      };
    } catch (error) {
      const writeSubmitted = Boolean(error && typeof error === 'object' && (error as { writeSubmitted?: unknown }).writeSubmitted);
      return toolError(writeSubmitted ? '更新服务器结果未知，必须先对账' : '更新服务器失败，尚未提交配置', writeSubmitted ? 'UPDATE_OUTCOME_UNKNOWN' : 'UPDATE_SERVER_FAILED', {
        details: { serverId, configCommitted: writeSubmitted ? 'unknown' : false, retryable: false },
        next_actions: ['先核对服务器状态及凭据引用状态，确认前不要重放写请求'],
      });
    }
  },
};

export const deleteServerTool: AnyAgentTool = createDeleteResourceTool({
  name: 'slide_delete_server',
  description: '不可逆删除已纳管服务器（强制人工单次审批），复用受控删除、关联关系与历史报表保护及 HertzBeat 远端清理流程',
  permission: 'servers:manage', idArg: 'server_id', idArgDescription: '待删除的服务器 ID', idResultKey: 'serverId',
  resourceLabel: '服务器', boundaryKey: 'serverIds', defaultErrorCode: 'DELETE_SERVER_FAILED',
  catchError: '删除服务器失败或平台暂不可用，请先核对服务器状态', catchNextAction: '调用 list_server_instances 核对服务器状态，确认结果前不要盲目重放',
  deleteResource: (id, opts, actor) => managedInventoryService.deleteServer(id, opts, (tId) => serverDatabaseService.deleteServer(tId, actor.userId)),
  mapFailure: (serverId, outcome) => {
    const safeDelete = normalizeSafeDeleteServerError(outcome.error);
    const next_actions = outcome.forceLocalAllowed ? ['HertzBeat 远端监控删除失败；若确认远端不可达且可接受手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录']
      : outcome.error === 'SERVER_HAS_INSTANCE_RELATIONS' ? ['该服务器存在有效资源关联关系（如数据库实例运行宿主机），请先解除关联后再删除']
        : outcome.error === SERVER_HAS_HISTORICAL_REPORTS ? ['该服务器仍有历史巡检报表，按保留策略禁止删除']
          : ['核对服务器状态及关联资源后再操作'];
    return toolError(safeDelete.error, safeDelete.errorCode, {
      data: { serverId, ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}) },
      details: { serverId, statusCode: outcome.statusCode, forceLocalAllowed: Boolean(outcome.forceLocalAllowed) }, next_actions,
    });
  },
});

export const bootstrapServerReadonlyUserTool: AnyAgentTool = {
  name: 'slide_bootstrap_server_readonly_user',
  description: '使用临时高权凭据（如 root）登录目标 Linux 主机，按固定可审计脚本自动识别 OS（kylin/rhel/centos/ubuntu/debian/rocky/almalinux/openeuler/anolis）、创建无 sudo 权限的只读 OS 用户、通过 stdin 生成并写入高熵随机强密码、验证只读账号 SSH 登录后自动纳管服务器并同步 HertzBeat；临时高权凭据用完即焚绝不入库',
  parameters: {
    type: 'object',
    properties: {
      host: { type: 'string', description: '目标 Linux 服务器 IP 地址或主机名' },
      port: { type: 'number', description: 'SSH 端口，默认 22', default: 22 },
      bootstrap_username: { type: 'string', description: '临时高权 SSH 用户名，默认 root（仅本次引导使用，绝不入库）', default: 'root' },
      bootstrap_auth_type: { type: 'string', description: '临时高权 SSH 认证方式，默认 password', enum: ['password', 'key'], default: 'password' },
      credential_ref: { type: 'string', description: '通过 Chat 输入框锁形按钮安全弹窗（POST /api/agent/credentials）签发的一次性临时高权凭据引用，用完即焚绝不入库' },
      readonly_username: { type: 'string', description: '要创建并纳管的只读 OS 用户名，默认 slide_ro（禁止 root 及系统特权名）', default: 'slide_ro' },
      os_type: { type: 'string', description: '可选：显式指定操作系统类型（kylin、rhel、centos、ubuntu、debian、rocky、almalinux、openeuler、anolis）；省略时自动检测 /etc/os-release' },
      label: { type: 'string', description: '可选：服务器显示名称 / 标签' },
      environment: { type: 'string', description: '可选：所属环境', enum: ['development', 'testing', 'staging', 'production'] },
      host_key_fingerprint: { type: 'string', description: '可选：SHA256:... SSH 主机公钥指纹' },
      ssh_trust_mode: { type: 'string', description: '可选：SSH 主机密钥信任模式', enum: ['pinned', 'insecure', 'pending'] },
      ...MONITOR_OVERRIDE_SCHEMA_PROPS,
    },
    required: ['host', 'credential_ref'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 4, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: true,
      serviceDeniedMessage: '服务主体禁止执行服务器只读账号引导',
      boundaryDeniedMessage: '受限委派会话禁止引导新服务器',
    });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;
    const host = typeof args.host === 'string' ? args.host.trim() : '';
    const port = args.port === undefined ? 22 : args.port;
    const bootstrapUsername = args.bootstrap_username === undefined ? 'root' : args.bootstrap_username;
    const cred = extractCredentialInput(args, context, { allowPrivateKey: true });
    if ('error' in cred) return cred.error;
    const bootstrapAuthType = args.bootstrap_auth_type === undefined
      ? (cred.kind === 'plaintext' && cred.field === 'private_key' ? 'key' : 'password')
      : args.bootstrap_auth_type;
    const readonlyUsername = args.readonly_username === undefined ? 'slide_ro' : args.readonly_username;
    if (!host) return invalidArg('host 不能为空');
    if (!isIntInRange(port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    if (!validateBootstrapUsername(bootstrapUsername)) return invalidArg('bootstrap_username 格式无效');
    if (bootstrapAuthType !== 'password' && bootstrapAuthType !== 'key') return invalidArg('bootstrap_auth_type 必须为 password 或 key');
    if (cred.kind === 'none') return invalidArg('必须通过 credential_ref（或在直传模式下通过 password/private_key）提供临时高权凭据');
    if (!validateReadonlyUsername(readonlyUsername)) return invalidArg('readonly_username 必须为 2-32 位小写用户名，且禁止使用 root 或系统特权名');
    if (args.os_type !== undefined && (typeof args.os_type !== 'string' || !args.os_type.trim())) return invalidArg('os_type 不能为空');
    const commonErr = validateCommonServerArgs(args);
    if (commonErr) return invalidArg(commonErr);

    const result = await bootstrapServerReadonlyUser({
      host, port, bootstrapUsername: bootstrapUsername.trim(), bootstrapAuthType,
      ...(cred.kind === 'ref' ? { credentialRef: cred.ref } : { bootstrapSecret: cred.secret }),
      readonlyUsername: readonlyUsername.trim(),
      ...(typeof args.os_type === 'string' ? { osType: args.os_type.trim() } : {}),
      ...(typeof args.label === 'string' && args.label.trim() ? { label: args.label.trim() } : {}),
      ...(args.environment !== undefined ? { environment: args.environment as 'development' | 'testing' | 'staging' | 'production' } : {}),
      ...(typeof args.host_key_fingerprint === 'string' ? { hostKeyFingerprint: args.host_key_fingerprint } : {}),
      ...(args.ssh_trust_mode !== undefined ? { sshTrustMode: args.ssh_trust_mode as 'pinned' | 'insecure' | 'pending' } : {}),
      ...(args.hertzbeat_collection_interval !== undefined ? { hertzbeatCollectionInterval: args.hertzbeat_collection_interval as number } : {}),
      ...(args.hertzbeat_monitor_host !== undefined ? { hertzbeatMonitorHost: args.hertzbeat_monitor_host as string } : {}),
      ...(args.hertzbeat_monitor_port !== undefined ? { hertzbeatMonitorPort: args.hertzbeat_monitor_port as number } : {}),
      actorUserId: actor.userId, toolName: bootstrapServerReadonlyUserTool.name,
    });

    if (!result.success) {
      return toolError(result.error ?? '服务器只读账号引导失败', result.errorCode ?? 'BOOTSTRAP_SERVER_FAILED', {
        data: {
          host: result.host, port: result.port, ...(result.osType ? { osType: result.osType } : {}),
          readonlyUsername: result.readonlyUsername,
          ...(result.existingServerId ? { existingServerId: result.existingServerId } : {}),
          ...(result.userCreated !== undefined ? { userCreated: result.userCreated } : {}),
          ...(result.sshVerified !== undefined ? { sshVerified: result.sshVerified } : {}),
        },
        details: { credentialConsumed: result.credentialConsumed ?? 'unknown', retryable: result.credentialConsumed === false },
        next_actions: result.errorCode === 'SERVER_EXISTS'
          ? ['该服务器已在资产库中，请核对现有服务器配置']
          : result.credentialConsumed === false
            ? ['修正参数或主机地址策略后可重试']
            : ['原临时 credential_ref 已消费，排查失败原因后请重新签发一次性 credential_ref'],
      });
    }

    return {
      success: true, status: 'success',
      data: {
        serverId: result.serverId, host: result.host, port: result.port, os_type: result.osType,
        readonlyUsername: result.readonlyUsername, userCreated: result.userCreated, sshVerified: result.sshVerified, hertzbeat: result.hertzbeat,
      },
      artifacts: result.serverId ? { serverId: result.serverId } : undefined,
      summary: `✅ 已在 ${result.host}:${result.port}（${result.osType}）完成只读用户 ${result.readonlyUsername} 初始化与 SSH 验证，并自动纳管服务器 (ID: ${result.serverId})，HertzBeat 同步状态：${result.hertzbeat?.syncStatus ?? 'none'}`,
      details: {
        serverId: result.serverId, osType: result.osType, readonlyUsername: result.readonlyUsername,
        userCreated: result.userCreated, sshVerified: result.sshVerified, credentialConsumed: result.credentialConsumed ?? (cred.kind === 'ref'),
      },
      next_actions: ['现在可直接对该服务器调用 execute_ssh_readonly、collect_server_diagnostics 或 slide_discover_host_databases'],
    };
  },
};

interface ValidatedBatchBootstrapTarget {
  host: string;
  port: number;
  readonlyUsername: string;
  osType?: string;
  label?: string;
  environment?: 'development' | 'testing' | 'staging' | 'production';
  hostKeyFingerprint?: string;
  sshTrustMode?: 'pinned' | 'insecure' | 'pending';
  hertzbeatCollectionInterval?: number;
  hertzbeatMonitorHost?: string;
  hertzbeatMonitorPort?: number;
}

export const batchBootstrapServersReadonlyUserTool: AnyAgentTool = {
  name: 'slide_batch_bootstrap_servers_readonly_user',
  description: '批量引导初始化多台 Linux 服务器（单批最多 32 台，支持 kylin/rhel/centos/ubuntu/debian/rocky/almalinux/openeuler/anolis）：使用共享临时高权 SSH 凭据逐台创建无 sudo 只读 OS 用户并生成独立高熵随机密码、自动纳管服务器并同步 HertzBeat，且默认对每台服务器自动盘点正在运行的数据库进程与监听端口（便于衔接 slide_batch_add_databases 批量纳管数据库）；临时高权凭据用完即焚绝不入库',
  parameters: {
    type: 'object',
    properties: {
      targets: {
        type: 'array',
        description: '待初始化并纳管的服务器列表（1-32 台，可直接承接 discover_database_endpoints 发现的 SSH 主机）',
        items: {
          type: 'object',
          properties: {
            host: { type: 'string', description: '目标 Linux 服务器 IP 地址或主机名' },
            port: { type: 'number', description: 'SSH 端口，默认 22', default: 22 },
            os_type: { type: 'string', description: '可选：显式指定操作系统类型；省略时自动识别 /etc/os-release' },
            label: { type: 'string', description: '可选：服务器显示名称 / 标签' },
            environment: { type: 'string', description: '可选：所属环境', enum: ['development', 'testing', 'staging', 'production'] },
            readonly_username: { type: 'string', description: '可选：覆盖顶层默认只读用户名' },
            host_key_fingerprint: { type: 'string', description: '可选：SHA256:... SSH 主机公钥指纹' },
            ssh_trust_mode: { type: 'string', description: '可选：SSH 主机密钥信任模式', enum: ['pinned', 'insecure', 'pending'] },
            hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
            hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机' },
            hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
          },
          required: ['host'],
        },
      },
      bootstrap_username: { type: 'string', description: '共享临时高权 SSH 用户名，默认 root（仅本次引导使用，绝不入库）', default: 'root' },
      bootstrap_auth_type: { type: 'string', description: '共享临时高权 SSH 认证方式，默认 password', enum: ['password', 'key'], default: 'password' },
      credential_ref: { type: 'string', description: '通过 Chat 安全弹窗为 slide_batch_bootstrap_servers_readonly_user 签发的一次性共享临时高权凭据引用，消费一次复用于本批所有主机，用完即焚绝不入库' },
      readonly_username: { type: 'string', description: '默认创建的只读 OS 用户名，默认 slide_ro', default: 'slide_ro' },
      environment: { type: 'string', description: '可选：顶层默认所属环境', enum: ['development', 'testing', 'staging', 'production'] },
      ssh_trust_mode: { type: 'string', description: '可选：顶层默认 SSH 主机密钥信任模式', enum: ['pinned', 'insecure', 'pending'] },
      skip_existing: { type: 'boolean', description: '遇到已纳管服务器时自动跳过初始化并记录已有 serverId，默认 true', default: true },
      discover_databases: { type: 'boolean', description: '完成纳管或命中已有服务器后自动调用只读盘点识别宿主机运行的数据库进程与端口，默认 true', default: true },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['targets'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 4, requiredPermissions: ['servers:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: true,
      serviceDeniedMessage: '服务主体禁止批量执行服务器只读账号引导',
      boundaryDeniedMessage: '受限委派会话禁止批量引导新服务器',
    });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;

    if (!Array.isArray(args.targets) || args.targets.length === 0 || args.targets.length > MAX_BATCH_BOOTSTRAP_TARGETS) {
      return invalidArg(`targets 必须为 1-${MAX_BATCH_BOOTSTRAP_TARGETS} 项的数组`);
    }
    const bootstrapUsername = args.bootstrap_username === undefined ? 'root' : args.bootstrap_username;
    const cred = extractCredentialInput(args, context, { allowPrivateKey: true });
    if ('error' in cred) return cred.error;
    if (cred.kind === 'none') {
      return invalidArg('必须通过 credential_ref（或在直传模式下通过 password/private_key）提供共享临时高权凭据');
    }
    const bootstrapAuthType = args.bootstrap_auth_type === undefined
      ? (cred.kind === 'plaintext' && cred.field === 'private_key' ? 'key' : 'password')
      : args.bootstrap_auth_type;
    const defaultReadonlyUsername = args.readonly_username === undefined ? 'slide_ro' : args.readonly_username;
    if (!validateBootstrapUsername(bootstrapUsername)) return invalidArg('bootstrap_username 格式无效');
    if (bootstrapAuthType !== 'password' && bootstrapAuthType !== 'key') return invalidArg('bootstrap_auth_type 必须为 password 或 key');
    if (!validateReadonlyUsername(defaultReadonlyUsername)) return invalidArg('readonly_username 必须为 2-32 位小写用户名，且禁止使用 root 或系统特权名');
    if (args.environment !== undefined && (typeof args.environment !== 'string' || !STANDARD_ENVIRONMENTS.has(args.environment))) {
      return invalidArg('environment 必须为 development、testing、staging 或 production');
    }
    if (args.ssh_trust_mode !== undefined && (typeof args.ssh_trust_mode !== 'string' || !SSH_TRUST_MODES.has(args.ssh_trust_mode))) {
      return invalidArg('ssh_trust_mode 必须为 pinned、insecure 或 pending');
    }
    if (args.skip_existing !== undefined && typeof args.skip_existing !== 'boolean') return invalidArg('skip_existing 必须为布尔值');
    if (args.discover_databases !== undefined && typeof args.discover_databases !== 'boolean') return invalidArg('discover_databases 必须为布尔值');

    const skipExisting = args.skip_existing !== false;
    const discoverDatabases = args.discover_databases !== false;
    const defaultEnv = args.environment as 'development' | 'testing' | 'staging' | 'production' | undefined;
    const defaultTrustMode = args.ssh_trust_mode as 'pinned' | 'insecure' | 'pending' | undefined;

    const validatedTargets: ValidatedBatchBootstrapTarget[] = [];
    const seenEndpoints = new Set<string>();
    for (let index = 0; index < args.targets.length; index++) {
      const raw = args.targets[index];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalidArg(`targets[${index}] 必须为对象`);
      const item = raw as Record<string, unknown>;
      const host = typeof item.host === 'string' ? item.host.trim() : '';
      const port = item.port === undefined ? 22 : item.port;
      if (!host) return invalidArg(`targets[${index}].host 不能为空`);
      if (!isIntInRange(port, 1, 65535)) return invalidArg(`targets[${index}].port 必须为 1-65535 的整数`);
      if (item.os_type !== undefined && (typeof item.os_type !== 'string' || !item.os_type.trim())) return invalidArg(`targets[${index}].os_type 不能为空`);
      const commonErr = validateCommonServerArgs(item);
      if (commonErr) return invalidArg(`targets[${index}]: ${commonErr}`);
      const roUser = item.readonly_username === undefined ? defaultReadonlyUsername.trim() : String(item.readonly_username).trim();
      if (!validateReadonlyUsername(roUser)) return invalidArg(`targets[${index}].readonly_username 格式无效或为保留特权名`);
      const endpointKey = `${host.toLowerCase()}:${port}`;
      if (seenEndpoints.has(endpointKey)) return invalidArg(`批次内存在重复服务器地址：${host}:${port}`);
      seenEndpoints.add(endpointKey);

      validatedTargets.push({
        host,
        port,
        readonlyUsername: roUser,
        ...(typeof item.os_type === 'string' ? { osType: item.os_type.trim() } : {}),
        ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim() } : {}),
        ...((item.environment ?? defaultEnv) !== undefined ? { environment: (item.environment ?? defaultEnv) as 'development' | 'testing' | 'staging' | 'production' } : {}),
        ...(typeof item.host_key_fingerprint === 'string' ? { hostKeyFingerprint: item.host_key_fingerprint } : {}),
        ...((item.ssh_trust_mode ?? defaultTrustMode) !== undefined ? { sshTrustMode: (item.ssh_trust_mode ?? defaultTrustMode) as 'pinned' | 'insecure' | 'pending' } : {}),
        ...(item.hertzbeat_collection_interval !== undefined ? { hertzbeatCollectionInterval: item.hertzbeat_collection_interval as number } : {}),
        ...(item.hertzbeat_monitor_host !== undefined ? { hertzbeatMonitorHost: item.hertzbeat_monitor_host as string } : {}),
        ...(item.hertzbeat_monitor_port !== undefined ? { hertzbeatMonitorPort: item.hertzbeat_monitor_port as number } : {}),
      });
    }

    const preExistingByEndpoint = new Map<string, number>();
    for (let index = 0; index < validatedTargets.length; index++) {
      const target = validatedTargets[index];
      const precheck = await prevalidateBootstrapTarget(
        {
          host: target.host,
          port: target.port,
          bootstrapUsername: bootstrapUsername.trim(),
          bootstrapAuthType,
          readonlyUsername: target.readonlyUsername,
          osType: target.osType,
          hostKeyFingerprint: target.hostKeyFingerprint,
          sshTrustMode: target.sshTrustMode,
        },
        { allowExisting: skipExisting },
      );
      if (!precheck.ok) {
        return toolError(`targets[${index}]（${target.host}:${target.port}）预检失败：${precheck.error ?? '预检未通过'}`, precheck.errorCode ?? 'BOOTSTRAP_PRECHECK_FAILED', {
          data: {
            host: target.host,
            port: target.port,
            ...(precheck.existingServerId !== undefined ? { existingServerId: precheck.existingServerId } : {}),
          },
          details: { credentialConsumed: false, retryable: true },
          next_actions: ['修正对应目标参数、SSH 主机信任配置或地址策略后重试（原 credential_ref 未消费）'],
        });
      }
      if (precheck.existingServerId !== undefined) {
        preExistingByEndpoint.set(`${target.host.toLowerCase()}:${target.port}`, precheck.existingServerId);
      }
    }

    const targetsNeedingBootstrap = validatedTargets.filter(
      (target) => !preExistingByEndpoint.has(`${target.host.toLowerCase()}:${target.port}`),
    );

    let activeSecret: string | undefined;
    let credentialConsumed = false;
    if (targetsNeedingBootstrap.length > 0) {
      if (cred.kind === 'ref') {
        let consumed: string | null;
        try {
          consumed = await credentialReferenceService.consume(cred.ref, actor.userId, batchBootstrapServersReadonlyUserTool.name);
        } catch {
          return toolError('凭据引用消费回执未知，请先核对状态并按需重新签发，不要盲目重放', 'CREDENTIAL_REFERENCE_UNAVAILABLE', {
            details: { credentialConsumed: 'unknown', retryable: false },
            next_actions: ['凭据引用消费回执未知，请先核对状态并按需重新签发，不要盲目重放'],
          });
        }
        if (consumed === null) {
          return toolError('凭据引用无效、已过期或已消费', 'INVALID_CREDENTIAL_REF', {
            details: { retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['不要复用该引用；请在 Chat 安全弹窗重新为 slide_batch_bootstrap_servers_readonly_user 签发 credential_ref'],
          });
        }
        credentialConsumed = true;
        if (!consumed.trim()) {
          return toolError('批量引导失败：EMPTY_CREDENTIAL', 'EMPTY_CREDENTIAL', { details: { retryable: false, credentialConsumed: true } });
        }
        activeSecret = consumed;
      } else {
        activeSecret = cred.secret;
      }
    }

    const bootstrapped: Array<Record<string, unknown>> = [];
    const skippedExisting: Array<Record<string, unknown>> = [];
    const failed: Array<Record<string, unknown>> = [];
    const discoveredDatabases: Array<Record<string, unknown>> = [];

    const runHostDbDiscovery = async (serverId: number, host: string): Promise<Record<string, unknown>> => {
      try {
        const { result: res } = await executeToolWithPolicy(
          actor,
          discoverHostDatabasesTool,
          { serverId },
          async () => ({ type: 'server', serverId }),
          undefined,
          undefined,
          DEFAULT_AGENT_ID,
          { sessionKey: context?.sessionId, signal: context?.signal },
        );
        if (!res.success || !res.data || typeof res.data !== 'object') {
          return { attempted: true, success: false, errorCode: res.errorCode ?? 'HOST_DB_DISCOVERY_FAILED' };
        }
        const data = res.data as Record<string, unknown>;
        const items = Array.isArray(data.discoveredDatabases) ? data.discoveredDatabases : [];
        for (const entry of items) {
          if (entry && typeof entry === 'object') {
            discoveredDatabases.push({ ...(entry as Record<string, unknown>), serverId, serverHost: host });
          }
        }
        return {
          attempted: true,
          success: true,
          discoveredCount: items.length,
          oracleSids: Array.isArray(data.oracleSids) ? data.oracleSids : [],
        };
      } catch {
        return { attempted: true, success: false, errorCode: 'HOST_DB_DISCOVERY_FAILED' };
      }
    };

    try {
      for (const target of validatedTargets) {
        if (context?.signal?.aborted) {
          failed.push({ host: target.host, port: target.port, errorCode: 'TOOL_EXECUTION_CANCELLED', error: '批量引导已取消' });
          continue;
        }
        const preExistingId = preExistingByEndpoint.get(`${target.host.toLowerCase()}:${target.port}`);
        if (preExistingId !== undefined && skipExisting) {
          const hostDiscovery = discoverDatabases
            ? await runHostDbDiscovery(preExistingId, target.host)
            : undefined;
          skippedExisting.push({
            host: target.host,
            port: target.port,
            existingServerId: preExistingId,
            reason: 'SERVER_EXISTS',
            ...(hostDiscovery ? { hostDatabaseDiscovery: hostDiscovery } : {}),
          });
          continue;
        }
        const res = await bootstrapServerReadonlyUser({
          host: target.host,
          port: target.port,
          bootstrapUsername: bootstrapUsername.trim(),
          bootstrapAuthType,
          bootstrapSecret: activeSecret,
          readonlyUsername: target.readonlyUsername,
          ...(target.osType !== undefined ? { osType: target.osType } : {}),
          ...(target.label !== undefined ? { label: target.label } : {}),
          ...(target.environment !== undefined ? { environment: target.environment } : {}),
          ...(target.hostKeyFingerprint !== undefined ? { hostKeyFingerprint: target.hostKeyFingerprint } : {}),
          ...(target.sshTrustMode !== undefined ? { sshTrustMode: target.sshTrustMode } : {}),
          ...(target.hertzbeatCollectionInterval !== undefined ? { hertzbeatCollectionInterval: target.hertzbeatCollectionInterval } : {}),
          ...(target.hertzbeatMonitorHost !== undefined ? { hertzbeatMonitorHost: target.hertzbeatMonitorHost } : {}),
          ...(target.hertzbeatMonitorPort !== undefined ? { hertzbeatMonitorPort: target.hertzbeatMonitorPort } : {}),
          actorUserId: actor.userId,
          toolName: batchBootstrapServersReadonlyUserTool.name,
        });

        if (res.success && res.serverId) {
          const hostDiscovery = discoverDatabases ? await runHostDbDiscovery(res.serverId, res.host) : undefined;
          bootstrapped.push({
            serverId: res.serverId,
            host: res.host,
            port: res.port,
            os_type: res.osType,
            readonlyUsername: res.readonlyUsername,
            userCreated: res.userCreated,
            sshVerified: res.sshVerified,
            hertzbeat: res.hertzbeat,
            ...(hostDiscovery ? { hostDatabaseDiscovery: hostDiscovery } : {}),
          });
          continue;
        }

        if (res.errorCode === 'SERVER_EXISTS' && skipExisting) {
          const hostDiscovery = discoverDatabases && res.existingServerId
            ? await runHostDbDiscovery(res.existingServerId, target.host)
            : undefined;
          skippedExisting.push({
            host: target.host,
            port: target.port,
            ...(res.existingServerId ? { existingServerId: res.existingServerId } : {}),
            reason: 'SERVER_EXISTS',
            ...(hostDiscovery ? { hostDatabaseDiscovery: hostDiscovery } : {}),
          });
          continue;
        }

        failed.push({
          host: target.host,
          port: target.port,
          errorCode: res.errorCode ?? 'BOOTSTRAP_SERVER_FAILED',
          error: res.error ?? '服务器只读账号引导失败',
        });
      }
    } finally {
      activeSecret = undefined;
    }

    const total = validatedTargets.length;
    const allFailed = bootstrapped.length === 0 && skippedExisting.length === 0 && failed.length > 0;
    const partial = failed.length > 0 && !allFailed;
    const unmanagedDbs = discoveredDatabases.filter((d) => d.alreadyManaged === false);
    const nextActions: string[] = [];
    if (unmanagedDbs.length > 0) {
      nextActions.push(`在已纳管宿主机上共发现 ${unmanagedDbs.length} 个未纳管数据库候选端口，可直接调用 slide_batch_add_databases 批量纳管`);
    }
    if (failed.length > 0) {
      nextActions.push(`有 ${failed.length} 台服务器初始化失败，请查看对应 errorCode 后针对性重试`);
    }

    return {
      success: !allFailed,
      status: allFailed ? 'error' : partial ? 'warning' : 'success',
      ...(allFailed ? { error: `批量服务器初始化全部失败（${failed.length}/${total}）`, errorCode: 'BATCH_BOOTSTRAP_SERVER_FAILED' } : {}),
      data: {
        total,
        bootstrappedCount: bootstrapped.length,
        skippedCount: skippedExisting.length,
        failedCount: failed.length,
        bootstrapped,
        skippedExisting,
        failed,
        ...(discoverDatabases ? { discoveredDatabases, discoveredDatabaseCount: discoveredDatabases.length, unmanagedDatabaseCount: unmanagedDbs.length } : {}),
      },
      summary: `批量服务器引导完成：新建纳管 ${bootstrapped.length} 台，跳过已存在 ${skippedExisting.length} 台，失败 ${failed.length} 台（共 ${total} 台）${discoverDatabases ? `；宿主机盘点发现 ${discoveredDatabases.length} 个数据库候选（未纳管 ${unmanagedDbs.length} 个）` : ''}`,
      details: {
        total,
        bootstrappedCount: bootstrapped.length,
        skippedCount: skippedExisting.length,
        failedCount: failed.length,
        discoveredDatabaseCount: discoveredDatabases.length,
        unmanagedDatabaseCount: unmanagedDbs.length,
        credentialConsumed,
      },
      next_actions: nextActions,
    };
  },
};

export const serverCrudTools = [addServerTool, updateServerTool, deleteServerTool, bootstrapServerReadonlyUserTool, batchBootstrapServersReadonlyUserTool];
toolCatalog.registerAll(serverCrudTools);
