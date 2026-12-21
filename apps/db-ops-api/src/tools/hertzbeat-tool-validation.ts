import type { HertzBeatResourceKind } from '../monitoring/hertzbeat/bindings.js';

export const ALLOWED_ADOPT_KEYS = new Set([
  'monitorId', 'mode', 'resourceKind', 'resourceId',
  'name', 'environment', 'host', 'port', 'vendor', 'description', 'label', 'site',
]);
export const ALLOWED_ADOPT_ARG_KEYS = new Set([...ALLOWED_ADOPT_KEYS, 'approvalId']);
export const ALLOWED_DELETE_UNCLAIMED_ARG_KEYS = new Set(['monitorId', 'approvalId']);
export const ALLOWED_SYNC_REBUILD_ARG_KEYS = new Set(['resourceType', 'resourceId', 'approvalId']);
export const ALLOWED_UPDATE_BINDINGS_ARG_KEYS = new Set(['items', 'approvalId']);
export const ALLOWED_BINDING_ITEM_KEYS = new Set(['ruleId', 'monitorId', 'metricId', 'verifiedFromMs']);

export const ALLOWED_HERTZBEAT_RESOURCE_KINDS = new Set<HertzBeatResourceKind>([
  'instance',
  'server',
  'network-device',
]);
export const ALLOWED_HERTZBEAT_TOOL_RESOURCE_TYPES = new Set([
  'instance',
  'server',
  'network_device',
]);
const ALLOWED_ENVIRONMENTS = new Set(['development', 'testing', 'staging', 'production']);
const ALLOWED_VENDORS = new Set(['huawei', 'cisco']);

export interface ValidatedAlertRuleBindingItem {
  ruleId: number;
  monitorId: number;
  metricId: string;
  verifiedFromMs: number;
}

export type HertzBeatArgValidationResult<T = void> =
  | { ok: true; value: T }
  | { ok: false; errorCode: string; message: string };

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function rejectUnknownKeys(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  errorCode: string,
  label: string,
): HertzBeatArgValidationResult<never> | null {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      return { ok: false, errorCode, message: `不支持的${label}参数字段：${key}` };
    }
  }
  return null;
}

export function validateAdoptMonitorArgs(
  args: Record<string, unknown>,
): HertzBeatArgValidationResult<{
  monitorId: number;
  mode: 'create' | 'link';
  resourceKind: HertzBeatResourceKind;
  resourceId?: number;
}> {
  const unknown = rejectUnknownKeys(args, ALLOWED_ADOPT_ARG_KEYS, 'HERTZBEAT_ADOPT_INVALID', '认领');
  if (unknown) return unknown;

  if (!isPositiveSafeInt(args.monitorId)) {
    return { ok: false, errorCode: 'MONITOR_ID_INVALID', message: 'monitorId 必须为正整数' };
  }
  if (args.mode !== 'create' && args.mode !== 'link') {
    return { ok: false, errorCode: 'ADOPT_MODE_INVALID', message: 'mode 必须为 create 或 link' };
  }
  if (typeof args.resourceKind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resourceKind as HertzBeatResourceKind)) {
    return { ok: false, errorCode: 'RESOURCE_KIND_INVALID', message: 'resourceKind 必须为 instance、server 或 network-device' };
  }
  if (args.mode === 'link') {
    if (!isPositiveSafeInt(args.resourceId)) {
      return { ok: false, errorCode: 'RESOURCE_ID_INVALID', message: 'mode=link 时必须提供正整数 resourceId' };
    }
  } else if (args.resourceId !== undefined) {
    return { ok: false, errorCode: 'HERTZBEAT_ADOPT_INVALID', message: 'mode=create 时不允许提供 resourceId' };
  }
  if (args.port !== undefined && (!isPositiveSafeInt(args.port) || args.port > 65535)) {
    return { ok: false, errorCode: 'HERTZBEAT_ADOPT_INVALID', message: 'port 必须为 1-65535 之间的整数' };
  }
  if (args.environment !== undefined && (typeof args.environment !== 'string' || !ALLOWED_ENVIRONMENTS.has(args.environment))) {
    return { ok: false, errorCode: 'HERTZBEAT_ADOPT_INVALID', message: 'environment 必须为 development、testing、staging 或 production' };
  }
  if (args.vendor !== undefined && (typeof args.vendor !== 'string' || !ALLOWED_VENDORS.has(args.vendor))) {
    return { ok: false, errorCode: 'HERTZBEAT_ADOPT_INVALID', message: 'vendor 必须为 huawei 或 cisco' };
  }
  for (const strKey of ['name', 'host', 'description', 'label', 'site'] as const) {
    const val = args[strKey];
    if (val !== undefined && (typeof val !== 'string' || val.length > 512)) {
      return { ok: false, errorCode: 'HERTZBEAT_ADOPT_INVALID', message: `${strKey} 必须为不超过 512 字符的字符串` };
    }
  }
  return {
    ok: true,
    value: {
      monitorId: args.monitorId,
      mode: args.mode,
      resourceKind: args.resourceKind as HertzBeatResourceKind,
      ...(args.resourceId !== undefined ? { resourceId: args.resourceId as number } : {}),
    },
  };
}

export function validateDeleteUnclaimedMonitorArgs(
  args: Record<string, unknown>,
): HertzBeatArgValidationResult<{ monitorId: number }> {
  const unknown = rejectUnknownKeys(args, ALLOWED_DELETE_UNCLAIMED_ARG_KEYS, 'INVALID_ARGUMENTS', '删除未认领监控');
  if (unknown) return unknown;

  if (!isPositiveSafeInt(args.monitorId)) {
    return { ok: false, errorCode: 'MONITOR_ID_INVALID', message: 'monitorId 必须为正整数' };
  }
  return { ok: true, value: { monitorId: args.monitorId } };
}

export function validateSyncOrRebuildMonitorArgs(
  args: Record<string, unknown>,
): HertzBeatArgValidationResult<{ resourceType: 'instance' | 'server' | 'network_device'; resourceId: number }> {
  const unknown = rejectUnknownKeys(args, ALLOWED_SYNC_REBUILD_ARG_KEYS, 'INVALID_ARGUMENTS', '监控同步/重建');
  if (unknown) return unknown;

  if (typeof args.resourceType !== 'string' || !ALLOWED_HERTZBEAT_TOOL_RESOURCE_TYPES.has(args.resourceType)) {
    return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'resourceType 必须为 instance、server 或 network_device' };
  }
  if (!isPositiveSafeInt(args.resourceId)) {
    return { ok: false, errorCode: 'INVALID_ARGUMENTS', message: 'resourceId 必须为正整数' };
  }
  return {
    ok: true,
    value: {
      resourceType: args.resourceType as 'instance' | 'server' | 'network_device',
      resourceId: args.resourceId,
    },
  };
}

export function validateUpdateAlertRuleBindingsArgs(
  args: Record<string, unknown>,
): HertzBeatArgValidationResult<ValidatedAlertRuleBindingItem[]> {
  const unknown = rejectUnknownKeys(args, ALLOWED_UPDATE_BINDINGS_ARG_KEYS, 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', '告警规则绑定');
  if (unknown) return unknown;

  if (!Array.isArray(args.items) || args.items.length > 100) {
    return {
      ok: false,
      errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID',
      message: 'items 必须为长度不超过 100 的数组',
    };
  }
  const normalizedItems: ValidatedAlertRuleBindingItem[] = [];
  for (const rawItem of args.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return {
        ok: false,
        errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID',
        message: '绑定条目必须为对象',
      };
    }
    const record = rawItem as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_BINDING_ITEM_KEYS.has(key)) {
        return {
          ok: false,
          errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID',
          message: `绑定条目包含未知字段：${key}`,
        };
      }
    }
    if (
      !isPositiveSafeInt(record.ruleId)
      || !isPositiveSafeInt(record.monitorId)
      || typeof record.metricId !== 'string'
      || !record.metricId.trim()
      || record.metricId.length > 128
      || !isPositiveSafeInt(record.verifiedFromMs)
    ) {
      return {
        ok: false,
        errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID',
        message: '每条绑定必须包含合法的 ruleId、monitorId、metricId 和 verifiedFromMs',
      };
    }
    normalizedItems.push({
      ruleId: record.ruleId,
      monitorId: record.monitorId,
      metricId: record.metricId,
      verifiedFromMs: record.verifiedFromMs,
    });
  }
  return { ok: true, value: normalizedItems };
}
