/**
 * 更新数据库配置工具
 *
 * 通过共享 `inventoryMutations.updateDatabaseInstance` 更新已纳管数据库实例配置，
 * 支持元数据、database_name、HertzBeat 覆盖字段与一次性 credential_ref 原子写库。
 */

import type { ActorContext } from '../../../auth/actor-context.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { DATABASE_PASSWORD_TOO_LONG } from '../../../monitoring/hertzbeat/app-profiles.js';
import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { toolCatalog } from '../../catalog.js';
import { rejectPlaintextCredentialArgs } from '../../credential-guard.js';
import { actorCanWriteInstance } from '../../resource-resolver.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';

interface UpdateDbConfigArgs {
  /** 实例 ID */
  instance_id?: number;
  /** 实例名称 */
  instance_name?: string;
  /** 新名称 */
  name?: string;
  /** 新主机地址 */
  host?: string;
  /** 新端口 */
  port?: number;
  /** 新用户名 */
  username?: string;
  /** 新数据库名 / Oracle 服务名 */
  database_name?: string;
  /** 新密码的服务端短期凭据引用 */
  credential_ref?: string;
  /** 新环境 */
  environment?: 'development' | 'testing' | 'staging' | 'production';
  /** 新描述 */
  description?: string;
  /** HertzBeat 采集周期覆盖（30-3600 秒） */
  hertzbeat_collection_interval?: number;
  /** HertzBeat 监控探测覆盖主机（空字符串或 null 清除覆盖） */
  hertzbeat_monitor_host?: string | null;
  /** HertzBeat 监控探测覆盖端口（null 清除覆盖） */
  hertzbeat_monitor_port?: number | null;
}

const DB_ENVIRONMENTS = new Set(['development', 'testing', 'staging', 'production']);

const SAFE_UPDATE_DB_ERRORS = new Set([
  'MANAGED_MONITOR_IDENTITY_LOCKED',
  DATABASE_PASSWORD_TOO_LONG,
  'MONITOR_HOST_DENIED',
  'MONITOR_HOST_INVALID',
  'MONITOR_PORT_INVALID',
  'MONITOR_INTERVAL_INVALID',
  'MONITOR_INSTANCE_TOO_LONG',
]);

export const updateDbConfigTool: AnyAgentTool = {
  name: 'slide_update_db_config',
  description: '更新数据库实例配置，支持修改名称、主机、端口、用户名、database_name、密码（经 credential_ref）、环境、描述及 HertzBeat 监控覆盖项',
  parameters: {
    type: 'object',
    properties: {
      instance_id: {
        type: 'number',
        description: '实例 ID（与 instance_name 二选一）',
      },
      instance_name: {
        type: 'string',
        description: '实例名称（与 instance_id 二选一）',
      },
      name: {
        type: 'string',
        description: '新实例名称',
      },
      host: {
        type: 'string',
        description: '新主机地址',
      },
      port: {
        type: 'number',
        description: '新端口',
      },
      username: {
        type: 'string',
        description: '新用户名',
      },
      database_name: {
        type: 'string',
        description: '新默认数据库名 / Oracle 服务名',
      },
      credential_ref: {
        type: 'string',
        description: '新密码的短期单次凭据引用',
      },
      environment: {
        type: 'string',
        description: '新环境',
        enum: ['development', 'testing', 'staging', 'production'],
      },
      description: {
        type: 'string',
        description: '新描述',
      },
      hertzbeat_collection_interval: {
        type: 'number',
        description: '可选：HertzBeat 采集周期（30-3600 秒）',
      },
      hertzbeat_monitor_host: {
        type: 'string',
        description: '可选：HertzBeat 监控探测覆盖主机（空字符串清除覆盖）',
      },
      hertzbeat_monitor_port: {
        type: 'number',
        description: '可选：HertzBeat 监控探测覆盖端口（1-65535）',
      },
      approvalId: {
        type: 'string',
        description: '可选：经审批通过后服务端签发的审批 ID',
      },
    },
    required: [],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  handler: async (args, context) => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, {
      allowCredentialRef: true,
      nextActions: ['使用服务端签发的 credential_ref 重试'],
    });
    if (credentialViolation) return credentialViolation;

    if (context?.actor?.principalKind === 'service') {
      return {
        success: false,
        status: 'error',
        error: '服务主体禁止直接修改数据库配置',
        errorCode: 'SERVICE_ACTOR_DENIED',
      };
    }

    const typedArgs = args as unknown as UpdateDbConfigArgs;

    // 参数验证
    if (typedArgs.instance_id === undefined && typedArgs.instance_name === undefined) {
      return {
        success: false,
        status: 'error',
        error: '请提供实例 ID 或实例名称',
        errorCode: 'MISSING_ARGUMENTS',
      };
    }
    if (typedArgs.instance_id !== undefined && (!Number.isSafeInteger(typedArgs.instance_id) || typedArgs.instance_id <= 0)) {
      return { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.instance_name !== undefined && (typeof typedArgs.instance_name !== 'string' || typedArgs.instance_name.trim().length === 0)) {
      return { success: false, status: 'error', error: 'instance_name 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.instance_id !== undefined && typedArgs.instance_name !== undefined) {
      return { success: false, status: 'error', error: 'instance_id 与 instance_name 只能二选一', errorCode: 'MUTUALLY_EXCLUSIVE_ARGUMENTS' };
    }
    if (typedArgs.port !== undefined && (!Number.isSafeInteger(typedArgs.port) || typedArgs.port < 1 || typedArgs.port > 65535)) {
      return { success: false, status: 'error', error: 'port 必须为 1-65535 的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    for (const field of ['name', 'host', 'username'] as const) {
      if (typedArgs[field] !== undefined && (typeof typedArgs[field] !== 'string' || typedArgs[field].trim().length === 0)) {
        return { success: false, status: 'error', error: `${field} 不能为空`, errorCode: 'INVALID_ARGUMENTS' };
      }
    }
    if (typedArgs.database_name !== undefined && typeof typedArgs.database_name !== 'string') {
      return { success: false, status: 'error', error: 'database_name 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.environment !== undefined && (typeof typedArgs.environment !== 'string' || !DB_ENVIRONMENTS.has(typedArgs.environment))) {
      return { success: false, status: 'error', error: 'environment 必须为 development、testing、staging 或 production', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.description !== undefined && typeof typedArgs.description !== 'string') {
      return { success: false, status: 'error', error: 'description 必须为字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.credential_ref !== undefined && (typeof typedArgs.credential_ref !== 'string' || typedArgs.credential_ref.trim().length === 0)) {
      return { success: false, status: 'error', error: 'credential_ref 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.hertzbeat_collection_interval !== undefined
      && (typeof typedArgs.hertzbeat_collection_interval !== 'number'
        || !Number.isInteger(typedArgs.hertzbeat_collection_interval)
        || typedArgs.hertzbeat_collection_interval < 30
        || typedArgs.hertzbeat_collection_interval > 3600)) {
      return { success: false, status: 'error', error: 'hertzbeat_collection_interval 必须是 30-3600 之间的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.hertzbeat_monitor_host !== undefined
      && typedArgs.hertzbeat_monitor_host !== null
      && (typeof typedArgs.hertzbeat_monitor_host !== 'string' || typedArgs.hertzbeat_monitor_host.trim().length > 253)) {
      return { success: false, status: 'error', error: 'hertzbeat_monitor_host 必须为有效主机名或空字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (typedArgs.hertzbeat_monitor_port !== undefined
      && typedArgs.hertzbeat_monitor_port !== null
      && (typeof typedArgs.hertzbeat_monitor_port !== 'number'
        || !Number.isInteger(typedArgs.hertzbeat_monitor_port)
        || typedArgs.hertzbeat_monitor_port < 1
        || typedArgs.hertzbeat_monitor_port > 65535)) {
      return { success: false, status: 'error', error: 'hertzbeat_monitor_port 必须是 1-65535 之间的整数', errorCode: 'INVALID_ARGUMENTS' };
    }

    const updatableFields: Array<keyof UpdateDbConfigArgs> = [
      'name', 'host', 'port', 'username', 'database_name', 'credential_ref', 'environment', 'description',
      'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port',
    ];
    const hasUpdateField = updatableFields.some((field) => typedArgs[field] !== undefined);
    if (!hasUpdateField) {
      return {
        success: false,
        status: 'error',
        error: '请提供至少一个要更新的字段',
        errorCode: 'NO_UPDATE_FIELDS',
      };
    }

    if (typedArgs.credential_ref && !context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }

    let instanceId = 0;
    try {
      // 1. 显式 ID 只更新该行。名称必须在 trim 后唯一确定一个可用实例。
      // environment 是要写入的新环境，不能用来挑选现有行。
      const resolved = typedArgs.instance_id !== undefined
        ? { id: typedArgs.instance_id }
        : await resolveInstanceIdByName(typedArgs.instance_name!, context?.actor);
      if ('error' in resolved) return resolved.error;
      instanceId = resolved.id;
      if (context?.instanceId !== undefined && context.instanceId !== instanceId) {
        return {
          success: false,
          status: 'error',
          error: '名称已不能唯一对应原实例，未更新任何实例',
          errorCode: 'INSTANCE_NOT_FOUND',
          next_actions: ['使用 instance_id 指定要更新的实例'],
        };
      }
      if (context?.actor?.resourceBoundary && !context.actor.resourceBoundary.instanceIds.includes(instanceId)) {
        return {
          success: false,
          status: 'error',
          error: '目标实例超出当前会话资源边界',
          errorCode: 'RESOURCE_FORBIDDEN',
        };
      }

      // 2. 构建更新数据
      const body: Record<string, unknown> = {};
      if (typedArgs.name !== undefined) body.name = typedArgs.name.trim();
      if (typedArgs.host !== undefined) body.host = typedArgs.host;
      if (typedArgs.port !== undefined) body.port = typedArgs.port;
      if (typedArgs.username !== undefined) body.username = typedArgs.username;
      if (typedArgs.database_name !== undefined) body.database_name = typedArgs.database_name.trim();
      if (typedArgs.environment !== undefined) body.environment = typedArgs.environment;
      if (typedArgs.description !== undefined) body.description = typedArgs.description;
      if (typedArgs.hertzbeat_collection_interval !== undefined) body.hertzbeat_collection_interval = typedArgs.hertzbeat_collection_interval;
      if (typedArgs.hertzbeat_monitor_host !== undefined) body.hertzbeat_monitor_host = typedArgs.hertzbeat_monitor_host;
      if (typedArgs.hertzbeat_monitor_port !== undefined) body.hertzbeat_monitor_port = typedArgs.hertzbeat_monitor_port;

      const updatedFields = Object.keys(body);
      if (typedArgs.credential_ref) updatedFields.push('password');

      // 3. 通过共享编排层原子提交并同步 HertzBeat
      const mutation = await inventoryMutations.updateDatabaseInstance({
        id: instanceId,
        body,
        credentialRef: typedArgs.credential_ref
          ? { ref: typedArgs.credential_ref.trim(), ownerId: context!.actor!.userId, toolName: updateDbConfigTool.name }
          : undefined,
      });

      if (!mutation.success) {
        if (mutation.credentialOutcome === 'invalid') {
          return {
            success: false,
            status: 'error',
            error: '凭据引用无效、已过期或已消费',
            errorCode: 'INVALID_CREDENTIAL_REF',
            details: { instanceId, retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['不要复用该引用；先核对实例状态'],
          };
        }
        if (mutation.credentialOutcome === 'unknown') {
          return {
            success: false,
            status: 'error',
            error: '更新提交结果未知，必须先对账，不要重放写请求',
            errorCode: 'UPDATE_OUTCOME_UNKNOWN',
            details: { instanceId, retryable: false, credentialConsumed: 'unknown' },
            next_actions: ['先对账核对实例配置及凭据引用状态；未确认结果前不要重试或申请新引用重放更新'],
          };
        }
        if (mutation.error === 'MANAGED_MONITOR_IDENTITY_LOCKED') {
          return {
            success: false,
            status: 'error',
            errorCode: 'MANAGED_MONITOR_IDENTITY_LOCKED',
            error: '请在 Slide 资源页维护纳管身份',
            details: {
              instanceId,
              retryable: false,
              ...(mutation.credentialOutcome === 'rolled_back' ? { credentialConsumed: false } : {}),
            },
          };
        }
        if (mutation.credentialOutcome === 'rolled_back') {
          const isTooLong = mutation.error === DATABASE_PASSWORD_TOO_LONG;
          return {
            success: false,
            status: 'error',
            error: isTooLong ? '数据库密码超过 90 字节上限，事务已回滚，凭据引用未消费' : '更新未提交，事务已回滚，凭据引用未消费',
            errorCode: isTooLong ? DATABASE_PASSWORD_TOO_LONG : 'UPDATE_FAILED',
            details: { instanceId, retryable: !isTooLong, credentialConsumed: false },
            next_actions: [
              isTooLong
                ? '使用不超过 90 字节的密码重新签发 credential_ref 后重试'
                : '修复失败原因后可使用原 credential_ref 重试；引用仍受有效期和单次使用约束',
            ],
          };
        }
        const safeCode = mutation.error && SAFE_UPDATE_DB_ERRORS.has(mutation.error) ? mutation.error : undefined;
        return {
          success: false,
          status: 'error',
          error: safeCode ? `更新数据库配置失败：${safeCode}` : '更新结果未确认，请先核对实例配置',
          errorCode: safeCode ?? 'UPDATE_FAILED',
          details: { instanceId, retryable: false },
          next_actions: ['先对账确认更新结果，再决定后续操作；不要盲目重试'],
        };
      }

      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const connectionTested = false;
      const connectionSuccess = false;
      const connectionTestOutcome = 'not_required' as const;
      const nextActions: string[] = [];
      if (hertzbeat.warning) {
        nextActions.push(`配置已提交，但 HertzBeat 同步提示 ${hertzbeat.warning}；请核对监控配置后手动触发同步`);
      }

      return {
        success: true,
        status: 'success',
        data: {
          instanceId,
          updatedFields,
          configSaved: true,
          connectionTested,
          connectionSuccess,
          connectionTestOutcome,
          hertzbeat,
        },
        next_actions: nextActions,
        summary: `✅ 成功更新实例配置：${updatedFields.join(', ')}`,
        details: {
          instanceId,
          updatedFields,
          connectionTested,
          connectionSuccess,
          connectionTestOutcome,
          hertzbeat,
        },
      };
    } catch (error) {
      const writeSubmitted = Boolean(error && typeof error === 'object' && (error as { writeSubmitted?: unknown }).writeSubmitted);
      // 异常原文可能含已保存的凭据，不能进入结果、审计或下一步建议。
      return {
        success: false,
        status: 'error',
        error: writeSubmitted ? '更新结果未知，必须先对账' : '更新失败，尚未提交配置',
        errorCode: writeSubmitted ? 'UPDATE_OUTCOME_UNKNOWN' : 'UPDATE_CONFIG_FAILED',
        details: { configCommitted: writeSubmitted ? 'unknown' : false, retryable: false },
        next_actions: ['先核对实例配置及引用状态，确认结果前不要重放写请求'],
      };
    }
  },
};

// ============== 辅助函数 ==============

/**
 * 按 trim 后的名称选择唯一可用实例。多环境同名不取第一条。
 * 调用者看不到至少两个可写匹配时，返回与不存在相同的结果，避免暴露无权限实例。
 */
async function resolveInstanceIdByName(
  name: string,
  actor: ActorContext | undefined,
): Promise<{ id: number } | { error: ToolResult }> {
  const normalized = name.trim();
  const matches = await instanceDatabaseService.listAvailableInstancesByNormalizedName(normalized);
  const notFound: ToolResult = {
    success: false,
    status: 'error',
    error: `未找到实例："${normalized}"`,
    errorCode: 'INSTANCE_NOT_FOUND',
    next_actions: ['先调用 list_database_instances 确认实例 ID 或名称'],
  };
  if (matches.length === 1 && actor && actorCanWriteInstance(actor, matches[0].id)) return { id: matches[0].id };
  const visible = actor ? matches.filter((match) => actorCanWriteInstance(actor, match.id)) : [];
  if (matches.length > 1 && visible.length >= 2) {
    return {
      error: {
        success: false,
        status: 'error',
        error: '同名实例存在于多个环境，请改用实例 ID',
        errorCode: 'AMBIGUOUS_INSTANCE_NAME',
        next_actions: ['使用 instance_id 指定要更新的实例，不要用新的 environment 选择现有实例'],
      },
    };
  }
  return { error: notFound };
}

toolCatalog.register(updateDbConfigTool);
