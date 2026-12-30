/** Tier 1 Database CRUD & On-Demand Probe Agent Tools */
import { hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../../../auth/require-instance-access.js';
import { hasPermission } from '../../../auth/require-permission.js';
import { CredentialRotationRequiredError } from '../../../credential-rotation.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { DATABASE_PASSWORD_TOO_LONG, isDatabasePasswordWithinLimit } from '../../../monitoring/hertzbeat/app-profiles.js';
import { inventoryMutations } from '../../../monitoring/hertzbeat/inventory-mutations.js';
import { managedInventoryService } from '../../../monitoring/hertzbeat/inventory-service.js';
import { probeInstanceOnDemand } from '../../../on-demand-db.js';
import { credentialReferenceService } from '../../../security/credential-reference-service.js';
import { toolCatalog } from '../../catalog.js';
import { rejectRedactedCredentialPlaceholder } from '../../credential-guard.js';
import type { AnyAgentTool, ToolResult } from '../../types.js';
import {
  MONITOR_OVERRIDE_SCHEMA_PROPS, STANDARD_ENVIRONMENTS, createDeleteResourceTool, extractCredentialInput, guardCrudActor,
  invalidArg, isIntInRange, isPositiveInt, mapCredentialRefOutcome, toolError, validateMonitorOverrideArgs,
} from './crud-tool-helpers.js';

const CREATABLE_DB_TYPES = new Set(['mysql', 'postgresql', 'oracle', 'dameng']);
const SAFE_CREATE_DB_ERROR_CODES = new Set([
  DATABASE_PASSWORD_TOO_LONG, 'MANAGED_MONITOR_TARGET_CONFLICT', 'MONITOR_HOST_DENIED', 'MONITOR_HOST_INVALID',
  'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID', 'MONITOR_INSTANCE_TOO_LONG', 'DATABASE_TYPE_UNSUPPORTED', 'EMPTY_PASSWORD',
]);
const isSafeErrorCode = (v: string | undefined): v is string =>
  Boolean(v && (SAFE_CREATE_DB_ERROR_CODES.has(v) || /^(?:DB_TARGET_|DATABASE_TARGET_|MONITOR_|MANAGED_MONITOR_)[A-Z0-9_]+$/.test(v)));

export const addDatabaseTool: AnyAgentTool = {
  name: 'slide_add_database',
  description: '新增纳管数据库实例（支持 mysql、postgresql、oracle、dameng）。默认以无凭据模式登记，或通过服务端签发的一次性 credential_ref 同事务写入密码；严禁传递明文密码',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '数据库实例名称（同环境唯一）' },
      db_type: { type: 'string', description: '数据库类型', enum: ['mysql', 'postgresql', 'oracle', 'dameng'] },
      host: { type: 'string', description: '数据库主机地址或 IP' },
      port: { type: 'number', description: '数据库端口（1-65535）' },
      environment: { type: 'string', description: '所属环境，默认 development', enum: ['development', 'testing', 'staging', 'production'], default: 'development' },
      username: { type: 'string', description: '数据库用户名（使用 credential_ref 时必填）' },
      credential_ref: { type: 'string', description: '可选：通过 Chat 输入框锁形按钮安全弹窗（POST /api/agent/credentials）签发的一次性密码引用；严禁让用户手调接口或传明文' },
      database_name: { type: 'string', description: '可选：默认数据库名 / Oracle 服务名' },
      description: { type: 'string', description: '可选：实例描述' },
      max_connections: { type: 'number', description: '可选：最大连接数（1-10000）' },
      connection_timeout_ms: { type: 'number', description: '可选：连接超时毫秒数（1000-300000）' },
      ...MONITOR_OVERRIDE_SCHEMA_PROPS,
    },
    required: ['name', 'db_type', 'host', 'port'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 3, requiredPermissions: ['instance:create'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, { allowCredentialRef: true, serviceDeniedMessage: '服务主体禁止直接纳管数据库实例', boundaryDeniedMessage: '受限委派会话禁止新建数据库实例' });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;
    const name = typeof args.name === 'string' ? args.name.trim() : '', dbType = typeof args.db_type === 'string' ? args.db_type.trim() : '';
    const host = typeof args.host === 'string' ? args.host.trim() : '', port = args.port, environment = args.environment === undefined ? 'development' : args.environment;
    if (!name) return invalidArg('name 不能为空');
    if (!CREATABLE_DB_TYPES.has(dbType)) return invalidArg('db_type 必须为 mysql、postgresql、oracle 或 dameng');
    if (!host) return invalidArg('host 不能为空');
    if (!isIntInRange(port, 1, 65535)) return invalidArg('port 必须为 1-65535 的整数');
    if (typeof environment !== 'string' || !STANDARD_ENVIRONMENTS.has(environment)) return invalidArg('environment 必须为 development、testing、staging 或 production');
    for (const k of ['username', 'database_name', 'description'] as const) if (args[k] !== undefined && typeof args[k] !== 'string') return invalidArg(`${k} 必须为字符串`);
    if (args.max_connections !== undefined && !isIntInRange(args.max_connections, 1, 10000)) return invalidArg('max_connections 必须为 1-10000 的整数');
    if (args.connection_timeout_ms !== undefined && !isIntInRange(args.connection_timeout_ms, 1000, 300000)) return invalidArg('connection_timeout_ms 必须为 1000-300000 的整数');
    const overrideErr = validateMonitorOverrideArgs(args);
    if (overrideErr) return invalidArg(overrideErr);
    const cred = extractCredentialInput(args, context, { allowPrivateKey: false });
    if ('error' in cred) return cred.error;
    const credentialRefValue = cred.kind === 'ref' ? cred.ref : undefined;
    const plaintextPassword = cred.kind === 'plaintext' ? cred.secret : undefined;
    const username = typeof args.username === 'string' ? args.username.trim() : '';
    if ((credentialRefValue || plaintextPassword) && !username) return invalidArg('写入数据库密码时必须提供非空 username');
    if (plaintextPassword !== undefined && !isDatabasePasswordWithinLimit(plaintextPassword)) {
      return toolError(`新增数据库实例失败：${DATABASE_PASSWORD_TOO_LONG}`, DATABASE_PASSWORD_TOO_LONG, {
        details: { retryable: false },
        next_actions: ['请使用不超过 90 字节的数据库密码后重试'],
      });
    }

    const body: Record<string, unknown> = {
      name, db_type: dbType, host, port, environment, username,
      ...(plaintextPassword !== undefined ? { password: plaintextPassword } : {}),
      ...(typeof args.database_name === 'string' ? { database_name: args.database_name.trim() } : {}),
      ...Object.fromEntries((['description', 'max_connections', 'connection_timeout_ms', 'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'] as const)
        .filter((k) => args[k] !== undefined).map((k) => [k, args[k]])),
    };
    try {
      const mutation = await inventoryMutations.createDatabaseInstance({
        body, autoGrantAdminUserId: hasUnrestrictedInstanceAccess(actor) ? undefined : actor.userId, createdBy: actor.userId,
        credentialRef: credentialRefValue ? { ref: credentialRefValue, ownerId: actor.userId, toolName: addDatabaseTool.name } : undefined,
      });
      if (!mutation.success || !mutation.instanceId) {
        const credErr = mapCredentialRefOutcome(mutation.credentialOutcome, {
          unknownCode: 'CREATE_OUTCOME_UNKNOWN', unknownError: '创建提交结果未知，必须先对账，不要重放写请求',
          invalidNextAction: '不要复用该引用；先核对目标实例列表后重新签发 credential_ref',
          unknownNextAction: '先调用 list_database_instances 核对是否已创建成功；未确认前不要重试或申请新引用',
        });
        if (credErr) return credErr;
        const existingId = mutation.existingInstanceId, rolledBack = mutation.credentialOutcome === 'rolled_back';
        if (existingId !== undefined) {
          const canSee = hasInstanceAccess(actor, existingId, 'read-only');
          return {
            success: false, status: 'warning', errorCode: 'DATABASE_INSTANCE_EXISTS',
            error: canSee ? `该数据库地址已被已有实例 (ID: ${existingId}) 纳管` : '该数据库地址或名称已被占用，无法重复纳管',
            data: { ...(canSee ? { instanceId: existingId } : {}), credentialStatus: 'existing' }, ...(canSee ? { artifacts: { instanceId: existingId } } : {}),
            details: { ...(canSee ? { instanceId: existingId } : {}), retryable: false, ...(rolledBack ? { credentialConsumed: false } : {}) },
            next_actions: [canSee ? `复用已有实例 ID ${existingId}，不要重复纳管` : '核对目标地址、端口、库名与实例名称，避免重复纳管'],
          };
        }
        const safeCode = isSafeErrorCode(mutation.error) ? mutation.error : undefined;
        const isConflict = Boolean(mutation.error?.includes('已存在') || mutation.error?.includes('已被') || mutation.error?.includes('正在删除'));
        const safeMessage = safeCode === DATABASE_PASSWORD_TOO_LONG ? '数据库密码超过 90 字节上限，事务已回滚，凭据引用未消费'
          : safeCode === 'MANAGED_MONITOR_TARGET_CONFLICT' ? '目标 MySQL 端点已由纳管监控占用，无法重复创建'
            : safeCode ? `新增数据库实例失败：${safeCode}`
              : isConflict ? '数据库实例名称或目标地址存在冲突，无法创建'
                : rolledBack ? '新增数据库实例未提交，事务已回滚，凭据引用未消费' : '新增数据库实例失败';
        return toolError(safeMessage, safeCode ?? (isConflict ? 'DATABASE_INSTANCE_CONFLICT' : 'CREATE_DATABASE_FAILED'), {
          details: { retryable: rolledBack && !isConflict && safeCode !== DATABASE_PASSWORD_TOO_LONG && !Boolean(safeCode && /^(?:DB_TARGET_|DATABASE_TARGET_|MONITOR_HOST_DENIED)/.test(safeCode)), ...(rolledBack ? { credentialConsumed: false } : {}) },
          next_actions: [rolledBack ? '修复失败原因后可使用原 credential_ref 重试（若密码超长需重新签发更短密码的引用）' : '检查实例参数、网络目标策略和数据库存储状态后重试'],
        });
      }
      const credentialStatus = (credentialRefValue || plaintextPassword) ? 'configured' : 'pending_credentials', hertzbeat = mutation.hertzbeat ?? { synced: false, syncStatus: 'none' as const };
      return {
        success: true, status: 'success', data: { instanceId: mutation.instanceId, name, db_type: dbType, host, port, environment, credentialStatus, hertzbeat },
        artifacts: { instanceId: mutation.instanceId }, details: { instanceId: mutation.instanceId, credentialStatus, hertzbeat },
        summary: credentialStatus === 'configured'
          ? `✅ 已纳管 ${dbType} 数据库实例 "${name}" (ID: ${mutation.instanceId})，HertzBeat 同步状态：${hertzbeat.syncStatus}`
          : `✅ 已登记 ${dbType} 数据库实例 "${name}" (ID: ${mutation.instanceId})，等待配置凭据`,
        next_actions: credentialStatus === 'pending_credentials' ? ['如需启用监控采集或直连诊断，请通过 slide_update_db_config（携带 credential_ref）或在数据库管理页面补充密码']
          : hertzbeat.warning ? [`本地实例已创建，但监控同步提示 ${hertzbeat.warning}；可在核对配置后触发监控同步`] : [],
      };
    } catch { return toolError('新增数据库实例失败', 'CREATE_DATABASE_FAILED', { details: { retryable: false }, next_actions: ['请先调用 list_database_instances 核对实例状态，确认无重复后再操作'] }); }
  },
};

export const deleteDatabaseTool: AnyAgentTool = createDeleteResourceTool({
  name: 'slide_delete_database',
  description: '不可逆删除已纳管的数据库实例（强制人工单次审批且需该实例 admin 级别权限），复用受控删除与 HertzBeat 远端清理流程',
  permission: 'instance:delete', idArg: 'instance_id', idArgDescription: '待删除的数据库实例 ID（必须精确指定）', idResultKey: 'instanceId',
  resourceLabel: '数据库实例', boundaryKey: 'instanceIds', checkContextInstanceId: true, defaultErrorCode: 'INSTANCE_REMOVAL_FAILED',
  catchError: '删除数据库实例结果未知或平台暂不可用，请先核对实例状态', catchNextAction: '调用 list_database_instances 核对实例状态，确认结果前不要盲目重放',
  deleteResource: (id, opts) => managedInventoryService.deleteInstance(id, opts, (tId) => instanceDatabaseService.deleteInstance(tId)),
  formatSuccessExtra: (o) => ({ data: { lifecycleState: o.state ?? 'deleted' }, details: { lifecycleState: o.state ?? 'deleted' } }),
  mapFailure: (instanceId, outcome) => toolError(`删除数据库实例失败：${outcome.error ?? 'INSTANCE_REMOVAL_FAILED'}`, outcome.error ?? 'INSTANCE_REMOVAL_FAILED', {
    data: { instanceId, lifecycleState: outcome.state ?? 'available', reasons: outcome.reasons ?? [], ...(outcome.forceLocalAllowed ? { forceLocalAllowed: true } : {}) },
    details: { instanceId, statusCode: outcome.statusCode, lifecycleState: outcome.state, reasons: outcome.reasons, forceLocalAllowed: Boolean(outcome.forceLocalAllowed) },
    next_actions: [outcome.forceLocalAllowed
      ? 'HertzBeat 远端监控删除失败；若确认远端不可达且可接受后续手工清理远端任务，可由人工重新审批后以 force_local=true 强制仅删本地记录'
      : '核对实例当前状态与依赖关系后再决定后续操作'],
  }),
});

export const probeDatabaseTool: AnyAgentTool = {
  name: 'slide_probe_database',
  description: '对已纳管数据库实例按需发起一次短连接连通性与版本探测（仅接受已纳管 instance_id，执行完毕立即释放连接，不接受任意地址或明文凭据）',
  parameters: { type: 'object', properties: { instance_id: { type: 'number', description: '已纳管的数据库实例 ID' } }, required: ['instance_id'] },
  group: 'db_ops', requiresApproval: false, dangerLevel: 2, requiredPermissions: ['instance:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, { allowCredentialRef: false, serviceDeniedMessage: '服务主体禁止直接发起数据库探活' });
    if ('error' in guarded) return guarded.error;
    if (!isPositiveInt(args.instance_id)) return invalidArg('instance_id 必须为正整数');
    const instanceId = args.instance_id;
    if (context?.instanceId !== undefined && context.instanceId !== instanceId) return toolError('实例上下文不一致', 'RESOURCE_MISMATCH');
    if (guarded.actor.resourceBoundary && !guarded.actor.resourceBoundary.instanceIds.includes(instanceId)) return toolError('目标实例超出当前会话资源边界', 'RESOURCE_FORBIDDEN');
    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) return toolError(`未找到数据库实例 ID ${instanceId}`, 'INSTANCE_NOT_FOUND', { next_actions: ['调用 list_database_instances 确认实例 ID'] });
      if (instance.lifecycle_state && instance.lifecycle_state !== 'available') return toolError('实例正在删除或已删除，无法探活', 'INSTANCE_REMOVED');
      const probe = await probeInstanceOnDemand(instanceId), dbType = probe.dbType ?? instance.db_type;
      if (!probe.connected) {
        return toolError(`数据库实例 "${instance.name}" (ID: ${instanceId}) 按需探测连接失败`, 'DATABASE_PROBE_FAILED', {
          data: { instanceId, name: instance.name, dbType, connected: false, version: null }, next_actions: ['检查数据库服务状态、网络可达性以及实例凭据配置'],
        });
      }
      return {
        success: true, status: 'success', data: { instanceId, name: instance.name, dbType, connected: true, version: probe.version },
        summary: `✅ 数据库实例 "${instance.name}" (ID: ${instanceId}) 连通正常${probe.version ? `，版本：${probe.version}` : ''}`,
        details: { instanceId, dbType, version: probe.version }, next_actions: [],
      };
    } catch (error) {
      const code = error instanceof Error ? error.message : '', tag = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (code === 'INSTANCE_PASSWORD_MISSING') return toolError('该数据库实例尚未配置密码，无法探活', 'INSTANCE_PASSWORD_MISSING', { next_actions: ['先通过 slide_update_db_config（携带 credential_ref）或数据库页面补充密码后再探活'] });
      if (code === 'INSTANCE_REMOVED') return toolError('实例正在删除或已删除，无法探活', 'INSTANCE_REMOVED');
      if (error instanceof CredentialRotationRequiredError || tag === 'CREDENTIAL_ROTATION_REQUIRED' || code.startsWith('CREDENTIAL_ROTATION_REQUIRED')) {
        return toolError('该实例保存的凭据需要重新轮换后才可使用', 'CREDENTIAL_ROTATION_REQUIRED', { next_actions: ['使用 slide_update_db_config（携带新 credential_ref）重新写入密码'] });
      }
      return toolError('数据库按需探测失败（连接不可达、认证失败或目标策略拦截）', 'DATABASE_PROBE_FAILED', { details: { instanceId }, next_actions: ['检查目标数据库连通性、账号权限及配置后重试'] });
    }
  },
};

const MAX_BATCH_DATABASE_TARGETS = 20;

interface ValidatedBatchTarget {
  name: string;
  db_type: string;
  host: string;
  port: number;
  environment: string;
  username: string;
  password?: string;
  database_name?: string;
  description?: string;
  hertzbeat_collection_interval?: number;
  hertzbeat_monitor_host?: string;
  hertzbeat_monitor_port?: number;
}

export const batchAddDatabasesTool: AnyAgentTool = {
  name: 'slide_batch_add_databases',
  description: '批量新增纳管数据库实例（支持 mysql、postgresql、oracle、dameng，单批最多 20 个）。支持一次审批与单个共享 credential_ref 在本次批量调用内一次性消费并分别加密写库，自动跳过已存在实例，可选创建后探活；严禁传递明文密码',
  parameters: {
    type: 'object',
    properties: {
      targets: {
        type: 'array',
        description: '待纳管的数据库目标列表（1-20 项，可直接承接 discover_database_endpoints 扫描结果）',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '数据库实例名称（同环境唯一）' },
            db_type: { type: 'string', description: '数据库类型', enum: ['mysql', 'postgresql', 'oracle', 'dameng'] },
            host: { type: 'string', description: '数据库主机地址或 IP' },
            port: { type: 'number', description: '数据库端口（1-65535）' },
            environment: { type: 'string', description: '所属环境，默认 development', enum: ['development', 'testing', 'staging', 'production'] },
            username: { type: 'string', description: '可选：覆盖顶层共享用户名' },
            database_name: { type: 'string', description: '可选：默认数据库名 / Oracle 服务名' },
            description: { type: 'string', description: '可选：实例描述' },
            hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
            hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机' },
            hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
          },
          required: ['name', 'db_type', 'host', 'port'],
        },
      },
      username: { type: 'string', description: '共享数据库用户名（使用 credential_ref 时若目标项未单独指定则必填）' },
      credential_ref: { type: 'string', description: '可选：通过 Chat 输入框锁形按钮安全弹窗（POST /api/agent/credentials）为 slide_batch_add_databases 签发的一次性共享密码引用；本次调用内部消费一次并加密写入本批所有新实例' },
      skip_existing: { type: 'boolean', description: '遇到同名或同物理地址已纳管实例时自动跳过并记录，默认 true', default: true },
      probe_after_create: { type: 'boolean', description: '创建后对新建实例按需发起连通性探活（需具备 instance:manage 权限且已配置密码），默认 false', default: false },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['targets'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 3,
  requiredPermissions: ['instance:create'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardCrudActor(args, context, {
      allowCredentialRef: true,
      serviceDeniedMessage: '服务主体禁止直接批量纳管数据库实例',
      boundaryDeniedMessage: '受限委派会话禁止批量新建数据库实例',
    });
    if ('error' in guarded) return guarded.error;
    const { actor } = guarded;

    if (!Array.isArray(args.targets) || args.targets.length === 0 || args.targets.length > MAX_BATCH_DATABASE_TARGETS) {
      return invalidArg(`targets 必须为 1-${MAX_BATCH_DATABASE_TARGETS} 项的数组`);
    }
    if (args.username !== undefined && typeof args.username !== 'string') return invalidArg('username 必须为字符串');
    const cred = extractCredentialInput(args, context, { allowPrivateKey: false });
    if ('error' in cred) return cred.error;
    if (args.skip_existing !== undefined && typeof args.skip_existing !== 'boolean') return invalidArg('skip_existing 必须为布尔值');
    if (args.probe_after_create !== undefined && typeof args.probe_after_create !== 'boolean') return invalidArg('probe_after_create 必须为布尔值');

    const sharedUsername = typeof args.username === 'string' ? args.username.trim() : '';
    const credentialRefValue = cred.kind === 'ref' ? cred.ref : undefined;
    const sharedPlaintextPassword = cred.kind === 'plaintext' ? cred.secret : undefined;
    if (sharedPlaintextPassword !== undefined && !isDatabasePasswordWithinLimit(sharedPlaintextPassword)) {
      return toolError(`批量纳管失败：${DATABASE_PASSWORD_TOO_LONG}`, DATABASE_PASSWORD_TOO_LONG, {
        details: { retryable: false },
        next_actions: ['使用不超过 90 字节的密码后重试'],
      });
    }
    const skipExisting = args.skip_existing !== false;
    const probeAfterCreate = args.probe_after_create === true;

    const validatedTargets: ValidatedBatchTarget[] = [];
    const seenNames = new Set<string>();
    const seenEndpoints = new Set<string>();

    for (let index = 0; index < args.targets.length; index++) {
      const raw = args.targets[index];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidArg(`targets[${index}] 必须为对象`);
      }
      const item = raw as Record<string, unknown>;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const dbType = typeof item.db_type === 'string' ? item.db_type.trim() : '';
      const host = typeof item.host === 'string' ? item.host.trim() : '';
      const port = item.port;
      const environment = item.environment === undefined ? 'development' : item.environment;
      if (!name) return invalidArg(`targets[${index}].name 不能为空`);
      if (!CREATABLE_DB_TYPES.has(dbType)) return invalidArg(`targets[${index}].db_type 必须为 mysql、postgresql、oracle 或 dameng`);
      if (!host) return invalidArg(`targets[${index}].host 不能为空`);
      if (!isIntInRange(port, 1, 65535)) return invalidArg(`targets[${index}].port 必须为 1-65535 的整数`);
      if (typeof environment !== 'string' || !STANDARD_ENVIRONMENTS.has(environment)) {
        return invalidArg(`targets[${index}].environment 必须为 development、testing、staging 或 production`);
      }
      for (const k of ['username', 'database_name', 'description'] as const) {
        if (item[k] !== undefined && typeof item[k] !== 'string') return invalidArg(`targets[${index}].${k} 必须为字符串`);
      }
      const overrideErr = validateMonitorOverrideArgs(item);
      if (overrideErr) return invalidArg(`targets[${index}]: ${overrideErr}`);

      let targetPassword: string | undefined;
      if (item.password !== undefined) {
        if (!context?.allowPlaintextCredentials) {
          return toolError('禁止向 Agent Tool 传递明文凭据', 'PLAINTEXT_CREDENTIAL_DENIED');
        }
        if (typeof item.password !== 'string' || !item.password.trim()) {
          return invalidArg(`targets[${index}].password 不能为空`);
        }
        const placeholderErr = rejectRedactedCredentialPlaceholder(`targets[${index}].password`, item.password);
        if (placeholderErr) return placeholderErr;
        if (!isDatabasePasswordWithinLimit(item.password)) {
          return toolError(`批量纳管失败：${DATABASE_PASSWORD_TOO_LONG}`, DATABASE_PASSWORD_TOO_LONG, {
            details: { retryable: false },
            next_actions: ['使用不超过 90 字节的密码后重试'],
          });
        }
        targetPassword = item.password;
      }

      const resolvedUsername = (typeof item.username === 'string' && item.username.trim()) || sharedUsername;
      if ((credentialRefValue || sharedPlaintextPassword || targetPassword) && !resolvedUsername) {
        return invalidArg(`targets[${index}] 写入密码时必须提供非空 username`);
      }

      const nameKey = `${environment}:${name.toLowerCase()}`;
      if (seenNames.has(nameKey)) return invalidArg(`批次内存在重复实例名：${name} (${environment})`);
      seenNames.add(nameKey);

      const dbNameKey = typeof item.database_name === 'string' ? item.database_name.trim().toLowerCase() : '';
      const endpointKey = `${host.toLowerCase()}:${port}:${dbNameKey}`;
      if (seenEndpoints.has(endpointKey)) return invalidArg(`批次内存在重复数据库地址：${host}:${port}${dbNameKey ? `/${dbNameKey}` : ''}`);
      seenEndpoints.add(endpointKey);

      validatedTargets.push({
        name,
        db_type: dbType,
        host,
        port,
        environment,
        username: resolvedUsername,
        ...(targetPassword !== undefined ? { password: targetPassword } : {}),
        ...(typeof item.database_name === 'string' && item.database_name.trim() ? { database_name: item.database_name.trim() } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(item.hertzbeat_collection_interval !== undefined ? { hertzbeat_collection_interval: item.hertzbeat_collection_interval as number } : {}),
        ...(item.hertzbeat_monitor_host !== undefined ? { hertzbeat_monitor_host: item.hertzbeat_monitor_host as string } : {}),
        ...(item.hertzbeat_monitor_port !== undefined ? { hertzbeat_monitor_port: item.hertzbeat_monitor_port as number } : {}),
      });
    }

    let consumedPassword: string | undefined = sharedPlaintextPassword;
    if (credentialRefValue) {
      let secret: string | null;
      try {
        secret = await credentialReferenceService.consume(credentialRefValue, actor.userId, batchAddDatabasesTool.name);
      } catch {
        return toolError('凭据引用存储暂不可用，请稍后重试', 'CREDENTIAL_REFERENCE_UNAVAILABLE');
      }
      if (secret === null) {
        return toolError('凭据引用无效、已过期或已消费', 'INVALID_CREDENTIAL_REF', {
          details: { retryable: false, credentialConsumed: 'unknown' },
          next_actions: ['不要复用该引用；请在 Chat 安全弹窗重新为 slide_batch_add_databases 签发 credential_ref'],
        });
      }
      if (!secret.trim()) {
        return toolError('批量纳管失败：EMPTY_PASSWORD', 'EMPTY_PASSWORD', {
          details: { retryable: false, credentialConsumed: true },
          next_actions: ['使用非空密码重新签发 credential_ref 后重试'],
        });
      }
      if (!isDatabasePasswordWithinLimit(secret)) {
        return toolError(`批量纳管失败：${DATABASE_PASSWORD_TOO_LONG}`, DATABASE_PASSWORD_TOO_LONG, {
          details: { retryable: false, credentialConsumed: true },
          next_actions: ['使用不超过 90 字节的密码重新签发 credential_ref 后重试'],
        });
      }
      consumedPassword = secret;
    }

    const isAdmin = actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin');
    const canProbe = isAdmin || hasPermission(new Set(actor.permissions), 'instance:manage');
    const autoGrantUserId = hasUnrestrictedInstanceAccess(actor) ? undefined : actor.userId;

    const created: Array<Record<string, unknown>> = [];
    const skippedExisting: Array<Record<string, unknown>> = [];
    const failed: Array<Record<string, unknown>> = [];

    try {
      for (const target of validatedTargets) {
        const effectivePassword = target.password ?? consumedPassword;
        const body: Record<string, unknown> = {
          name: target.name,
          db_type: target.db_type,
          host: target.host,
          port: target.port,
          environment: target.environment,
          username: target.username,
          ...(effectivePassword !== undefined ? { password: effectivePassword } : {}),
          ...(target.database_name !== undefined ? { database_name: target.database_name } : {}),
          ...(target.description !== undefined ? { description: target.description } : {}),
          ...(target.hertzbeat_collection_interval !== undefined ? { hertzbeat_collection_interval: target.hertzbeat_collection_interval } : {}),
          ...(target.hertzbeat_monitor_host !== undefined ? { hertzbeat_monitor_host: target.hertzbeat_monitor_host } : {}),
          ...(target.hertzbeat_monitor_port !== undefined ? { hertzbeat_monitor_port: target.hertzbeat_monitor_port } : {}),
        };

        try {
          const mutation = await inventoryMutations.createDatabaseInstance({
            body,
            autoGrantAdminUserId: autoGrantUserId,
            createdBy: actor.userId,
          });
          if (!mutation.success || !mutation.instanceId) {
            const isDeleting = Boolean(mutation.error?.includes('正在删除'));
            const existing = !isDeleting && (
              mutation.existingInstanceId !== undefined
              || Boolean(mutation.error && (mutation.error.includes('已存在') || mutation.error.includes('已被') || mutation.error.includes('已纳管')))
            );
            if (existing && skipExisting) {
              const visibleId = mutation.existingInstanceId !== undefined && hasInstanceAccess(actor, mutation.existingInstanceId, 'read-only')
                ? mutation.existingInstanceId
                : undefined;
              skippedExisting.push({
                name: target.name,
                db_type: target.db_type,
                host: target.host,
                port: target.port,
                ...(visibleId !== undefined ? { existingInstanceId: visibleId } : {}),
                reason: 'DATABASE_EXISTS',
              });
              continue;
            }
            const safeCode = isSafeErrorCode(mutation.error) ? mutation.error : (existing ? 'DATABASE_EXISTS' : 'CREATE_DATABASE_FAILED');
            failed.push({
              name: target.name,
              db_type: target.db_type,
              host: target.host,
              port: target.port,
              errorCode: safeCode,
            });
            continue;
          }

          let probe: Record<string, unknown> | undefined;
          if (probeAfterCreate) {
            if (!effectivePassword) {
              probe = { skipped: true, reason: 'PENDING_CREDENTIALS' };
            } else if (!canProbe) {
              probe = { skipped: true, reason: 'MISSING_PERMISSION' };
            } else {
              try {
                const probeRes = await probeInstanceOnDemand(mutation.instanceId);
                probe = { connected: probeRes.connected, version: probeRes.version ?? null };
              } catch {
                probe = { connected: false, version: null, errorCode: 'DATABASE_PROBE_FAILED' };
              }
            }
          }

          created.push({
            instanceId: mutation.instanceId,
            name: target.name,
            db_type: target.db_type,
            host: target.host,
            port: target.port,
            environment: target.environment,
            credentialStatus: effectivePassword ? 'configured' : 'pending_credentials',
            hertzbeat: mutation.hertzbeat ?? { synced: false, syncStatus: 'none' },
            ...(probe ? { probe } : {}),
          });
        } catch {
          failed.push({
            name: target.name,
            db_type: target.db_type,
            host: target.host,
            port: target.port,
            errorCode: 'CREATE_DATABASE_FAILED',
          });
        }
      }
    } finally {
      consumedPassword = undefined;
    }

    const total = validatedTargets.length;
    const allFailed = created.length === 0 && skippedExisting.length === 0 && failed.length > 0;
    const partial = failed.length > 0 && !allFailed;
    const nextActions: string[] = [];
    if (failed.length > 0) {
      nextActions.push(`有 ${failed.length} 个数据库创建失败，请核对失败错误码后单独重试（原 credential_ref 已消费，如含密码需重新签发）`);
    }
    if (created.some((entry) => entry.credentialStatus === 'pending_credentials')) {
      nextActions.push('无凭据登记的实例可通过 slide_update_db_config 补充凭据后启用监控与探活');
    }

    return {
      success: !allFailed,
      status: allFailed ? 'error' : partial ? 'warning' : 'success',
      ...(allFailed ? { error: `批量纳管全部失败（${failed.length}/${total}）`, errorCode: 'BATCH_CREATE_DATABASE_FAILED' } : {}),
      data: {
        total,
        createdCount: created.length,
        skippedCount: skippedExisting.length,
        failedCount: failed.length,
        created,
        skippedExisting,
        failed,
      },
      summary: `批量纳管完成：新建 ${created.length} 个，跳过已存在 ${skippedExisting.length} 个，失败 ${failed.length} 个（共 ${total} 个目标）`,
      details: {
        total,
        createdCount: created.length,
        skippedCount: skippedExisting.length,
        failedCount: failed.length,
        ...(credentialRefValue ? { credentialConsumed: true } : {}),
      },
      next_actions: nextActions,
    };
  },
};

export const databaseCrudTools = [addDatabaseTool, batchAddDatabasesTool, deleteDatabaseTool, probeDatabaseTool];
toolCatalog.registerAll(databaseCrudTools);
