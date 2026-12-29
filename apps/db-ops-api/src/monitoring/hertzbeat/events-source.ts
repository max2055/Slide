import { createHash } from 'node:crypto';
import type { HertzBeatBinding } from './bindings.js';
import { isSafeHertzBeatAppName } from './client.js';
import type { MetricDefinition } from './metric-catalog.js';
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
const allowedRuleTypes = ['platform', 'realtime_metric', 'periodic_metric'] as const;
const safeOwnerPattern = /^[A-Za-z0-9_-]{1,64}$/u;
const safeMetricIdPattern = /^[a-z][a-z0-9_.-]{0,127}$/u;

export interface SourceOccurrence { upstreamId: number; fingerprint: string; startedAt: number; }
export interface SourceAlert extends SourceOccurrence {
  activeAt: number | null; endedAt: number | null; sourceStatus: SourceStatus; severity: typeof allowedSeverities[number] | null;
  ruleId: number | null; monitorId: number | null; app: string | null; appLabel: string | null;
  slideOwner: string | null; slideOwnerLabel: string | null;
  alertName: string | null; instance: string | null; monitorLabel: string | null; dimensions: Readonly<Record<string, string>>;
}
export interface SourceGroup { upstreamId: number; members: SourceOccurrence[]; }
export type EventPage<T> = { items: T[]; last: boolean; count: number; idsHash: Buffer; firstId: number | null; lastId: number | null };

export interface ResourceAlertBinding {
  readonly kind: 'resource';
  readonly key: Buffer;
  readonly binding: HertzBeatBinding;
}
export interface PlatformAlertBinding {
  readonly kind: 'platform';
  readonly key: Buffer;
  readonly ruleId: number;
  readonly metricId: 'slide.platform.availability';
  readonly metricLabel: string;
  readonly metricGroup: 'summary';
  readonly verifiedFromMs: number;
  readonly binding: HertzBeatPlatformBinding;
}
export type AlertAssociationBinding = ResourceAlertBinding | PlatformAlertBinding;

export interface VerifiedNativeAlertRule {
  readonly id: number;
  readonly ruleType: typeof allowedRuleTypes[number];
  readonly app: string | null;
  readonly monitorId: number | null;
  readonly group: string | null;
  readonly metricId: string | null;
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
  const slideOwnerLabel = labels && Object.hasOwn(labels, 'slide_owner') ? (typeof labels.slide_owner === 'string' ? labels.slide_owner : '') : null;
  const rawApp = appLabel !== null ? appLabel.trim().toLowerCase() : '';
  const rawOwner = slideOwnerLabel !== null ? slideOwnerLabel.trim() : '';
  return {
    upstreamId, startedAt, fingerprint: row.fingerprint, sourceStatus, activeAt: validActiveAt,
    endedAt: sourceStatus === 'resolved' && end && end >= (validActiveAt ?? startedAt) ? end : null,
    severity: allowedSeverities.find((s) => s === labels?.severity) ?? null,
    ruleId: typeof labels?.defineid === 'string' && /^[1-9]\d{0,15}$/.test(labels.defineid) ? positive(Number(labels.defineid)) : null,
    monitorId: monitorLabel !== null && /^[1-9]\d{0,15}$/.test(monitorLabel) ? positive(Number(monitorLabel)) : null,
    app: rawApp && isSafeHertzBeatAppName(rawApp) ? rawApp : null, appLabel,
    slideOwner: rawOwner && safeOwnerPattern.test(rawOwner) ? rawOwner : null, slideOwnerLabel,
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

export function resourceBindingKey(binding: HertzBeatBinding): Buffer {
  return digest([
    'resource',
    binding.sourceId,
    binding.monitorId,
    binding.app,
    binding.monitorInstance,
    binding.monitorHost,
    binding.monitorPort,
    binding.managed ? null : binding.monitorRevision,
    binding.historyFromMs && binding.managed ? binding.historyFromMs : binding.verifiedFromMs,
    binding.resourceKind,
    binding.resourceId,
    binding.resourceHost,
    binding.resourcePort,
    binding.database ?? null,
  ]);
}

export function resolveAlertBindings(
  sourceId: string,
  bindings: readonly HertzBeatBinding[],
  env: NodeJS.ProcessEnv = process.env,
): readonly AlertAssociationBinding[] {
  const platforms = readHertzBeatPlatformBindings(sourceId, env);
  const resolved: AlertAssociationBinding[] = [];
  const seenMonitors = new Set<number>();
  for (const binding of bindings) {
    if (binding.sourceId !== sourceId || seenMonitors.has(binding.monitorId)) continue;
    seenMonitors.add(binding.monitorId);
    resolved.push({ kind: 'resource', key: resourceBindingKey(binding), binding });
  }
  for (const binding of platforms) {
    if (seenMonitors.has(binding.monitorId)) throw new Error('HERTZBEAT_PLATFORM_ALERT_BINDINGS_INVALID');
    resolved.push({
      kind: 'platform', key: digest(binding), ruleId: binding.ruleId,
      metricId: 'slide.platform.availability', metricLabel: binding.label, metricGroup: 'summary',
      verifiedFromMs: binding.verifiedFromMs, binding,
    });
  }
  return resolved;
}

export function matchPlatformAlert(item: SourceAlert, platforms: readonly PlatformAlertBinding[]): PlatformAlertBinding | undefined {
  if (item.slideOwnerLabel !== null || (item.monitorLabel !== null && item.monitorId === null) || (item.appLabel !== null && item.app === null)) return undefined;
  return platforms.find((p) => p.ruleId === item.ruleId && item.instance === p.binding.monitorInstance
    && item.startedAt >= p.verifiedFromMs
    && (item.monitorLabel === null || item.monitorLabel === String(p.binding.monitorId))
    && (item.appLabel === null || item.app === p.binding.app));
}

export function matchResourceAlert(
  item: SourceAlert,
  resources: readonly ResourceAlertBinding[],
  nativeRule?: VerifiedNativeAlertRule,
): ResourceAlertBinding | undefined {
  if (!item.instance) return undefined;
  if (item.monitorLabel !== null && item.monitorId === null) return undefined;
  if (item.appLabel !== null && item.app === null) return undefined;
  if (item.slideOwnerLabel !== null && item.slideOwner === null) return undefined;

  const fits = (entry: ResourceAlertBinding): boolean => {
    const b = entry.binding;
    if (b.monitorInstance !== item.instance) return false;
    if (item.monitorId !== null && item.monitorId !== b.monitorId) return false;
    if (item.app !== null && item.app !== b.app) return false;
    if (item.slideOwner !== null && b.ownerKey !== item.slideOwner) return false;
    const boundFromMs = (b.managed ? b.historyFromMs : undefined) ?? b.verifiedFromMs;
    if (item.startedAt < boundFromMs) return false;
    if (nativeRule) {
      if (nativeRule.ruleType === 'platform') return false;
      if (nativeRule.app !== null && nativeRule.app !== b.app) return false;
      if (nativeRule.monitorId !== null && nativeRule.monitorId !== b.monitorId) return false;
    }
    return true;
  };

  if (item.slideOwnerLabel !== null) {
    const matches = resources.filter((r) => r.binding.ownerKey === item.slideOwner && fits(r));
    return matches.length === 1 ? matches[0] : undefined;
  }

  if (item.monitorId !== null) {
    const matches = resources.filter((r) => r.binding.monitorId === item.monitorId && fits(r));
    return matches.length === 1 ? matches[0] : undefined;
  }

  if (!nativeRule || nativeRule.ruleType === 'platform') return undefined;
  if (nativeRule.monitorId !== null) {
    const matches = resources.filter((r) => r.binding.monitorId === nativeRule.monitorId && fits(r));
    return matches.length === 1 ? matches[0] : undefined;
  }
  const effectiveApp = item.app ?? nativeRule.app;
  if (!effectiveApp || (item.app !== null && nativeRule.app !== null && item.app !== nativeRule.app)) return undefined;
  const matches = resources.filter((r) => r.binding.app === effectiveApp && r.binding.monitorInstance === item.instance && fits(r));
  return matches.length === 1 ? matches[0] : undefined;
}

export function alertDimensionKeyForMetric(item: SourceAlert, metric: MetricDefinition | undefined): Buffer | null {
  const id = metric?.dimension?.id, val = id ? item.dimensions[id] : undefined;
  return id && val && metric?.readDimension?.(val) ? digest([id, val]) : null;
}

export async function readVerifiedAlertRule(reader: HertzBeatReader, ruleId: number): Promise<VerifiedNativeAlertRule | null> {
  try {
    const value = object(await reader.read('alertRule', { ruleId }));
    if (!value || value.id !== ruleId || !allowedRuleTypes.includes(value.ruleType as typeof allowedRuleTypes[number])) return null;
    const app = value.app == null ? null : (typeof value.app === 'string' && isSafeHertzBeatAppName(value.app) ? value.app : undefined);
    const monitorId = value.monitorId == null ? null : (positive(value.monitorId) ?? undefined);
    const group = value.group == null ? null : (safeText(value.group, 64) ? value.group : undefined);
    const metricId = value.metricId == null ? null : (typeof value.metricId === 'string' && safeMetricIdPattern.test(value.metricId) ? value.metricId : undefined);
    if (app === undefined || monitorId === undefined || group === undefined || metricId === undefined) return null;
    return { id: ruleId, ruleType: value.ruleType as typeof allowedRuleTypes[number], app, monitorId, group, metricId };
  } catch {
    return null;
  }
}
