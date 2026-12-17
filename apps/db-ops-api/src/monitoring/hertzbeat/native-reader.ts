import { isIP } from 'node:net';
import { Value } from '@sinclair/typebox/value';
import { redactSensitiveText } from '../../security/log-redaction.js';
import { unbracketHost, type HertzBeatBinding, type HertzBeatMetricApp } from './bindings.js';
import { HertzBeatMonitorCron, hertzBeatMetricRanges, hertzBeatMonitorMetadataLimits, type HertzBeatMetricRange, type HertzBeatMonitorCard } from './contract.js';
import { describeHertzBeatMetrics, findHertzBeatAlertMetric, findHertzBeatMetric, type MetricDefinition } from './metric-catalog.js';
import { readAlertRuleBindings } from './events-source.js';
import { platformAlertExpression, readHertzBeatPlatformBindings, type HertzBeatPlatformBinding } from './platform-alerts.js';
import { displayId, nativeDisplayGroupIdPattern, nativeDisplayMetricIdPattern, nativeMetricId, type NativeGroup } from './native-display-catalog.js';
import {
  buildNativeDisplayCatalog, collectorRevision, sameVisibleMonitorGroups, visibleMonitorGroups, type CatalogGroup,
} from './dynamic-display-catalog.js';
import { hertzBeatJobStart, sameHertzBeatMonitor, verifyHertzBeatMonitor } from './monitor-snapshot.js';
import { object, readBoundedBody } from './transport.js';

const retainedMonitorFields = ['id', 'app', 'instance', 'intervals', 'status', 'scheduleType', 'scrape', 'type', 'jobId', 'gmtCreate', 'gmtUpdate'];
const retainedParams = new Set(['host', 'port', 'database', 'enableSshTunnel', 'useProxy', 'contextName', 'url']);
const retainedAlertLabels = ['defineid', 'instance', 'severity', 'alertname', 'db_name', 'state', 'mounted', 'descr', 'ifIndex', '__monitor_id__'];
const retainedNativeAlerts = ['id', 'fingerprint', 'status', 'startAt', 'activeAt', 'endAt'];
const dayMs = 24 * 60 * 60_000;
const rawHistoryLimit = 20_000;
const duckdbRollupTargetPoints = 800;
const sensitiveMonitorKey = /password|passwd|passphrase|credential|secret|token|authorization|authentication|cookie|community|apikey|accesskey|subscriptionkey|privatekey|connectionstring|bearer|webhook|sessionid|(?:^|[ ./_-])(?:auth|pass|pwd|jwt|dsn|key)(?:$|[ ./_-])/iu;
const localizedSensitiveMonitorKey = /密码|口令|令牌|密钥|私钥|凭据|认证|鉴权/u;
const credentialTextPatterns = [
  /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@|\b[^/\s@:]+:[^/\s@]+@[^/\s@]+/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/iu,
  /\b(?:gh[pousr]_|github_pat_|xox[baprs]-|(?:sk|pk|rk|gsk|xai|glm)-)[A-Za-z0-9_-]{8,}\b/iu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\b[0-9a-f]{32,}\b/iu,
];

export class InvalidHertzBeatRead extends Error {}

function invalid(): never {
  throw new InvalidHertzBeatRead('HERTZBEAT_READ_INVALID');
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('HERTZBEAT_RESPONSE_INVALID');
  return value;
}

function pick(raw: unknown, keys: readonly string[]) {
  const value = object(raw);
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

function exactKeys(input: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some(key => !Object.hasOwn(input, key))
    || Object.keys(input).some(key => !required.includes(key) && !optional.includes(key))) invalid();
}

function integer(value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid();
  return value;
}

function textValue(value: unknown, max: number): string | undefined {
  if (typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)) return value;
}

function hideMonitorKey(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2');
  return localizedSensitiveMonitorKey.test(name) || sensitiveMonitorKey.test(words)
    || sensitiveMonitorKey.test(name.replace(/[ ._/-]/gu, ''));
}

function monitorMetadataText(raw: unknown, max: number, multiline = false): string | undefined {
  if (typeof raw !== 'string' || raw.length > max) return;
  const value = multiline ? raw.replace(/\r\n?/gu, '\n').trim() : raw.trim();
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(multiline ? value.replace(/[\n\t]/gu, '') : value)) return;
  const decoded = value.replace(/(?:%[0-9a-f]{2})+/giu, bytes => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'));
  if (credentialTextPatterns.some(pattern => pattern.test(decoded)) || redactSensitiveText(decoded) !== decoded
    || Array.from(decoded.matchAll(/\bBasic\s+([A-Za-z0-9+/]+={0,2})/giu))
      .some(([, base64]) => Buffer.from(base64, 'base64').includes(':'))
    || Array.from(decoded.matchAll(/([\p{L}\p{M}\p{N}_.-]+)\s*[:=：＝]/gu)).some(([, key]) => hideMonitorKey(key))) return;
  return value;
}

function monitorInstance(raw: string): string | null {
  const instance = monitorMetadataText(raw, hertzBeatMonitorMetadataLimits.instance);
  if (!instance || instance !== raw || hideMonitorKey(instance)) return null;
  return /^[a-z0-9_][a-z0-9_.-]*(?::\d{1,5})?$/iu.test(instance)
    || /^\[[\da-f:.]+\](?::\d{1,5})?$/iu.test(instance)
    || isIP(instance) === 6 ? instance : null;
}

function monitorEntries(raw: unknown): NonNullable<HertzBeatMonitorCard['labels']> {
  const entries: NonNullable<HertzBeatMonitorCard['labels']> = [];
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return entries;
  for (const [key, entry] of Object.entries(raw)) {
    const name = monitorMetadataText(key, hertzBeatMonitorMetadataLimits.entryName);
    if (!name || name !== key || hideMonitorKey(name) || !/^[\p{L}\p{N}][\p{L}\p{N}_. /-]*$/u.test(name)) continue;
    const value = monitorMetadataText(entry, hertzBeatMonitorMetadataLimits.entryValue);
    if (value === undefined) continue;
    entries.push({ name, value });
    if (entries.length >= hertzBeatMonitorMetadataLimits.entries) break;
  }
  return entries;
}

function monitorCronExpression(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > hertzBeatMonitorMetadataLimits.cronExpression) return;
  const expression = raw.replace(/^ +| +$/gu, '').replace(/ {2,}/gu, ' ');
  if (Value.Check(HertzBeatMonitorCron, expression)
    && [...expression.matchAll(/\/([0-9]+)/gu)].every(([, stride]) => Number(stride) <= 2_147_483_647)) return expression;
}

function monitorLocalTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/u.exec(raw);
  if (!parts) return null;
  const [, date, time] = parts;
  const calendarValue = new Date(`${date}T${time}Z`);
  // UTC is used only to validate calendar fields; the displayed time keeps the monitor's clock.
  return Number.isFinite(calendarValue.getTime()) && calendarValue.toISOString().startsWith(`${date}T${time}`) ? `${date} ${time}` : null;
}

function displayNumber(raw: unknown, unit?: string | null): number | null {
  if (typeof raw !== 'string') return null;
  const value = unit === '%' && raw.endsWith('%') ? raw.slice(0, -1) : raw;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function displayLatestNumber(raw: unknown, unit: string | null): string | number | null {
  const value = displayNumber(raw, unit);
  if (value === null || typeof raw !== 'string') return value;
  // The realtime store sends decimal text, including integers wider than JS numbers.
  return raw.length <= 64 && /^-?\d+(?:\.\d+)?$/u.test(raw) && String(value) !== raw ? raw : value;
}

function readRange(raw: unknown): HertzBeatMetricRange {
  if (typeof raw !== 'string' || !Object.hasOwn(hertzBeatMetricRanges, raw)) return invalid();
  return raw as HertzBeatMetricRange;
}

function upstreamHistoryRange(range: HertzBeatMetricRange): string {
  // HertzBeat parses uppercase calendar periods and lowercase hour/minute durations.
  return range.endsWith('d') || range.endsWith('w') ? range.toUpperCase() : range;
}

function displayDimension(group: NativeGroup, labels: Record<string, unknown>): string | null {
  const values = group.columns.filter(column => column.dimension).map(column => textValue(labels[column.name], 1024));
  // DuckDB retains HertzBeat's null cell sentinel in history labels. The realtime API omits it.
  return values.length && values.every(value => value && value !== '&nbsp;') ? values.join(' · ') : null;
}

function fieldMetadata(raw: unknown) {
  return pick(raw, ['name', 'type', 'label', 'unit']);
}

function jdbcValue(raw: unknown, binding: HertzBeatBinding): '' | 'verified' | 'configured' {
  if (raw == null || raw === '') return '';
  const prefix = binding.app === 'mysql' ? 'jdbc:mysql://' : binding.app === 'oracle' ? 'jdbc:oracle:thin:@//' : '';
  if (typeof raw !== 'string' || !prefix || !raw.startsWith(prefix) || !binding.database) return 'configured';
  const target = raw.slice(prefix.length);
  const expectedHost = binding.monitorHost.includes(':') ? '[' + unbracketHost(binding.monitorHost) + ']' : binding.monitorHost;
  return target === expectedHost + ':' + binding.monitorPort + '/' + binding.database ? 'verified' : 'configured';
}

function approvesThreshold(tail: string, metric: MetricDefinition): boolean {
  if (metric.field === '__available__') return tail.trim() === 'equals(__available__,"down")';
  const parts = tail.trim().split(/\s*&&\s*/);
  if (parts.length > 2) return false;
  const numeric = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:[<>]=?|[!=]=)\s*-?\d+(?:\.\d+)?$/.exec(parts[0]);
  const state = /^equals\(([a-zA-Z_][a-zA-Z0-9_]*),\s*"([^"\\\\]{1,64})"\)$/.exec(parts[0]);
  if (!(numeric?.[1] === metric.field || (state?.[1] === metric.field && metric.valueType === 'state'))) return false;
  if (parts.length === 1) return true;
  const label = /^equals\(([a-zA-Z_][a-zA-Z0-9_]*),\s*"([^"\\\\]{1,256})"\)$/.exec(parts[1]);
  return Boolean(label && label[1] === metric.dimension?.id && metric.readDimension?.(label[2]));
}

function alert(raw: unknown) {
  const source = object(raw);
  const rawLabels = source.labels == null ? {} : object(source.labels);
  // Upstream Prometheus and other tagged external ingests may supply native-looking labels.
  const labels = Object.hasOwn(rawLabels, '__source__') ? {} : pick(rawLabels, retainedAlertLabels);
  return {
    ...pick(raw, retainedNativeAlerts),
    labels: Object.fromEntries(Object.entries(labels).flatMap(([key, value]) => {
      const text = textValue(value, 240);
      return text === undefined ? (key === '__monitor_id__' ? [[key, 'invalid']] : []) : [[key, text]];
    })),
  };
}

export function createNativeHertzBeatReader(options: {
  sourceId: string;
  origin: string;
  token: () => string;
  bindings: readonly HertzBeatBinding[];
  duckdb: boolean;
  allowMappedAlerts?: boolean;
  acceptedDefinitions?: Map<number, { jobId: unknown; definitionRevision: string }>;
  request?: typeof fetch;
  now?: () => number;
}) {
  const { sourceId, origin, token, duckdb, request = fetch, now = Date.now } = options;
  const bindings = options.bindings.filter(binding => binding.sourceId === sourceId);
  const rules = options.allowMappedAlerts ? readAlertRuleBindings(sourceId, bindings) : [];
  const platformProbes = readHertzBeatPlatformBindings(sourceId, process.env);

  async function get(path: string, query?: Record<string, string>) {
    const url = new URL(path, origin);
    if (query) url.search = new URLSearchParams(query).toString();
    const response = await request(url, {
      headers: { authorization: `Bearer ${token()}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(6500),
    });
    const envelope = object(JSON.parse(await readBoundedBody(response)));
    if (envelope.code !== 0) throw new Error('HERTZBEAT_READ_UNAVAILABLE');
    return envelope.data;
  }

  function metrics(app: HertzBeatMetricApp, group: unknown) {
    return describeHertzBeatMetrics(app, true).map(metric => findHertzBeatMetric(app, metric.id)!)
      .filter(metric => metric.group === group);
  }

  function monitorId(value: unknown) {
    const id = integer(value);
    const binding = bindings.find(candidate => candidate.monitorId === id);
    if (!binding) return invalid();
    return binding;
  }

  async function validateIfMibTemplate() {
    const definition = object(await get('/api/apps/snmp_if_mib/define'));
    const groups = list(definition.metrics).map(object).filter(group => group.name === 'interfaces');
    if (definition.app !== 'snmp_if_mib' || groups.length !== 1 || groups[0].protocol !== 'snmp') {
      throw new Error('HERTZBEAT_TEMPLATE_CHANGED');
    }
    const snmp = object(groups[0].snmp);
    const oids = object(snmp.oids);
    const suffix = typeof oids.ifIndex === 'string' && /^1\.3\.6\.1\.2\.1\.2\.2\.1\.1\.([1-9]\d*)$/.exec(oids.ifIndex)?.[1];
    if (!suffix || oids.ifOperStatus !== '1.3.6.1.2.1.2.2.1.8.' + suffix
      || snmp.host !== '^_^host^_^' || snmp.port !== '^_^port^_^'
      || snmp.operation !== 'get' || (snmp.contextName != null && snmp.contextName !== '')) {
      throw new Error('HERTZBEAT_TEMPLATE_CHANGED');
    }
  }

  function projectMonitor(raw: unknown, binding: HertzBeatBinding) {
    const detail = object(raw);
    const native = object(detail.monitor);
    if (!noIdentityOverrides(native.labels)) throw new Error('HERTZBEAT_MONITOR_LABELS_UNSAFE');
    return {
      monitor: pick(detail.monitor, retainedMonitorFields),
      params: list(detail.params).map(object).filter(param => typeof param.field === 'string' && retainedParams.has(param.field))
        .map(param => ({
          field: param.field,
          paramValue: param.field === 'url' ? jdbcValue(param.paramValue, binding) : param.field === 'contextName'
            ? (param.paramValue == null || param.paramValue === '' ? '' : 'configured')
            : param.paramValue == null ? null : (textValue(param.paramValue, 253) ?? 'invalid'),
        })),
    };
  }

  async function monitor(args: Record<string, unknown>) {
    exactKeys(args, ['monitorId']);
    const binding = monitorId(args.monitorId);
    const [rawDetail] = await Promise.all([
      get(`/api/monitor/${binding.monitorId}`),
      binding.app === 'snmp_if_mib' ? validateIfMibTemplate() : undefined,
    ]);
    return projectMonitor(rawDetail, binding);
  }

  function noIdentityOverrides(raw: unknown) {
    if (raw == null) return true;
    const names = Array.isArray(raw) ? raw.map(entry => object(entry).name ?? object(entry).key) : Object.keys(object(raw));
    return !names.some(name => ['defineid', 'instance', '__monitor_id__'].includes(String(name)));
  }

  async function assertPlatformProbe(binding: HertzBeatPlatformBinding) {
    const [detail, define] = await Promise.all([
      get(`/api/monitor/${binding.monitorId}`), get('/api/apps/website/define'),
    ]);
    const task = verifyPlatformTask(detail, binding);
    const definition = object(define);
    const summary = list(definition.metrics).map(object).filter(row => row.name === 'summary');
    const fields = list(summary[0]?.fields).map(object);
    if (definition.app !== binding.app || summary.length !== 1 || summary[0].priority !== 0 || summary[0].protocol !== 'http'
      // Built-in website summary implementation in HertzBeat v1.9.1.
      || collectorRevision(summary[0]) !== 'bc8ae23aaa41db5707a9e67d18a7020582358f0bf31bdc3d1f70064e6fe3ba0f'
      || fields.length !== 2 || fields[0].field !== 'responseTime' || fields[1].field !== 'keyword'
      || fields.some(field => field.type !== 0 || field.label !== false)) throw new Error('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    return task;
  }

  function verifyPlatformTask(detail: unknown, binding: HertzBeatPlatformBinding) {
    const { monitor, params } = object(detail);
    const task = object(monitor);
    const taskLabels = task.labels == null ? [] : Object.keys(object(task.labels));
    const values = list(params).map(object);
    const names = values.map(value => value.field);
    const assigned = new Map(values.map(value => [value.field, value.paramValue]));
    if (task.id !== binding.monitorId || task.app !== binding.app || task.type !== 0 || task.scrape !== 'static'
      || task.instance !== binding.monitorInstance || task.gmtUpdate !== binding.monitorRevision || taskLabels.length
      || new Set(names).size !== names.length
      || assigned.get('host') !== binding.monitorHost || assigned.get('port') !== String(binding.monitorPort)
      || assigned.get('uri') !== binding.uri || assigned.get('ssl') !== String(binding.https)
      || ['authType', 'username', 'password'].some(name => assigned.get(name)))
      throw new Error('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    return task;
  }

  async function platformProbe(args: Record<string, unknown>) {
    exactKeys(args, ['probe']);
    if (args.probe !== 'liveness' && args.probe !== 'readiness') return invalid();
    const uri = args.probe === 'liveness' ? '/api/health' : '/api/health/ready';
    const binding = platformProbes.find(candidate => candidate.uri === uri);
    if (!binding) return { state: 'unconfigured', checkedAt: null, lastSuccessAt: null };
    const task = await assertPlatformProbe(binding);
    if (task.status === 0) return { state: 'paused', checkedAt: null, lastSuccessAt: null };
    const path = `/api/monitor/${binding.monitorId}`;
    const raw = await get(path + '/metrics/summary');
    const verified = verifyPlatformTask(await get(path), binding);
    const time = now();
    const jobStart = hertzBeatJobStart(verified.jobId);
    if (verified.status === 0) return { state: 'paused', checkedAt: null, lastSuccessAt: null };
    if (task.jobId !== verified.jobId || jobStart === undefined || Math.max(jobStart, binding.verifiedFromMs) > time)
      return { state: 'unknown', checkedAt: null, lastSuccessAt: null };
    const sample = raw == null ? {} : object(raw);
    const sampleTime = sample.time;
    const fields = Array.isArray(sample.fields) ? sample.fields.map(object) : [];
    const rows = Array.isArray(sample.valueRows) ? sample.valueRows.map(object) : [];
    const cells = rows.length === 1 && Array.isArray(rows[0].values) ? rows[0].values.map(object) : [];
    const responseTime = cells[0]?.origin;
    const lastSuccessAt = sample.id === binding.monitorId && sample.app === 'website' && sample.metrics === 'summary'
      && typeof sampleTime === 'number' && Number.isSafeInteger(sampleTime) && sampleTime <= time
      && sampleTime >= Math.max(jobStart, binding.verifiedFromMs)
      && fields.length === 2 && fields[0].name === 'responseTime' && fields[1].name === 'keyword'
      && cells.length === fields.length && typeof responseTime === 'string' && responseTime.trim() !== ''
      && Number.isFinite(Number(responseTime)) && Number(responseTime) >= 0 ? sampleTime : null;
    // The realtime store keeps successful samples only. The task status is the
    // source's latest outcome when down, with no exposed failure sample time.
    if (verified.status === 2) return { state: 'down', checkedAt: null, lastSuccessAt };
    const interval = typeof verified.intervals === 'number' && Number.isSafeInteger(verified.intervals) && verified.intervals > 0
      ? verified.intervals : null;
    if (verified.status !== 1 || lastSuccessAt === null || interval === null)
      return { state: 'unknown', checkedAt: null, lastSuccessAt };
    return { state: time - lastSuccessAt <= interval * 3000 ? 'up' : 'stale', checkedAt: lastSuccessAt, lastSuccessAt };
  }

  async function alertRule(args: Record<string, unknown>) {
    exactKeys(args, ['ruleId']);
    const id = integer(args.ruleId);
    const approved = rules.filter(rule => rule.ruleId === id);
    if (!approved.length) return invalid();
    const native = object(await get('/api/alert/define/' + id));
    if (native.id !== id || native.type !== 'realtime_metric' || typeof native.expr !== 'string'
      || !noIdentityOverrides(native.labels)) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
    const expression = native.expr;
    const platform = approved.find(entry => entry.binding.resourceKind === 'platform')?.binding;
    if (platform?.resourceKind === 'platform') {
      if (expression.trim() !== platformAlertExpression(platform.monitorId)) {
        throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
      }
      await assertPlatformProbe(platform);
      return { id, monitorId: platform.monitorId, app: platform.app, group: 'summary' };
    }
    const head = /^\s*equals\(__app__,"([a-z0-9_]+)"\)\s*&&\s*equals\(__metrics__,"([a-zA-Z0-9_]+)"\)\s*&&\s*equals\(__instance__,\s*"([1-9]\d*)"\)\s*&&/.exec(expression);
    if (!head || /__instance__|__app__|__metrics__|__labels__/.test(expression.slice(head[0].length))) {
      throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
    }
    const candidate = approved.find(entry => {
      if (entry.binding.resourceKind === 'platform' || entry.binding.monitorId !== Number(head[3]) || entry.binding.app !== head[1]) return false;
      const metric = findHertzBeatAlertMetric(entry.binding.app, entry.metricId);
      return metric?.group === head[2] && approvesThreshold(expression.slice(head[0].length), metric);
    });
    if (!candidate) throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
    if (candidate.metricId === `${candidate.binding.app}.availability`) {
      const define = object(await get(`/api/apps/${candidate.binding.app}/define`));
      const expectedProtocol = candidate.binding.app === 'linux' || candidate.binding.app === 'ubuntu' || candidate.binding.app === 'centos' ? 'ssh'
        : candidate.binding.resourceKind === 'network-device' ? 'snmp' : 'jdbc';
      const groups = list(define.metrics).map(object).filter(entry => entry.name === head[2]);
      if (define.app !== candidate.binding.app || groups.length !== 1
        || groups[0].priority !== 0 || groups[0].protocol !== expectedProtocol) {
        throw new Error('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
      }
    }
    return { id, monitorId: candidate.binding.monitorId, app: candidate.binding.app, group: head[2] };
  }

  async function monitorsByApp(args: Record<string, unknown>) {
    exactKeys(args, ['app']);
    const app = bindings.find(binding => binding.app === args.app)?.app;
    if (!app) return invalid();
    return list(await get(`/api/monitors/${app}`)).map(entry => pick(entry, ['id', 'app', 'instance']));
  }

  async function latest(args: Record<string, unknown>) {
    exactKeys(args, ['monitorId', 'group']);
    const binding = monitorId(args.monitorId);
    const allowed = metrics(binding.app, args.group);
    if (!allowed.length) return invalid();
    const raw = await get(`/api/monitor/${binding.monitorId}/metrics/${allowed[0].group}`);
    if (raw == null) return null;
    const data = object(raw);
    const names = new Set(allowed.flatMap(metric => [metric.field, ...(metric.dimension ? [metric.dimension.id] : [])]));
    const fields = list(data.fields).map(fieldMetadata);
    const selected = fields.flatMap((field, index) => typeof field.name === 'string' && names.has(field.name) ? [index] : []);
    return {
      ...pick(data, ['id', 'app', 'metrics', 'time']),
      fields: selected.map(index => fields[index]),
      valueRows: data.valueRows == null ? [] : list(data.valueRows).map(rawRow => {
        const row = object(rawRow);
        const values = list(row.values);
        return {
          labels: row.labels == null ? {} : pick(row.labels, [...names]),
          values: selected.map(index => pick(values[index], ['origin'])),
        };
      }),
    };
  }

  function projectMonitorCard(raw: unknown, binding: HertzBeatBinding): HertzBeatMonitorCard {
    const monitor = object(raw);
    const name = textValue(monitor.name, 100)?.trim();
    const hasBoundEndpoint = name && [binding.monitorHost, binding.resourceHost, binding.monitorInstance]
      .some(target => name.toLowerCase().includes(unbracketHost(target).toLowerCase()));
    const schedule = monitor.scheduleType;
    const intervals = monitor.intervals;
    const cronExpression = schedule === 'cron' ? monitorCronExpression(monitor.cronExpression) : undefined;
    const annotations = monitorEntries(monitor.annotations);
    return {
      id: binding.monitorId,
      name: name && !hasBoundEndpoint && /^[\p{L}\p{N}][\p{L}\p{N}_.() -]*$/u.test(name)
        && !/password|passphrase|credential|private.?key|secret|token|(?:\b\d{1,3}\.){3}\d{1,3}\b/iu.test(name) ? name : null,
      intervalSeconds: (schedule == null || schedule === '' || schedule === 'interval')
        && typeof intervals === 'number' && Number.isInteger(intervals) && intervals >= 10 && intervals <= 2147483647 ? intervals : null,
      ...(cronExpression ? { cronExpression } : {}),
      status: monitor.status === 1 ? 'up' : monitor.status === 2 ? 'down' : monitor.status === 0 ? 'paused' : 'unknown',
      instance: monitorInstance(binding.monitorInstance),
      labels: monitorEntries(monitor.labels),
      ...(annotations.length ? { annotations } : {}),
      description: monitorMetadataText(monitor.description, hertzBeatMonitorMetadataLimits.description, true) || null,
      createdAt: monitorLocalTime(monitor.gmtCreate),
      updatedAt: monitorLocalTime(monitor.gmtUpdate),
    };
  }

  async function displayMonitor(binding: HertzBeatBinding) {
    const detail = object(await get(`/api/monitor/${binding.monitorId}`));
    const safe = projectMonitor(detail, binding);
    const snapshot = verifyHertzBeatMonitor(binding, safe, true);
    return {
      snapshot, visible: visibleMonitorGroups(detail.metrics),
      summary: projectMonitorCard(detail.monitor, binding),
    };
  }

  type DisplayMonitor = Awaited<ReturnType<typeof displayMonitor>>;
  type DisplayCatalog = ReturnType<typeof buildNativeDisplayCatalog>;
  const displayCatalogCache = new Map<number, {
    monitor: DisplayMonitor;
    pending: Promise<DisplayCatalog>;
    expiresAt: number;
    complete?: DisplayCatalog;
  }>();

  // One accepted definition per bound monitor. A published app template can
  // change without successfully replacing this monitor's collection job.
  const acceptedDisplayDefinitions = options.acceptedDefinitions ?? new Map<number, { jobId: unknown; definitionRevision: string }>();

  function matchesAcceptedDefinition(binding: HertzBeatBinding, monitor: DisplayMonitor, catalog: DisplayCatalog): boolean {
    const accepted = acceptedDisplayDefinitions.get(binding.monitorId);
    return !accepted || accepted.jobId !== monitor.snapshot.jobId || accepted.definitionRevision === catalog.definitionRevision;
  }

  function sameDisplayMonitor(before: DisplayMonitor, after: DisplayMonitor): boolean {
    return sameHertzBeatMonitor(before.snapshot, after.snapshot) && sameVisibleMonitorGroups(before.visible, after.visible);
  }

  function catalogFor(binding: HertzBeatBinding, monitor: DisplayMonitor, force: boolean) {
    const cached = displayCatalogCache.get(binding.monitorId);
    if (cached && sameDisplayMonitor(cached.monitor, monitor)
      && (!cached.complete || (!force && cached.expiresAt > now()))) return cached.pending;
    const entry = {
      monitor,
      expiresAt: now() + 10_000,
      pending: get(`/api/apps/${binding.app}/define`).then(raw =>
        buildNativeDisplayCatalog(raw, binding, monitor.snapshot, monitor.visible, duckdb, now())),
      complete: undefined as DisplayCatalog | undefined,
    };
    displayCatalogCache.set(binding.monitorId, entry);
    void entry.pending.then(
      catalog => { entry.complete = catalog; },
      () => { if (displayCatalogCache.get(binding.monitorId) === entry) displayCatalogCache.delete(binding.monitorId); },
    );
    return entry.pending;
  }

  function projectGroup(group: CatalogGroup): NativeGroup {
    const { name, label, columns } = group;
    return { name, label, columns };
  }

  async function withDisplayCatalog<T>(
    binding: HertzBeatBinding, revision: unknown, work: (catalog: DisplayCatalog, monitor: DisplayMonitor) => Promise<T>,
    refresh = false,
  ) {
    if (revision !== undefined && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision))) return invalid();
    const before = await displayMonitor(binding);
    const catalog = await catalogFor(binding, before, refresh);
    if (!matchesAcceptedDefinition(binding, before, catalog) || (revision !== undefined && catalog.revision !== revision)) {
      return { catalogChanged: true };
    }
    const data = await work(catalog, before);
    const after = await displayMonitor(binding);
    const current = displayCatalogCache.get(binding.monitorId)?.complete;
    if (!sameDisplayMonitor(before, after) || (current && current.revision !== catalog.revision)
      || !matchesAcceptedDefinition(binding, after, catalog)) return { catalogChanged: true };
    acceptedDisplayDefinitions.set(binding.monitorId, { jobId: after.snapshot.jobId, definitionRevision: catalog.definitionRevision });
    return { catalogRevision: catalog.revision, monitor: after.snapshot, ...(refresh ? { summary: after.summary } : {}), data };
  }

  async function displayCatalog(args: Record<string, unknown>) {
    exactKeys(args, ['monitorId']);
    const binding = monitorId(args.monitorId);
    return withDisplayCatalog(binding, undefined, async catalog => catalog.groups.map(projectGroup), true);
  }

  async function currentGroup(binding: HertzBeatBinding, group: CatalogGroup, start: number) {
    const raw = await get(`/api/monitor/${binding.monitorId}/metrics/${group.name}`);
    if (raw == null) return null;
    const result = object(raw);
    if (result.id !== binding.monitorId || result.app !== binding.app || result.metrics !== group.name) {
      throw new Error('HERTZBEAT_RESPONSE_INVALID');
    }
    if (integer(result.time) < start) return null;
    const fields = list(result.fields).map(fieldMetadata);
    const byName = new Map(fields.map((field, index) => [field.name, { field, index }]));
    if (fields.length !== group.sampleFields.length || fields.length !== byName.size || group.sampleFields.some(field => {
      const current = byName.get(field.name)?.field;
      return !current || current.type !== field.type || current.label !== field.label || (current.unit || null) !== field.unit;
    })) return null;
    return { result, byName };
  }

  async function latestGroup(args: Record<string, unknown>) {
    exactKeys(args, ['monitorId', 'group'], ['catalogRevision', 'approvedOnly']);
    const binding = monitorId(args.monitorId);
    const id = args.group;
    if (typeof id !== 'string' || !nativeDisplayGroupIdPattern.test(id)
      || (args.approvedOnly !== undefined && args.approvedOnly !== true)) return invalid();
    return withDisplayCatalog(binding, args.catalogRevision, async (catalog, monitor) => {
      const group = catalog.groups.find(group => displayId(group.name) === id);
      if (!group) return null;
      const approved = monitor.snapshot.updatedAt === binding.monitorRevision
        && group.columns.every(column => group.approvedColumns.has(column.name));
      if (args.approvedOnly && !approved) return null;
      const current = await currentGroup(binding, group, approved ? binding.verifiedFromMs : group.activationFromMs);
      const sample = current && {
        ...pick(current.result, ['id', 'app', 'metrics', 'time']),
        rows: list(current.result.valueRows ?? []).map(rawRow => {
          const row = object(rawRow);
          const values = list(row.values);
          return {
            dimension: displayDimension(group, Object.fromEntries(group.columns.filter(column => column.dimension).flatMap(column => {
              const label = row.labels == null ? undefined : object(row.labels)[column.name];
              return label === object(values[current.byName.get(column.name)!.index]).origin ? [[column.name, label]] : [];
            }))),
            values: group.columns.map(column => {
              const origin = object(values[current.byName.get(column.name)!.index]).origin;
              return column.type === 0 ? displayLatestNumber(origin, column.unit) : (textValue(origin, 4096) ?? null);
            }),
          };
        }),
      };
      return { group: projectGroup(group), sample };
    });
  }

  async function exclusiveHistoryKey(binding: HertzBeatBinding) {
    const entries = await monitorsByApp({ app: binding.app });
    const matches = entries.filter(entry => entry.instance === binding.monitorInstance);
    if (entries.some(entry => entry.app !== binding.app || typeof entry.id !== 'number' || typeof entry.instance !== 'string')
      || matches.length !== 1 || matches[0].id !== binding.monitorId) throw new Error('HERTZBEAT_HISTORY_SCOPE_CHANGED');
  }

  async function historyColumn(args: Record<string, unknown>) {
    exactKeys(args, ['monitorId', 'metricId', 'range'], ['catalogRevision', 'approvedOnly']);
    const binding = monitorId(args.monitorId);
    const metricId = args.metricId;
    if (typeof metricId !== 'string' || metricId.length > 64 || !nativeDisplayMetricIdPattern.test(metricId)
      || (args.approvedOnly !== undefined && args.approvedOnly !== true)) return invalid();
    const range = readRange(args.range);
    const historyFromMs = binding.historyFromMs;
    if (historyFromMs === undefined) return invalid();
    if (!duckdb) throw new Error('HERTZBEAT_HISTORY_UNSUPPORTED');

    return withDisplayCatalog(binding, args.catalogRevision, async (catalog, monitor) => {
      const group = catalog.groups.find(group => group.columns.some(column => nativeMetricId(group.name, column.name) === metricId));
      const column = group?.columns.find(column => nativeMetricId(group.name, column.name) === metricId);
      if (!group || !column?.history) return null;
      const identity = { instance: binding.monitorInstance, app: binding.app, metrics: group.name,
        field: { name: column.name, type: 0 } };
      const approved = monitor.snapshot.updatedAt === binding.monitorRevision && group.approvedColumns.has(column.name);
      if (args.approvedOnly && !approved) return null;
      if (!approved && !await currentGroup(binding, group, group.activationFromMs)) {
        return { group: projectGroup(group), column: column.name, sample: { ...identity, series: [] } };
      }
      await exclusiveHistoryKey(binding);
      const duration = hertzBeatMetricRanges[range];
      const aggregate = duration > dayMs;
      const data = object(await get(
        `/api/monitor/${encodeURIComponent(binding.monitorInstance)}/metric/${binding.app}.${group.name}.${column.name}`,
        { history: upstreamHistoryRange(range), interval: String(aggregate) },
      ));
      await exclusiveHistoryKey(binding);
      const field = fieldMetadata(data.field);
      if (data.instance !== binding.monitorInstance || (data.app != null && data.app !== binding.app)
        || data.metrics !== group.name || field.name !== column.name || field.type !== 0) {
        throw new Error('HERTZBEAT_RESPONSE_INVALID');
      }
      // DuckDB rounds buckets to the nearest boundary. Discard any bucket that
      // could include rows before the verified cutoff for this collection job.
      const uncertainty = aggregate ? Math.max(60_000, Math.ceil((duration + 1_000) / duckdbRollupTargetPoints)) : 0;
      const verifiedStart = approved ? historyFromMs : Math.max(historyFromMs, group.activationFromMs);
      const start = Math.max(verifiedStart + uncertainty, now() - duration);
      const series = Object.entries(object(data.values)).map(([key, rawPoints]) => {
        let labels: Record<string, unknown> = {};
        try { labels = object(JSON.parse(key)); } catch { /* Unlabelled series. */ }
        const points = list(rawPoints).flatMap(raw => {
          const point = object(raw);
          const time = integer(point.time);
          if (time < start) return [];
          const min = aggregate ? displayNumber(point.min) : null;
          const max = aggregate ? displayNumber(point.max) : null;
          return [{
            time, value: displayNumber(aggregate ? point.mean : point.origin, column.unit),
            ...(min === null ? {} : { min }), ...(max === null ? {} : { max }),
          }];
        }).sort((left, right) => left.time - right.time);
        return { dimension: displayDimension(group, labels), points };
      });
      return { group: projectGroup(group), column: column.name, sample: { ...identity, series } };
    });
  }

  async function history(args: Record<string, unknown>, absolute: boolean) {
    exactKeys(args, ['app', 'instance', 'group', 'field', ...(absolute ? ['monitorId', 'startMs', 'endMs'] : ['range'])]);
    const binding = bindings.find(candidate => candidate.app === args.app && candidate.monitorInstance === args.instance);
    if (!binding || (absolute && binding.monitorId !== args.monitorId)) return invalid();
    const metric = metrics(binding.app, args.group).find(value => value.field === args.field && value.history);
    if (!metric) return invalid();
    const start = absolute ? integer(args.startMs) : 0;
    const end = absolute ? integer(args.endMs) : Number.MAX_SAFE_INTEGER;
    if (absolute && (end < start || end - start > dayMs)) return invalid();
    const maxAbsoluteLookbackMs = hertzBeatMetricRanges['12w'];
    const lookbackMs = absolute ? Math.max(0, now() - start) : 0;
    const interval: HertzBeatMetricRange = !absolute
      ? readRange(args.range)
      : lookbackMs <= hertzBeatMetricRanges['1d'] ? '1d'
      : lookbackMs <= hertzBeatMetricRanges['1w'] ? '1w'
      : lookbackMs <= hertzBeatMetricRanges['4w'] ? '4w'
      : '12w';
    const resultIdentity = { app: binding.app, instance: binding.monitorInstance, metrics: metric.group, field: { name: metric.field, type: 0 } };
    if (!duckdb || (absolute && (lookbackMs > maxAbsoluteLookbackMs || end > now()))) {
      if (!absolute) throw new Error('HERTZBEAT_HISTORY_UNSUPPORTED');
      return { ...resultIdentity, coverage: 'unsupported', values: {} };
    }
    const result = object(await get(`/api/monitor/${encodeURIComponent(binding.monitorInstance)}/metric/${binding.app}.${metric.group}.${metric.field}`,
      { history: upstreamHistoryRange(interval), interval: 'false' }));
    const field = fieldMetadata(result.field);
    if (result.instance !== binding.monitorInstance || (result.app != null && result.app !== binding.app)
      || result.metrics !== metric.group || field.name !== metric.field || field.type !== 0) {
      throw new Error('HERTZBEAT_RESPONSE_INVALID');
    }
    let sampleCount = 0;
    const coverageBySeries: boolean[] = [];
    const values = Object.fromEntries(Object.entries(object(result.values)).map(([label, nativePoints], index) => {
      let dimension: string | undefined;
      if (metric.dimension) {
        try {
          dimension = textValue(object(JSON.parse(label))[metric.dimension.id], 1024);
        } catch { /* An unknown label still has observed samples. */ }
      }
      const key = JSON.stringify(dimension === undefined ? { reader_index: index } : { [metric.dimension!.id]: dimension, reader_index: index });
      let earliest = Number.POSITIVE_INFINITY;
      let latest = 0;
      const validTimes: number[] = [];
      const points = list(nativePoints).flatMap(rawPoint => {
        const point = pick(rawPoint, ['time', 'origin']);
        const time = integer(point.time);
        sampleCount++;
        if (typeof point.origin === 'string' && point.origin.trim() && Number.isFinite(Number(point.origin))) {
          earliest = Math.min(earliest, time);
          latest = Math.max(latest, time);
          if (time >= start && time <= end) validTimes.push(time);
        }
        return time >= start && time <= end ? [point] : [];
      });
      validTimes.sort((a, b) => a - b);
      // Endpoint samples alone do not prove interior continuity across a long window.
      const windowSpanMs = end - start;
      let interiorContinuous = earliest <= start && latest >= end;
      if (interiorContinuous && windowSpanMs > 5 * 60_000) {
        const boundaryTimes = [
          ...(validTimes[0] === undefined || validTimes[0] > start ? [start] : []),
          ...validTimes,
          ...(validTimes[validTimes.length - 1] === undefined || validTimes[validTimes.length - 1] < end ? [end] : []),
        ];
        const deltas: number[] = [];
        for (let i = 1; i < boundaryTimes.length; i++) {
          const delta = boundaryTimes[i] - boundaryTimes[i - 1];
          if (delta > 0) deltas.push(delta);
        }
        const sortedDeltas = [...deltas].sort((a, b) => a - b);
        // Use lower median so a single large gap in a sparse series cannot inflate the threshold,
        // and cap allowedGap conservatively against window span so sparse samples cannot self-certify continuity.
        const medianStep = sortedDeltas.length >= 2
          ? sortedDeltas[Math.floor((sortedDeltas.length - 1) / 2)]
          : windowSpanMs;
        const maxGap = deltas.length ? Math.max(...deltas) : windowSpanMs;
        const conservativeCap = Math.min(Math.max(5 * 60_000, Math.floor(windowSpanMs / 4)), 15 * 60_000);
        const allowedGap = Math.min(Math.max(medianStep * 4, 5 * 60_000), conservativeCap);
        const minExpectedPoints = Math.max(3, Math.ceil(windowSpanMs / conservativeCap));
        if (validTimes.length < minExpectedPoints || maxGap > allowedGap) {
          interiorContinuous = false;
        }
      }
      coverageBySeries.push(interiorContinuous);
      return [key, points];
    }));
    if (!absolute) return { ...resultIdentity, field, values };
    const coverage = sampleCount < rawHistoryLimit && coverageBySeries.length && coverageBySeries.every(Boolean) ? 'observed' : 'partial';
    return { ...resultIdentity, field, coverage, values };
  }

  async function alertPage(args: Record<string, unknown>, groups: boolean) {
    exactKeys(args, ['page', 'pageSize'], ['status', 'sort']);
    const pageIndex = integer(args.page, 0, 10_000);
    const pageSize = integer(args.pageSize, 1, 100);
    if (args.sort !== undefined && args.sort !== 'recent') return invalid();
    const query = { pageIndex: String(pageIndex), pageSize: String(pageSize), sort: args.sort === 'recent' ? 'gmtUpdate' : 'id', order: 'desc' };
    if (args.status !== undefined && args.status !== 'firing' && args.status !== 'resolved') return invalid();
    const result = object(await get(groups ? '/api/alerts/group' : '/api/alerts',
      args.status ? { ...query, status: args.status as string } : query));
    const content = list(result.content).map(raw => groups ? {
      ...pick(raw, ['id', 'status', 'alertFingerprints']),
      alerts: list(object(raw).alerts ?? []).map(alert),
    } : alert(raw));
    return { ...pick(result, ['number', 'size', 'totalPages', 'last', 'totalElements']), content };
  }

  return async (input: unknown): Promise<unknown> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
    const envelope = object(input);
    exactKeys(envelope, ['sourceId', 'operation', 'args']);
    if (envelope.sourceId !== sourceId || !envelope.args || typeof envelope.args !== 'object' || Array.isArray(envelope.args)) return invalid();
    const args = object(envelope.args);
    switch (envelope.operation) {
      case 'monitor': return monitor(args);
      case 'monitorsByApp': return monitorsByApp(args);
      case 'latest': return latest(args);
      case 'displayCatalog': return displayCatalog(args);
      case 'latestGroup': return latestGroup(args);
      case 'history': return history(args, false);
      case 'historyColumn': return historyColumn(args);
      case 'historyWindow': return history(args, true);
      case 'alertRule': return alertRule(args);
      case 'platformProbe': return platformProbe(args);
      case 'alerts': return alertPage(args, false);
      case 'groups': return alertPage(args, true);
      default: return invalid();
    }
  };
}
