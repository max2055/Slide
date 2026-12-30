import type { ActorContext } from '../../../auth/actor-context.js';
import type { DeleteOutcome } from '../../../monitoring/hertzbeat/inventory-service.js';
import { withOnDemandDatabaseConnection } from '../../../on-demand-db.js';
import { rejectPlaintextCredentialArgs, rejectRedactedCredentialPlaceholder } from '../../credential-guard.js';
import type { AnyAgentTool, ToolExecutionContext, ToolResult } from '../../types.js';

export const STANDARD_ENVIRONMENTS = new Set(['development', 'testing', 'staging', 'production']);
export const MONITOR_OVERRIDE_SCHEMA_PROPS = {
  hertzbeat_collection_interval: { type: 'number', description: '可选：HertzBeat 采集周期（30-3600 秒）' },
  hertzbeat_monitor_host: { type: 'string', description: '可选：HertzBeat 监控探测覆盖主机（空字符串清除覆盖）' },
  hertzbeat_monitor_port: { type: 'number', description: '可选：HertzBeat 监控探测覆盖端口（1-65535）' },
  approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
} as const;
export const DELETE_RESOURCE_COMMON_PROPS = {
  delete_remote: { type: 'boolean', description: '是否同步删除 HertzBeat 远端监控任务，默认 true', default: true },
  force_local: { type: 'boolean', description: '默认 false。仅在远端监控删除失败且返回 forceLocalAllowed=true 后，经人工二次确认方可显式设为 true', default: false },
  approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
} as const;

export const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
export const isIntInRange = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
export const optionalNonEmptyString = (v: unknown): string | undefined => typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
export const toolError = (error: string, errorCode: string, extra?: Partial<Omit<ToolResult, 'success' | 'status' | 'error' | 'errorCode'>>): ToolResult =>
  ({ success: false, status: 'error', error, errorCode, ...extra });
export const invalidArg = (error: string): ToolResult => toolError(error, 'INVALID_ARGUMENTS');

export function validateMonitorOverrideArgs(args: Record<string, unknown>): string | null {
  if (args.hertzbeat_collection_interval !== undefined && !isIntInRange(args.hertzbeat_collection_interval, 30, 3600)) return 'hertzbeat_collection_interval 必须是 30-3600 之间的整数';
  if (args.hertzbeat_monitor_host !== undefined && args.hertzbeat_monitor_host !== null && (typeof args.hertzbeat_monitor_host !== 'string' || args.hertzbeat_monitor_host.trim().length > 253)) {
    return 'hertzbeat_monitor_host 必须为有效主机名或 IP（空字符串可清除覆盖）';
  }
  if (args.hertzbeat_monitor_port !== undefined && args.hertzbeat_monitor_port !== null && !isIntInRange(args.hertzbeat_monitor_port, 1, 65535)) {
    return 'hertzbeat_monitor_port 必须是 1-65535 之间的整数（null 可清除覆盖）';
  }
  return null;
}

export function guardCrudActor(args: Record<string, unknown>, context: ToolExecutionContext | undefined, opts: {
  allowCredentialRef: boolean; credentialMessage?: string; credentialNextActions?: string[]; serviceDeniedMessage: string; boundaryDeniedMessage?: string;
}): { actor: ActorContext } | { error: ToolResult } {
  const allowPlaintext = opts.allowCredentialRef && Boolean(context?.allowPlaintextCredentials);
  const violation = rejectPlaintextCredentialArgs(args, {
    allowCredentialRef: opts.allowCredentialRef,
    allowPlaintextCredential: allowPlaintext,
    ...(opts.credentialMessage ? { message: opts.credentialMessage } : {}),
    ...(opts.credentialNextActions ? { nextActions: opts.credentialNextActions } : {}),
  });
  if (violation) return { error: violation };
  if (!context?.actor) return { error: toolError('缺少认证执行上下文', 'MISSING_ACTOR') };
  if (context.actor.principalKind === 'service') return { error: toolError(opts.serviceDeniedMessage, 'SERVICE_ACTOR_DENIED') };
  if (opts.boundaryDeniedMessage && context.actor.resourceBoundary) return { error: toolError(opts.boundaryDeniedMessage, 'RESOURCE_BOUNDARY_DENIED') };
  return { actor: context.actor };
}

export type ResolvedToolCredential =
  | { kind: 'none' }
  | { kind: 'ref'; ref: string }
  | { kind: 'plaintext'; secret: string; field: 'password' | 'private_key' };

export function extractCredentialInput(
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  opts: { allowPrivateKey?: boolean } = {},
): ResolvedToolCredential | { error: ToolResult } {
  const hasRef = args.credential_ref !== undefined;
  const hasPassword = args.password !== undefined;
  const hasPrivateKey = args.private_key !== undefined;
  if ((hasPassword || hasPrivateKey) && !context?.allowPlaintextCredentials) {
    return { error: rejectPlaintextCredentialArgs(args, { allowCredentialRef: true }) ?? toolError('禁止向 Agent Tool 传递明文凭据', 'PLAINTEXT_CREDENTIAL_DENIED') };
  }
  if (hasPrivateKey && !opts.allowPrivateKey) {
    return { error: invalidArg('当前工具仅支持 password 或 credential_ref，不支持 private_key') };
  }
  if (hasPassword && hasPrivateKey) {
    return { error: invalidArg('password 与 private_key 不能同时提供') };
  }
  if (hasRef && (hasPassword || hasPrivateKey)) {
    return { error: invalidArg('credential_ref 与明文 password/private_key 不能同时提供') };
  }
  if (hasRef) {
    if (typeof args.credential_ref !== 'string' || !args.credential_ref.trim()) return { error: invalidArg('credential_ref 不能为空') };
    return { kind: 'ref', ref: args.credential_ref.trim() };
  }
  if (hasPassword) {
    if (typeof args.password !== 'string' || !args.password.trim()) return { error: invalidArg('password 不能为空') };
    const placeholderErr = rejectRedactedCredentialPlaceholder('password', args.password);
    if (placeholderErr) return { error: placeholderErr };
    return { kind: 'plaintext', secret: args.password, field: 'password' };
  }
  if (hasPrivateKey) {
    if (typeof args.private_key !== 'string' || !args.private_key.trim()) return { error: invalidArg('private_key 不能为空') };
    const placeholderErr = rejectRedactedCredentialPlaceholder('private_key', args.private_key);
    if (placeholderErr) return { error: placeholderErr };
    return { kind: 'plaintext', secret: args.private_key, field: 'private_key' };
  }
  return { kind: 'none' };
}

export function mapCredentialRefOutcome(outcome: string | undefined, opts: {
  unknownCode: string; unknownError: string; invalidNextAction: string; unknownNextAction: string; extraDetails?: Record<string, unknown>;
}): ToolResult | null {
  if (outcome === 'invalid') return toolError('凭据引用无效、已过期或已消费', 'INVALID_CREDENTIAL_REF', { details: { ...opts.extraDetails, retryable: false, credentialConsumed: 'unknown' }, next_actions: [opts.invalidNextAction] });
  if (outcome === 'unknown') return toolError(opts.unknownError, opts.unknownCode, { details: { ...opts.extraDetails, retryable: false, credentialConsumed: 'unknown' }, next_actions: [opts.unknownNextAction] });
  return null;
}

export interface DeleteResourceToolSpec {
  name: string; description: string; permission: string; idArg: string; idArgDescription: string; idResultKey: string;
  resourceLabel: string; boundaryKey: 'instanceIds' | 'serverIds' | 'networkDeviceIds'; checkContextInstanceId?: boolean;
  defaultErrorCode: string; catchError: string; catchNextAction: string;
  deleteResource: (id: number, opts: { deleteRemote: boolean; forceLocal: boolean }, actor: ActorContext) => Promise<DeleteOutcome>;
  mapFailure: (id: number, outcome: DeleteOutcome) => ToolResult;
  formatSuccessExtra?: (outcome: DeleteOutcome) => { data?: Record<string, unknown>; details?: Record<string, unknown> };
}

export function createDeleteResourceTool(spec: DeleteResourceToolSpec): AnyAgentTool {
  return {
    name: spec.name, description: spec.description,
    parameters: { type: 'object', properties: { [spec.idArg]: { type: 'number', description: spec.idArgDescription }, ...DELETE_RESOURCE_COMMON_PROPS }, required: [spec.idArg] },
    group: 'db_ops', requiresApproval: true, dangerLevel: 4, requiredPermissions: [spec.permission],
    handler: async (args, context): Promise<ToolResult> => {
      const guarded = guardCrudActor(args, context, { allowCredentialRef: false, serviceDeniedMessage: `服务主体禁止删除${spec.resourceLabel}` });
      if ('error' in guarded) return guarded.error;
      const rawId = args[spec.idArg];
      if (!isPositiveInt(rawId)) return invalidArg(`${spec.idArg} 必须为正整数`);
      if (args.delete_remote !== undefined && typeof args.delete_remote !== 'boolean') return invalidArg('delete_remote 必须为布尔值');
      if (args.force_local !== undefined && typeof args.force_local !== 'boolean') return invalidArg('force_local 必须为布尔值');
      if (spec.checkContextInstanceId && context?.instanceId !== undefined && context.instanceId !== rawId) return toolError('实例上下文不一致，已取消删除', 'RESOURCE_MISMATCH');
      if (guarded.actor.resourceBoundary && !guarded.actor.resourceBoundary[spec.boundaryKey].includes(rawId)) return toolError(`目标${spec.resourceLabel}超出当前会话资源边界`, 'RESOURCE_FORBIDDEN');
      const deleteRemote = args.delete_remote !== false, forceLocal = args.force_local === true;
      try {
        const outcome = await spec.deleteResource(rawId, { deleteRemote, forceLocal }, guarded.actor);
        if (!outcome.success) return spec.mapFailure(rawId, outcome);
        const extra = spec.formatSuccessExtra?.(outcome);
        return {
          success: true, status: 'success', data: { [spec.idResultKey]: rawId, deleted: true, ...extra?.data, deleteRemote, forceLocal },
          artifacts: { [spec.idResultKey]: rawId }, summary: `✅ 已删除${spec.resourceLabel} ID ${rawId}（delete_remote=${deleteRemote}）`,
          details: { [spec.idResultKey]: rawId, deleteRemote, forceLocal, ...extra?.details }, next_actions: [],
        };
      } catch { return toolError(spec.catchError, spec.defaultErrorCode, { details: { [spec.idResultKey]: rawId, retryable: false }, next_actions: [spec.catchNextAction] }); }
    },
  };
}

export async function withOracleToolConnection(instanceId: number, run: (oracleConnection: any) => Promise<ToolResult>): Promise<ToolResult> {
  const result = await withOnDemandDatabaseConnection<ToolResult>(instanceId, async (conn) => {
    if (!conn.connected) return { success: false, error: `实例 ${instanceId} 未连接`, errorCode: 'NOT_CONNECTED' };
    if (conn.db_type !== 'oracle' || !conn.oracleConnection) return { success: false, error: `实例 ${instanceId} 不是 Oracle 数据库`, errorCode: 'WRONG_DB_TYPE' };
    return run(conn.oracleConnection);
  }, { destroyOnError: true });
  return result ?? { success: false, error: `实例 ${instanceId} 未连接`, errorCode: 'NOT_CONNECTED' };
}

export const collectOracleHtmlLines = (rows: unknown[] | undefined): string[] =>
  (rows || []).map((row) => { const first = Array.isArray(row) ? row[0] : row; return first == null ? '' : String(first); }).filter(Boolean);
