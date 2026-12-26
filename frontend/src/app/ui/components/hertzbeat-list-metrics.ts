import { authFetch } from '../../../api/index.js';
import type { ResourceType } from '../views/dashboard-model.js';

interface ViewerColumn { id: string; label: string; unit: string | null; type: 'number' | 'text'; historyMetricId?: string; }
interface ViewerGroup { id: string; label: string; columns: ViewerColumn[]; }

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;

function parseGroups(input: unknown): ViewerGroup[] | undefined {
  if (!Array.isArray(input) || input.length > 96) return;
  const groups: ViewerGroup[] = [], groupIds = new Set<string>();
  for (const entry of input as unknown[]) {
    if (!isRecord(entry)) return;
    const { id, label, columns } = entry;
    if (!isText(id) || !/^[a-z0-9][a-z0-9._-]*$/.test(id) || groupIds.has(id) || !isText(label) || !Array.isArray(columns) || !columns.length || columns.length > 96) return;
    const columnIds = new Set<string>(), parsed: ViewerColumn[] = [];
    for (const c of columns as unknown[]) {
      if (!isRecord(c) || !isText(c.id) || columnIds.has(c.id) || !isText(c.label) || (c.unit !== null && !isText(c.unit))
        || (c.type !== 'number' && c.type !== 'text') || (c.historyMetricId !== undefined && (c.type !== 'number' || !isText(c.historyMetricId)))) return;
      columnIds.add(c.id);
      parsed.push({ id: c.id, label: c.label, unit: typeof c.unit === 'string' ? c.unit : null, type: c.type, ...(typeof c.historyMetricId === 'string' ? { historyMetricId: c.historyMetricId } : {}) });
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
const field = (group: ViewerGroup, id: string, type: 'number' | 'text', unit: string | null | readonly (string | null)[]) =>
  group.columns.findIndex((c) => c.id === id && c.type === type && (Array.isArray(unit) ? unit.includes(c.unit) : c.unit === unit));
const nonnegative = (raw: unknown): number | null => {
  const v = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
};

type Row = { dimension: string | null; values: unknown[] };
type Projection = { group: ViewerGroup; summarize(rows: Row[]): ListMetricCell | undefined };

function formatSize(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let idx = 0;
  while (bytes >= 1024 && idx < units.length - 1) { bytes /= 1024; idx++; }
  return `${number.format(bytes)} ${units[idx]}`;
}

function formatBasicVersion(raw: string): { text: string; title?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '&nbsp;' || ['null', 'unavailable'].includes(trimmed.toLowerCase())) return null;
  const stripped = trimmed.replace(/_(?:Linux|Win\d+|Windows|FreeBSD|macOS|Darwin|Solaris|SunOS|AIX)_[A-Za-z0-9._-]+$/iu, '');
  return stripped && stripped !== trimmed ? { text: stripped, title: trimmed } : { text: trimmed };
}

const IF_STATUS_LABELS: Readonly<Record<string, string>> = {
  '1': '链路正常', up: '链路正常', '2': '链路断开', down: '链路断开', '3': '测试中', testing: '测试中',
  '4': '状态未知', unknown: '状态未知', '5': '休眠', dormant: '休眠', '6': '不存在', notpresent: '不存在',
  '7': '下层链路中断', lowerlayerdown: '下层链路中断',
};

function projection(key: ListMetricKey, groups: ViewerGroup[]): Projection | undefined {
  if (key === 'version') {
    const basic = groups.find((g) => g.id === 'basic');
    const idx = basic ? ['version', 'server-version', 'database-version'].map((c) => field(basic, c, 'text', null)).find((i) => i >= 0) ?? -1 : -1;
    if (!basic || idx < 0) return;
    return { group: basic, summarize: (rows) => (typeof rows[0]?.values[idx] === 'string' ? formatBasicVersion(rows[0].values[idx]) ?? undefined : undefined) };
  }
  if (key === 'database_size') {
    const summary = groups.find((g) => g.id === 'database-size');
    const bytesCol = summary ? field(summary, 'size-bytes', 'number', 'B') : -1;
    if (summary && bytesCol >= 0) {
      return { group: summary, summarize: (rows) => { const v = rows.length === 1 && rows[0].dimension === null ? nonnegative(rows[0].values[bytesCol]) : null; return v !== null ? { text: formatSize(v), title: summary.label } : undefined; } };
    }
    const group = groups.find((g) => g.id === 'tablespace');
    const size = group ? field(group, 'bytes', 'number', 'MB') : -1;
    if (!group || size < 0 || field(group, 'file-id', 'text', null) < 0 || field(group, 'tablespace-name', 'text', null) < 0) return;
    return { group, summarize(rows) {
      const dims = new Set(rows.map((r) => r.dimension));
      if (dims.has(null) || dims.size !== rows.length) return;
      let mib = 0;
      for (const row of rows) { const v = nonnegative(row.values[size]); if (v === null) return; mib += v; }
      const total = mib * 1024 ** 2;
      if (Number.isFinite(total)) return { text: formatSize(total), title: `已采集的 ${rows.length} 个永久数据文件分配量合计` };
    } };
  }
  if (key === 'uptime') {
    const group = groups.find((g) => g.id === 'instance-uptime' && field(g, 'uptime-seconds', 'number', 's') >= 0)
      ?? groups.find((g) => g.id === 'status' && field(g, 'uptime', 'number', 's') >= 0);
    if (!group) return;
    const col = field(group, group.id === 'status' ? 'uptime' : 'uptime-seconds', 'number', 's');
    return { group, summarize(rows) {
      const v = rows.length === 1 && rows[0].dimension === null ? nonnegative(rows[0].values[col]) : null;
      if (v === null) return;
      const d = Math.floor(v / 86400), h = Math.floor(v / 3600) % 24, m = Math.floor(v / 60) % 60;
      return { text: [d && `${d} 天`, h && `${h} 小时`, m && `${m} 分钟`].filter(Boolean).join(' ') || `${v} 秒`, title: `数据库实例运行 ${number.format(v)} 秒` };
    } };
  }
  const group = groups.find((g) => g.id === ({ disk: 'disk-free', network: 'interface', interfaces: 'interfaces' }[key]));
  if (!group) return;
  if (key === 'disk') {
    const usage = field(group, 'usage', 'number', '%');
    if (usage < 0 || field(group, 'mounted', 'text', null) < 0) return;
    return { group, summarize(rows) {
      const mounts = rows.flatMap((r) => { const p = nonnegative(r.values[usage]); return r.dimension && p !== null && p <= 100 ? [{ mount: r.dimension, percent: p }] : []; }).sort((a, b) => b.percent - a.percent);
      if (mounts.length) return { text: `${mounts[0].mount} ${number.format(mounts[0].percent)}%`, title: mounts.map(({ mount, percent }) => `${mount} ${number.format(percent)}%`).join('；') };
    } };
  }
  if (key === 'network') {
    const rxCol = field(group, 'receive-bytes', 'number', ['MB', 'Mb']), txCol = field(group, 'transmit-bytes', 'number', ['MB', 'Mb']);
    if (rxCol < 0 || txCol < 0 || field(group, 'interface-name', 'text', null) < 0) return;
    return { group, summarize(rows) {
      const ifaces = rows.flatMap((r) => {
        const rx = nonnegative(r.values[rxCol]), tx = nonnegative(r.values[txCol]);
        return r.dimension && rx !== null && tx !== null ? [`${r.dimension.replace(/:$/, '')} 收 ${number.format(rx)} MiB / 发 ${number.format(tx)} MiB`] : [];
      });
      if (ifaces.length) return { text: `${ifaces.length} 个接口`, title: ifaces.join('；') };
    } };
  }
  const numCol = field(group, 'ifoperstatus', 'number', null), txtCol = field(group, 'oper-status', 'text', null);
  if (numCol < 0 && txtCol < 0) return;
  return { group, summarize(rows) {
    const states = rows.flatMap((r) => {
      if (!r.dimension) return [];
      const raw = String(r.values[numCol >= 0 ? numCol : txtCol]).toLowerCase();
      return [{ name: r.dimension, state: Object.hasOwn(IF_STATUS_LABELS, raw) ? IF_STATUS_LABELS[raw] : '状态未知' }];
    });
    if (!states.length) return;
    const up = states.filter((r) => r.state === '链路正常').length, unknown = states.filter((r) => r.state === '状态未知').length;
    return {
      text: unknown === states.length ? `${states.length} 个接口 · 状态未知` : `${states.length} 个接口 · ${up} 正常${unknown > 0 ? ` · ${unknown} 未知` : ''}`,
      title: states.map(({ name, state }) => `${name} ${state}`).join('；'),
    };
  } };
}

export async function readHertzBeatListMetrics(type: ResourceType, id: number, keys: readonly ListMetricKey[], signal: AbortSignal): Promise<ListMetricCells> {
  const url = `/api/resources/${type === 'network_device' ? 'network-device' : type}/${id}/hertzbeat/metrics`;
  const options = { signal, cache: 'no-store', redirect: 'error' } as const;
  const result: ListMetricCells = {};
  const res = await authFetch(url, options);
  if (!res.ok) throw new Error('监控指标读取失败');
  const profile: unknown = await res.json();
  const groups = isRecord(profile) && profile.source === 'hertzbeat' ? parseGroups(profile.groups) : undefined;
  if (!isRecord(profile) || !groups || typeof profile.catalogRevision !== 'string') throw new Error('监控指标配置无效');
  const revision = profile.catalogRevision;
  const specs = new Map<ListMetricKey, Projection>(), groupKeys = new Map<string, ListMetricKey[]>();
  for (const key of keys) {
    const spec = projection(key, groups);
    if (!spec) { result[key] = { text: key === 'version' ? '' : '未采集此项' }; continue; }
    specs.set(key, spec);
    groupKeys.set(spec.group.id, [...(groupKeys.get(spec.group.id) ?? []), key]);
  }
  await Promise.all([...groupKeys.entries()].map(async ([groupId, targetKeys]) => {
    const group = specs.get(targetKeys[0])!.group;
    try {
      const qRes = await authFetch(`${url}/query`, { ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'latest-group', metricId: groupId, catalogRevision: revision }) });
      if (!qRes.ok) throw new Error('监控样本读取失败');
      const body: unknown = await qRes.json();
      const data = isRecord(body) && body.code === 0 ? body.data : undefined;
      if (!isRecord(data) || data.operation !== 'latest-group' || data.metricId !== groupId || !Array.isArray(data.rows)) throw new Error('监控样本无效');
      if (data.status !== 'available' && data.status !== 'stale') {
        for (const k of targetKeys) result[k] = { text: k === 'version' ? '' : data.status === 'empty' ? '暂无样本' : '样本状态待确认' };
        return;
      }
      const time = typeof data.time === 'number' ? new Date(data.time) : null;
      if (!time || !Number.isFinite(time.getTime()) || time.getTime() > Date.now()) throw new Error('监控采样时间无效');
      const rows = data.rows.filter((r): r is Row => isRecord(r) && (r.dimension === null || typeof r.dimension === 'string') && Array.isArray(r.values) && r.values.length === group.columns.length);
      if (rows.length !== data.rows.length) throw new Error('监控样本记录无效');
      for (const k of targetKeys) {
        const val = rows.length ? specs.get(k)!.summarize(rows) : undefined;
        result[k] = val
          ? { text: data.status === 'stale' ? `${val.text}（已过期）` : val.text, title: [val.title, `采集时间 ${time.toLocaleString('zh-CN')}`].filter(Boolean).join('；'), sample: true }
          : { text: k === 'version' ? '' : '暂无有效值' };
      }
    } catch (error) {
      if (signal.aborted) throw error;
      for (const k of targetKeys) result[k] = { text: k === 'version' ? '' : '读取失败' };
    }
  }));
  return result;
}
