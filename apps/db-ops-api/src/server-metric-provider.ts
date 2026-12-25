import { getServerOsProfile, isSupportedServerOs } from './server-os-profile.js';

export type ServerDimension = 'interface' | 'device' | 'mount' | 'direction';
export type MetricDimensions = Partial<Record<ServerDimension, string>>;
export interface MetricSample { name: string; value: number; dimensions: MetricDimensions | null; }
export interface ExactMetricSample extends Omit<MetricSample, 'value'> { value: string; }
export interface ProcessSample { pid: number; command: string; cpuPercent: number; memoryPercent: number; }
export interface MetricDefinition {
  name: string; command: string; parse: (stdout: string) => number | null;
  parseRows?: (stdout: string) => MetricSample[]; parseExactRows?: (stdout: string) => ExactMetricSample[];
  parseProcesses?: (stdout: string) => ProcessSample[]; dimensions?: readonly ServerDimension[];
  osType: string; unit?: string; aggregation?: 'avg' | 'max' | 'min' | 'sum' | 'last'; higherIsWorse?: boolean;
}

const MAX_INTERFACES = 128, MAX_DEVICES = 256, MAX_PROCESSES = 20, MAX_DIMENSION_LENGTH = 128, SECTOR_BYTES = 512;
const ALLOWED_DIMS = new Set(['interface', 'device', 'mount', 'direction']);

export const NETWORK_COMMAND = 'LC_ALL=C LANG=C cat /proc/net/dev';
export const DISKSTATS_COMMAND = 'LC_ALL=C LANG=C cat /proc/diskstats';
export const FILESYSTEM_BYTES_COMMAND = 'LC_ALL=C LANG=C df -P -B1';
export const FILESYSTEM_INODES_COMMAND = 'LC_ALL=C LANG=C df -Pi';
export const FILESYSTEM_MOUNTS_COMMAND = 'LC_ALL=C LANG=C findmnt -rn -o SOURCE,TARGET,FSTYPE';
export const PROCESS_COUNT_COMMAND = 'LC_ALL=C LANG=C ps -e --no-headers | wc -l';
export const PROCESS_LIST_COMMAND = 'LC_ALL=C LANG=C ps -eo pid=,comm=,pcpu=,pmem= --sort=-pcpu | head -n 20';

function boundedToken(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const n = v.trim().replace(/[\u0000-\u001f\u007f]/g, ' ');
  return n && n.length <= MAX_DIMENSION_LENGTH ? n : null;
}

export function canonicalDimensions(input: unknown): MetricDimensions | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const src = input as Record<string, unknown>, out: MetricDimensions = {};
  for (const k of Object.keys(src).sort()) {
    if (!ALLOWED_DIMS.has(k)) continue;
    const v = boundedToken(src[k]);
    if (v !== null) out[k as ServerDimension] = v;
  }
  return Object.keys(out).length ? out : null;
}

const finiteNumber = (v: string): number | null => (/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim()) && Number.isFinite(Number(v)) ? Number(v) : null);
const finiteInteger = (v: string): number | null => (/^\d+$/.test(v.trim()) && Number.isSafeInteger(Number(v)) ? Number(v) : null);
const unsignedCounter = (v: string): string | null => (/^\d+$/.test(v.trim()) && BigInt(v) < 1n << 64n ? BigInt(v).toString() : null);
const scalar = (stdout: string): number | null => finiteNumber(stdout.trim().split(/\s+/)[0] ?? '');
const percent = (stdout: string): number | null => { const v = scalar(stdout); return v === null ? null : Math.round(v * 100) / 100; };
const toSafeNumericSamples = (exact: ExactMetricSample[]): MetricSample[] => exact.flatMap(s => { const v = Number(s.value); return Number.isSafeInteger(v) ? [{ ...s, value: v }] : []; });

export function parseProcNetDevExact(stdout: string): ExactMetricSample[] {
  const samples: ExactMetricSample[] = [], seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/).slice(0, MAX_INTERFACES + 2)) {
    const m = /^\s*([^:]{1,128}):\s*(.*)$/.exec(line);
    if (!m) continue;
    const iface = boundedToken(m[1]);
    if (!iface || seen.has(iface) || seen.size >= MAX_INTERFACES) continue;
    const c = m[2].trim().split(/\s+/);
    if (c.length < 16) continue;
    const parsed = ([
      ['network_rx_bytes', 'rx', c[0]], ['network_rx_errors', 'rx', c[2]], ['network_rx_drops', 'rx', c[3]],
      ['network_tx_bytes', 'tx', c[8]], ['network_tx_errors', 'tx', c[10]], ['network_tx_drops', 'tx', c[11]],
    ] as const).map(([name, direction, raw]) => ({ name, direction, value: unsignedCounter(raw) }));
    if (parsed.some(e => e.value === null)) continue;
    seen.add(iface);
    for (const e of parsed) samples.push({ name: e.name, value: e.value!, dimensions: canonicalDimensions({ interface: iface, direction: e.direction }) });
  }
  return samples;
}

export const parseProcNetDev = (stdout: string): MetricSample[] => toSafeNumericSamples(parseProcNetDevExact(stdout));
export const parseNetworkInterfaceStats = parseProcNetDev;

export function parseProcDiskstatsExact(stdout: string): ExactMetricSample[] {
  const samples: ExactMetricSample[] = [], seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/).slice(0, MAX_DEVICES)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 14) continue;
    const device = boundedToken(fields[2]);
    if (!device || seen.has(device) || seen.size >= MAX_DEVICES || !/^[-_.A-Za-z0-9]+$/.test(device)) continue;
    const nums = fields.slice(3, 14).map(unsignedCounter);
    if (nums.some(v => v === null)) continue;
    const readBytes = BigInt(nums[2]!) * BigInt(SECTOR_BYTES), writeBytes = BigInt(nums[6]!) * BigInt(SECTOR_BYTES);
    if (readBytes >= 1n << 64n || writeBytes >= 1n << 64n) continue;
    seen.add(device);
    const dimensions = canonicalDimensions({ device });
    samples.push({ name: 'disk_read_bytes', value: readBytes.toString(), dimensions }, { name: 'disk_write_bytes', value: writeBytes.toString(), dimensions }, { name: 'disk_io_time_ms', value: nums[9]!, dimensions });
  }
  return samples;
}

export const parseProcDiskstats = (stdout: string): MetricSample[] => toSafeNumericSamples(parseProcDiskstatsExact(stdout));
export const parseDiskStats = parseProcDiskstats;

export function parseProcessCount(stdout: string): number | null {
  const v = finiteInteger(stdout.trim().split(/\s+/)[0] ?? '');
  return v === null || v > 1_000_000 ? null : v;
}

export function parseTopProcessesWithDiagnostics(stdout: string): { items: ProcessSample[]; malformedLines: number } {
  const items: ProcessSample[] = [];
  let malformedLines = 0;
  for (const line of stdout.split(/\r?\n/).slice(0, MAX_PROCESSES)) {
    if (!line.trim()) continue;
    const m = /^\s*(\d+)\s+(.+?)\s+([\d.]+)\s+([\d.]+)\s*$/.exec(line);
    if (!m) { malformedLines++; continue; }
    const pid = finiteInteger(m[1]), cpu = finiteNumber(m[3]), mem = finiteNumber(m[4]), cmd = boundedToken(m[2]);
    if (pid === null || cpu === null || mem === null || !cmd || cpu < 0 || mem < 0 || mem > 100) { malformedLines++; continue; }
    items.push({ pid, command: cmd, cpuPercent: cpu, memoryPercent: mem });
  }
  return { items, malformedLines };
}

export const parseTopProcesses = (stdout: string): ProcessSample[] => parseTopProcessesWithDiagnostics(stdout).items;
const maxProcField = (stdout: string, field: 'cpuPercent' | 'memoryPercent'): number | null => {
  const { items, malformedLines } = parseTopProcessesWithDiagnostics(stdout);
  return items.length && !malformedLines ? Math.max(...items.map(r => r[field])) : null;
};

export function parseMemoryUsage(output: string): number | null {
  const values = new Map<string, number>();
  for (const line of output.split('\n')) {
    const m = /^(MemTotal|MemAvailable):\s+(\d+) kB\s*$/.exec(line);
    if (!m) { if (/^(MemTotal|MemAvailable):/.test(line)) return null; continue; }
    const v = Number(m[2]);
    if (values.has(m[1]) || !Number.isSafeInteger(v)) return null;
    values.set(m[1], v);
  }
  const total = values.get('MemTotal'), avail = values.get('MemAvailable');
  return total === undefined || avail === undefined || total <= 0 || avail > total ? null : ((total - avail) / total) * 100;
}

const baseDefinitions = (osType: string): MetricDefinition[] => [
  { name: 'cpu_usage', command: 'LC_ALL=C LANG=C top -bn1 | grep "Cpu(s)" | awk \'{print $2+$4}\'', parse: percent, osType, unit: '%', aggregation: 'avg', higherIsWorse: true },
  { name: 'memory_usage', command: 'LC_ALL=C LANG=C cat /proc/meminfo', parse: parseMemoryUsage, osType, unit: '%', aggregation: 'avg', higherIsWorse: true },
  { name: 'memory_used', command: "LC_ALL=C LANG=C free -b | grep Mem | awk '{print $3}'", parse: scalar, osType, unit: 'bytes', aggregation: 'last', higherIsWorse: true },
  { name: 'memory_total', command: "LC_ALL=C LANG=C free -b | grep Mem | awk '{print $2}'", parse: scalar, osType, unit: 'bytes', aggregation: 'last', higherIsWorse: false },
  { name: 'swap_usage', command: "LC_ALL=C LANG=C free | grep Swap | awk '{if($2>0) print $3/$2*100; else print 0}'", parse: percent, osType, unit: '%', aggregation: 'avg', higherIsWorse: true },
  { name: 'disk_usage', command: "LC_ALL=C LANG=C df -P | awk 'NR>1 {print $6,$5}'", parse: () => null, osType, unit: '%', aggregation: 'last', higherIsWorse: true },
  { name: 'load_1min', command: "LC_ALL=C LANG=C cat /proc/loadavg | awk '{print $1}'", parse: scalar, osType, unit: 'load', aggregation: 'avg', higherIsWorse: true },
  { name: 'load_5min', command: "LC_ALL=C LANG=C cat /proc/loadavg | awk '{print $2}'", parse: scalar, osType, unit: 'load', aggregation: 'avg', higherIsWorse: true },
  { name: 'load_15min', command: "LC_ALL=C LANG=C cat /proc/loadavg | awk '{print $3}'", parse: scalar, osType, unit: 'load', aggregation: 'avg', higherIsWorse: true },
  { name: 'uptime', command: "LC_ALL=C LANG=C cat /proc/uptime | awk '{print $1}'", parse: scalar, osType, unit: 'seconds', aggregation: 'last', higherIsWorse: false },
  { name: 'disk_detail', command: FILESYSTEM_BYTES_COMMAND, parse: () => null, osType, unit: 'bytes', aggregation: 'last' },
  ...(['network_rx_bytes', 'network_tx_bytes', 'network_rx_errors', 'network_tx_errors', 'network_rx_drops', 'network_tx_drops'] as const).map(name => ({
    name, command: NETWORK_COMMAND, parse: () => null, parseRows: parseProcNetDev, parseExactRows: parseProcNetDevExact,
    dimensions: ['interface', 'direction'] as const, osType, unit: name.endsWith('bytes') ? 'bytes' : 'count', aggregation: 'last' as const, higherIsWorse: !name.endsWith('bytes'),
  })),
  ...(['disk_read_bytes', 'disk_write_bytes', 'disk_io_time_ms'] as const).map(name => ({
    name, command: DISKSTATS_COMMAND, parse: () => null, parseRows: parseProcDiskstats, parseExactRows: parseProcDiskstatsExact,
    dimensions: ['device'] as const, osType, unit: name === 'disk_io_time_ms' ? 'ms' : 'bytes', aggregation: 'last' as const, higherIsWorse: true,
  })),
  { name: 'process_count', command: PROCESS_COUNT_COMMAND, parse: parseProcessCount, osType, unit: 'count', aggregation: 'last', higherIsWorse: true },
  { name: 'top_processes_cpu', command: PROCESS_LIST_COMMAND, parse: s => maxProcField(s, 'cpuPercent'), parseProcesses: parseTopProcesses, osType, unit: '%', aggregation: 'max', higherIsWorse: true },
  { name: 'top_processes_memory', command: PROCESS_LIST_COMMAND, parse: s => maxProcField(s, 'memoryPercent'), parseProcesses: parseTopProcesses, osType, unit: '%', aggregation: 'max', higherIsWorse: true },
];

export const isSupportedLinuxOsType = (osType: string): boolean => isSupportedServerOs(osType);

class ServerMetricProvider {
  private definitions = new Map<string, MetricDefinition>();

  getDefinitions(osType: string): MetricDefinition[] {
    const effective = getServerOsProfile(osType)?.canonical ?? null;
    if (!effective) return [];
    const defs = baseDefinitions(effective);
    for (const d of defs) this.definitions.set(d.name, d);
    return defs;
  }

  parseMetric(name: string, stdout: string): number | null {
    return (this.definitions.get(name) ?? baseDefinitions('rhel').find(d => d.name === name))?.parse(stdout) ?? null;
  }

  getAllCommands(osType: string): string[] { return [...new Set(this.getDefinitions(osType).map(d => d.command))]; }

  getCollectionBatches(osType: string): Array<{ command: string; definitions: MetricDefinition[] }> {
    const batches = new Map<string, MetricDefinition[]>();
    for (const d of this.getDefinitions(osType)) {
      const list = batches.get(d.command) ?? [];
      list.push(d); batches.set(d.command, list);
    }
    return [...batches.entries()].map(([command, definitions]) => ({ command, definitions }));
  }
}

const serverMetricProvider = new ServerMetricProvider();
export default serverMetricProvider;
export { ServerMetricProvider };
