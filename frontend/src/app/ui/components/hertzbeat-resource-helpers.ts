import { authFetch } from '../../../api/index.js';
import type { HertzBeatCapabilities, HertzBeatResourceSummary } from '../../../api/generated/public-api.js';

export type HertzBeatResourceKind = 'instance' | 'server' | 'network-device';

export interface HertzBeatCapabilitiesState {
  ok: boolean;
  configured: boolean;
  managedInventory: boolean;
  uiOrigin: string | null;
}

export interface HertzBeatUnclaimedKindCount {
  total: number;
  paused: number;
}

export type HertzBeatUnclaimedCounts = Partial<Record<HertzBeatResourceKind, HertzBeatUnclaimedKindCount>>;

export interface HertzBeatSyncOutcomeDto {
  synced?: boolean;
  syncStatus?: string;
  monitorId?: number | null;
  warning?: string;
  bindingKeyRotated?: boolean;
  lastError?: string | null;
}

export const EMPTY_HERTZBEAT_CAPABILITIES: HertzBeatCapabilitiesState = {
  ok: false,
  configured: false,
  managedInventory: false,
  uiOrigin: null,
};

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function safeHttpOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.origin === 'null') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function normalizeDetailTab(tab: string | null | undefined): string {
  if (!tab || tab === 'live' || tab === 'history' || tab === 'collection' || tab === 'overview') {
    return 'metrics';
  }
  return tab;
}

export function isHertzBeatBound(summary?: HertzBeatResourceSummary | null): boolean {
  return Boolean(summary && summary.syncStatus !== 'none');
}

export async function fetchHertzBeatCapabilities(signal?: AbortSignal): Promise<HertzBeatCapabilitiesState> {
  try {
    const response = await authFetch('/api/monitoring/hertzbeat/capabilities', {
      signal: signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined),
    });
    if (!response.ok) return { ...EMPTY_HERTZBEAT_CAPABILITIES };
    const body = await response.json().catch(() => null) as HertzBeatCapabilities | null;
    if (!body || typeof body !== 'object') return { ...EMPTY_HERTZBEAT_CAPABILITIES };
    return {
      ok: true,
      configured: body.configured === true,
      managedInventory: body.managedInventory === true,
      uiOrigin: safeHttpOrigin(body.uiOrigin),
    };
  } catch {
    return { ...EMPTY_HERTZBEAT_CAPABILITIES };
  }
}

function parseUnclaimedKindCount(raw: unknown): HertzBeatUnclaimedKindCount | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as { total?: unknown; paused?: unknown };
  if (
    typeof rec.total !== 'number' || !Number.isInteger(rec.total) || rec.total < 0
    || typeof rec.paused !== 'number' || !Number.isInteger(rec.paused) || rec.paused < 0
  ) {
    return null;
  }
  return { total: rec.total, paused: rec.paused };
}

export async function fetchHertzBeatUnclaimedCounts(signal?: AbortSignal): Promise<HertzBeatUnclaimedCounts | null> {
  try {
    const response = await authFetch('/api/monitoring/hertzbeat/unclaimed/counts', {
      signal: signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined),
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const counts: HertzBeatUnclaimedCounts = {};
    let hasAny = false;
    for (const kind of ['instance', 'server', 'network-device'] as const) {
      const parsed = parseUnclaimedKindCount(body[kind]);
      if (parsed) {
        counts[kind] = parsed;
        hasAny = true;
      }
    }
    return hasAny ? counts : null;
  } catch {
    return null;
  }
}

export function formatUnclaimedCountHint(count: HertzBeatUnclaimedKindCount | null | undefined): string {
  if (!count || count.total <= 0) return '';
  if (count.paused > 0) {
    return `有 ${count.total} 个未纳管监控任务（含 ${count.paused} 个已暂停）`;
  }
  return `有 ${count.total} 个未纳管监控任务`;
}

export function hertzbeatSyncBadge(summary?: HertzBeatResourceSummary | null): {
  variant: 'ok' | 'warn' | 'danger' | 'info' | 'muted';
  label: string;
  title: string;
} | null {
  if (!summary || summary.syncStatus === 'none') return null;
  switch (summary.syncStatus) {
    case 'creating':
      return { variant: 'info', label: '同步中', title: '正在向 HertzBeat 同步监控任务' };
    case 'sync_failed':
      return {
        variant: 'danger',
        label: '同步失败',
        title: summary.lastError ? formatHertzBeatSyncError(summary.lastError) : 'HertzBeat 监控任务同步失败',
      };
    case 'remote_missing':
      return { variant: 'warn', label: '远端缺失', title: 'HertzBeat 中未找到对应监控任务，可在详情页核对或重建' };
    case 'synced':
      return null;
    default:
      return null;
  }
}

export function missingCredentialBadge(
  hasCredential: boolean | undefined,
  credentialUsable?: boolean,
  usageLabel = '监控同步或按需操作',
): { variant: 'warn'; label: string; title: string } | null {
  if (hasCredential === false) {
    return {
      variant: 'warn',
      label: '待补凭据',
      title: `尚未保存凭据，请在编辑页补录以启用${usageLabel}`,
    };
  }
  if (hasCredential === true && credentialUsable === false) {
    return {
      variant: 'warn',
      label: '待补凭据',
      title: `已保存的凭据不可解密或待轮换，请在编辑页重新录入以启用${usageLabel}`,
    };
  }
  return null;
}

const SYNC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  MANAGED_MONITOR_IDENTITY_LOCKED: '该资源已绑定 HertzBeat 监控任务，主机、端口、类型/厂商或数据库名已锁定；如需变更目标请删除后重建。',
  MANAGED_MONITOR_CREATE_REQUIRED: '请从 Slide 资源表单新增并同步该资源的 HertzBeat 监控任务。',
  MANAGED_MONITOR_RETIRE_REQUIRED: '请通过 Slide 资源删除流程退订并解绑对应的 HertzBeat 监控任务。',
  HERTZBEAT_NOT_ENABLED: 'HertzBeat 集成未启用或尚未在设置页保存数据库配置。',
  HERTZBEAT_DISABLED: 'HertzBeat 集成已禁用，未执行远端操作。',
  HERTZBEAT_AUTH_FAILED: 'HertzBeat 认证失败，请在系统设置中核对账号密码或 API Token。',
  HERTZBEAT_UPSTREAM_UNAVAILABLE: '无法连接 HertzBeat 服务或请求超时，请稍后重试。',
  HERTZBEAT_INVENTORY_UNAVAILABLE: '监控纳管服务暂时不可用，请稍后重试。',
  HERTZBEAT_SYNC_UNAVAILABLE: 'HertzBeat 监控同步服务暂时不可用，请稍后重试。',
  HERTZBEAT_ALERT_RULE_BOUND: '该监控任务仍被告警规则绑定引用（hertzbeat.alert_rule_bindings），请先移除绑定后再删除。',
  HERTZBEAT_ALERT_RULE_CONFIG_INVALID: '告警规则绑定配置 JSON 格式无效，为防止误删已阻止删除，请先修正配置。',
  HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE: '无法读取告警规则绑定配置（数据库暂不可用），为防止误删已阻止删除，请稍后重试。',
  HERTZBEAT_APP_NOT_DELETABLE: '该监控任务类型不在允许自动删除的 9 类纳管白名单内（例如 website），已阻止删除。',
  HERTZBEAT_REMOTE_DELETE_FAILED: '无法删除 HertzBeat 中的监控任务（可能认证失效或服务不可达）。',
  HERTZBEAT_ADOPT_INVALID: '导入参数无效，请检查表单内容。',
  HERTZBEAT_QUERY_INVALID: '查询参数无效。',
  ADOPT_MODE_INVALID: '导入模式无效，仅支持新建认领或关联已有资源。',
  MONITOR_HOST_DENIED: '采集主机覆盖地址被安全策略拒绝；若为宿主机或 Docker 别名，请先在 HertzBeat 设置的「放行采集主机名」中添加。',
  MONITOR_HOST_INVALID: '采集主机覆盖地址格式无效。',
  MONITOR_PORT_INVALID: '采集端口覆盖必须是 1–65535 之间的整数。',
  MONITOR_INTERVAL_INVALID: '采集周期必须是 30–3600 秒之间的整数。',
  MONITOR_INSTANCE_TOO_LONG: '采集目标地址（host:port）超过 100 字符上限。',
  MONITOR_ID_INVALID: '监控任务 ID 无效。',
  MONITOR_ID_CONFLICT: '监控任务 ID 发生冲突，请刷新后重试。',
  MONITOR_NOT_FOUND: 'HertzBeat 中未找到该监控任务。',
  MONITOR_APP_NOT_ALLOWED: '该监控任务类型不在 Slide 支持的 9 类纳管范围内，不能导入。',
  MONITOR_UNSUPPORTED_OR_INCOMPLETE: '该监控任务类型不受支持或缺少必需参数（如主机/端口），无法导入。',
  MONITOR_ALREADY_BOUND: '该监控任务已关联到其他资源，不能重复导入。',
  MONITOR_DELETED_LOCAL_FAILED: 'HertzBeat 远端监控任务已删除，但本地记录清理失败，请刷新列表核对后重试。',
  RESOURCE_ALREADY_BOUND: '所选 Slide 资源已关联其他监控任务。',
  RESOURCE_NOT_FOUND: '目标资源不存在或已被删除。',
  RESOURCE_ID_INVALID: '目标资源 ID 无效。',
  RESOURCE_KIND_INVALID: '资源类型无效。',
  RESOURCE_KIND_MISMATCH: '资源类型与监控任务类型不匹配。',
  RESOURCE_PORT_INVALID: 'Slide 端口覆盖必须是 1–65535 之间的整数。',
  RESOURCE_STATE_CHANGED: '资源状态已变更，请刷新后重试。',
  RESOURCE_OR_MONITOR_CONFLICT: '资源或监控任务存在并发冲突，请刷新后重试。',
  RESOURCE_CREATE_CONFLICT: '同名或同目标地址的资源已存在。',
  DATABASE_TYPE_MISMATCH: '所选数据库实例的类型与 HertzBeat 监控任务不匹配。',
  DATABASE_TYPE_UNSUPPORTED: '当前数据库类型暂不支持自动推送 HertzBeat 监控。',
  DATABASE_PASSWORD_TOO_LONG: '密码 UTF-8 编码长度超过 90 字节上限。',
  DB_TARGET_DENIED: 'Slide 数据库主机地址被目标安全策略拒绝；若监控地址为 host.docker.internal 等别名，请在下方填写可路由的 Slide 主机地址。',
  SERVER_TARGET_DENIED: 'Slide 服务器主机地址被目标安全策略拒绝；若监控地址为 host.docker.internal 等别名，请在下方填写可路由的 Slide 主机地址。',
  NETWORK_DEVICE_TARGET_DENIED: 'Slide 网络设备主机地址被目标安全策略拒绝。',
  NETWORK_DEVICE_HOST_INVALID: '网络设备主机地址格式无效。',
  NETWORK_DEVICE_VENDOR_REQUIRED: '导入网络设备时必须选择厂商（Huawei / Cisco）。',
  NETWORK_DEVICE_VENDOR_MISMATCH: '所选厂商与 HertzBeat 监控任务类型不匹配。',
  ORACLE_DATABASE_REQUIRED: 'Oracle 监控任务缺少数据库标识（SID/Service Name），无法自动创建。',
  ORACLE_DATABASE_NAME_REQUIRED: 'Oracle 监控任务缺少数据库标识（SID/Service Name），无法自动创建。',
  CREDENTIAL_REQUIRED_FOR_MONITOR: '缺少可用的监控凭据，未自动创建或推送 HertzBeat 监控任务。',
  CREDENTIAL_REQUIRED_FOR_REBUILD: 'Slide 中未保存可用监控凭据，无法重建；请先编辑资源补录用户名与密码/凭据。',
  REBUILD_REQUIRES_REMOTE_MISSING: '仅在远端监控任务缺失时允许重建。',
  SSH_KEY_AUTO_MONITOR_UNSUPPORTED: 'HertzBeat 暂不支持自动推送 SSH 私钥认证，仅在 Slide 本地保存。',
  SNMP_CREDENTIAL_REQUIRED: '缺少有效的 SNMP 凭据，未自动推送 HertzBeat 监控任务。',
  HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV: '当前 HertzBeat huawei_switch 模板的 SNMPv3 仅支持 authPriv，未自动推送监控。',
  SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES: '当前 HertzBeat snmp_if_mib 模板仅支持 SNMPv3 authPriv（SHA/AES），未自动推送监控。',
  SERVER_CREDENTIALS_INVALID: '修改空凭据服务器的用户名时需同时补录密码。',
  SERVER_HAS_INSTANCE_RELATIONS: '该服务器仍关联数据库实例（SERVER_HAS_INSTANCE_RELATIONS），请先解除关联后再删除。',
  NETWORK_DEVICE_HAS_RELATIONS: '该网络设备仍有关联资源（NETWORK_DEVICE_HAS_RELATIONS），请先解除关联后再删除。',
  SYNC_FAILED: 'HertzBeat 监控同步失败，请在详情页查看并重试。',
  FORBIDDEN: '当前账号无权执行此操作。',
  PLATFORM_UNAVAILABLE: '平台数据库暂不可用，请稍后重试。',
  ADOPT_FAILED: '导入认领失败，请刷新后重试。',
};

export function formatHertzBeatSyncError(code: string | null | undefined, fallback = '操作失败'): string {
  if (!code) return fallback;
  const trimmed = String(code).trim();
  if (!trimmed) return fallback;
  if (Object.hasOwn(SYNC_ERROR_MESSAGES, trimmed)) {
    return SYNC_ERROR_MESSAGES[trimmed];
  }
  if (trimmed.startsWith('CREDENTIAL_')) {
    return '监控凭据推送失败，请检查 HertzBeat 连接并在详情页重试同步。';
  }
  return trimmed;
}

export function describeSyncToast(
  sync: HertzBeatSyncOutcomeDto | null | undefined,
  baseMessage: string,
): { message: string; type: 'success' | 'warning' } {
  if (!sync) return { message: baseMessage, type: 'success' };
  if (sync.syncStatus === 'sync_failed') {
    const reason = sync.warning
      ? formatHertzBeatSyncError(sync.warning)
      : sync.lastError
        ? formatHertzBeatSyncError(sync.lastError)
        : '监控同步失败';
    return { message: `${baseMessage}，但 ${reason}`, type: 'warning' };
  }
  if (sync.warning) {
    return { message: `${baseMessage}（${formatHertzBeatSyncError(sync.warning)}）`, type: 'warning' };
  }
  if (sync.bindingKeyRotated) {
    return {
      message: sync.synced
        ? `${baseMessage}，已同步至 HertzBeat 并更新采集地址（告警绑定键已旋转）`
        : `${baseMessage}，已更新采集地址（告警绑定键已旋转）`,
      type: 'success',
    };
  }
  if (sync.synced) {
    return { message: `${baseMessage}，已同步至 HertzBeat`, type: 'success' };
  }
  return { message: baseMessage, type: 'success' };
}

export function describeResourceSyncActionToast(
  outcome: HertzBeatSyncOutcomeDto | null | undefined,
  mode: 'push' | 'sync' | 'rebuild',
): { message: string; type: 'success' | 'warning' } {
  if (!outcome) {
    const fallback = mode === 'rebuild'
      ? '监控任务已重建并同步'
      : mode === 'push'
        ? '已推送监控到 HertzBeat'
        : '监控状态已核对同步';
    return { message: fallback, type: 'success' };
  }
  if (outcome.syncStatus === 'remote_missing' && !outcome.warning && !outcome.lastError) {
    return {
      message: '核对完成：HertzBeat 中未找到对应监控任务，请在详情页核对或重建',
      type: 'warning',
    };
  }
  if (
    outcome.synced === false
    && outcome.syncStatus !== 'sync_failed'
    && !outcome.warning
    && !outcome.lastError
  ) {
    return {
      message: mode === 'push'
        ? '未创建监控任务，请检查 HertzBeat 集成与资源配置'
        : mode === 'rebuild'
          ? '监控重建未完成，请稍后核对'
          : '监控同步未完成，请检查 HertzBeat 集成与资源配置',
      type: 'warning',
    };
  }
  const baseMessage = mode === 'rebuild'
    ? (outcome.synced ? '监控任务已重建' : '监控任务重建未完成')
    : mode === 'push'
      ? (outcome.synced ? '监控任务已创建' : '未能推送监控到 HertzBeat')
      : (outcome.synced ? '监控状态已核对' : '监控同步核对未完成');
  return describeSyncToast(outcome, baseMessage);
}

export function buildDeleteQuery(opts: { deleteRemote?: boolean; forceLocal?: boolean }): string {
  const params = new URLSearchParams();
  if (opts.deleteRemote === false) params.set('deleteRemote', 'false');
  if (opts.forceLocal === true) params.set('forceLocal', 'true');
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function validateMonitorOverrides(
  intervalText: string,
  portText: string,
  hostText = '',
): string | null {
  const trimmedInterval = intervalText.trim();
  if (!trimmedInterval) {
    return '请输入 30–3600 秒之间的采集周期';
  }
  const intervalVal = Number(trimmedInterval);
  if (!/^\d+$/u.test(trimmedInterval) || !Number.isInteger(intervalVal) || intervalVal < 30 || intervalVal > 3600) {
    return '采集周期必须是 30–3600 秒之间的整数';
  }
  const trimmedHost = hostText.trim();
  if (trimmedHost && (trimmedHost.length > 253 || /[\u0000-\u001f\u007f\s/\\]/u.test(trimmedHost))) {
    return '采集主机覆盖地址格式无效（不能包含空白或斜杠，且不超过 253 字符）';
  }
  const trimmedPort = portText.trim();
  if (trimmedPort) {
    const val = Number(trimmedPort);
    if (!/^\d+$/u.test(trimmedPort) || !Number.isInteger(val) || val < 1 || val > 65535) {
      return '采集端口覆盖必须是 1–65535 之间的整数';
    }
  }
  return null;
}

export function appendMonitorOverrides(
  target: Record<string, unknown>,
  current: { interval: string; host: string; port: string },
  initial: { interval: string; host: string; port: string },
  isEdit: boolean,
): void {
  const interval = current.interval.trim();
  const host = current.host.trim();
  const port = current.port.trim();
  if (interval !== initial.interval.trim() && interval) {
    target.hertzbeat_collection_interval = Number(interval);
  }
  if (host !== initial.host.trim()) {
    target.hertzbeat_monitor_host = host ? host : null;
  } else if (!isEdit && host) {
    target.hertzbeat_monitor_host = host;
  }
  if (port !== initial.port.trim()) {
    target.hertzbeat_monitor_port = port ? Number(port) : null;
  } else if (!isEdit && port) {
    target.hertzbeat_monitor_port = Number(port);
  }
}

export function mysqlVersionNotice(dbType: string | null | undefined, dbVersion: string | null | undefined): string {
  if (dbType !== 'mysql' || !dbVersion || !dbVersion.trim()) return '';
  if (/^8\.4(?:\.|$)/u.test(dbVersion.trim())) return '';
  return `当前 MySQL 版本为 ${dbVersion.trim()}（CI 与实机验证基线为 8.4，该版本未实机验证）。`;
}
