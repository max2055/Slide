import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { Type } from '@sinclair/typebox';
import type { HertzBeatBinding } from './bindings.js';
import { isSafeHertzBeatAppName } from './client.js';
import { findHertzBeatAlertMetric, type MetricDefinition } from './metric-catalog.js';
import type { HertzBeatReader } from './transport.js';
import { readHertzBeatPlatformBindings, type HertzBeatPlatformBinding } from './platform-alerts.js';
import { sanitizeTier2DisplayText } from './tier2-redaction.js';

export type EventKind = 'alert' | 'group';
export type SourceStatus = 'firing' | 'resolved' | 'unknown';
export const alertAssociationBlocked = 2;
export const eventPageSize = 100;
export const maxEventPage = 10_000;
export const eventPollIntervalMs = 30_000;
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest();
const allowedSeverities = ['emergency', 'critical', 'warning', 'info'] as const;

export interface SourceOccurrence { upstreamId: number; fingerprint: string; startedAt: number; }
export interface SourceAlert extends SourceOccurrence {
  activeAt: number | null; endedAt: number | null; sourceStatus: SourceStatus; severity: typeof allowedSeverities[number] | null;
  ruleId: number | null; monitorId: number | null; app: string | null; appLabel: string | null;
  alertName: string | null; instance: string | null; monitorLabel: string | null; dimensions: Readonly<Record<string, string>>;
}
export interface SourceGroup { upstreamId: number; members: SourceOccurrence[]; }
export type EventPage<T> = { items: T[]; last: boolean; count: number; idsHash: Buffer; firstId: number | null; lastId: number | null };
export interface AlertRuleBindingInput { ruleId: number; monitorId: number; metricId: string; verifiedFromMs: number; }
export interface AlertRuleBinding {
  key: Buffer; ruleId: number; metricId: string; metricLabel: string; metricGroup: string;
  dimension?: Pick<MetricDefinition, 'dimension' | 'readDimension'>; verifiedFromMs: number; binding: HertzBeatBinding | HertzBeatPlatformBinding;
}

const object = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const positive = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const timestamp = (v: unknown, now: number): number | null => { const r = positive(v); return r && r <= now + 60_000 ? r : null; };
const safeText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);

function alert(value: unknown, now: number): SourceAlert | null {
  const row = object(value), upstreamId = positive(row?.id);
  if (!row || !upstreamId || !safeText(row.fingerprint, 2048)) throw new Error('HERTZBEAT_EVENT_PAGE_INVALID');
  const startedAt = timestamp(row.startAt, now);
  if (!startedAt) return null;
  const labels = object(row.labels), activeAt = timestamp(row.activeAt, now), end = timestamp(row.endAt, now);
  const validActiveAt = activeAt && activeAt >= startedAt ? activeAt : null;
  const sourceStatus = row.status === 'firing' || row.status === 'resolved' ? row.status : 'unknown';
  const monitorLabel = labels && Object.hasOwn(labels, '__monitor_id__') ? (typeof labels.__monitor_id__ === 'string' ? labels.__monitor_id__ : '') : null;
  const appLabel = labels && Object.hasOwn(labels, '__app__') ? (typeof labels.__app__ === 'string' ? labels.__app__ : '') : null;
  const rawApp = appLabel !== null ? appLabel.trim().toLowerCase() : '';
  return {
    upstreamId, startedAt, fingerprint: row.fingerprint, sourceStatus, activeAt: validActiveAt,
    endedAt: sourceStatus === 'resolved' && end && end >= (validActiveAt ?? startedAt) ? end : null,
    severity: allowedSeverities.find((s) => s === labels?.severity) ?? null,
    ruleId: typeof labels?.defineid === 'string' && /^[1-9]\d{0,15}$/.test(labels.defineid) ? positive(Number(labels.defineid)) : null,
    monitorId: monitorLabel !== null && /^[1-9]\d{0,15}$/.test(monitorLabel) ? positive(Number(monitorLabel)) : null,
    app: rawApp && isSafeHertzBeatAppName(rawApp) ? rawApp : null, appLabel,
    alertName: (typeof labels?.alertname === 'string' ? sanitizeTier2DisplayText(labels.alertname, 128) : '') || null,
    instance: safeText(labels?.instance, 100) ? labels.instance : null, monitorLabel,
    dimensions: Object.fromEntries(['db_name', 'state', 'mounted', 'descr', 'ifIndex'].flatMap((k) => { const v = labels?.[k]; return safeText(v, 1024) ? [[k, v]] : []; })),
  };
}

function group(value: unknown, now: number): SourceGroup {
  const row = object(value), upstreamId = positive(row?.id);
  if (!row || !upstreamId || !Array.isArray(row.alertFingerprints) || !Array.isArray(row.alerts)
    || row.alerts.length > 500 || row.alertFingerprints.length > 500 || !row.alertFingerprints.every((v) => safeText(v, 2048))) {
    throw new Error('HERTZBEAT_EVENT_PAGE_INVALID');
  }
  const fingerprints = new Set(row.alertFingerprints), matches = new Map<string, SourceOccurrence>();
  for (const v of row.alerts) {
    const member = alert(v, now);
    if (!member) continue;
    if (!fingerprints.has(member.fingerprint) || matches.has(member.fingerprint)) throw new Error('HERTZBEAT_EVENT_PAGE_INVALID');
    matches.set(member.fingerprint, { upstreamId: member.upstreamId, fingerprint: member.fingerprint, startedAt: member.startedAt });
  }
  return { upstreamId, members: [...matches.values()] };
}

export function parseEventPage(kind: 'alert', value: unknown, page: number, now: number, recent?: boolean): EventPage<SourceAlert>;
export function parseEventPage(kind: 'group', value: unknown, page: number, now: number, recent?: boolean): EventPage<SourceGroup>;
export function parseEventPage(kind: EventKind, value: unknown, page: number, now: number, recent = false): EventPage<SourceAlert | SourceGroup> {
  const data = object(value);
  if (!data || !Array.isArray(data.content) || data.content.length > eventPageSize || data.size !== eventPageSize || data.number !== page || typeof data.last !== 'boolean') {
    throw new Error('HERTZBEAT_EVENT_PAGE_INVALID');
  }
  const count = data.totalElements;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || data.content.length !== Math.min(eventPageSize, Math.max(0, count - page * eventPageSize)) || data.last !== ((page + 1) * eventPageSize >= count)) {
    throw new Error('HERTZBEAT_EVENT_PAGE_INVALID');
  }
  let previous = Number.POSITIVE_INFINITY;
  const seen = new Set<number>();
  for (const row of data.content) {
    const id = positive(object(row)?.id);
    if (!id || seen.has(id) || (!recent && id >= previous)) throw new Error('HERTZBEAT_EVENT_PAGE_INVALID');
    seen.add(id); previous = id;
  }
  return {
    items: data.content.flatMap((row) => { const item = kind === 'alert' ? alert(row, now) : group(row, now); return item ? [item] : []; }),
    last: data.last, count, idsHash: digest([...seen]), firstId: data.content.length ? [...seen][0] : null, lastId: data.content.length ? previous : null,
  };
}

export const alertRuleBindingInputSchema = Type.Object({
  ruleId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  monitorId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  metricId: Type.String({ pattern: '^[a-z][a-z0-9_.-]{0,127}$' }),
  verifiedFromMs: Type.Integer({ minimum: 1, maximum: 8_640_000_000_000_000 }),
}, { additionalProperties: false });

export function parseAlertRuleBindingInputs(value: unknown): AlertRuleBindingInput[] {
  if (!Value.Check(Type.Array(alertRuleBindingInputSchema, { maxItems: 100 }), value)) throw new Error('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID');
  return value.map(({ ruleId, monitorId, metricId, verifiedFromMs }) => ({ ruleId, monitorId, metricId, verifiedFromMs }));
}

export function resolveAlertRuleBindings(sourceId: string, bindings: readonly HertzBeatBinding[], entries: readonly AlertRuleBindingInput[], env: NodeJS.ProcessEnv = process.env): readonly AlertRuleBinding[] {
  const platforms = readHertzBeatPlatformBindings(sourceId, env);
  try {
    const rules: AlertRuleBinding[] = [];
    for (const { ruleId, monitorId, metricId, verifiedFromMs } of parseAlertRuleBindingInputs(entries)) {
      const binding = bindings.find((c) => c.sourceId === sourceId && c.monitorId === monitorId);
      if (!binding) { console.warn('[HertzBeat] Skipping alert rule binding for missing monitor binding', { ruleId, monitorId }); continue; }
      const metric = findHertzBeatAlertMetric(binding.app, metricId);
      if (!metric) throw new Error();
      const identity = [sourceId, ruleId, monitorId, metricId, verifiedFromMs, binding.app, binding.monitorInstance, binding.monitorHost, binding.monitorPort, binding.managed ? null : binding.monitorRevision, binding.historyFromMs && binding.managed ? binding.historyFromMs : binding.verifiedFromMs, binding.resourceKind, binding.resourceId, binding.resourceHost, binding.resourcePort, binding.database ?? null];
      rules.push({ key: digest(identity), ruleId, metricId, verifiedFromMs, binding, metricLabel: metric.label, metricGroup: metric.group, ...(metric.dimension ? { dimension: { dimension: metric.dimension, readDimension: metric.readDimension } } : {}) });
    }
    for (const binding of platforms) {
      if (bindings.some((r) => r.sourceId === sourceId && r.monitorId === binding.monitorId) || rules.some((r) => r.ruleId === binding.ruleId)) throw new Error();
      rules.push({ key: digest(binding), ruleId: binding.ruleId, metricId: 'slide.platform.availability', metricLabel: binding.label, metricGroup: 'summary', verifiedFromMs: binding.verifiedFromMs, binding });
    }
    if (new Set(rules.map(({ ruleId, binding }) => `${ruleId}:${binding.monitorInstance}`)).size !== rules.length) throw new Error();
    return rules;
  } catch { throw new Error('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'); }
}

export function readAlertRuleBindings(sourceId: string, bindings: readonly HertzBeatBinding[], env: NodeJS.ProcessEnv = process.env): readonly AlertRuleBinding[] {
  const raw = env.SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS?.trim();
  let entries: AlertRuleBindingInput[] = [];
  if (raw) { try { entries = parseAlertRuleBindingInputs(JSON.parse(raw)); } catch { throw new Error('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'); } }
  return resolveAlertRuleBindings(sourceId, bindings, entries, env);
}

export const matchAlertRule = (item: SourceAlert, rules: readonly AlertRuleBinding[]): AlertRuleBinding | undefined =>
  rules.find((r) => r.ruleId === item.ruleId && item.instance === r.binding.monitorInstance
    && item.startedAt >= Math.max(r.verifiedFromMs, ('managed' in r.binding && r.binding.managed ? r.binding.historyFromMs : undefined) ?? r.binding.verifiedFromMs)
    && (item.monitorLabel === null || item.monitorLabel === String(r.binding.monitorId)));

export function alertDimensionKey(item: SourceAlert, rule: AlertRuleBinding | undefined): Buffer | null {
  const metric = rule?.dimension, id = metric?.dimension?.id, val = id ? item.dimensions[id] : undefined;
  return id && val && metric?.readDimension?.(val) ? digest([id, val]) : null;
}

export async function assertAlertRule(reader: HertzBeatReader, rule: AlertRuleBinding): Promise<void> {
  const value = object(await reader.read('alertRule', { ruleId: rule.ruleId }));
  if (!value || value.id !== rule.ruleId || value.monitorId !== rule.binding.monitorId || value.app !== rule.binding.app || value.group !== rule.metricGroup) {
    throw new Error('HERTZBEAT_ALERT_RULE_UNVERIFIED');
  }
}
