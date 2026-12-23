import { authFetch } from '../../../api/index.js';
import type { ResourceType } from '../views/dashboard-model.js';

interface ViewerColumn {
  id: string;
  label: string;
  unit: string | null;
  type: 'number' | 'text';
  historyMetricId?: string;
}

interface ViewerGroup {
  id: string;
  label: string;
  columns: ViewerColumn[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function parseGroups(input: unknown): ViewerGroup[] | undefined {
  if (!Array.isArray(input) || input.length > 96) return;
  const groups: ViewerGroup[] = [];
  const groupIds = new Set<string>();
  for (const entry of input as unknown[]) {
    if (!isRecord(entry)) return;
    const { id, label, columns } = entry;
    if (!isText(id) || !/^[a-z0-9][a-z0-9._-]*$/.test(id) || groupIds.has(id) || !isText(label)
      || !Array.isArray(columns) || !columns.length || columns.length > 96) return;
    const columnIds = new Set<string>();
    const parsed: ViewerColumn[] = [];
    for (const column of columns as unknown[]) {
      if (!isRecord(column) || !isText(column.id) || columnIds.has(column.id) || !isText(column.label)
        || (column.unit !== null && !isText(column.unit)) || (column.type !== 'number' && column.type !== 'text')
        || (column.historyMetricId !== undefined && (column.type !== 'number' || !isText(column.historyMetricId)))) return;
      columnIds.add(column.id);
      parsed.push({
        id: column.id, label: column.label, unit: typeof column.unit === 'string' ? column.unit : null, type: column.type,
        ...(typeof column.historyMetricId === 'string' ? { historyMetricId: column.historyMetricId } : {}),
      });
    }
    groupIds.add(id);
    groups.push({ id, label, columns: parsed });
  }
  return groups;
}

export type ListMetricKey = 'version' | 'database_size' | 'uptime' | 'disk' | 'network' | 'interfaces';
export type ListMetricCell = { text: string; title?: string; sample?: true };
export type ListMetricCells = Partial<Record<ListMetricKey, ListMetricCell>>;

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

function formatBasicVersion(raw: string): { text: string; title?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '&nbsp;' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'unavailable') {
    return null;
  }
  const mysqlStripped = trimmed.replace(
    /_(?:Linux|Win\d+|Windows|FreeBSD|macOS|Darwin|Solaris|SunOS|AIX)_[A-Za-z0-9._-]+$/iu,
    '',
  );
  if (mysqlStripped && mysqlStripped !== trimmed) {
    return { text: mysqlStripped, title: trimmed };
  }
  return { text: trimmed };
}

function field(group: ViewerGroup, id: string, type: 'number' | 'text', unit: string | null | readonly (string | null)[]) {
  return group.columns.findIndex(column => column.id === id && column.type === type
    && (Array.isArray(unit) ? unit.includes(column.unit) : column.unit === unit));
}
function nonnegative(raw: unknown): number | null {
  const value = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

type Row = { dimension: string | null; values: unknown[] };
type Projection = { group: ViewerGroup; summarize(rows: Row[]): ListMetricCell | undefined };

function formatSize(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${number.format(bytes)} ${units[index]}`;
}

function projection(key: ListMetricKey, groups: ViewerGroup[]): Projection | undefined {
  if (key === 'version') {
    const basic = groups.find(candidate => candidate.id === 'basic');
    if (!basic) return;
    let index = -1;
    for (const colId of ['version', 'server-version', 'database-version'] as const) {
      const candidate = field(basic, colId, 'text', null);
      if (candidate >= 0) { index = candidate; break; }
    }
    if (index < 0) return;
    return {
      group: basic,
      summarize(rows) {
        const raw = rows[0]?.values[index];
        if (typeof raw !== 'string') return;
        return formatBasicVersion(raw) ?? undefined;
      },
    };
  }
  if (key === 'database_size') {
    const summary = groups.find(group => group.id === 'database-size');
    const bytes = summary ? field(summary, 'size-bytes', 'number', 'B') : -1;
    if (summary && bytes >= 0) return { group: summary, summarize(rows) {
      const value = rows.length === 1 && rows[0].dimension === null ? nonnegative(rows[0].values[bytes]) : null;
      if (value !== null) return { text: formatSize(value), title: summary.label };
    } };

    const group = groups.find(candidate => candidate.id === 'tablespace');
    if (!group) return;
    const size = field(group, 'bytes', 'number', 'MB');
    if (size < 0 || field(group, 'file-id', 'text', null) < 0 || field(group, 'tablespace-name', 'text', null) < 0) return;
    return { group, summarize(rows) {
      const dimensions = new Set(rows.map(row => row.dimension));
      if (dimensions.has(null) || dimensions.size !== rows.length) return;
      let mib = 0;
      for (const row of rows) {
        const value = nonnegative(row.values[size]);
        if (value === null) return;
        mib += value;
      }
      const bytes = mib * 1024 ** 2;
      if (Number.isFinite(bytes)) return {
        text: formatSize(bytes),
        title: `已采集的 ${rows.length} 个永久数据文件分配量合计`,
      };
    } };
  }
  if (key === 'uptime') {
    const group = groups.find(candidate => candidate.id === 'instance-uptime' && field(candidate, 'uptime-seconds', 'number', 's') >= 0)
      ?? groups.find(candidate => candidate.id === 'status' && field(candidate, 'uptime', 'number', 's') >= 0);
    if (!group) return;
    const uptime = field(group, group.id === 'status' ? 'uptime' : 'uptime-seconds', 'number', 's');
    return { group, summarize(rows) {
      const value = rows.length === 1 && rows[0].dimension === null ? nonnegative(rows[0].values[uptime]) : null;
      if (value === null) return;
      const days = Math.floor(value / 86400), hours = Math.floor(value / 3600) % 24, minutes = Math.floor(value / 60) % 60;
      return { text: [days && `${days} 天`, hours && `${hours} 小时`, minutes && `${minutes} 分钟`].filter(Boolean).join(' ') || `${value} 秒`,
        title: `数据库实例运行 ${number.format(value)} 秒` };
    } };
  }
  const ids = { disk: 'disk-free', network: 'interface', interfaces: 'interfaces' };
  const group = groups.find(candidate => candidate.id === ids[key]);
  if (!group) return;
  if (key === 'disk') {
    const usage = field(group, 'usage', 'number', '%');
    if (usage < 0 || field(group, 'mounted', 'text', null) < 0) return;
    return { group, summarize(rows) {
      const mounts = rows.flatMap(row => {
        const percent = nonnegative(row.values[usage]);
        return row.dimension && percent !== null && percent <= 100 ? [{ mount: row.dimension, percent }] : [];
      }).sort((a, b) => b.percent - a.percent);
      if (mounts.length) return {
        text: `${mounts[0].mount} ${number.format(mounts[0].percent)}%`,
        title: mounts.map(({ mount, percent }) => `${mount} ${number.format(percent)}%`).join('；'),
      };
    } };
  }
  if (key === 'network') {
    // HertzBeat DataSizeConvert converts B->MB using binary 1024^2 (matching hertzbeat-metric-groups.ts);
    // accept both versioned "MB" templates and upstream "Mb" templates / static fallback.
    const received = field(group, 'receive-bytes', 'number', ['MB', 'Mb']);
    const sent = field(group, 'transmit-bytes', 'number', ['MB', 'Mb']);
    if (received < 0 || sent < 0 || field(group, 'interface-name', 'text', null) < 0) return;
    return { group, summarize(rows) {
      const interfaces = rows.flatMap(row => {
        const rx = nonnegative(row.values[received]), tx = nonnegative(row.values[sent]);
        if (!row.dimension || rx === null || tx === null) return [];
        return [`${row.dimension.replace(/:$/, '')} 收 ${number.format(rx)} MiB / 发 ${number.format(tx)} MiB`];
      });
      if (interfaces.length) return { text: `${interfaces.length} 个接口`, title: interfaces.join('；') };
    } };
  }
  const numericStatus = field(group, 'ifoperstatus', 'number', null);
  const textStatus = field(group, 'oper-status', 'text', null);
  if (numericStatus < 0 && textStatus < 0) return;
  return { group, summarize(rows) {
    const labels: Readonly<Record<string, string>> = {
      '1': '链路正常', up: '链路正常', '2': '链路断开', down: '链路断开',
      '3': '测试中', testing: '测试中', '4': '状态未知', unknown: '状态未知',
      '5': '休眠', dormant: '休眠', '6': '不存在', notpresent: '不存在',
      '7': '下层链路中断', lowerlayerdown: '下层链路中断',
    };
    const states = rows.flatMap(row => {
      if (!row.dimension) return [];
      const raw = String(row.values[numericStatus >= 0 ? numericStatus : textStatus]).toLowerCase();
      return [{ name: row.dimension, state: Object.hasOwn(labels, raw) ? labels[raw] : '状态未知' }];
    });
    if (states.length) {
      const up = states.filter(row => row.state === '链路正常').length;
      const unknown = states.filter(row => row.state === '状态未知').length;
      return {
        text: unknown === states.length ? `${states.length} 个接口 · 状态未知`
          : `${states.length} 个接口 · ${up} 正常${unknown > 0 ? ` · ${unknown} 未知` : ''}`,
        title: states.map(({ name, state }) => `${name} ${state}`).join('；'),
      };
    }
  } };
}

export async function readHertzBeatListMetrics(type: ResourceType, id: number, keys: readonly ListMetricKey[], signal: AbortSignal): Promise<ListMetricCells> {
  const kind = type === 'network_device' ? 'network-device' : type;
  const url = `/api/resources/${kind}/${id}/hertzbeat/metrics`;
  const options = { signal, cache: 'no-store', redirect: 'error' } as const;
  const result: ListMetricCells = {};
  const response = await authFetch(url, options);
  if (!response.ok) throw new Error('监控指标读取失败');
  const profile: unknown = await response.json();
  const groups = isRecord(profile) && profile.source === 'hertzbeat' ? parseGroups(profile.groups) : undefined;
  if (!isRecord(profile) || !groups || typeof profile.catalogRevision !== 'string') throw new Error('监控指标配置无效');
  const revision = profile.catalogRevision;
  const specs = new Map<ListMetricKey, Projection>();
  const groupKeys = new Map<string, ListMetricKey[]>();
  for (const key of keys) {
    const spec = projection(key, groups);
    if (!spec) {
      result[key] = key === 'version' ? { text: '' } : { text: '未采集此项' };
      continue;
    }
    specs.set(key, spec);
    const list = groupKeys.get(spec.group.id) ?? [];
    list.push(key);
    groupKeys.set(spec.group.id, list);
  }
  await Promise.all([...groupKeys.entries()].map(async ([groupId, targetKeys]) => {
    const group = specs.get(targetKeys[0])!.group;
    try {
      const response = await authFetch(`${url}/query`, {
        ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'latest-group', metricId: groupId, catalogRevision: revision }),
      });
      if (!response.ok) throw new Error('监控样本读取失败');
      const body: unknown = await response.json();
      const data = isRecord(body) && body.code === 0 ? body.data : undefined;
      if (!isRecord(data) || data.operation !== 'latest-group' || data.metricId !== groupId || !Array.isArray(data.rows)) {
        throw new Error('监控样本无效');
      }
      if (data.status !== 'available' && data.status !== 'stale') {
        for (const key of targetKeys) {
          result[key] = key === 'version'
            ? { text: '' }
            : { text: data.status === 'empty' ? '暂无样本' : '样本状态待确认' };
        }
        return;
      }
      const time = typeof data.time === 'number' ? new Date(data.time) : null;
      if (!time || !Number.isFinite(time.getTime()) || time.getTime() > Date.now()) throw new Error('监控采样时间无效');
      const rows = data.rows.filter((row): row is Row => isRecord(row) && (row.dimension === null || typeof row.dimension === 'string')
        && Array.isArray(row.values) && row.values.length === group.columns.length);
      if (rows.length !== data.rows.length) throw new Error('监控样本记录无效');
      for (const key of targetKeys) {
        const value = rows.length ? specs.get(key)!.summarize(rows) : undefined;
        if (!value) {
          result[key] = key === 'version' ? { text: '' } : { text: '暂无有效值' };
          continue;
        }
        result[key] = {
          text: data.status === 'stale' ? `${value.text}（已过期）` : value.text,
          title: [value.title, `采集时间 ${time.toLocaleString('zh-CN')}`].filter(Boolean).join('；'),
          sample: true,
        };
      }
    } catch (error) {
      if (signal.aborted) throw error;
      for (const key of targetKeys) {
        result[key] = key === 'version' ? { text: '' } : { text: '读取失败' };
      }
    }
  }));
  return result;
}
