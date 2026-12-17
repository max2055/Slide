import type { HertzBeatMetricApp } from './bindings.js';
import { catalogApp, isServerApp, type CatalogMetricApp } from './app-profiles.js';
import type { HertzBeatMetricDescription } from './contract.js';

export interface MetricDefinition extends HertzBeatMetricDescription {
  group: string;
  field: string;
  nativeType?: 0 | 1;
  numericType?: 'count' | 'percent' | 'duration';
  maximum?: number;
  stateValues?: Readonly<Record<string, string>>;
  readDimension?: (value: string) => boolean;
}

const databaseName = (value: string) => value.length <= 128;
const postgresStates = new Set([
  'active', 'idle', 'idle in transaction', 'idle in transaction (aborted)', 'fastpath function call', 'disabled', 'other',
]);
const dmStates: Readonly<Record<string, string>> = {
  STARTUP: 'STARTUP', MOUNT: 'MOUNT', OPEN: 'OPEN', SUSPEND: 'SUSPEND', SHUTDOWN: 'SHUTDOWN',
};
const interfaceStates: Readonly<Record<string, string>> = {
  '1': 'up', '2': 'down', '3': 'testing', '4': 'unknown', '5': 'dormant', '6': 'notPresent', '7': 'lowerLayerDown',
  UP: 'up', DOWN: 'down', TESTING: 'testing', UNKNOWN: 'unknown', DORMANT: 'dormant',
  NOTPRESENT: 'notPresent', LOWERLAYERDOWN: 'lowerLayerDown',
};

function count(id: string, label: string, group: string, field: string, unit: string): MetricDefinition {
  return { id, label, group, field, unit, valueType: 'number', history: true, dimension: null, numericType: 'count' };
}

const catalog: Readonly<Record<CatalogMetricApp, readonly MetricDefinition[]>> = {
  postgresql: [
    {
      ...count('postgresql.connections.by-database', '按库连接数', 'connection_db', 'active', '个'),
      dimension: { id: 'db_name', label: '数据库' }, readDimension: databaseName,
    },
    count('postgresql.connections.total', '实例连接总数', 'connection', 'active', '个'),
    {
      ...count('postgresql.connections.by-state', '按状态连接数', 'connection_state', 'num', '个'),
      dimension: { id: 'state', label: '状态' }, readDimension: value => postgresStates.has(value),
    },
  ],
  mysql: [
    count('mysql.threads.connected', '当前连接线程数', 'status', 'threads_connected', '个'),
    count('mysql.threads.running', '当前运行线程数', 'status', 'threads_running', '个'),
  ],
  linux: [
    {
      id: 'linux.disk.usage-by-mount', label: '按挂载点使用率', group: 'disk_free', field: 'usage',
      unit: '%', valueType: 'number', numericType: 'percent', history: true,
      dimension: { id: 'mounted', label: '挂载点' }, readDimension: value => value.startsWith('/') && value.length <= 1024,
    },
    {
      id: 'linux.cpu.usage', label: 'CPU 使用率（100% − idle）', group: 'cpu', field: 'usage',
      unit: '%', valueType: 'number', numericType: 'percent', maximum: 100, history: true, dimension: null,
    },
    {
      id: 'linux.memory.usage', label: '内存使用率', group: 'memory', field: 'usage',
      unit: '%', valueType: 'number', numericType: 'percent', maximum: 100, history: true, dimension: null,
    },
  ],
  huawei_switch: [
    {
      id: 'snmp.huawei.response-time', label: 'SNMP 响应时长', group: 'system', field: 'responseTime',
      unit: 'ms', valueType: 'number', numericType: 'duration', history: true, dimension: null,
    },
    {
      id: 'snmp.huawei.interface-oper-state', label: '接口当前状态', group: 'interfaces', field: 'oper_status',
      unit: null, valueType: 'state', history: false, dimension: { id: 'descr', label: '接口' },
      stateValues: interfaceStates, readDimension: value => value.length <= 256,
    },
  ],
  snmp_if_mib: [
    {
      id: 'snmp.if-mib.interface-oper-state', label: '接口当前状态', group: 'interfaces', field: 'ifOperStatus',
      unit: null, valueType: 'state', nativeType: 0, history: false,
      dimension: { id: 'ifIndex', label: '接口索引' }, stateValues: interfaceStates,
      readDimension: value => /^[1-9]\d{0,9}$/u.test(value) && Number(value) <= 2147483647,
    },
  ],
  oracle: [
    count('oracle.sessions.total', '当前会话总数', 'total_sessions', 'count', '个'),
    count('oracle.processes.total', '当前进程总数', 'process', 'process_count', '个'),
  ],
  dm: [
    {
      id: 'dm.instance.state', label: '实例状态', group: 'status', field: 'status',
      unit: null, valueType: 'state', history: false, dimension: null, stateValues: dmStates,
    },
    count('dm.threads.sql', 'SQL 线程数', 'thread', 'dm_sql_thd', '个'),
    count('dm.threads.io', 'I/O 线程数', 'thread', 'dm_io_thd', '个'),
  ],
};

export function findHertzBeatMetric(app: HertzBeatMetricApp, metricId: string): MetricDefinition | undefined {
  return catalog[catalogApp(app)].find(metric => metric.id === metricId);
}

export function findHertzBeatAlertMetric(app: HertzBeatMetricApp, metricId: string): MetricDefinition | undefined {
  if (metricId !== `${app}.availability`) return findHertzBeatMetric(app, metricId);
  const group = app === 'snmp_if_mib' || app === 'huawei_switch' ? 'system' : 'basic';
  const label = group === 'system' ? 'SNMP 采集可用性' : isServerApp(app) ? 'SSH 采集可用性' : '数据库连接可用性';
  return { id: metricId, label, group, field: '__available__', unit: null, valueType: 'state', history: false, dimension: null };
}

export function describeHertzBeatMetrics(app: HertzBeatMetricApp, historyEnabled: boolean): HertzBeatMetricDescription[] {
  return catalog[catalogApp(app)].map(({ id, label, unit, valueType, dimension, history }) => ({
    id, label, unit, valueType, dimension, history: history && historyEnabled,
  }));
}
