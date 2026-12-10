import { isIP } from 'node:net';
import {
  hertzBeatField, hertzBeatFields, hertzBeatGroup, hertzBeatLabel,
  type HertzBeatPilotHistory, type HertzBeatPilotLatest, type HertzBeatPilotRange,
} from './contract.js';

export interface HertzBeatPilotConfig {
  instanceId: number;
  resourceEndpoint: string;
  monitorId: number;
  monitorInstance: string;
  baseUrl: string;
  viewerOrigin: string;
  adminPassword: string;
}

const app = 'postgresql';
const monitorPath = '/api/monitor';
const maxResponseBytes = 8 * 1024 * 1024;

function positiveId(raw?: string): number | undefined {
  if (!raw || !/^[1-9]\d*$/u.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

function normalizedOrigin(raw?: string): URL | undefined {
  if (!raw || raw !== raw.trim()) return undefined;
  try {
    const url = new URL(raw);
    if (['https:', 'http:'].includes(url.protocol) && url.href === `${url.origin}/`) return url;
  } catch {
    return undefined;
  }
}

function readEndpoint(raw: string | undefined, maxLength: number): string | undefined {
  if (!raw || raw.length > maxLength) return undefined;
  const match = raw.match(/^([a-z0-9_-][a-z0-9_.-]*|\[[a-f0-9:.]+\]):([1-9]\d{0,4})$/iu);
  if (match?.[0] !== raw || Number(match[2]) > 65535) return undefined;
  const host = match[1];
  if (host.startsWith('[') && isIP(host.slice(1, -1)) !== 6) return undefined;
  return raw;
}

export function readHertzBeatPilotConfig(env: NodeJS.ProcessEnv = process.env): HertzBeatPilotConfig | undefined {
  const instanceId = positiveId(env.SLIDE_HERTZBEAT_PILOT_INSTANCE_ID);
  const resourceEndpoint = readEndpoint(env.SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT, 261);
  const monitorId = positiveId(env.SLIDE_HERTZBEAT_PILOT_MONITOR_ID);
  const monitorInstance = readEndpoint(env.SLIDE_HERTZBEAT_PILOT_MONITOR_INSTANCE, 100);
  const baseUrl = normalizedOrigin(env.SLIDE_HERTZBEAT_PILOT_BASE_URL);
  const viewer = normalizedOrigin(env.SLIDE_HERTZBEAT_PILOT_VIEWER_ORIGIN);
  const adminPassword = env.SLIDE_HERTZBEAT_PILOT_ADMIN_PASSWORD;
  if (!instanceId || !resourceEndpoint || !monitorId || !monitorInstance || !baseUrl || !viewer || !adminPassword?.trim()) return undefined;
  if (viewer.protocol !== 'https:' || viewer.origin === baseUrl.origin) return undefined;
  return { instanceId, resourceEndpoint, monitorId, monitorInstance, baseUrl: baseUrl.origin, viewerOrigin: viewer.origin, adminPassword };
}

function unavailable(): never {
  throw new Error('HERTZBEAT_UPSTREAM_UNAVAILABLE');
}

function isObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

function object(raw: unknown): Record<string, unknown> {
  return isObject(raw) ? raw : unavailable();
}

function array(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return unavailable();
  return raw;
}

function time(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) return unavailable();
  return raw;
}

function databaseName(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128 || /[\u0000-\u001f\u007f]/u.test(raw)) {
    return undefined;
  }
  return raw;
}

function historyDatabaseName(rawLabel: string): string | undefined {
  try {
    const label: unknown = JSON.parse(rawLabel);
    if (isObject(label)) return databaseName(label[hertzBeatLabel]);
  } catch {
    // A missing or unreadable label still has usable trend samples.
  }
}

function count(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'string' || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(raw)) return unavailable();
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return unavailable();
  return String(value);
}

function staleAfterMs(monitor: Record<string, unknown>): number | null {
  // 1.9.1 monitor status: 0 paused, 1 up, 2 down.
  if (monitor.status === 0 || monitor.status === 2) return 0;
  if (monitor.status !== 1 || (monitor.scheduleType != null && monitor.scheduleType !== '' && monitor.scheduleType !== 'interval')) return null;
  const seconds = monitor.intervals;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 10 || seconds > 2147483647) return null;
  return seconds * 3000;
}

function projectLatest(raw: unknown, monitorId: number, staleAfterMs: number | null): HertzBeatPilotLatest {
  const fields = [...hertzBeatFields];
  // HertzBeat responds with a successful message and no data until the first sample arrives.
  if (raw == null) return { time: null, staleAfterMs, fields, valueRows: [] };
  const data = object(raw);
  if (data.id !== monitorId || data.app !== app || data.metrics !== hertzBeatGroup) return unavailable();
  const upstreamFields = array(data.fields).map(object);
  const [labelIndex, countIndex] = fields.map(field => {
    const matching = upstreamFields.filter(candidate => candidate.name === field.name);
    if (matching.length !== 1 || matching[0].type !== field.type || matching[0].label !== field.label) return unavailable();
    return upstreamFields.indexOf(matching[0]);
  });
  const valueRows = data.valueRows == null ? [] : array(data.valueRows).map(rawRow => {
    const row = object(rawRow);
    const values = array(row.values);
    const cell = values[labelIndex];
    const name = isObject(cell) ? databaseName(cell.origin) : undefined;
    const labels = name && isObject(row.labels) && row.labels[hertzBeatLabel] === name ? { [hertzBeatLabel]: name } : {};
    return { labels, values: [{ origin: name ?? null }, { origin: count(object(values[countIndex]).origin) }] };
  });
  return { time: time(data.time), staleAfterMs, fields, valueRows };
}

function projectHistory(raw: unknown, instance: string): HertzBeatPilotHistory {
  const data = object(raw);
  const field = object(data.field);
  // The 1.9.1 history DTO leaves app unset. Validate it whenever upstream includes it.
  if (data.instance !== instance || (data.app != null && data.app !== app) || data.metrics !== hertzBeatGroup
    || field.name !== hertzBeatField || field.type !== 0) return unavailable();

  const groups = Object.entries(object(data.values)).map(([label, points]) => ({ name: historyDatabaseName(label), points }));
  const nameCounts = new Map<string, number>();
  for (const { name } of groups) if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);

  return { values: Object.fromEntries(groups.map(({ name, points }, index) => {
    const labels = name === undefined ? {} : { [hertzBeatLabel]: name };
    const key = JSON.stringify(name && nameCounts.get(name) === 1 ? labels : { ...labels, series: index + 1 });
    const samples = array(points).map(rawPoint => {
      const point = object(rawPoint);
      return { time: time(point.time), origin: count(point.origin) };
    });
    return [key, samples];
  })) };
}

async function readEnvelope(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) return unavailable();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) return unavailable();
      body += decoder.decode(value, { stream: true });
    }
    const envelope = object(JSON.parse(body + decoder.decode()));
    if (envelope.code !== 0) return unavailable();
    return envelope.data;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function createHertzBeatClient(config: HertzBeatPilotConfig, request: typeof fetch = fetch) {
  const authorization = `Basic ${Buffer.from(`admin:${config.adminPassword}`, 'utf8').toString('base64')}`;

  async function get(path: string, query?: URLSearchParams): Promise<unknown> {
    const url = new URL(path, config.baseUrl);
    if (query) url.search = query.toString();
    const response = await request(url, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json', authorization },
    });
    return readEnvelope(response);
  }

  return {
    async readBoundMonitor(): Promise<{ staleAfterMs: number | null }> {
      const detail = object(await get(`${monitorPath}/${config.monitorId}`));
      const monitor = object(detail.monitor);
      if (monitor.id !== config.monitorId || monitor.app !== app || monitor.instance !== config.monitorInstance
        || (monitor.scrape != null && monitor.scrape !== '' && monitor.scrape !== 'static')
        || (monitor.type != null && monitor.type !== 0)) return unavailable();

      const params = array(detail.params).map(object);
      const parameter = (name: string) => {
        const matches = params.filter(param => param.field === name);
        if (matches.length > 1) return unavailable();
        return matches[0]?.paramValue;
      };
      const host = parameter('host');
      const port = parameter('port');
      const jdbcUrl = parameter('url');
      const sshTunnel = parameter('enableSshTunnel');
      if (typeof host !== 'string' || typeof port !== 'string' || `${host}:${port}` !== config.monitorInstance
        || (jdbcUrl != null && jdbcUrl !== '') || (sshTunnel != null && sshTunnel !== '' && sshTunnel !== 'false')) return unavailable();
      return { staleAfterMs: staleAfterMs(monitor) };
    },
    async assertExclusiveHistoryKey(): Promise<void> {
      // 1.9.1 stores history under instance/app/metric, without the monitor ID.
      const entries = array(await get(`/api/monitors/${app}`)).map(object);
      if (entries.some(entry => entry.app !== app || typeof entry.id !== 'number' || typeof entry.instance !== 'string')) return unavailable();
      const keyed = entries.filter(entry => entry.instance === config.monitorInstance);
      if (keyed.length !== 1 || keyed[0].id !== config.monitorId) return unavailable();
    },
    async latest(staleAfterMs: number | null): Promise<HertzBeatPilotLatest> {
      return projectLatest(await get(`${monitorPath}/${config.monitorId}/metrics/${hertzBeatGroup}`), config.monitorId, staleAfterMs);
    },
    async history(range: HertzBeatPilotRange): Promise<HertzBeatPilotHistory> {
      const query = new URLSearchParams({ history: range, interval: 'false' });
      const instance = config.monitorInstance;
      return projectHistory(await get(`${monitorPath}/${encodeURIComponent(instance)}/metric/${app}.${hertzBeatGroup}.${hertzBeatField}`, query), instance);
    },
  };
}
