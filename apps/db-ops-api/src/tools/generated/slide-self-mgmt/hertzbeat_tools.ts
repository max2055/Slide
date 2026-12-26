/** HertzBeat Inventory Lifecycle & Alert-Rule-Binding Agent Tools */
import { auditLogManager } from '../../../audit/audit-log.js';
import type { ActorContext } from '../../../auth/actor-context.js';
import { hasPermission } from '../../../auth/require-permission.js';
import { ALERT_RULE_BINDINGS_CONFIG_KEY, AlertRuleBindingsError, alertRuleBindingsService } from '../../../monitoring/hertzbeat/alert-rule-bindings-service.js';
import type { HertzBeatResourceKind } from '../../../monitoring/hertzbeat/bindings.js';
import { HertzBeatConfigError, hertzBeatConfigService, type PublicHertzBeatConfig } from '../../../monitoring/hertzbeat/config-service.js';
import { InventoryActionError, managedInventoryService, type AdoptMonitorInput, type SyncOutcome, type UnclaimedCounts, type UnclaimedMonitorItem } from '../../../monitoring/hertzbeat/inventory-service.js';
import { checkHertzBeatHealth, reconcilableResourceKinds, reconcileHertzBeatInventory } from '../../../monitoring/hertzbeat/inventory-diagnostics.js';
import { redactSensitiveData } from '../../../security/sensitive-data.js';
import { toolCatalog } from '../../catalog.js';
import {
  ALLOWED_HERTZBEAT_RESOURCE_KINDS, isNonNegativeSafeInt, isPositiveSafeInt,
  validateAdoptMonitorArgs, validateDeleteUnclaimedMonitorArgs, validateSyncOrRebuildMonitorArgs, validateUpdateAlertRuleBindingsArgs,
} from '../../hertzbeat-tool-validation.js';
import type { AnyAgentTool, ToolExecutionContext, ToolParameterProperty, ToolResult } from '../../types.js';
import { guardCrudActor, invalidArg, toolError } from './crud-tool-helpers.js';

const AGENT_TOOL_CLIENT_IP = 'agent-tool';
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const INVENTORY_ERROR_NEXT_ACTIONS: Record<string, string> = {
  HERTZBEAT_NOT_ENABLED: '请先在监控集成配置页面启用并配置 HertzBeat',
  MONITOR_ALREADY_BOUND: '该监控任务已绑定 Slide 资源，不能重复认领或作为未认领任务删除',
  HERTZBEAT_ALERT_RULE_BOUND: '该监控任务仍绑定告警规则，请先解绑告警规则后再删除',
  HERTZBEAT_APP_NOT_DELETABLE: '仅支持删除 Slide 纳管的 9 类 Tier 1 监控任务，不支持删除 Tier 2/通用监控任务',
  REBUILD_REQUIRES_REMOTE_MISSING: '重建仅适用于 syncStatus=remote_missing 的资源；请先执行 slide_sync_monitor 检查同步状态',
  CREDENTIAL_REQUIRED_FOR_REBUILD: '重建监控任务需要先为对应资源补全有效凭据',
  FORBIDDEN: '当前账号缺少该资源类型的管理权限',
};
const RESOURCE_TARGET_PROPS: Record<string, ToolParameterProperty> = {
  resourceType: { type: 'string', description: '目标资源类型', enum: ['instance', 'server', 'network_device'] },
  resourceId: { type: 'number', description: '目标资源 ID' },
  approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
};

function listableUnclaimedKinds(actor: ActorContext): HertzBeatResourceKind[] {
  const isAdmin = actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin'), perms = new Set(actor.permissions);
  const kinds: HertzBeatResourceKind[] = [];
  if (isAdmin || (hasPermission(perms, 'instance:create') && hasPermission(perms, 'instance:manage'))) kinds.push('instance');
  if (isAdmin || hasPermission(perms, 'servers:manage')) kinds.push('server');
  if (isAdmin || hasPermission(perms, 'network_devices:manage')) kinds.push('network-device');
  return kinds;
}

const guardHumanUnboundedActor = (args: Record<string, unknown>, context: ToolExecutionContext | undefined) =>
  guardCrudActor(args, context, {
    allowCredentialRef: false,
    credentialMessage: '禁止向 HertzBeat 运维工具传递任何凭据或敏感参数',
    credentialNextActions: ['HertzBeat 凭据与连接配置请在平台监控设置页面维护'],
    serviceDeniedMessage: '服务主体禁止直接操作 HertzBeat 纳管或配置工具',
    boundaryDeniedMessage: '受限委派会话禁止调用 HertzBeat 纳管或配置工具',
  });

function mapInventoryError(error: unknown, operationLabel: string): ToolResult {
  if (error instanceof InventoryActionError) {
    const safeCode = typeof error.code === 'string' && SAFE_ERROR_CODE_RE.test(error.code)
      ? error.code : (error.status === 409 ? 'RESOURCE_CREATE_CONFLICT' : 'HERTZBEAT_INVENTORY_UNAVAILABLE');
    const safeExtra = error.status < 500 && error.extra && typeof error.extra === 'object' && !Array.isArray(error.extra)
      ? (redactSensitiveData(error.extra) as Record<string, unknown>) : {};
    const action = INVENTORY_ERROR_NEXT_ACTIONS[safeCode];
    return toolError(`${operationLabel}失败：${safeCode}`, safeCode, { details: { ...safeExtra, statusCode: error.status }, next_actions: action ? [action] : [] });
  }
  return toolError(`${operationLabel}失败：HERTZBEAT_INVENTORY_UNAVAILABLE`, 'HERTZBEAT_INVENTORY_UNAVAILABLE', { details: { statusCode: 503 }, next_actions: ['检查 HertzBeat 服务与平台数据库连通性后重试'] });
}

function mapCodedServiceError<E extends { code: string; status: number }>(error: unknown, ErrorCtor: new (...a: any[]) => E, fallbackCode: string, label: string, nextAction: string): ToolResult {
  const code = error instanceof ErrorCtor ? error.code : fallbackCode;
  return toolError(`${label}失败：${code}`, code, { details: { statusCode: error instanceof ErrorCtor ? error.status : 503 }, next_actions: [nextAction] });
}

const projectUnclaimedItem = (i: UnclaimedMonitorItem): UnclaimedMonitorItem => ({
  monitorId: i.monitorId, app: i.app, resourceKind: i.resourceKind, name: i.name, instance: i.instance, status: i.status, intervals: i.intervals, hasSlideOwner: Boolean(i.hasSlideOwner),
  candidates: Array.isArray(i.candidates) ? i.candidates.map((c) => ({ id: Number(c.id), name: String(c.name), host: String(c.host), port: Number(c.port) })) : [],
});
const projectPublicConfig = (c: PublicHertzBeatConfig): PublicHertzBeatConfig => ({
  enabled: Boolean(c.enabled), sourceId: String(c.sourceId), apiOrigin: String(c.apiOrigin), uiOrigin: c.uiOrigin ? String(c.uiOrigin) : null,
  authMode: c.authMode, username: String(c.username), hasPassword: Boolean(c.hasPassword), hasToken: Boolean(c.hasToken),
  passwordUnusable: Boolean(c.passwordUnusable), tokenUnusable: Boolean(c.tokenUnusable),
  allowedMonitorHosts: Array.isArray(c.allowedMonitorHosts) ? c.allowedMonitorHosts.map(String) : [], hasHistoricalEvents: Boolean(c.hasHistoricalEvents),
});
const toInventoryKind = (t: string): HertzBeatResourceKind => t === 'network_device' ? 'network-device' : t as HertzBeatResourceKind;

export const listUnclaimedMonitorsTool: AnyAgentTool = {
  name: 'slide_list_unclaimed_monitors',
  description: '列出 HertzBeat 中尚未被 Slide 认领的 Tier 1 监控任务及各类型计数（按操作员管理权限裁剪，零 params 凭据泄露，默认最多返回 30 条）',
  parameters: {
    type: 'object',
    properties: {
      include_paused: { type: 'boolean', description: '是否包含已暂停（status=0）的未认领监控任务，默认 false', default: false },
      resource_kind: { type: 'string', description: '可选：按资源类型过滤（instance、server 或 network-device）', enum: ['instance', 'server', 'network-device'] },
      limit: { type: 'number', description: '返回条数上限，默认 30，范围 1-100', default: 30 },
      offset: { type: 'number', description: '分页偏移量，默认 0', default: 0 },
    },
    required: [],
  },
  group: 'db_ops', requiresApproval: false, dangerLevel: 1,
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    if (args.include_paused !== undefined && typeof args.include_paused !== 'boolean') return invalidArg('include_paused 必须为布尔值');
    if (args.resource_kind !== undefined && (typeof args.resource_kind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resource_kind as HertzBeatResourceKind))) {
      return invalidArg('resource_kind 必须为 instance、server 或 network-device');
    }
    const limit = args.limit === undefined ? 30 : args.limit, offset = args.offset === undefined ? 0 : args.offset;
    if (!isPositiveSafeInt(limit) || limit > 100) return invalidArg('limit 必须为 1-100 之间的整数');
    if (!isNonNegativeSafeInt(offset)) return invalidArg('offset 必须为非负整数');

    const includePaused = args.include_paused === true, filterKind = typeof args.resource_kind === 'string' ? args.resource_kind as HertzBeatResourceKind : undefined;
    const allowedKinds = listableUnclaimedKinds(guarded.actor);
    if (filterKind && !allowedKinds.includes(filterKind)) {
      return toolError(`当前账号缺少查询 ${filterKind} 未认领监控任务所需的管理权限`, 'FORBIDDEN', {
        next_actions: [filterKind === 'instance' ? '查询数据库未认领监控任务需要同时具备 instance:manage 与 instance:create 权限' : `请确认账号具备 ${filterKind === 'server' ? 'servers:manage' : 'network_devices:manage'} 权限`],
      });
    }
    if (!filterKind && !allowedKinds.length) {
      return toolError('当前账号缺少查询未认领监控任务列表所需的完整管理权限', 'FORBIDDEN', { next_actions: ['查看数据库未认领监控任务列表需要同时具备 instance:manage 与 instance:create 权限'] });
    }
    try {
      const [allItems, rawCounts] = await Promise.all([managedInventoryService.listUnclaimed(guarded.actor, { includePaused }), managedInventoryService.getUnclaimedCounts(guarded.actor)]);
      const allowedSet = new Set(allowedKinds);
      const visible = allItems.filter((i) => allowedSet.has(i.resourceKind) && (!filterKind || i.resourceKind === filterKind));
      const sliced = visible.slice(offset, offset + limit).map(projectUnclaimedItem), hasMore = offset + sliced.length < visible.length;
      const counts: UnclaimedCounts = {};
      for (const k of (filterKind ? [filterKind] : allowedKinds)) {
        const entry = rawCounts[k];
        if (entry && typeof entry === 'object') counts[k] = { total: Number(entry.total), paused: Number(entry.paused) };
      }
      return {
        success: true, status: 'success',
        data: { items: sliced, total: visible.length, limit, offset, hasMore, includePaused, resourceKind: filterKind ?? null, counts },
        summary: `查询到 ${visible.length} 个未认领监控任务（当前返回 ${sliced.length} 条）`,
        details: { total: visible.length, returned: sliced.length, hasMore }, next_actions: [],
      };
    } catch (error) { return mapInventoryError(error, '查询未认领监控任务'); }
  },
};

export const adoptMonitorTool: AnyAgentTool = {
  name: 'slide_adopt_monitor',
  description: '将 HertzBeat 中未认领的 Tier 1 监控任务认领为 Slide 纳管资源（支持 create 新建登记或 link 绑定已有资源，严格按字段白名单校验）',
  parameters: {
    type: 'object',
    properties: {
      monitorId: { type: 'number', description: '待认领的 HertzBeat 监控任务 ID' },
      mode: { type: 'string', description: '认领模式：create（在 Slide 新建待补密资源并绑定）或 link（关联到已有未绑定资源）', enum: ['create', 'link'] },
      resourceKind: { type: 'string', description: '资源类型', enum: ['instance', 'server', 'network-device'] },
      resourceId: { type: 'number', description: 'mode=link 时必填：要绑定的已有 Slide 资源 ID' },
      name: { type: 'string', description: '可选（create 模式）：资源名称' },
      environment: { type: 'string', description: '可选（create 模式）：所属环境', enum: ['development', 'testing', 'staging', 'production'] },
      host: { type: 'string', description: '可选（create 模式）：Slide 侧主机地址（不同于监控探测主机时自动记录覆盖）' },
      port: { type: 'number', description: '可选（create 模式）：Slide 侧端口（1-65535）' },
      vendor: { type: 'string', description: 'resourceKind=network-device 且 mode=create 时必填：设备厂商', enum: ['huawei', 'cisco'] },
      description: { type: 'string', description: '可选（create 模式）：描述' },
      label: { type: 'string', description: '可选（create 模式）：显示标签' },
      site: { type: 'string', description: '可选（create 模式，网络设备）：站点' },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['monitorId', 'mode', 'resourceKind'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 3,
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    const validated = validateAdoptMonitorArgs(args);
    if ('errorCode' in validated) return toolError(validated.message, validated.errorCode);
    const { monitorId, mode, resourceKind, resourceId } = validated.value;
    if (mode === 'link' && resourceKind === 'instance' && context?.instanceId !== undefined && context.instanceId !== resourceId) return toolError('实例上下文不一致', 'RESOURCE_MISMATCH');
    const input: AdoptMonitorInput = {
      monitorId, mode, resourceKind, ...(resourceId !== undefined ? { resourceId } : {}),
      ...Object.fromEntries((['name', 'environment', 'host', 'port', 'vendor', 'description', 'label', 'site'] as const).filter((k) => args[k] !== undefined).map((k) => [k, args[k]])),
    };
    try {
      const outcome = await managedInventoryService.adoptMonitor(guarded.actor, input, AGENT_TOOL_CLIENT_IP);
      const idKey = outcome.resourceKind === 'instance' ? 'instanceId' : outcome.resourceKind === 'server' ? 'serverId' : 'networkDeviceId';
      return {
        success: true, status: 'success', data: { ...outcome, mode: input.mode }, artifacts: { monitorId: outcome.monitorId, [idKey]: outcome.resourceId },
        summary: `✅ 已认领 HertzBeat 监控任务 ${outcome.monitorId}（app=${outcome.app}，mode=${input.mode}，${outcome.resourceKind} ID=${outcome.resourceId}）`,
        details: { ...outcome, mode: input.mode },
        next_actions: input.mode === 'create' ? ['认领创建的资源默认处于待补凭据状态；如需直连诊断或凭据同步，请另行补录凭据'] : [],
      };
    } catch (error) { return mapInventoryError(error, '认领 HertzBeat 监控任务'); }
  },
};

export const deleteUnclaimedMonitorTool: AnyAgentTool = {
  name: 'slide_delete_unclaimed_monitor',
  description: '不可逆删除 HertzBeat 中未认领的孤儿 Tier 1 监控任务（强制人工单次审批，自动拦截已绑定资源、已绑定告警规则及非 9 类 Tier 1 白名单任务）',
  parameters: {
    type: 'object',
    properties: { monitorId: { type: 'number', description: '待删除的未认领 HertzBeat 监控任务 ID' }, approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' } },
    required: ['monitorId'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 4,
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    const validated = validateDeleteUnclaimedMonitorArgs(args);
    if ('errorCode' in validated) return toolError(validated.message, validated.errorCode);
    try {
      const outcome = await managedInventoryService.deleteUnclaimedMonitor(guarded.actor, validated.value.monitorId, AGENT_TOOL_CLIENT_IP);
      return {
        success: true, status: 'success', data: outcome, artifacts: { monitorId: outcome.monitorId },
        summary: `✅ 已删除未认领 HertzBeat 监控任务 ${outcome.monitorId}（app=${outcome.app}，resourceKind=${outcome.resourceKind}）`,
        details: { ...outcome }, next_actions: [],
      };
    } catch (error) { return mapInventoryError(error, '删除未认领 HertzBeat 监控任务'); }
  },
};

function createResourceMonitorActionTool<R extends SyncOutcome>(spec: {
  name: string; description: string; operationLabel: string;
  execute: (actor: ActorContext, kind: HertzBeatResourceKind, resourceId: number) => Promise<R>;
  formatResult: (resourceType: string, resourceId: number, outcome: R) => ToolResult;
}): AnyAgentTool {
  return {
    name: spec.name, description: spec.description,
    parameters: { type: 'object', properties: RESOURCE_TARGET_PROPS, required: ['resourceType', 'resourceId'] },
    group: 'db_ops', requiresApproval: true, dangerLevel: 3,
    handler: async (args, context): Promise<ToolResult> => {
      const guarded = guardHumanUnboundedActor(args, context);
      if ('error' in guarded) return guarded.error;
      const validated = validateSyncOrRebuildMonitorArgs(args);
      if ('errorCode' in validated) return toolError(validated.message, validated.errorCode);
      const { resourceType, resourceId } = validated.value;
      if (resourceType === 'instance' && context?.instanceId !== undefined && context.instanceId !== resourceId) return toolError('实例上下文不一致', 'RESOURCE_MISMATCH');
      try { return spec.formatResult(resourceType, resourceId, await spec.execute(guarded.actor, toInventoryKind(resourceType), resourceId)); }
      catch (error) { return mapInventoryError(error, spec.operationLabel); }
    },
  };
}

export const syncMonitorTool: AnyAgentTool = createResourceMonitorActionTool({
  name: 'slide_sync_monitor',
  description: '触发指定 Slide 纳管资源与 HertzBeat 监控任务之间的状态对账和同步（支持 instance、server、network_device）',
  operationLabel: '同步 HertzBeat 监控任务',
  execute: (actor, kind, id) => managedInventoryService.syncResource(actor, kind, id),
  formatResult: (resourceType, resourceId, outcome) => {
    const data = { resourceType, resourceId, ...outcome };
    if (outcome.synced) {
      return {
        success: true, status: 'success', data, details: data, next_actions: [],
        summary: `✅ 已完成 ${resourceType}#${resourceId} 监控同步（syncStatus=${outcome.syncStatus}${outcome.monitorId ? `，monitorId=${outcome.monitorId}` : ''}${outcome.taskStatus ? `，taskStatus=${outcome.taskStatus}` : ''}）`,
      };
    }
    if (outcome.syncStatus === 'remote_missing') {
      const code = outcome.warning ?? 'MONITOR_NOT_FOUND';
      return {
        success: false, status: 'warning', error: `对账发现远端 HertzBeat 监控任务已缺失（${code}）`, errorCode: code, data, details: data,
        summary: `⚠️ 对账发现 ${resourceType}#${resourceId} 远端 HertzBeat 监控任务已缺失（syncStatus=remote_missing${outcome.monitorId ? `，原 monitorId=${outcome.monitorId}` : ''}）`,
        next_actions: ['远端 HertzBeat 监控任务已缺失；若需重建，请调用 slide_rebuild_monitor'],
      };
    }
    const code = outcome.warning ?? 'SYNC_FAILED';
    return toolError(`同步 HertzBeat 监控任务未成功：${code}`, code, {
      data, details: data,
      summary: `❌ 同步 ${resourceType}#${resourceId} 监控任务失败（syncStatus=${outcome.syncStatus}${outcome.warning ? `，${outcome.warning}` : ''}）`,
      next_actions: [`监控同步未成功（${code}）；请核对资源凭据、网络或 HertzBeat 服务状态`],
    });
  },
});

export const rebuildMonitorTool: AnyAgentTool = createResourceMonitorActionTool({
  name: 'slide_rebuild_monitor',
  description: '为远端缺失（syncStatus=remote_missing）的 Slide 纳管资源重建 HertzBeat 监控任务（支持 instance、server、network_device）',
  operationLabel: '重建 HertzBeat 监控任务',
  execute: (actor, kind, id) => managedInventoryService.rebuildResource(actor, kind, id),
  formatResult: (resourceType, resourceId, outcome) => {
    const data = { resourceType, resourceId, ...outcome };
    return {
      success: outcome.synced, status: outcome.synced ? 'success' : 'error',
      ...(outcome.synced ? {} : { error: `重建 HertzBeat 监控任务未成功：${outcome.warning ?? outcome.syncStatus}`, errorCode: outcome.warning ?? 'REBUILD_FAILED' }),
      data, details: data,
      summary: outcome.synced
        ? `✅ 已为 ${resourceType}#${resourceId} 重建 HertzBeat 监控任务（monitorId=${outcome.monitorId}）`
        : `❌ 重建 ${resourceType}#${resourceId} 监控任务失败（syncStatus=${outcome.syncStatus}${outcome.warning ? `，${outcome.warning}` : ''}）`,
      next_actions: outcome.warning ? [`重建返回提示 ${outcome.warning}；请核对目标网络与凭据配置`] : [],
    };
  },
});

export const getHertzBeatConfigTool: AnyAgentTool = {
  name: 'slide_get_hertzbeat_config',
  description: '只读查询 Slide 的 HertzBeat 集成公开配置摘要（已脱敏，不含密码或 Token 原文）',
  parameters: { type: 'object', properties: {}, required: [] },
  group: 'db_ops', requiresApproval: false, dangerLevel: 1, requiredPermissions: ['config:view'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    try {
      const config = projectPublicConfig(await hertzBeatConfigService.getPublic());
      return {
        success: true, status: 'success', data: config,
        summary: config.enabled ? `HertzBeat 集成已启用（sourceId=${config.sourceId}，authMode=${config.authMode}）` : 'HertzBeat 集成当前未启用',
        details: { enabled: config.enabled, sourceId: config.sourceId, authMode: config.authMode }, next_actions: [],
      };
    } catch (error) { return mapCodedServiceError(error, HertzBeatConfigError, 'HERTZBEAT_CONFIG_UNAVAILABLE', '获取 HertzBeat 配置', '检查平台数据库连接后重试'); }
  },
};

export const getAlertRuleBindingsTool: AnyAgentTool = {
  name: 'slide_get_alert_rule_bindings',
  description: '只读查询 HertzBeat 告警规则与监控任务/指标的显式绑定列表（支持按 monitor_id/rule_id 过滤及分页预算控制）',
  parameters: {
    type: 'object',
    properties: {
      monitor_id: { type: 'number', description: '可选：仅返回指定 monitorId 的绑定条目' },
      rule_id: { type: 'number', description: '可选：仅返回指定 ruleId 的绑定条目' },
      limit: { type: 'number', description: '返回条数上限，默认 50，范围 1-100', default: 50 },
      offset: { type: 'number', description: '分页偏移量，默认 0', default: 0 },
    },
    required: [],
  },
  group: 'db_ops', requiresApproval: false, dangerLevel: 1, requiredPermissions: ['config:view'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    if (args.monitor_id !== undefined && !isPositiveSafeInt(args.monitor_id)) return invalidArg('monitor_id 必须为正整数');
    if (args.rule_id !== undefined && !isPositiveSafeInt(args.rule_id)) return invalidArg('rule_id 必须为正整数');
    const limit = args.limit === undefined ? 50 : args.limit, offset = args.offset === undefined ? 0 : args.offset;
    if (!isPositiveSafeInt(limit) || limit > 100) return invalidArg('limit 必须为 1-100 之间的整数');
    if (!isNonNegativeSafeInt(offset)) return invalidArg('offset 必须为非负整数');
    try {
      const pub = await alertRuleBindingsService.getPublic();
      const filtered = pub.items.filter((i) => (args.monitor_id === undefined || i.monitorId === args.monitor_id) && (args.rule_id === undefined || i.ruleId === args.rule_id));
      const sliced = filtered.slice(offset, offset + limit).map(({ ruleId, monitorId, metricId, verifiedFromMs }) => ({ ruleId, monitorId, metricId, verifiedFromMs }));
      return {
        success: true, status: 'success',
        data: { items: sliced, total: filtered.length, totalAll: pub.items.length, limit, offset, hasMore: offset + sliced.length < filtered.length, source: pub.source, hasDbOverride: pub.hasDbOverride },
        summary: `查询到 ${filtered.length} 条告警规则绑定（来源：${pub.source}，当前返回 ${sliced.length} 条）`,
        details: { total: filtered.length, returned: sliced.length, source: pub.source }, next_actions: [],
      };
    } catch (error) { return mapCodedServiceError(error, AlertRuleBindingsError, 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', '查询告警规则绑定', '检查告警规则绑定配置与平台数据库连接后重试'); }
  },
};

export const updateAlertRuleBindingsTool: AnyAgentTool = {
  name: 'slide_update_alert_rule_bindings',
  description: '保存 HertzBeat 告警规则与监控任务/指标的显式绑定列表（全量覆盖保存，需 config:manage 权限与审批，并写入配置变更审计日志）',
  parameters: {
    type: 'object',
    properties: {
      items: {
        type: 'array', description: '完整的告警规则绑定条目数组（最多 100 项，每项包含 ruleId、monitorId、metricId、verifiedFromMs）',
        items: {
          type: 'object',
          properties: {
            ruleId: { type: 'number', description: 'HertzBeat 告警规则 ID（正整数）' },
            monitorId: { type: 'number', description: 'HertzBeat 监控任务 ID（正整数）' },
            metricId: { type: 'string', description: 'Slide 指标目录中已定义的告警指标 ID' },
            verifiedFromMs: { type: 'number', description: '绑定生效起始时间戳（毫秒，正整数）' },
          },
          required: ['ruleId', 'monitorId', 'metricId', 'verifiedFromMs'],
        },
      },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
    required: ['items'],
  },
  group: 'db_ops', requiresApproval: true, dangerLevel: 3, requiredPermissions: ['config:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    const validated = validateUpdateAlertRuleBindingsArgs(args);
    if ('errorCode' in validated) return toolError(validated.message, validated.errorCode);
    try {
      const { bindings, changed, count } = await alertRuleBindingsService.save({ items: validated.value }, guarded.actor.userId);
      if (changed) {
        await auditLogManager.logConfigChange({
          userId: String(guarded.actor.userId), username: guarded.actor.username, configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
          oldValue: null, newValue: { count }, clientIp: AGENT_TOOL_CLIENT_IP,
        }).catch(() => console.error('[HertzBeatTools] Failed to persist alert rule bindings audit', { reasonCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_AUDIT_FAILED' }));
      }
      return {
        success: true, status: 'success', data: { bindings, changed, count },
        summary: changed ? `✅ 已保存 ${count} 条 HertzBeat 告警规则绑定` : `告警规则绑定无变化（共 ${count} 条）`,
        details: { changed, count, source: bindings.source }, next_actions: [],
      };
    } catch (error) {
      const mapped = mapCodedServiceError(error, AlertRuleBindingsError, 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', '保存告警规则绑定', '核对 ruleId、monitorId、metricId（须属于对应 app 指标目录）及冲突后重试');
      await auditLogManager.logConfigChange({
        userId: String(guarded.actor.userId), username: guarded.actor.username, configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        oldValue: null, newValue: null, clientIp: AGENT_TOOL_CLIENT_IP, result: 'failure', errorMessage: mapped.errorCode,
      }).catch(() => undefined);
      return mapped;
    }
  },
};

export const checkHertzBeatHealthTool: AnyAgentTool = {
  name: 'slide_check_hertzbeat_health',
  description: '只读实时检查 HertzBeat 监控组件连通性、认证状态、时序存储可用性、各类型监控任务在线/离线汇总及告警事件同步状态（零凭据泄露，免审批）',
  parameters: { type: 'object', properties: {}, required: [] },
  group: 'db_ops', requiresApproval: false, dangerLevel: 1,
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    try {
      const report = await checkHertzBeatHealth();
      const status = report.overallStatus === 'healthy' ? 'success' : report.overallStatus === 'disabled' || report.overallStatus === 'degraded' ? 'warning' : 'error';
      const totals = report.totals;
      const summary = report.overallStatus === 'healthy'
        ? `✅ HertzBeat 健康：API 可达且认证正常，共 ${totals?.total ?? 0} 个监控任务（在线 ${totals?.available ?? 0}，异常 ${totals?.unavailable ?? 0}，暂停 ${totals?.unManaged ?? 0}）`
        : report.overallStatus === 'disabled'
          ? '⚠️ HertzBeat 集成当前未启用'
          : report.overallStatus === 'degraded'
            ? `⚠️ HertzBeat 处于降级状态（${report.issues.join(', ')}），共 ${totals?.total ?? 0} 个监控任务（在线 ${totals?.available ?? 0}，异常 ${totals?.unavailable ?? 0}）`
            : `❌ HertzBeat 不可用（${report.issues.join(', ')}）`;
      const nextActions: string[] = [];
      if (report.overallStatus === 'disabled') nextActions.push('请在「系统设置 → 监控集成」启用并配置 HertzBeat');
      else if (!report.authOk && report.apiReachable) nextActions.push('请核对监控集成设置中的 HertzBeat 账号密码或 Token');
      else if (!report.apiReachable) nextActions.push('请核对 HertzBeat 服务进程及网络连通性');
      else if (totals && totals.unavailable > 0) nextActions.push('可调用 slide_reconcile_hertzbeat_inventory 定位具体离线或漂移的监控资源');
      return {
        success: report.overallStatus === 'healthy' || report.overallStatus === 'degraded' || report.overallStatus === 'disabled',
        status, data: report, summary,
        details: { overallStatus: report.overallStatus, apiReachable: report.apiReachable, authOk: report.authOk, warehouseAvailable: report.warehouseAvailable, issues: report.issues },
        next_actions: nextActions,
      };
    } catch (error) {
      return mapInventoryError(error, '检查 HertzBeat 健康状态');
    }
  },
};

export const reconcileHertzBeatInventoryTool: AnyAgentTool = {
  name: 'slide_reconcile_hertzbeat_inventory',
  description: '只读对比 Slide 已纳管资源与 HertzBeat Tier 1 监控任务的一致性，一次性输出正常绑定、异常/漂移、仅 Slide 存在（未同步/远端缺失）与仅 HertzBeat 存在（未认领）四类对账清单（免审批，无副作用）',
  parameters: {
    type: 'object',
    properties: {
      resource_kind: { type: 'string', description: '可选：按资源类型过滤（instance、server 或 network-device）', enum: ['instance', 'server', 'network-device'] },
      include_paused: { type: 'boolean', description: '是否将已暂停（status=0）的未认领监控计入 hertzbeatOnly，默认 true', default: true },
      only_drift: { type: 'boolean', description: '设为 true 时省略正常一致列表，仅返回异常与差异明细以节省上下文，默认 false', default: false },
      limit: { type: 'number', description: '每类清单返回条数上限，默认 30，范围 1-100', default: 30 },
    },
    required: [],
  },
  group: 'db_ops', requiresApproval: false, dangerLevel: 1,
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardHumanUnboundedActor(args, context);
    if ('error' in guarded) return guarded.error;
    if (args.resource_kind !== undefined && (typeof args.resource_kind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resource_kind as HertzBeatResourceKind))) {
      return invalidArg('resource_kind 必须为 instance、server 或 network-device');
    }
    if (args.include_paused !== undefined && typeof args.include_paused !== 'boolean') return invalidArg('include_paused 必须为布尔值');
    if (args.only_drift !== undefined && typeof args.only_drift !== 'boolean') return invalidArg('only_drift 必须为布尔值');
    const limit = args.limit === undefined ? 30 : args.limit;
    if (!isPositiveSafeInt(limit) || limit > 100) return invalidArg('limit 必须为 1-100 之间的整数');
    const filterKind = typeof args.resource_kind === 'string' ? args.resource_kind as HertzBeatResourceKind : undefined;
    const allowedKinds = reconcilableResourceKinds(guarded.actor);
    if (filterKind && !allowedKinds.includes(filterKind)) {
      return toolError(`当前账号缺少对账 ${filterKind} 资源所需的管理权限`, 'FORBIDDEN', {
        next_actions: [`请确认账号具备 ${filterKind === 'instance' ? 'instance:manage' : filterKind === 'server' ? 'servers:manage' : 'network_devices:manage'} 权限`],
      });
    }
    if (!filterKind && allowedKinds.length === 0) {
      return toolError('当前账号缺少资源对账所需的管理权限', 'FORBIDDEN', {
        next_actions: ['需要至少具备 instance:manage、servers:manage 或 network_devices:manage 权限之一'],
      });
    }
    try {
      const result = await reconcileHertzBeatInventory(guarded.actor, {
        resourceKind: filterKind, includePaused: args.include_paused !== false, onlyDrift: args.only_drift === true, limit,
      });
      const { counts } = result;
      return {
        success: true, status: result.inSync ? 'success' : 'warning', data: result,
        summary: result.inSync
          ? `✅ Slide 与 HertzBeat 资源完全一致（Slide ${counts.slideTotal} 个，HertzBeat ${counts.hertzbeatTotal} 个，全部健康绑定）`
          : `⚠️ 发现资源不一致：正常 ${counts.matchedHealthy}，异常/漂移 ${counts.matchedUnhealthy}，仅 Slide 存在 ${counts.slideOnly}，仅 HertzBeat 存在 ${counts.hertzbeatOnly}`,
        details: { inSync: result.inSync, counts, truncated: result.truncated },
        next_actions: result.nextActions,
      };
    } catch (error) {
      return mapInventoryError(error, '对账 Slide 与 HertzBeat 资源');
    }
  },
};

export const hertzbeatTools = [
  listUnclaimedMonitorsTool, adoptMonitorTool, deleteUnclaimedMonitorTool, syncMonitorTool,
  rebuildMonitorTool, getHertzBeatConfigTool, checkHertzBeatHealthTool, reconcileHertzBeatInventoryTool,
  getAlertRuleBindingsTool, updateAlertRuleBindingsTool,
];
toolCatalog.registerAll(hertzbeatTools);
