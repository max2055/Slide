/**
 * 更新数据库配置工具
 */

import type { ActorContext } from '../../../auth/actor-context.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { DATABASE_PASSWORD_TOO_LONG } from '../../../monitoring/hertzbeat/app-profiles.js';
import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { toolCatalog } from '../../catalog.js';
import { rejectPlaintextCredentialArgs } from '../../credential-guard.js';
import { actorCanWriteInstance } from '../../resource-resolver.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';
import {
  MONITOR_OVERRIDE_SCHEMA_PROPS,
  STANDARD_ENVIRONMENTS,
  invalidArg,
  isIntInRange,
  isPositiveInt,
  mapCredentialRefOutcome,
  toolError,
  validateMonitorOverrideArgs,
} from './crud-tool-helpers.js';

interface UpdateDbConfigArgs {
  instance_id?: number;
  instance_name?: string;
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  database_name?: string;
  credential_ref?: string;
  environment?: 'development' | 'testing' | 'staging' | 'production';
  description?: string;
  hertzbeat_collection_interval?: number;
  hertzbeat_monitor_host?: string | null;
  hertzbeat_monitor_port?: number | null;
}

const SAFE_UPDATE_DB_ERRORS = new Set([
  'MANAGED_MONITOR_IDENTITY_LOCKED', DATABASE_PASSWORD_TOO_LONG,
  'MONITOR_HOST_DENIED', 'MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID',
  'MONITOR_INTERVAL_INVALID', 'MONITOR_INSTANCE_TOO_LONG',
]);

const BODY_FIELDS = [
  'name', 'host', 'port', 'username', 'database_name', 'environment', 'description',
  'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port',
] as const;

export const updateDbConfigTool: AnyAgentTool = {
  name: 'slide_update_db_config',
  description: '更新数据库实例配置，支持修改名称、主机、端口、用户名、database_name、密码（经 credential_ref）、环境、描述及 HertzBeat 监控覆盖项',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '实例 ID（与 instance_name 二选一）' },
      instance_name: { type: 'string', description: '实例名称（与 instance_id 二选一）' },
      name: { type: 'string', description: '新实例名称' },
      host: { type: 'string', description: '新主机地址' },
      port: { type: 'number', description: '新端口' },
      username: { type: 'string', description: '新用户名' },
      database_name: { type: 'string', description: '新默认数据库名 / Oracle 服务名' },
      credential_ref: { type: 'string', description: '新密码的短期单次凭据引用' },
      environment: { type: 'string', description: '新环境', enum: ['development', 'testing', 'staging', 'production'] },
      description: { type: 'string', description: '新描述' },
      ...MONITOR_OVERRIDE_SCHEMA_PROPS,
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
    if (context?.actor?.principalKind === 'service') return toolError('服务主体禁止直接修改数据库配置', 'SERVICE_ACTOR_DENIED');

    const typedArgs = args as unknown as UpdateDbConfigArgs;
    if (typedArgs.instance_id === undefined && typedArgs.instance_name === undefined) {
      return toolError('请提供实例 ID 或实例名称', 'MISSING_ARGUMENTS');
    }
    if (typedArgs.instance_id !== undefined && !isPositiveInt(typedArgs.instance_id)) return invalidArg('instance_id 必须为正整数');
    if (typedArgs.instance_name !== undefined && (typeof typedArgs.instance_name !== 'string' || !typedArgs.instance_name.trim())) {
      return invalidArg('instance_name 不能为空');
    }
    if (typedArgs.instance_id !== undefined && typedArgs.instance_name !== undefined) {
      return toolError('instance_id 与 instance_name 只能二选一', 'MUTUALLY_EXCLUSIVE_ARGUMENTS');
    }
    if (typedArgs.port !== undefined && !isIntInRange(typedArgs.port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    for (const field of ['name', 'host', 'username', 'credential_ref'] as const) {
      if (typedArgs[field] !== undefined && (typeof typedArgs[field] !== 'string' || !typedArgs[field]!.trim())) {
        return invalidArg(`${field} 不能为空`);
      }
    }
    for (const field of ['database_name', 'description'] as const) {
      if (typedArgs[field] !== undefined && typeof typedArgs[field] !== 'string') return invalidArg(`${field} 必须为字符串`);
    }
    if (typedArgs.environment !== undefined && (typeof typedArgs.environment !== 'string' || !STANDARD_ENVIRONMENTS.has(typedArgs.environment))) {
      return invalidArg('environment 必须为 development、testing、staging 或 production');
    }
    const overrideErr = validateMonitorOverrideArgs(args);
    if (overrideErr) return invalidArg(overrideErr);

    const hasUpdateField = BODY_FIELDS.some((field) => typedArgs[field] !== undefined) || typedArgs.credential_ref !== undefined;
    if (!hasUpdateField) return toolError('请提供至少一个要更新的字段', 'NO_UPDATE_FIELDS');
    if (typedArgs.credential_ref && !context?.actor) return toolError('缺少认证执行上下文', 'MISSING_ACTOR');

    let instanceId = 0;
    try {
      const resolved = typedArgs.instance_id !== undefined
        ? { id: typedArgs.instance_id }
        : await resolveInstanceIdByName(typedArgs.instance_name!, context?.actor);
      if ('error' in resolved) return resolved.error;
      instanceId = resolved.id;
      if (context?.instanceId !== undefined && context.instanceId !== instanceId) {
        return toolError('名称已不能唯一对应原实例，未更新任何实例', 'INSTANCE_NOT_FOUND', { next_actions: ['使用 instance_id 指定要更新的实例'] });
      }
      if (context?.actor?.resourceBoundary && !context.actor.resourceBoundary.instanceIds.includes(instanceId)) {
        return toolError('目标实例超出当前会话资源边界', 'RESOURCE_FORBIDDEN');
      }

      const body: Record<string, unknown> = {};
      for (const field of BODY_FIELDS) {
        if (typedArgs[field] !== undefined) {
          body[field] = (field === 'name' || field === 'database_name') && typeof typedArgs[field] === 'string'
            ? (typedArgs[field] as string).trim()
            : typedArgs[field];
        }
      }
      const updatedFields = Object.keys(body);
      if (typedArgs.credential_ref) updatedFields.push('password');

      const mutation = await inventoryMutations.updateDatabaseInstance({
        id: instanceId,
        body,
        credentialRef: typedArgs.credential_ref
          ? { ref: typedArgs.credential_ref.trim(), ownerId: context!.actor!.userId, toolName: updateDbConfigTool.name }
          : undefined,
      });

      if (!mutation.success) {
        const credErr = mapCredentialRefOutcome(mutation.credentialOutcome, {
          unknownCode: 'UPDATE_OUTCOME_UNKNOWN',
          unknownError: '更新提交结果未知，必须先对账，不要重放写请求',
          invalidNextAction: '不要复用该引用；先核对实例状态',
          unknownNextAction: '先对账核对实例配置及凭据引用状态；未确认结果前不要重试或申请新引用重放更新',
          extraDetails: { instanceId },
        });
        if (credErr) return credErr;
        if (mutation.error === 'MANAGED_MONITOR_IDENTITY_LOCKED') {
          return toolError('请在 Slide 资源页维护纳管身份', 'MANAGED_MONITOR_IDENTITY_LOCKED', {
            details: { instanceId, retryable: false, ...(mutation.credentialOutcome === 'rolled_back' ? { credentialConsumed: false } : {}) },
          });
        }
        if (mutation.credentialOutcome === 'rolled_back') {
          const isTooLong = mutation.error === DATABASE_PASSWORD_TOO_LONG;
          return toolError(
            isTooLong ? '数据库密码超过 90 字节上限，事务已回滚，凭据引用未消费' : '更新未提交，事务已回滚，凭据引用未消费',
            isTooLong ? DATABASE_PASSWORD_TOO_LONG : 'UPDATE_FAILED',
            {
              details: { instanceId, retryable: !isTooLong, credentialConsumed: false },
              next_actions: [
                isTooLong
                  ? '使用不超过 90 字节的密码重新签发 credential_ref 后重试'
                  : '修复失败原因后可使用原 credential_ref 重试；引用仍受有效期和单次使用约束',
              ],
            },
          );
        }
        const safeCode = mutation.error && SAFE_UPDATE_DB_ERRORS.has(mutation.error) ? mutation.error : undefined;
        return toolError(
          safeCode ? `更新数据库配置失败：${safeCode}` : '更新结果未确认，请先核对实例配置',
          safeCode ?? 'UPDATE_FAILED',
          { details: { instanceId, retryable: false }, next_actions: ['先对账确认更新结果，再决定后续操作；不要盲目重试'] },
        );
      }

      const hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      const connFlags = { connectionTested: false, connectionSuccess: false, connectionTestOutcome: 'not_required' as const };
      return {
        success: true,
        status: 'success',
        data: { instanceId, updatedFields, configSaved: true, ...connFlags, hertzbeat },
        next_actions: hertzbeat.warning ? [`配置已提交，但 HertzBeat 同步提示 ${hertzbeat.warning}；请核对监控配置后手动触发同步`] : [],
        summary: `✅ 成功更新实例配置：${updatedFields.join(', ')}`,
        details: { instanceId, updatedFields, ...connFlags, hertzbeat },
      };
    } catch (error) {
      const writeSubmitted = Boolean(error && typeof error === 'object' && (error as { writeSubmitted?: unknown }).writeSubmitted);
      return toolError(
        writeSubmitted ? '更新结果未知，必须先对账' : '更新失败，尚未提交配置',
        writeSubmitted ? 'UPDATE_OUTCOME_UNKNOWN' : 'UPDATE_CONFIG_FAILED',
        {
          details: { configCommitted: writeSubmitted ? 'unknown' : false, retryable: false },
          next_actions: ['先核对实例配置及引用状态，确认结果前不要重放写请求'],
        },
      );
    }
  },
};

async function resolveInstanceIdByName(
  name: string,
  actor: ActorContext | undefined,
): Promise<{ id: number } | { error: ToolResult }> {
  const normalized = name.trim();
  const matches = await instanceDatabaseService.listAvailableInstancesByNormalizedName(normalized);
  if (matches.length === 1 && actor && actorCanWriteInstance(actor, matches[0].id)) return { id: matches[0].id };
  const visible = actor ? matches.filter((match) => actorCanWriteInstance(actor, match.id)) : [];
  if (matches.length > 1 && visible.length >= 2) {
    return {
      error: toolError('同名实例存在于多个环境，请改用实例 ID', 'AMBIGUOUS_INSTANCE_NAME', {
        next_actions: ['使用 instance_id 指定要更新的实例，不要用新的 environment 选择现有实例'],
      }),
    };
  }
  return {
    error: toolError(`未找到实例："${normalized}"`, 'INSTANCE_NOT_FOUND', {
      next_actions: ['先调用 list_database_instances 确认实例 ID 或名称'],
    }),
  };
}

toolCatalog.register(updateDbConfigTool);
