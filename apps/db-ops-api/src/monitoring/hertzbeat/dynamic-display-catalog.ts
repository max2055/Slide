import { createHash, createHmac, randomBytes } from 'node:crypto';
import { catalogApp } from './app-profiles.js';
import type { HertzBeatBinding } from './bindings.js';
import { displayId, nativeDisplayTemplate, nativeMetricId, type NativeGroup } from './native-display-catalog.js';
import { nativeCollectorBaseline } from './native-collector-baseline.js';
import { hertzBeatJobStart, type HertzBeatMonitorSnapshot } from './monitor-snapshot.js';
import { object } from './transport.js';

const revisionKey = randomBytes(32);
const identity = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const sensitiveName = /password|passwd|passphrase|authentication|authstring|credential|secret|token|apikey|accesskey|privatekey|authorization|cookie|community|command|cmdline|argv|sqltext|sqlquery|querytext|processargs|statementtext|payload/i;
const sensitiveField = /^(?:access|auth|bearer|cmd|command|dsn|hash|jwt|key|pwd|query|sql|statement|text|userpassword)$/iu;
const knownUnits = new Set([
  '%', 'µs', 'us', 'ns', 'ms', 's', 'sec', 'm', 'min', 'h', 'hours', 'd', 'days', 'times',
  'B', 'KB', 'KiB', 'MB', 'MiB', 'GB', 'GiB', 'TB', 'TiB', 'byte', 'bytes', 'bit', 'bits',
  'bps', 'Kbps', 'Mbps', 'Gbps', 'B/s', 'KB/s', 'MB/s', 'GB/s', 'Hz', 'MHz', 'GHz',
  'qps', 'tps', 'rpm', 'requests', 'count', 'cores', '°C',
]);
const collectorMetadata = new Set(['name', 'i18n', 'collectTime', 'visible', 'fields', 'interval', 'priority']);

interface SampleField {
  name: string;
  type: number;
  label: boolean;
  unit: string | null;
}

export interface CatalogGroup extends NativeGroup {
  sampleFields: SampleField[];
  activationFromMs: number;
  approvedColumns: ReadonlySet<string>;
  collectorRevision: string;
}

interface DisplayCatalog {
  revision: string;
  definitionRevision: string;
  groups: CatalogGroup[];
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  const record = object(value);
  return Object.fromEntries(Object.keys(record).sort()
    .filter(key => record[key] !== null && key !== 'invalid').map(key => [key, canonical(record[key])]));
}

export function collectorRevision(group: Record<string, unknown>): string {
  return digest(canonical(Object.fromEntries(Object.entries(group).filter(([key]) => !collectorMetadata.has(key)))));
}

function readList(value: unknown, limit: number): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error('HERTZBEAT_TEMPLATE_INVALID');
  return value.map(object);
}

function trustedIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identity.test(value) && !sensitiveName.test(value.replace(/[_-]/gu, ''));
}

function uniqueIds(entries: Record<string, unknown>[], property: string): Set<string> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const name = entry[property];
    if (typeof name !== 'string') continue;
    const id = displayId(name);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count === 1).map(([id]) => id));
}

function placeholder(field: string): string {
  return '^_^' + field + '^_^';
}

function unset(value: unknown): boolean {
  return value == null || value === '';
}

function setting(value: unknown, field: string): boolean {
  return unset(value) || value === placeholder(field);
}

function disabled(value: unknown, field: string): boolean {
  return value === 'false' || value === false || setting(value, field);
}

function checkDefaults(raw: unknown): void {
  const params = readList(raw, 200);
  const targetOptions = new Set(['url', 'enableSshTunnel', 'useProxy', 'contextName']);
  for (const field of targetOptions) {
    const matching = params.filter(param => param.field === field);
    if (matching.length > 1 || (matching.length === 1 && !unset(matching[0].defaultValue)
      && !(['enableSshTunnel', 'useProxy'].includes(field) && matching[0].defaultValue === 'false'))) {
      throw new Error('HERTZBEAT_TEMPLATE_TARGET_CHANGED');
    }
  }
}

function safeCollector(group: Record<string, unknown>, binding: HertzBeatBinding, approved: boolean): boolean {
  const protocol = binding.resourceKind === 'instance' ? 'jdbc' : binding.resourceKind === 'server' ? 'ssh' : 'snmp';
  if (group.protocol !== protocol || group[protocol] == null || group.hasSubTask === true) return false;
  const config = object(group[protocol]);
  if (config.host !== placeholder('host') || config.port !== placeholder('port')) return false;
  if (protocol === 'jdbc') {
    const tunnel = config.sshTunnel == null ? {} : object(config.sshTunnel);
    const boundDatabase = config.database === placeholder('database')
      || (binding.database === undefined && unset(config.database))
      || (approved && config.database === 'mysql' && binding.app === 'mysql');
    return config.platform === binding.app && setting(config.url, 'url')
      && disabled(tunnel.enable, 'enableSshTunnel')
      && boundDatabase
      && ['columns', 'oneRow', 'multiRow'].includes(String(config.queryType));
  }
  if (protocol === 'ssh') return disabled(config.useProxy, 'useProxy');
  return setting(config.contextName, 'contextName') && ['get', 'walk'].includes(String(config.operation));
}

function sampleField(field: Record<string, unknown>): SampleField {
  if (typeof field.field !== 'string' || typeof field.type !== 'number' || !Number.isInteger(field.type)
    || typeof field.label !== 'boolean' || (!unset(field.unit) && typeof field.unit !== 'string')) {
    throw new Error('HERTZBEAT_TEMPLATE_INVALID');
  }
  return { name: field.field, type: field.type, label: field.label, unit: (field.unit || null) as string | null };
}

export function visibleMonitorGroups(raw: unknown): Set<string> {
  const groups = readList(raw, 128);
  const names = new Set<string>();
  for (const { name } of groups) {
    if (typeof name !== 'string' || names.has(name)) throw new Error('HERTZBEAT_TEMPLATE_INVALID');
    names.add(name);
  }
  return names;
}

export function sameVisibleMonitorGroups(first: Set<string>, second: Set<string>): boolean {
  return first.size === second.size && [...first].every(name => second.has(name));
}

export function buildNativeDisplayCatalog(
  raw: unknown, binding: HertzBeatBinding, snapshot: HertzBeatMonitorSnapshot, visible: Set<string>, history: boolean, now: number,
): DisplayCatalog {
  const definition = object(raw);
  const jobStart = hertzBeatJobStart(snapshot.jobId);
  if (definition.app !== binding.app || jobStart === undefined || jobStart > now) throw new Error('HERTZBEAT_TEMPLATE_INVALID');
  checkDefaults(definition.params);
  const defaults = new Map(nativeDisplayTemplate(binding.app).groups.map(group => [group.name, group]));
  const groups = readList(definition.metrics, 128);
  const uniqueGroups = uniqueIds(groups, 'name');
  const projected: CatalogGroup[] = [];
  const historyEnabled = history && binding.historyFromMs !== undefined;
  const boundRevision = snapshot.updatedAt === binding.monitorRevision;
  for (const group of groups) {
    const name = group.name;
    if (binding.managed && binding.app === 'mysql' && name === 'slow_sql') continue;
    if (!trustedIdentifier(name) || !uniqueGroups.has(displayId(name)) || group.visible !== true || !visible.has(name)) continue;
    const revision = collectorRevision(group);
    const baselineApp = catalogApp(binding.app);
    const approved = Object.hasOwn(nativeCollectorBaseline[baselineApp], name)
      && nativeCollectorBaseline[baselineApp][name] === revision;
    if (!safeCollector(group, binding, approved)) continue;
    const originalGroup = defaults.get(name);
    const entries = readList(group.fields, 128);
    const uniqueFields = uniqueIds(entries, 'field');
    const sampleFields = entries.map(sampleField);
    const approvedColumns = new Set<string>();
    const columns = sampleFields.flatMap(field => {
      const original = approved && originalGroup?.columns.find(column => column.name === field.name && column.type === field.type
        && column.dimension === field.label && column.unit === field.unit);
      if (!uniqueFields.has(displayId(field.name)) || nativeMetricId(name, field.name).length > 64) return [];
      if (original) {
        approvedColumns.add(original.name);
        return [{ ...original, history: historyEnabled && field.type === 0 }];
      }
      if (boundRevision || !trustedIdentifier(field.name) || sensitiveField.test(field.name) || field.type !== 0 || field.label) return [];
      return [{ name: field.name, label: field.name, type: 0, dimension: false,
        unit: field.unit && knownUnits.has(field.unit) ? field.unit : null, history: historyEnabled }];
    });
    // For a known collector changing only its calculations, the warehouse
    // does not expose an observable schema change to establish a new source.
    const hasAddedField = !originalGroup || columns.some(column => !originalGroup.columns.some(old => old.name === column.name));
    if (!columns.length || (!approved && !hasAddedField)) continue;
    const activationFromMs = Math.max(binding.verifiedFromMs, jobStart + 1);
    projected.push({
      name, label: defaults.get(name)?.label ?? name, columns, sampleFields, activationFromMs,
      approvedColumns,
      collectorRevision: revision,
    });
  }
  const definitionRevision = createHmac('sha256', revisionKey).update(JSON.stringify([
    canonical(definition.params), projected.map(group => [group.name, group.collectorRevision, group.columns, group.sampleFields]),
  ])).digest('hex');
  return {
    revision: createHmac('sha256', revisionKey).update(JSON.stringify([
      binding.sourceId, binding.monitorId, snapshot.jobId, snapshot.updatedAt, definitionRevision,
    ])).digest('hex'),
    definitionRevision,
    groups: projected,
  };
}
