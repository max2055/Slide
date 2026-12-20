import { ActorAuthenticationError, type ActorContext } from '../../auth/actor-context.js';
import { PolicyError } from '../../resources/policy-primitives.js';
import type { ResourceRef } from '../../resources/types.js';
import { workflowExecution } from '../../workflows/execution-context.js';
import { openBoundMetrics } from './bound-metrics.js';
import type { HertzBeatMetricApp } from './bindings.js';
import { HertzBeatAccessChanged } from './metrics.js';

type SnapshotType = 'health' | 'performance' | 'capacity' | 'server_health';
type SampleStatus = 'available' | 'empty' | 'stale' | 'unknown' | 'unsupported';
type Column = { id: string; type: 'number' | 'text'; unit?: string | null; label?: string };
type Groups = Record<string, readonly Column[]>;

const numeric = (id: string, unit?: string | null, label?: string): Column => ({ id, type: 'number', unit, label });
const databaseFields: Partial<Record<HertzBeatMetricApp, Partial<Record<'health' | 'performance' | 'capacity', Groups>>>> = {
  postgresql: {
    health: { connection: [numeric('active')], 'connection-state': [numeric('num')] },
    performance: { connection: [numeric('active')], 'connection-db': [numeric('active')], transaction: [numeric('commits'), numeric('rollbacks')] },
    capacity: { 'database-size': [numeric('size-bytes', 'B', '当前数据库大小')] },
  },
  mysql: {
    health: { status: [numeric('uptime', 's'), numeric('threads-connected'), numeric('threads-running')] },
    performance: { status: [numeric('threads-connected'), numeric('threads-running'), numeric('qps')], performance: [numeric('questions')] },
    capacity: { 'database-size': [numeric('size-bytes', 'B', '可见业务库表及索引大小')] },
  },
  oracle: {
    health: { 'total-sessions': [numeric('count')], process: [numeric('process-count')] },
    performance: { 'active-sessions': [numeric('count')], performance: [numeric('qps', 'iops')] },
    capacity: { tablespace: [numeric('bytes', 'MB', '永久数据文件分配容量')] },
  },
  dm: {
    health: { status: [{ id: 'status', type: 'text' }] },
    performance: { thread: [numeric('dm-sql-thd'), numeric('dm-io-thd')] },
    capacity: { 'database-size': [numeric('size-bytes', 'B', '永久数据文件已分配容量')] },
  },
};
const serverFields: Groups = {
  cpu: [numeric('usage', '%'), { id: 'cores', type: 'text' }, { id: 'load', type: 'text' }],
  memory: [numeric('usage', '%')],
  'disk-free': [numeric('usage', '%')],
};

export const reportMonitoringFieldCatalog = {
  database: databaseFields,
  server: serverFields,
} as const;

export interface ReportMonitorSample {
  group: string;
  field: string;
  label: string;
  unit: string | null;
  dimension: string | null;
  value: number | string | null;
  observedAt: string | null;
  status: SampleStatus;
}

export interface ReportMonitoring {
  source: 'hertzbeat';
  status: 'available' | 'partial' | 'empty' | 'stale' | 'unbound' | 'unavailable' | 'unsupported';
  task: 'up' | 'down' | 'paused' | 'unknown' | null;
  samples: ReportMonitorSample[];
  truncated: boolean;
}

export const reportMonitoringLabels: Record<ReportMonitoring['status'] | SampleStatus, string> = {
  available: '已有监控样本', partial: '监控覆盖不完整', empty: '暂无样本', stale: '样本已过期',
  unbound: '未关联监控', unavailable: '监控读取失败', unknown: '待确认',
  unsupported: '当前模板未采集该项',
};

export const reportTaskLabels = {
  up: '监控任务正常', down: '监控任务异常', paused: '监控任务已暂停', unknown: '监控任务状态未知',
} as const;

const emptyResult = (status: ReportMonitoring['status'], task: ReportMonitoring['task'] = null): ReportMonitoring => ({
  source: 'hertzbeat', status, task, samples: [], truncated: false,
});

function observedAt(time: number | null): string | null {
  const date = time === null ? null : new Date(time);
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function projectValue(value: number | string | null | undefined, column: Column) {
  if (column.id === 'cores' && typeof value === 'string' && /^\d{1,6}$/.test(value)) {
    return Number(value) || null;
  }
  if (column.type === 'text') {
    if (column.id === 'load' && typeof value === 'string' && /^\d+(?:\.\d+)? +\d+(?:\.\d+)? +\d+(?:\.\d+)?$/.test(value)) {
      const load = Number(value.split(/ +/)[0]);
      return Number.isFinite(load) ? load : null;
    }
    return column.id === 'status' && typeof value === 'string' && /^(?:STARTUP|MOUNT|OPEN|SUSPEND|SHUTDOWN)$/i.test(value) ? value : null;
  }
  const number = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && (column.unit !== '%' || number <= 100) ? number : null;
}

export async function readReportMonitoring(ref: ResourceRef, type: SnapshotType, actor?: ActorContext): Promise<ReportMonitoring> {
  const job = workflowExecution.getStore()?.signal;
  const timeout = AbortSignal.timeout(15_000);
  const signal = job ? AbortSignal.any([job, timeout]) : timeout;
  try {
    const { binding, reauthorize, reader } = await openBoundMetrics(ref, actor, signal);
    const profile = await reader.catalog(binding, reauthorize, { approvedOnly: true });
    const fields = type === 'server_health' ? serverFields : databaseFields[binding.app]?.[type];
    if (!fields) return emptyResult('unsupported', profile.monitor.status);
    const results = await Promise.all(Object.entries(fields).map(async ([groupId, columns]) => {
      const group = profile.groups.find(group => group.id === groupId);
      let sample;
      if (group) {
        try {
          const result = await reader.query(binding, {
            operation: 'latest-group', metricId: groupId, catalogRevision: profile.catalogRevision,
          }, reauthorize, { approvedOnly: true });
          if (result?.operation === 'latest-group') sample = result;
        } catch (error) {
          if (error instanceof HertzBeatAccessChanged || error instanceof ActorAuthenticationError) throw error;
        }
      }
      const rows = sample?.rows.slice(0, 50) ?? [];
      const samples = columns.flatMap(column => {
        const index = group?.columns.findIndex(field => field.id === column.id && field.type === column.type
          && (column.unit === undefined || column.unit === field.unit)) ?? -1;
        const found = index < 0 ? undefined : group?.columns[index];
        const label = column.label ?? (group && found ? `${group.label} · ${found.label}` : column.id);
        const unit = groupId === 'tablespace' && column.id === 'bytes' ? 'MiB' : found?.unit ?? column.unit ?? null;
        const common = { group: groupId, field: column.id, label, unit, observedAt: observedAt(sample?.time ?? null) };
        if (!found || !rows.length) return [{ ...common, dimension: null, value: null,
          status: !found ? 'unsupported' as const : sample?.status ?? 'unknown' as const }];
        return rows.map(row => {
          const value = projectValue(row.values[index], column);
          return { ...common, dimension: row.dimension, value,
            status: value === null && sample?.status === 'available' ? 'empty' as const : sample?.status ?? 'unknown' as const };
        });
      });
      return { samples, truncated: (sample?.rows.length ?? 0) > rows.length };
    }));
    if (!await reauthorize()) throw new HertzBeatAccessChanged();
    const samples = results.flatMap(result => result.samples);
    const truncated = results.some(result => result.truncated);
    const status = samples.every(sample => sample.status === 'unsupported') ? 'unsupported'
      : !truncated && samples.every(sample => sample.status === 'available') ? 'available'
        : samples.some(sample => sample.status === 'stale') && samples.every(sample => sample.status !== 'available') ? 'stale'
        : samples.every(sample => sample.status === 'empty') ? 'empty' : 'partial';
    return { source: 'hertzbeat', status, task: profile.monitor.status, samples, truncated };
  } catch (error) {
    job?.throwIfAborted();
    if (error instanceof ActorAuthenticationError) throw error;
    if (error instanceof HertzBeatAccessChanged || error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') {
      throw new PolicyError('POLICY_FORBIDDEN', 403);
    }
    return emptyResult(error instanceof Error && error.message === 'HERTZBEAT_NOT_BOUND' ? 'unbound' : 'unavailable');
  }
}
