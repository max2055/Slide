import type { HertzBeatResourceKind } from '../monitoring/hertzbeat/bindings.js';

export const ALLOWED_ADOPT_KEYS = new Set(['monitorId', 'mode', 'resourceKind', 'resourceId', 'name', 'environment', 'host', 'port', 'vendor', 'description', 'label', 'site']);
export const ALLOWED_ADOPT_ARG_KEYS = new Set([...ALLOWED_ADOPT_KEYS, 'approvalId']);
export const ALLOWED_DELETE_UNCLAIMED_ARG_KEYS = new Set(['monitorId', 'approvalId']);
export const ALLOWED_SYNC_REBUILD_ARG_KEYS = new Set(['resourceType', 'resourceId', 'approvalId']);
export const ALLOWED_UPDATE_BINDINGS_ARG_KEYS = new Set(['items', 'approvalId']);
export const ALLOWED_BINDING_ITEM_KEYS = new Set(['ruleId', 'monitorId', 'metricId', 'verifiedFromMs']);
export const ALLOWED_HERTZBEAT_RESOURCE_KINDS = new Set<HertzBeatResourceKind>(['instance', 'server', 'network-device']);
export const ALLOWED_HERTZBEAT_TOOL_RESOURCE_TYPES = new Set(['instance', 'server', 'network_device']);
const ALLOWED_ENVIRONMENTS = new Set(['development', 'testing', 'staging', 'production']);
const ALLOWED_VENDORS = new Set(['huawei', 'cisco']);

export interface ValidatedAlertRuleBindingItem { ruleId: number; monitorId: number; metricId: string; verifiedFromMs: number; }
export type HertzBeatArgValidationResult<T = void> = { ok: true; value: T } | { ok: false; errorCode: string; message: string };
export const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
export const isNonNegativeSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const bad = (errorCode: string, message: string): HertzBeatArgValidationResult<never> => ({ ok: false, errorCode, message });

function rejectUnknownKeys(args: Record<string, unknown>, allowed: ReadonlySet<string>, errorCode: string, label: string): HertzBeatArgValidationResult<never> | null {
  const unknown = Object.keys(args).find((k) => !allowed.has(k));
  return unknown ? bad(errorCode, `不支持的${label}参数字段：${unknown}`) : null;
}

export function validateAdoptMonitorArgs(args: Record<string, unknown>): HertzBeatArgValidationResult<{ monitorId: number; mode: 'create' | 'link'; resourceKind: HertzBeatResourceKind; resourceId?: number }> {
  const unknown = rejectUnknownKeys(args, ALLOWED_ADOPT_ARG_KEYS, 'HERTZBEAT_ADOPT_INVALID', '认领');
  if (unknown) return unknown;
  if (!isPositiveSafeInt(args.monitorId)) return bad('MONITOR_ID_INVALID', 'monitorId 必须为正整数');
  if (args.mode !== 'create' && args.mode !== 'link') return bad('ADOPT_MODE_INVALID', 'mode 必须为 create 或 link');
  if (typeof args.resourceKind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resourceKind as HertzBeatResourceKind)) return bad('RESOURCE_KIND_INVALID', 'resourceKind 必须为 instance、server 或 network-device');
  if (args.mode === 'link' && !isPositiveSafeInt(args.resourceId)) return bad('RESOURCE_ID_INVALID', 'mode=link 时必须提供正整数 resourceId');
  if (args.mode === 'create' && args.resourceId !== undefined) return bad('HERTZBEAT_ADOPT_INVALID', 'mode=create 时不允许提供 resourceId');
  if (args.port !== undefined && (!isPositiveSafeInt(args.port) || args.port > 65535)) return bad('HERTZBEAT_ADOPT_INVALID', 'port 必须为 1-65535 之间的整数');
  if (args.environment !== undefined && (typeof args.environment !== 'string' || !ALLOWED_ENVIRONMENTS.has(args.environment))) return bad('HERTZBEAT_ADOPT_INVALID', 'environment 必须为 development、testing、staging 或 production');
  if (args.vendor !== undefined && (typeof args.vendor !== 'string' || !ALLOWED_VENDORS.has(args.vendor))) return bad('HERTZBEAT_ADOPT_INVALID', 'vendor 必须为 huawei 或 cisco');
  for (const k of ['name', 'host', 'description', 'label', 'site'] as const) {
    if (args[k] !== undefined && (typeof args[k] !== 'string' || (args[k] as string).length > 512)) return bad('HERTZBEAT_ADOPT_INVALID', `${k} 必须为不超过 512 字符的字符串`);
  }
  return { ok: true, value: { monitorId: args.monitorId, mode: args.mode, resourceKind: args.resourceKind as HertzBeatResourceKind, ...(args.resourceId !== undefined ? { resourceId: args.resourceId as number } : {}) } };
}

export function validateDeleteUnclaimedMonitorArgs(args: Record<string, unknown>): HertzBeatArgValidationResult<{ monitorId: number }> {
  return rejectUnknownKeys(args, ALLOWED_DELETE_UNCLAIMED_ARG_KEYS, 'INVALID_ARGUMENTS', '删除未认领监控')
    ?? (!isPositiveSafeInt(args.monitorId) ? bad('MONITOR_ID_INVALID', 'monitorId 必须为正整数') : { ok: true, value: { monitorId: args.monitorId } });
}

export function validateSyncOrRebuildMonitorArgs(args: Record<string, unknown>): HertzBeatArgValidationResult<{ resourceType: 'instance' | 'server' | 'network_device'; resourceId: number }> {
  const unknown = rejectUnknownKeys(args, ALLOWED_SYNC_REBUILD_ARG_KEYS, 'INVALID_ARGUMENTS', '监控同步/重建');
  if (unknown) return unknown;
  if (typeof args.resourceType !== 'string' || !ALLOWED_HERTZBEAT_TOOL_RESOURCE_TYPES.has(args.resourceType)) return bad('INVALID_ARGUMENTS', 'resourceType 必须为 instance、server 或 network_device');
  if (!isPositiveSafeInt(args.resourceId)) return bad('INVALID_ARGUMENTS', 'resourceId 必须为正整数');
  return { ok: true, value: { resourceType: args.resourceType as 'instance' | 'server' | 'network_device', resourceId: args.resourceId } };
}

export function validateUpdateAlertRuleBindingsArgs(args: Record<string, unknown>): HertzBeatArgValidationResult<ValidatedAlertRuleBindingItem[]> {
  const unknown = rejectUnknownKeys(args, ALLOWED_UPDATE_BINDINGS_ARG_KEYS, 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', '告警规则绑定');
  if (unknown) return unknown;
  if (!Array.isArray(args.items) || args.items.length > 100) return bad('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 'items 必须为长度不超过 100 的数组');
  const items: ValidatedAlertRuleBindingItem[] = [];
  for (const raw of args.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', '绑定条目必须为对象');
    const rec = raw as Record<string, unknown>, badKey = Object.keys(rec).find((k) => !ALLOWED_BINDING_ITEM_KEYS.has(k));
    if (badKey) return bad('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', `绑定条目包含未知字段：${badKey}`);
    if (!isPositiveSafeInt(rec.ruleId) || !isPositiveSafeInt(rec.monitorId) || typeof rec.metricId !== 'string' || !rec.metricId.trim() || rec.metricId.length > 128 || !isPositiveSafeInt(rec.verifiedFromMs)) {
      return bad('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', '每条绑定必须包含合法的 ruleId、monitorId、metricId 和 verifiedFromMs');
    }
    items.push({ ruleId: rec.ruleId, monitorId: rec.monitorId, metricId: rec.metricId, verifiedFromMs: rec.verifiedFromMs });
  }
  return { ok: true, value: items };
}
