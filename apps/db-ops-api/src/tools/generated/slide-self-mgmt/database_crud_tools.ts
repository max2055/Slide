/**
 * Tier 1 Database CRUD & On-Demand Probe Agent Tools
 *
 * - `slide_add_database`: registers MySQL / PostgreSQL / Oracle / Dameng via shared
 *   `inventoryMutations` (pending-credentials by default, or single-use `credential_ref`
 *   consumed atomically in the same transaction; auto-grants `admin` scope for scoped
 *   operators; conceals unauthorized conflict identities).
 * - `slide_delete_database`: irreversible removal gated by `approval: 'mandatory'` and
 *   `requiredInstanceLevel: 'admin'`, reusing `managedInventoryService.deleteInstance`.
 * - `slide_probe_database`: on-demand short-lived probe for a registered `instance_id`
 *   only (`effect: 'execute'`, `approval: 'never'`), reusing `probeInstanceOnDemand`.
 */

import { hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../../../auth/require-instance-access.js';
import { CredentialRotationRequiredError } from '../../../credential-rotation.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { DATABASE_PASSWORD_TOO_LONG } from '../../../monitoring/hertzbeat/app-profiles.js';
import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { managedInventoryService } from '../../../monitoring/hertzbeat/inventory-service.js';
import { probeInstanceOnDemand } from '../../../on-demand-db.js';
import { toolCatalog } from '../../catalog.js';
import { rejectPlaintextCredentialArgs } from '../../credential-guard.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';

const CREATABLE_DB_TYPES = new Set(['mysql', 'postgresql', 'oracle', 'dameng']);
const DB_ENVIRONMENTS = new Set(['development', 'testing', 'staging', 'production']);

const SAFE_CREATE_DB_ERROR_CODES = new Set([
  DATABASE_PASSWORD_TOO_LONG,
  'MANAGED_MONITOR_TARGET_CONFLICT',
  'MONITOR_HOST_DENIED',
  'MONITOR_HOST_INVALID',
  'MONITOR_PORT_INVALID',
  'MONITOR_INTERVAL_INVALID',
  'MONITOR_INSTANCE_TOO_LONG',
  'DATABASE_TYPE_UNSUPPORTED',
  'EMPTY_PASSWORD',
]);

function isSafeErrorCode(value: string | undefined): value is string {
  if (!value) return false;
  return SAFE_CREATE_DB_ERROR_CODES.has(value) || /^(?:DB_TARGET_|DATABASE_TARGET_|MONITOR_|MANAGED_MONITOR_)[A-Z0-9_]+$/.test(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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
      return 'hertzbeat_monitor_port 必须是 1-65535 之间的整数（null 可清除覆盖）';
    }
  }
  return null;
}

export const addDatabaseTool: AnyAgentTool = {
  name: 'slide_add_database',
  description: '新增纳管数据库实例（支持 mysql、postgresql、oracle、dameng）。默认以无凭据模式登记，或通过服务端签发的一次性 credential_ref 同事务写入密码；严禁传递明文密码',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '数据库实例名称（同环境唯一）' },
      db_type: {
        type: 'string',
        description: '数据库类型',
        enum: ['mysql', 'postgresql', 'oracle', 'dameng'],
      },
      host: { type: 'string', description: '数据库主机地址或 IP' },
      port: { type: 'number', description: '数据库端口（1-65535）' },
      environment: {
        type: 'string',
        description: '所属环境，默认 development',
        enum: ['development', 'testing', 'staging', 'production'],
        default: 'development',
      },
      username: { type: 'string', description: '数据库用户名（使用 credential_ref 时必填）' },
      credential_ref: { type: 'string', description: '可选：通过 POST /api/agent/credentials 签发的一次性密码引用' },
      database_name: { type: 'string', description: '可选：默认数据库名 / Oracle 服务名' },
      description: { type: 'string', description: '可选：实例描述' },
      max_connections: { type: 'number', description: '可选：最大连接数（1-10000）' },
      connection_timeout_ms: { type: 'number', description: '可选：连接超时毫秒数（1000-300000）' },
      hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
      hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机' },
      hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['name', 'db_type', 'host', 'port'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['instance:create'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: true });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止直接纳管数据库实例', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (context.actor.resourceBoundary) {
      return { success: false, status: 'error', error: '受限委派会话禁止新建数据库实例', errorCode: 'RESOURCE_BOUNDARY_DENIED' };
    }

    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const dbType = typeof args.db_type === 'string' ? args.db_type.trim() : '';
    const host = typeof args.host === 'string' ? args.host.trim() : '';
    const port = args.port;
    const environment = args.environment === undefined ? 'development' : args.environment;

    if (!name) {
      return { success: false, status: 'error', error: 'name 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (!CREATABLE_DB_TYPES.has(dbType)) {
      return { success: false, status: 'error', error: 'db_type 必须为 mysql、postgresql、oracle 或 dameng', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (!host) {
      return { success: false, status: 'error', error: 'host 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { success: false, status: 'error', error: 'port 必须为 1-65535 的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typeof environment !== 'string' || !DB_ENVIRONMENTS.has(environment)) {
      return { success: false, status: 'error', error: 'environment 必须为 development、testing、staging 或 production', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.username !== undefined && typeof args.username !== 'string') {
      return { success: false, status: 'error', error: 'username 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.credential_ref !== undefined && (typeof args.credential_ref !== 'string' || !args.credential_ref.trim())) {
      return { success: false, status: 'error', error: 'credential_ref 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.database_name !== undefined && typeof args.database_name !== 'string') {
      return { success: false, status: 'error', error: 'database_name 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.description !== undefined && typeof args.description !== 'string') {
      return { success: false, status: 'error', error: 'description 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.max_connections !== undefined && (typeof args.max_connections !== 'number' || !Number.isInteger(args.max_connections) || args.max_connections < 1 || args.max_connections > 10000)) {
      return { success: false, status: 'error', error: 'max_connections 必须为 1-10000 的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.connection_timeout_ms !== undefined && (typeof args.connection_timeout_ms !== 'number' || !Number.isInteger(args.connection_timeout_ms) || args.connection_timeout_ms < 1000 || args.connection_timeout_ms > 300000)) {
      return { success: false, status: 'error', error: 'connection_timeout_ms 必须为 1000-300000 的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    const overrideErr = validateMonitorOverrideArgs(args);
    if (overrideErr) {
      return { success: false, status: 'error', error: overrideErr, errorCode: 'INVALID_ARGUMENTS' };
    }

    const credentialRefValue = optionalNonEmptyString(args.credential_ref);
    const username = typeof args.username === 'string' ? args.username.trim() : '';
    if (credentialRefValue && !username) {
      return {
        success: false,
        status: 'error',
        error: '通过 credential_ref 写入密码时必须提供非空 username',
        errorCode: 'INVALID_ARGUMENTS',
      };
    }

    const body: Record<string, unknown> = {
      name,
      db_type: dbType,
      host,
      port,
      environment,
      username,
      ...(typeof args.database_name === 'string' ? { database_name: args.database_name.trim() } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.max_connections !== undefined ? { max_connections: args.max_connections } : {}),
      ...(args.connection_timeout_ms !== undefined ? { connection_timeout_ms: args.connection_timeout_ms } : {}),
      ...(args.hertzbeat_collection_interval !== undefined ? { hertzbeat_collection_interval: args.hertzbeat_collection_interval } : {}),
      ...(args.hertzbeat_monitor_host !== undefined ? { hertzbeat_monitor_host: args.hertzbeat_monitor_host } : {}),
      ...(args.hertzbeat_monitor_port !== undefined ? { hertzbeat_monitor_port: args.hertzbeat_monitor_port } : {}),
    };

    try {
      const mutation = await inventoryMutations.createDatabaseInstance({
        body,
        credentialRef: credentialRefValue
          ? { ref: credentialRefValue, ownerId: context.actor.userId, toolName: addDatabaseTool.name }
          : undefined,
        autoGrantAdminUserId: hasUnrestrictedInstanceAccess(context.actor) ? undefined : context.actor.userId,
        createdBy: context.actor.userId,
      });

      if (!mutation.success || !mutation.instanceId) {
        if (mutation.credentialOutcome === 'invalid') {
          return {
            success: false,
            status: 'error',
            error: '凭据引用无效、已过期或已消费',
            errorCode: 'INVALID_CREDENTIAL_REF',
            details: { retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['不要复用该引用；先核对目标实例列表后重新签发 credential_ref'],
          };
        }
        if (mutation.credentialOutcome === 'unknown') {
          return {
            success: false,
            status: 'error',
            error: '创建提交结果未知，必须先对账，不要重放写请求',
            errorCode: 'CREATE_OUTCOME_UNKNOWN',
            details: { retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['先调用 list_database_instances 核对是否已创建成功；未确认前不要重试或申请新引用'],
          };
        }
        // Conceal unauthorized physical-occupancy conflict identities.
        const existingId = mutation.existingInstanceId;
        const canSeeExisting = existingId !== undefined
          && hasInstanceAccess(context.actor, existingId, 'read-only');
        const rolledBack = mutation.credentialOutcome === 'rolled_back';
        if (existingId !== undefined) {
          return {
            success: false,
            status: 'warning',
            error: canSeeExisting
              ? `该数据库地址已被已有实例 (ID: ${existingId}) 纳管`
              : '该数据库地址或名称已被占用，无法重复纳管',
            errorCode: 'DATABASE_INSTANCE_EXISTS',
            data: {
              ...(canSeeExisting ? { instanceId: existingId } : {}),
              credentialStatus: 'existing',
            },
            ...(canSeeExisting ? { artifacts: { instanceId: existingId } } : {}),
            details: {
              ...(canSeeExisting ? { instanceId: existingId } : {}),
              retryable: false,
              ...(rolledBack ? { credentialConsumed: false } : {}),
            },
            next_actions: [
              canSeeExisting
                ? `复用已有实例 ID ${existingId}，不要重复纳管`
                : '核对目标地址、端口、库名与实例名称，避免重复纳管',
            ],
          };
        }

        const safeCode = isSafeErrorCode(mutation.error) ? mutation.error : undefined;
        const isConflict = mutation.error?.includes('已存在') || mutation.error?.includes('已被') || mutation.error?.includes('正在删除');
        const errorCode = safeCode ?? (isConflict ? 'DATABASE_INSTANCE_CONFLICT' : 'CREATE_DATABASE_FAILED');
        const safeMessage = safeCode === DATABASE_PASSWORD_TOO_LONG
          ? '数据库密码超过 90 字节上限，事务已回滚，凭据引用未消费'
          : safeCode === 'MANAGED_MONITOR_TARGET_CONFLICT'
            ? '目标 MySQL 端点已由纳管监控占用，无法重复创建'
            : safeCode
              ? `新增数据库实例失败：${safeCode}`
              : isConflict
                ? '数据库实例名称或目标地址存在冲突，无法创建'
                : rolledBack
                  ? '新增数据库实例未提交，事务已回滚，凭据引用未消费'
                  : '新增数据库实例失败';
        const isTargetPolicyDenied = Boolean(safeCode && /^(?:DB_TARGET_|DATABASE_TARGET_|MONITOR_HOST_DENIED)/.test(safeCode));
        return {
          success: false,
          status: 'error',
          error: safeMessage,
          errorCode,
          details: {
            retryable: rolledBack && !isConflict && safeCode !== DATABASE_PASSWORD_TOO_LONG && !isTargetPolicyDenied,
            ...(rolledBack ? { credentialConsumed: false } : {}),
          },
          next_actions: rolledBack
            ? ['修复失败原因后可使用原 credential_ref 重试（若密码超长需重新签发更短密码的引用）']
            : ['检查实例参数、网络目标策略和数据库存储状态后重试'],
        };
      }

      const credentialStatus = credentialRefValue ? 'configured' : 'pending_credentials';
      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const nextActions: string[] = [];
      if (credentialStatus === 'pending_credentials') {
        nextActions.push('如需启用监控采集或直连诊断，请通过 slide_update_db_config（携带 credential_ref）或在数据库管理页面补充密码');
      } else if (hertzbeat.warning) {
        nextActions.push(`本地实例已创建，但监控同步提示 ${hertzbeat.warning}；可在核对配置后触发监控同步`);
      }

      return {
        success: true,
        status: 'success',
        data: {
          instanceId: mutation.instanceId,
          name,
          db_type: dbType,
          host,
          port,
          environment,
          credentialStatus,
          hertzbeat,
        },
        artifacts: { instanceId: mutation.instanceId },
        summary: credentialStatus === 'configured'
          ? `✅ 已纳管 ${dbType} 数据库实例 "${name}" (ID: ${mutation.instanceId})，HertzBeat 同步状态：${hertzbeat.syncStatus}`
          : `✅ 已登记 ${dbType} 数据库实例 "${name}" (ID: ${mutation.instanceId})，等待配置凭据`,
        details: {
          instanceId: mutation.instanceId,
          credentialStatus,
          hertzbeat,
        },
        next_actions: nextActions,
      };
    } catch {
      return {
        success: false,
        status: 'error',
        error: '新增数据库实例失败',
        errorCode: 'CREATE_DATABASE_FAILED',
        details: { retryable: false },
        next_actions: ['请先调用 list_database_instances 核对实例状态，确认无重复后再操作'],
      };
    }
  },
};

export const deleteDatabaseTool: AnyAgentTool = {
  name: 'slide_delete_database',
  description: '不可逆删除已纳管的数据库实例（强制人工单次审批且需该实例 admin 级别权限），复用受控删除与 HertzBeat 远端清理流程',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '待删除的数据库实例 ID（必须精确指定）' },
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
    required: ['instance_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 4,
  requiredPermissions: ['instance:delete'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止删除数据库实例', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (!isPositiveInt(args.instance_id)) {
      return { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.delete_remote !== undefined && typeof args.delete_remote !== 'boolean') {
      return { success: false, status: 'error', error: 'delete_remote 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.force_local !== undefined && typeof args.force_local !== 'boolean') {
      return { success: false, status: 'error', error: 'force_local 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }

    const instanceId = args.instance_id;
    if (context.instanceId !== undefined && context.instanceId !== instanceId) {
      return { success: false, status: 'error', error: '实例上下文不一致，已取消删除', errorCode: 'RESOURCE_MISMATCH' };
    }
    if (context.actor.resourceBoundary && !context.actor.resourceBoundary.instanceIds.includes(instanceId)) {
      return { success: false, status: 'error', error: '目标实例超出当前会话资源边界', errorCode: 'RESOURCE_FORBIDDEN' };
    }

    const deleteRemote = args.delete_remote !== false;
    const forceLocal = args.force_local === true;

    try {
      const outcome = await managedInventoryService.deleteInstance(
        instanceId,
        { deleteRemote, forceLocal },
        (targetId) => instanceDatabaseService.deleteInstance(targetId),
      );

      if (!outcome.success) {
        const nextActions: string[] = [];
        if (outcome.forceLocalAllowed) {
          nextActions.push('HertzBeat 远端监控删除失败；若确认远端不可达且可接受后续手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录');
        } else if (outcome.error === 'HERTZBEAT_ALERT_RULE_BOUND') {
          nextActions.push('该监控任务仍绑定了告警规则，请先解绑对应告警规则后再删除');
        } else {
          nextActions.push('核对实例当前状态与依赖关系后再决定后续操作');
        }
        return {
          success: false,
          status: 'error',
          error: `删除数据库实例失败：${outcome.error ?? 'INSTANCE_REMOVAL_FAILED'}`,
          errorCode: outcome.error ?? 'INSTANCE_REMOVAL_FAILED',
          data: {
            instanceId,
            lifecycleState: outcome.state ?? 'available',
            reasons: outcome.reasons ?? [],
            ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}),
          },
          details: {
            instanceId,
            statusCode: outcome.statusCode,
            lifecycleState: outcome.state,
            reasons: outcome.reasons,
            forceLocalAllowed: Boolean(outcome.forceLocalAllowed),
          },
          next_actions: nextActions,
        };
      }

      return {
        success: true,
        status: 'success',
        data: {
          instanceId,
          deleted: true,
          lifecycleState: outcome.state ?? 'deleted',
          deleteRemote,
          forceLocal,
        },
        artifacts: { instanceId },
        summary: `✅ 已删除数据库实例 ID ${instanceId}（delete_remote=${deleteRemote}）`,
        details: { instanceId, deleteRemote, forceLocal, lifecycleState: outcome.state ?? 'deleted' },
        next_actions: [],
      };
    } catch {
      return {
        success: false,
        status: 'error',
        error: '删除数据库实例结果未知或平台暂不可用，请先核对实例状态',
        errorCode: 'INSTANCE_REMOVAL_FAILED',
        details: { instanceId, retryable: false },
        next_actions: ['调用 list_database_instances 核对实例状态，确认结果前不要盲目重放'],
      };
    }
  },
};

export const probeDatabaseTool: AnyAgentTool = {
  name: 'slide_probe_database',
  description: '对已纳管数据库实例按需发起一次短连接连通性与版本探测（仅接受已纳管 instance_id，执行完毕立即释放连接，不接受任意地址或明文凭据）',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '已纳管的数据库实例 ID' },
    },
    required: ['instance_id'],
  },
  group: 'db_ops',
  requiresApproval: false,
  dangerLevel: 2,
  requiredPermissions: ['instance:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止直接发起数据库探活', errorCode: 'SERVICE_ACTOR_DENIED' };
    }
    if (!isPositiveInt(args.instance_id)) {
      return { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }

    const instanceId = args.instance_id;
    if (context.instanceId !== undefined && context.instanceId !== instanceId) {
      return { success: false, status: 'error', error: '实例上下文不一致', errorCode: 'RESOURCE_MISMATCH' };
    }
    if (context.actor.resourceBoundary && !context.actor.resourceBoundary.instanceIds.includes(instanceId)) {
      return { success: false, status: 'error', error: '目标实例超出当前会话资源边界', errorCode: 'RESOURCE_FORBIDDEN' };
    }

    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) {
        return {
          success: false,
          status: 'error',
          error: `未找到数据库实例 ID ${instanceId}`,
          errorCode: 'INSTANCE_NOT_FOUND',
          next_actions: ['调用 list_database_instances 确认实例 ID'],
        };
      }
      if (instance.lifecycle_state && instance.lifecycle_state !== 'available') {
        return {
          success: false,
          status: 'error',
          error: '实例正在删除或已删除，无法探活',
          errorCode: 'INSTANCE_REMOVED',
        };
      }

      const probe = await probeInstanceOnDemand(instanceId);
      if (!probe.connected) {
        return {
          success: false,
          status: 'error',
          error: `数据库实例 "${instance.name}" (ID: ${instanceId}) 按需探测连接失败`,
          errorCode: 'DATABASE_PROBE_FAILED',
          data: {
            instanceId,
            name: instance.name,
            dbType: probe.dbType ?? instance.db_type,
            connected: false,
            version: null,
          },
          next_actions: ['检查数据库服务状态、网络可达性以及实例凭据配置'],
        };
      }

      return {
        success: true,
        status: 'success',
        data: {
          instanceId,
          name: instance.name,
          dbType: probe.dbType ?? instance.db_type,
          connected: true,
          version: probe.version,
        },
        summary: `✅ 数据库实例 "${instance.name}" (ID: ${instanceId}) 连通正常${probe.version ? `，版本：${probe.version}` : ''}`,
        details: {
          instanceId,
          dbType: probe.dbType ?? instance.db_type,
          version: probe.version,
        },
        next_actions: [],
      };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const errorTag = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (code === 'INSTANCE_PASSWORD_MISSING') {
        return {
          success: false,
          status: 'error',
          error: '该数据库实例尚未配置密码，无法探活',
          errorCode: 'INSTANCE_PASSWORD_MISSING',
          next_actions: ['先通过 slide_update_db_config（携带 credential_ref）或数据库页面补充密码后再探活'],
        };
      }
      if (code === 'INSTANCE_REMOVED') {
        return {
          success: false,
          status: 'error',
          error: '实例正在删除或已删除，无法探活',
          errorCode: 'INSTANCE_REMOVED',
        };
      }
      if (
        error instanceof CredentialRotationRequiredError
        || errorTag === 'CREDENTIAL_ROTATION_REQUIRED'
        || code.startsWith('CREDENTIAL_ROTATION_REQUIRED')
      ) {
        return {
          success: false,
          status: 'error',
          error: '该实例保存的凭据需要重新轮换后才可使用',
          errorCode: 'CREDENTIAL_ROTATION_REQUIRED',
          next_actions: ['使用 slide_update_db_config（携带新 credential_ref）重新写入密码'],
        };
      }
      return {
        success: false,
        status: 'error',
        error: '数据库按需探测失败（连接不可达、认证失败或目标策略拦截）',
        errorCode: 'DATABASE_PROBE_FAILED',
        details: { instanceId },
        next_actions: ['检查目标数据库连通性、账号权限及配置后重试'],
      };
    }
  },
};

export const databaseCrudTools = [
  addDatabaseTool,
  deleteDatabaseTool,
  probeDatabaseTool,
];

toolCatalog.registerAll(databaseCrudTools);
