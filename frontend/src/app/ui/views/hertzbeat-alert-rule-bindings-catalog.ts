export type AlertRuleBindingsSource = 'db' | 'env' | 'none';

export interface AlertRuleBindingItemDto {
  ruleId: number;
  monitorId: number;
  metricId: string;
  verifiedFromMs: number;
}

export interface AlertRuleBindingsDto {
  items: AlertRuleBindingItemDto[];
  source: AlertRuleBindingsSource;
  hasDbOverride: boolean;
}

export type ManagedResourceKind = 'instance' | 'server' | 'network-device';

export interface MonitorHintOption {
  monitorId: number;
  app: string | null;
  resourceKind: ManagedResourceKind;
  name: string;
  endpoint: string;
  syncStatus: string;
}

export interface AlertMetricOption {
  id: string;
  label: string;
  group: string;
  appLabel: string;
}

export interface AlertMetricGroup {
  app: string;
  label: string;
  metrics: readonly AlertMetricOption[];
}

export interface AlertBindingDraftInput {
  ruleId: string;
  monitorId: string;
  metricId: string;
  verifiedFromMs: string;
}

export interface AlertBindingFieldErrors {
  ruleId?: string;
  monitorId?: string;
  metricId?: string;
  verifiedFromMs?: string;
  duplicate?: string;
}

export const MAX_ALERT_RULE_BINDING_ITEMS = 100;
export const MAX_VERIFIED_FROM_MS = 8_640_000_000_000_000;
export const METRIC_ID_RE = /^[a-z][a-z0-9_.-]{0,127}$/;

const POSITIVE_INT_RE = /^[1-9]\d*$/;

const CATALOG_METRICS_BY_BASE_APP: Readonly<Record<string, readonly { id: string; label: string; group: string }[]>> = {
  mysql: [
    { id: 'mysql.threads.connected', label: '当前连接线程数', group: 'status' },
    { id: 'mysql.threads.running', label: '当前运行线程数', group: 'status' },
  ],
  postgresql: [
    { id: 'postgresql.connections.by-database', label: '按库连接数', group: 'connection_db' },
    { id: 'postgresql.connections.total', label: '实例连接总数', group: 'connection' },
    { id: 'postgresql.connections.by-state', label: '按状态连接数', group: 'connection_state' },
  ],
  oracle: [
    { id: 'oracle.sessions.total', label: '当前会话总数', group: 'total_sessions' },
    { id: 'oracle.processes.total', label: '当前进程总数', group: 'process' },
  ],
  dm: [
    { id: 'dm.instance.state', label: '实例状态', group: 'status' },
    { id: 'dm.threads.sql', label: 'SQL 线程数', group: 'thread' },
    { id: 'dm.threads.io', label: 'I/O 线程数', group: 'thread' },
  ],
  linux: [
    { id: 'linux.disk.usage-by-mount', label: '按挂载点使用率', group: 'disk_free' },
    { id: 'linux.cpu.usage', label: 'CPU 使用率（100% − idle）', group: 'cpu' },
    { id: 'linux.memory.usage', label: '内存使用率', group: 'memory' },
  ],
  huawei_switch: [
    { id: 'snmp.huawei.response-time', label: 'SNMP 响应时长', group: 'system' },
    { id: 'snmp.huawei.interface-oper-state', label: '接口当前状态', group: 'interfaces' },
  ],
  snmp_if_mib: [
    { id: 'snmp.if-mib.interface-oper-state', label: '接口当前状态', group: 'interfaces' },
  ],
};

const APP_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  oracle: 'Oracle',
  dm: '达梦 (DM)',
  linux: 'Linux',
  ubuntu: 'Ubuntu',
  centos: 'CentOS',
  huawei_switch: '华为交换机 (huawei_switch)',
  snmp_if_mib: 'SNMP IF-MIB (snmp_if_mib)',
};

const RESOURCE_KIND_LABELS: Readonly<Record<ManagedResourceKind, string>> = {
  instance: '数据库',
  server: '服务器',
  'network-device': '网络设备',
};

export function resourceKindLabel(kind: ManagedResourceKind): string {
  return RESOURCE_KIND_LABELS[kind];
}

function isServerApp(app: string): boolean {
  return app === 'linux' || app === 'ubuntu' || app === 'centos';
}

function isNetworkApp(app: string): boolean {
  return app === 'huawei_switch' || app === 'snmp_if_mib';
}

function baseCatalogApp(app: string): string | null {
  if (app === 'ubuntu' || app === 'centos') return 'linux';
  return Object.hasOwn(CATALOG_METRICS_BY_BASE_APP, app) ? app : null;
}

export function isKnownHertzBeatApp(app: string | null | undefined): app is string {
  return typeof app === 'string' && Object.hasOwn(APP_DISPLAY_LABELS, app);
}

/**
 * Mirrors backend `findHertzBeatAlertMetric(app, metricId)` so UI suggestions
 * always match backend validation (including ubuntu.availability / centos.availability).
 */
export function getAlertMetricsForApp(app: string | null | undefined): readonly AlertMetricOption[] {
  if (!isKnownHertzBeatApp(app)) return [];
  const base = baseCatalogApp(app);
  if (!base) return [];
  const appLabel = APP_DISPLAY_LABELS[app];
  const availabilityGroup = isNetworkApp(app) ? 'system' : 'basic';
  const availabilityLabel = isNetworkApp(app)
    ? 'SNMP 采集可用性'
    : isServerApp(app)
      ? 'SSH 采集可用性'
      : '数据库连接可用性';
  return [
    { id: `${app}.availability`, label: availabilityLabel, group: availabilityGroup, appLabel },
    ...CATALOG_METRICS_BY_BASE_APP[base].map((metric) => ({ ...metric, appLabel })),
  ];
}

export const ALL_ALERT_METRIC_GROUPS: readonly AlertMetricGroup[] = [
  { app: 'mysql', label: 'MySQL', metrics: getAlertMetricsForApp('mysql') },
  { app: 'postgresql', label: 'PostgreSQL', metrics: getAlertMetricsForApp('postgresql') },
  { app: 'oracle', label: 'Oracle', metrics: getAlertMetricsForApp('oracle') },
  { app: 'dm', label: '达梦 (DM)', metrics: getAlertMetricsForApp('dm') },
  {
    app: 'linux',
    label: 'Linux / Ubuntu / CentOS',
    metrics: [
      { id: 'linux.availability', label: 'SSH 采集可用性（Linux）', group: 'basic', appLabel: 'Linux' },
      { id: 'ubuntu.availability', label: 'SSH 采集可用性（Ubuntu）', group: 'basic', appLabel: 'Ubuntu' },
      { id: 'centos.availability', label: 'SSH 采集可用性（CentOS）', group: 'basic', appLabel: 'CentOS' },
      ...CATALOG_METRICS_BY_BASE_APP.linux.map((metric) => ({ ...metric, appLabel: 'Linux' })),
    ],
  },
  { app: 'huawei_switch', label: '华为交换机 (huawei_switch)', metrics: getAlertMetricsForApp('huawei_switch') },
  { app: 'snmp_if_mib', label: 'SNMP IF-MIB (snmp_if_mib)', metrics: getAlertMetricsForApp('snmp_if_mib') },
];

const METRIC_LABEL_BY_ID: ReadonlyMap<string, AlertMetricOption> = new Map(
  ALL_ALERT_METRIC_GROUPS.flatMap((group) => group.metrics.map((metric) => [metric.id, metric] as const)),
);

export function findAlertMetricOption(metricId: string): AlertMetricOption | undefined {
  return METRIC_LABEL_BY_ID.get(metricId);
}

export function isMetricKnownForApp(app: string | null | undefined, metricId: string): boolean {
  if (!isKnownHertzBeatApp(app)) return true;
  return getAlertMetricsForApp(app).some((metric) => metric.id === metricId);
}

export function parsePositiveSafeInt(raw: string, max: number = Number.MAX_SAFE_INTEGER): number | null {
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return null;
  return parsed;
}

export function canonicalizeAlertRuleBindings(
  items: readonly AlertRuleBindingItemDto[],
): AlertRuleBindingItemDto[] {
  return items
    .map(({ ruleId, monitorId, metricId, verifiedFromMs }) => ({
      ruleId,
      monitorId,
      metricId,
      verifiedFromMs,
    }))
    .sort((a, b) => a.ruleId - b.ruleId || a.monitorId - b.monitorId);
}

export function areAlertRuleBindingsEqual(
  left: readonly AlertRuleBindingItemDto[],
  right: readonly AlertRuleBindingItemDto[],
): boolean {
  if (left.length !== right.length) return false;
  const a = canonicalizeAlertRuleBindings(left);
  const b = canonicalizeAlertRuleBindings(right);
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].ruleId !== b[i].ruleId
      || a[i].monitorId !== b[i].monitorId
      || a[i].metricId !== b[i].metricId
      || a[i].verifiedFromMs !== b[i].verifiedFromMs
    ) {
      return false;
    }
  }
  return true;
}

export function validateAlertRuleBindingDraft(
  draft: AlertBindingDraftInput,
  existingItems: readonly AlertRuleBindingItemDto[],
  excludeIndex: number = -1,
): { item: AlertRuleBindingItemDto; errors: AlertBindingFieldErrors } | { item: null; errors: AlertBindingFieldErrors } {
  const errors: AlertBindingFieldErrors = {};
  const ruleId = parsePositiveSafeInt(draft.ruleId);
  if (ruleId === null) {
    errors.ruleId = '请输入有效的正整数告警规则 ID（ruleId）。';
  }
  const monitorId = parsePositiveSafeInt(draft.monitorId);
  if (monitorId === null) {
    errors.monitorId = '请输入有效的正整数监控任务 ID（monitorId）。';
  }
  const metricId = draft.metricId.trim();
  if (!metricId) {
    errors.metricId = '请输入或选择指标 ID（metricId）。';
  } else if (!METRIC_ID_RE.test(metricId)) {
    errors.metricId = '指标 ID 须以小写字母开头，仅含小写字母、数字及 . _ -，长度不超过 128。';
  }
  const verifiedFromMs = parsePositiveSafeInt(draft.verifiedFromMs, MAX_VERIFIED_FROM_MS);
  if (verifiedFromMs === null) {
    errors.verifiedFromMs = '请输入有效的毫秒时间戳（1 至 8640000000000000 之间的正整数）。';
  }
  if (ruleId !== null && monitorId !== null) {
    const duplicate = existingItems.some(
      (candidate, index) => index !== excludeIndex && candidate.ruleId === ruleId && candidate.monitorId === monitorId,
    );
    if (duplicate) {
      errors.duplicate = `已存在相同的绑定组合（ruleId: ${ruleId}, monitorId: ${monitorId}），同一规则与监控任务只能配置一条。`;
    }
  }
  if (Object.keys(errors).length > 0 || ruleId === null || monitorId === null || verifiedFromMs === null) {
    return { item: null, errors };
  }
  return {
    item: { ruleId, monitorId, metricId, verifiedFromMs },
    errors: {},
  };
}

export function validateAlertRuleBindingsList(items: readonly AlertRuleBindingItemDto[]): string | null {
  if (items.length > MAX_ALERT_RULE_BINDING_ITEMS) {
    return `告警规则绑定最多支持 ${MAX_ALERT_RULE_BINDING_ITEMS} 条。`;
  }
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!Number.isSafeInteger(item.ruleId) || item.ruleId < 1) {
      return `第 ${i + 1} 条绑定的告警规则 ID 无效。`;
    }
    if (!Number.isSafeInteger(item.monitorId) || item.monitorId < 1) {
      return `第 ${i + 1} 条绑定的监控任务 ID 无效。`;
    }
    if (typeof item.metricId !== 'string' || !METRIC_ID_RE.test(item.metricId)) {
      return `第 ${i + 1} 条绑定的指标 ID 格式无效。`;
    }
    if (!Number.isSafeInteger(item.verifiedFromMs) || item.verifiedFromMs < 1 || item.verifiedFromMs > MAX_VERIFIED_FROM_MS) {
      return `第 ${i + 1} 条绑定的生效起始时间戳无效。`;
    }
    const key = `${item.ruleId}:${item.monitorId}`;
    if (seen.has(key)) {
      return `存在重复的告警规则与监控任务绑定（ruleId: ${item.ruleId}, monitorId: ${item.monitorId}）。`;
    }
    seen.add(key);
  }
  return null;
}

export function isValidAlertRuleBindingsDto(value: unknown): value is AlertRuleBindingsDto {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.source !== 'db' && record.source !== 'env' && record.source !== 'none') return false;
  if (typeof record.hasDbOverride !== 'boolean') return false;
  if (!Array.isArray(record.items)) return false;
  for (const raw of record.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const item = raw as Record<string, unknown>;
    if (typeof item.ruleId !== 'number' || !Number.isSafeInteger(item.ruleId) || item.ruleId < 1) return false;
    if (typeof item.monitorId !== 'number' || !Number.isSafeInteger(item.monitorId) || item.monitorId < 1) return false;
    if (typeof item.metricId !== 'string' || !METRIC_ID_RE.test(item.metricId)) return false;
    if (
      typeof item.verifiedFromMs !== 'number'
      || !Number.isSafeInteger(item.verifiedFromMs)
      || item.verifiedFromMs < 1
      || item.verifiedFromMs > MAX_VERIFIED_FROM_MS
    ) {
      return false;
    }
  }
  return true;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatMsForDateTimeLocal(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_VERIFIED_FROM_MS) return '';
  const date = new Date(ms);
  const year = date.getFullYear();
  if (Number.isNaN(date.getTime()) || year < 1970 || year > 9999) return '';
  return `${String(year).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function parseDateTimeLocalToMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_VERIFIED_FROM_MS) return null;
  return ms;
}

export function formatMsDisplay(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_VERIFIED_FROM_MS) return String(ms);
  const date = new Date(ms);
  const year = date.getFullYear();
  if (Number.isNaN(date.getTime()) || year < 1970 || year > 9999) return `${ms} ms`;
  return `${String(year).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

const ALERT_BINDINGS_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  HERTZBEAT_ALERT_RULE_BINDINGS_INVALID: '告警规则绑定格式无效，请检查规则 ID、监控任务 ID、指标 ID 与生效时间戳。',
  HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE: '存在重复的告警规则与监控任务绑定（同一 ruleId 与 monitorId 只能配置一条）。',
  HERTZBEAT_ALERT_RULE_METRIC_INVALID: '指标 ID 不适用于对应监控任务的应用类型，请核对指标目录后重试。',
  HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT: '告警规则绑定与平台探测告警或同一实例地址存在冲突，请核对规则 ID 与监控任务。',
  HERTZBEAT_ALERT_RULE_BINDINGS_MONITOR_UNKNOWN: '指定的监控任务 ID 未找到或尚未纳管，请核对 monitorId 后重试。',
  HERTZBEAT_ALERT_RULE_BINDINGS_METRIC_UNKNOWN: '指定的指标 ID 未在指标目录中定义，请核对 metricId 后重试。',
  HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE: '无法访问告警规则绑定存储，请稍后重试。',
  FORBIDDEN: '当前账号无权执行此操作。',
  ACTOR_REQUIRED: '登录状态已失效，请重新登录。',
};

export function formatAlertRuleBindingsError(
  code: unknown,
  status: number,
  action: 'load' | 'save' | 'reset',
): string {
  if (code === 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' && status >= 500) {
    if (action === 'load') {
      return '数据库或环境变量中的告警规则绑定配置格式损坏，无法解析。';
    }
    if (action === 'reset') {
      return '环境变量 SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS 格式无效，已中止恢复操作并保留当前数据库覆盖。';
    }
    return '服务端平台告警配置（SLIDE_HERTZBEAT_PLATFORM_ALERTS）格式无效，暂时无法保存非空绑定；如需清空可保存空列表覆盖。';
  }
  if (typeof code === 'string' && Object.hasOwn(ALERT_BINDINGS_ERROR_MESSAGES, code)) {
    return ALERT_BINDINGS_ERROR_MESSAGES[code];
  }
  if (status === 401) return '登录状态已失效，请重新登录。';
  if (status === 403) return '当前账号无权执行此操作。';
  if (status === 429) return '操作过于频繁，请稍后再试。';
  if (status >= 500) return '无法访问告警规则绑定存储，请稍后重试。';
  if (action === 'load') return '加载告警规则绑定失败。';
  if (action === 'reset') return '恢复环境变量回退失败。';
  return '保存告警规则绑定失败。';
}

interface RawResourceWithHertzBeat {
  id?: unknown;
  name?: unknown;
  label?: unknown;
  host?: unknown;
  port?: unknown;
  snmp_port?: unknown;
  hertzbeat?: {
    monitorId?: unknown;
    app?: unknown;
    syncStatus?: unknown;
    monitorHost?: unknown;
    monitorPort?: unknown;
  } | null;
}

export function extractMonitorHints(
  rows: unknown,
  resourceKind: ManagedResourceKind,
): MonitorHintOption[] {
  if (!Array.isArray(rows)) return [];
  const results: MonitorHintOption[] = [];
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as RawResourceWithHertzBeat;
    const hb = row.hertzbeat;
    if (!hb || typeof hb !== 'object') continue;
    const monitorId = typeof hb.monitorId === 'number' && Number.isSafeInteger(hb.monitorId) && hb.monitorId > 0
      ? hb.monitorId
      : null;
    const syncStatus = typeof hb.syncStatus === 'string' ? hb.syncStatus : 'none';
    if (monitorId === null || syncStatus === 'none') continue;
    const app = typeof hb.app === 'string' && hb.app.trim() ? hb.app.trim() : null;
    const labelText = typeof row.label === 'string' && row.label.trim() ? row.label.trim() : '';
    const nameText = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : '';
    const hostText = typeof hb.monitorHost === 'string' && hb.monitorHost.trim()
      ? hb.monitorHost.trim()
      : typeof row.host === 'string' && row.host.trim()
        ? row.host.trim()
        : '';
    const rawPort = hb.monitorPort ?? (resourceKind === 'network-device' ? row.snmp_port : row.port);
    const portNum = typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0 ? rawPort : null;
    const endpoint = hostText ? (portNum ? `${hostText}:${portNum}` : hostText) : '';
    const displayName = nameText || labelText || hostText || `#${String(row.id ?? monitorId)}`;
    results.push({
      monitorId,
      app,
      resourceKind,
      name: displayName,
      endpoint,
      syncStatus,
    });
  }
  return results;
}

export function mergeMonitorHints(groups: readonly (readonly MonitorHintOption[])[]): MonitorHintOption[] {
  const byId = new Map<number, MonitorHintOption>();
  for (const group of groups) {
    for (const option of group) {
      if (!byId.has(option.monitorId)) {
        byId.set(option.monitorId, option);
      }
    }
  }
  const kindOrder: Record<ManagedResourceKind, number> = {
    instance: 0,
    server: 1,
    'network-device': 2,
  };
  return [...byId.values()].sort(
    (a, b) => kindOrder[a.resourceKind] - kindOrder[b.resourceKind]
      || a.name.localeCompare(b.name, 'zh-CN')
      || a.monitorId - b.monitorId,
  );
}
