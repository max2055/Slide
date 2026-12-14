import type { CollectionStatus } from './metric-api.js';

export interface MetricValue {
  encoding: string;
  value?: number | string;
}

export interface MetricBucket {
  window: { from: string; to: string };
  value: MetricValue | null;
  unit: string;
  freshness: 'fresh' | 'stale' | string;
  accuracy?: string;
  coverage: number;
  quality: { status: string; reason?: string };
  observed_at?: string | null;
  sources?: unknown[];
}

export interface MetricResult {
  definition: { id: string; semantic_version?: string; unit: string; meaning?: string; category?: string };
  state: string;
  capability?: unknown;
  observed_at?: string | null;
  series: Array<{ dimensions: Record<string, string>; buckets: MetricBucket[] }>;
}

export interface SemanticResult {
  profile: { columns: Array<{ key: string; label?: string; metric: { id: string } }> };
  window?: { from: string; to: string };
  metrics: MetricResult[];
}
export const collectionLabels: Record<string, string> = {
  query_operation_unavailable: '不支持速率查询', loading: '正在读取', available: '采集正常', not_configured: '当前模板未覆盖', disabled: '已停用', unsupported: '不支持',
  permission_denied: '采集权限不足', temporary_failure: '采集失败', capability_unknown: '待验证',
  stale: '已过期', partial: '部分缺失', query_failed: '指标加载失败', forbidden: '无查看权限', unavailable: '资源不可用', unknown: '采集状态未知', bound: '已绑定', unbound: '未绑定', waiting_sample: '待样本', global_disabled: '全局采集已关闭',
};
export const metricNames: Record<string, string> = {
  'mysql.processlist.count': '当前会话数', 'mysql.connections.limit': '最大连接数', 'mysql.transaction_commands.commit_total': '提交命令累计数',
  'mysql.tables.estimated_allocated_bytes': 'MySQL 非系统库表与索引估算分配空间',
  'postgresql.database.disk_bytes': 'PostgreSQL 当前数据库物理文件大小',
  'oracle.datafiles.allocated_bytes': 'Oracle 永久数据文件已分配空间',
  'dameng.datafiles.allocated_bytes': '达梦永久数据文件已分配空间',
  'db.uptime_seconds': '数据库运行时长', 'host.filesystem.used_bytes': '文件系统已用空间',
  'host.filesystem.size_bytes': '文件系统容量', 'host.network.bytes_total': '接口字节数',
  'network.interface.oper_up': '接口运行状态',
  'linux.cpu.user_system_percent': 'CPU 用户与系统使用率', 'linux.memory.used_percent': '内存使用率',
  'linux.filesystem.used_ratio': '文件系统使用比例', 'mysql.queries.total': 'MySQL 累计语句数',
  'mysql.queries.per_second': 'MySQL 每秒语句数', 'snmp.agent.uptime_seconds': '管理子系统运行时长',
  'snmp.interface.admin_up': '接口管理状态', 'snmp.interface.speed_bits_per_second': '接口标称带宽',
  'huawei.device.cpu_percent': '华为设备 CPU 使用率', 'huawei.device.memory_percent': '华为设备内存使用率',
};
export const resourceLabels: Record<string, string> = { instance: '数据库实例', server: '服务器', network_device: '网络设备' };
export const packageName = (id: string) => ({ 'mysql-basic': 'MySQL 基础采集', 'linux-basic': 'Linux 基础采集', 'linux-host': 'Linux 主机采集', 'if-mib-basic': '标准接口采集', 'snmp-standard': 'SNMP 标准采集',
  'mysql-custom-existing-scalars': 'MySQL 现有自定义指标', 'mysql-representative': 'MySQL 数据库采集', 'postgresql-representative': 'PostgreSQL 数据库采集', 'oracle-representative': 'Oracle 数据库采集', 'dameng-representative': '达梦数据库采集',
}[id] ?? id);
export const metricName = (id: string) => metricNames[id] ?? id;
export type MetricRow = { result?: SemanticResult; state: string; collection?: CollectionStatus; timeUnavailable?: boolean };
export function collectionState(result: SemanticResult): string {
  const metrics = result.metrics;
  if (!metrics.length) return 'unknown';
  for (const state of ['permission_denied', 'temporary_failure', 'capability_unknown']) if (metrics.some(m => m.state === state)) return state;
  if (metrics.every(m => m.state === metrics[0].state) && metrics[0].state !== 'available') return metrics[0].state;
  const buckets = metrics.flatMap(m => m.series.flatMap(s => s.buckets));
  if (buckets.some(b => b.freshness === 'stale')) return 'stale';
  if (metrics.some(m => m.state !== 'available' || !m.series.length) || !buckets.length || buckets.some(b => !b.value || b.quality.status !== 'good' || b.coverage < 1)) return 'partial';
  return 'available';
}
const latest = (m: MetricResult) => m.series.map(s => ({ dimensions: s.dimensions, bucket: s.buckets.at(-1) }));
export function formatDatabaseBytes(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  if (typeof text !== 'string' || !/^(0|[1-9]\d*)$/.test(text) || text.length > 20) return null;
  const bytes = BigInt(text);
  if (bytes >= 1n << 64n) return null;
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let unit = 0, divisor = 1n;
  while (unit < units.length - 1 && bytes >= divisor * 1024n) { divisor *= 1024n; unit++; }
  if (!unit) return `${bytes.toLocaleString('zh-CN')} B`;
  const rounded = (bytes * 100n + divisor / 2n) / divisor;
  return `${(rounded / 100n).toLocaleString('zh-CN')}.${String(rounded % 100n).padStart(2, '0')} ${units[unit]}`;
}
export function databaseSizeMetric(result: SemanticResult | undefined) {
  const id = result?.profile.columns.find(c => c.key === 'database_size')?.metric.id;
  return result?.metrics.find(m => m.definition.id === id);
}
export function databaseSizeSummary(result: SemanticResult | undefined, collection?: CollectionStatus): string {
  const metric = databaseSizeMetric(result);
  if (!metric) return '暂不支持';
  const coverage = collection?.coverage.find(c => c.metric.id === metric.definition.id);
  if (coverage?.state === 'unsupported' || metric.state === 'unsupported') return '该版本不支持';
  if (collection?.binding.state === 'bound' && metric.state === 'not_configured') return coverage?.state === 'not_covered' ? '当前模板未覆盖' : '待样本';
  if (['not_configured', 'disabled', 'unsupported', 'permission_denied'].includes(metric.state)) return collectionLabels[metric.state];
  const points = latest(metric);
  const bucket = points.length === 1 ? points[0].bucket : undefined;
  const value = bucket?.unit === 'By' && ['good', 'partial'].includes(bucket.quality.status) && bucket.value
    ? formatDatabaseBytes(bucket.value.value) : null;
  if (value == null) return metric.state === 'available' ? '暂无有效值' : collectionLabels[metric.state] ?? '待验证';
  return `${metric.state !== 'available' ? `${collectionLabels[metric.state] ?? '待验证'} · 上次 ` : ''}${value}${bucket!.accuracy === 'estimated' ? ' · 估算' : ''}${bucket!.freshness === 'stale' ? ' · 已过期' : ''}`;
}
export function metricSummary(result: SemanticResult | undefined, id: string, collection?: CollectionStatus): string {
  const m = result?.metrics.find(m => m.definition.id === id);
  const coverage = collection?.coverage.find(c => c.metric.id === id);
  if (coverage?.state === 'unsupported') return '该版本不支持';
  if (coverage?.state === 'not_covered') return '当前模板未覆盖';
  if (collection?.binding.state === 'bound' && m?.state === 'not_configured') return '待样本';
  if (!m) return '暂无观测';
  if (m.state !== 'available') return collectionLabels[m.state] ?? '待验证';
  const series = latest(m);
  const valid = series.filter(s => s.bucket?.value && ['good', 'partial'].includes(s.bucket.quality.status));
  if (id === 'network.interface.oper_up') {
    const online = valid.filter(s => String(s.bucket!.value!.value) === '1').length;
    const offline = valid.filter(s => String(s.bucket!.value!.value) === '0').length;
    return `已观测接口：在线 ${online} / ${series.length}，离线 ${offline}，未知 ${series.length - online - offline}（运行状态）`;
  }
  if (id === 'host.network.bytes_total') {
    const rates = valid.filter(s => ['By/s', 'bytes/s', 'B/s'].includes(s.bucket!.unit));
    return rates.length ? `查看 ${rates.length} 条接口方向速率` : '等待速率计算';
  }
  if (series.length > 1) return `查看 ${series.length} 个挂载点`;
  const b = valid[0]?.bucket;
  if (!b?.value || b.value.value === undefined) return '暂无有效值';
  let value = `${b.value.value} ${b.unit}`;
  if (id === 'db.uptime_seconds' && Number.isSafeInteger(Number(b.value.value))) {
    const seconds = Number(b.value.value);
    value = `${Math.floor(seconds / 86400)} 天 ${Math.floor(seconds % 86400 / 3600)} 小时`;
  }
  return `${value}${b.freshness === 'stale' ? ' · 已过期' : ''}${b.quality.status === 'partial' ? ' · 部分缺失' : ''}`;
}

export function diskSummary(result: SemanticResult | undefined): string {
  const used = result?.metrics.find(m => m.definition.id === 'host.filesystem.used_bytes');
  const size = result?.metrics.find(m => m.definition.id === 'host.filesystem.size_bytes');
  if (!used || used.state !== 'available' || !size || size.state !== 'available') return metricSummary(result, 'host.filesystem.used_bytes');
  const key = (dimensions: Record<string, string>) => JSON.stringify(Object.entries(dimensions).sort(([a], [b]) => a.localeCompare(b)));
  const ratios = latest(used).flatMap(u => {
    const s = latest(size).find(s => key(s.dimensions) === key(u.dimensions));
    const a = u.bucket, b = s?.bucket;
    if (!a?.value || !b?.value || a.quality.status !== 'good' || b.quality.status !== 'good'
      || a.freshness !== 'fresh' || b.freshness !== 'fresh' || a.unit !== 'By' || b.unit !== 'By'
      || a.window.from !== b.window.from || a.window.to !== b.window.to) return [];
    const occupied = Number(a.value.value), total = Number(b.value.value);
    if (!Number.isSafeInteger(occupied) || !Number.isSafeInteger(total) || occupied < 0 || total <= 0 || occupied > total) return [];
    return [{ ratio: occupied / total, mount: u.dimensions.mount ?? '未知挂载点' }];
  });
  // A partial set cannot establish the maximum for the observed filesystem scope.
  if (!ratios.length || ratios.length !== used.series.length || used.series.length !== size.series.length) return `查看 ${used.series.length} 个挂载点（缺少同窗口完整容量）`;
  const highest = ratios.sort((a, b) => b.ratio - a.ratio)[0];
  return `最高 ${(highest.ratio * 100).toFixed(1)}% · ${highest.mount}（已观测 ${ratios.length} 个挂载点）`;
}
