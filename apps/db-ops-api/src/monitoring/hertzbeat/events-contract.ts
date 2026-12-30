import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

const strict = { additionalProperties: false } as const;
const lit = <const T extends readonly string[]>(values: T) =>
  Type.Union(values.map(v => Type.Literal(v))) as unknown as TUnion<{ -readonly [K in keyof T]: TLiteral<T[K] & string> }>;
const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const instant = Type.Union([id, Type.Null()]);
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const u32Pos = Type.Integer({ minimum: 1, maximum: 4_294_967_295 });
const offsetProp = Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 }));
const limitProp = Type.Optional(Type.Integer({ minimum: 1, maximum: 50 }));
const uuid = Type.String({ pattern: '^[a-f0-9-]{36}$' });
const shortStr = Type.String({ minLength: 1, maxLength: 64 });
const resource = Type.Union([
  Type.Object({ type: lit(['instance', 'server', 'network_device', 'platform']), id }, strict),
  Type.Object({ type: Type.Literal('tier2_monitor'), id, app: Type.Optional(shortStr) }, strict),
]);
const summary = {
  id, title: Type.String(), status: lit(['firing', 'resolved', 'unknown', 'pending']),
  sourceStatus: lit(['firing', 'resolved', 'unknown']), startedAt: id, activeAt: instant, endedAt: instant,
  lastSeenAt: id, sourceHref: Type.Optional(Type.String()), resource: Type.Union([resource, Type.Null()]),
  resourceName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  severity: Type.Union([Type.Literal('emergency'), Type.Literal('critical'), Type.Literal('warning'), Type.Literal('info'), Type.Null()]),
};
const investigationLink = { investigationId: Type.Optional(uuid), investigationStatus: Type.Optional(Type.String()) };
const member = Type.Object({ ...summary, ...investigationLink, kind: Type.Literal('alert') }, strict);
const item = {
  ...summary, kind: lit(['alert', 'group']),
  memberCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  members: Type.Optional(Type.Array(member, { maxItems: 500 })),
  upstreamId: Type.Optional(id), ruleId: Type.Optional(instant),
  mappingIssue: Type.Optional(lit(['monitor_unverified', 'binding_changed', 'rule_unmapped'])),
  investigationBlock: Type.Optional(lit(['resource_limit', 'snapshot_limit', 'platform', 'tier2'])),
  ...investigationLink,
};
export const HertzBeatEventItem = Type.Object(item, { ...strict, $id: 'HertzBeatEventItem' });

export const hertzBeatAlertListStatuses = ['open', 'resolved'] as const;
export type HertzBeatAlertListStatus = typeof hertzBeatAlertListStatuses[number];
export const HertzBeatEventListQuery = Type.Object({
  kind: Type.Optional(lit(['alert', 'group', 'unmapped'])),
  status: Type.Optional(lit(hertzBeatAlertListStatuses)),
  groupStatus: Type.Optional(lit(hertzBeatAlertListStatuses)),
  resource: Type.Optional(Type.String({ pattern: '^(instance|server|network_device):[1-9]\\d*$' })),
  from: Type.Optional(Type.String({ format: 'date-time' })),
  to: Type.Optional(Type.String({ format: 'date-time' })),
  offset: offsetProp, limit: limitProp,
}, { ...strict, $id: 'HertzBeatEventListQuery' });
export const AlertPulse12h = Type.Object({
  buckets: Type.Array(count, { minItems: 12, maxItems: 12 }),
  peak: count,
  trend: lit(['rising', 'steady', 'falling', 'quiet']),
  criticalCount: count,
  warningCount: count,
  openTotal: count,
}, { ...strict, $id: 'AlertPulse12h' });

export const HertzBeatEventList = Type.Object({
  enabled: Type.Boolean(), sourceId: Type.Union([Type.String(), Type.Null()]),
  upstreamStatus: lit(['fresh', 'stale', 'unavailable', 'disabled']),
  lastSuccessAt: instant, lastCompleteAt: Type.Optional(instant),
  scanStatus: Type.Optional(lit(['complete', 'incomplete', 'unavailable'])),
  items: Type.Array(Type.Object(item, strict), { maxItems: 50 }), nextOffset: instant,
  total: Type.Optional(count),
  pulse12h: Type.Optional(Type.Object({
    buckets: Type.Array(count, { minItems: 12, maxItems: 12 }),
    peak: count,
    trend: lit(['rising', 'steady', 'falling', 'quiet']),
    criticalCount: count,
    warningCount: count,
    openTotal: count,
  }, strict)),
}, { ...strict, $id: 'HertzBeatEventList' });

export const HertzBeatInvestigationLaunch = Type.Object({
  id: uuid, investigationId: uuid, requestId: uuid, status: Type.String(),
}, { ...strict, $id: 'HertzBeatInvestigationLaunch' });

export const hertzBeatIntegrationIncidentKinds = [
  'upstream_unavailable', 'auth_failed', 'sync_stale', 'sync_incomplete', 'warehouse_unavailable',
] as const;
export type HertzBeatIntegrationIncidentKind = typeof hertzBeatIntegrationIncidentKinds[number];
export const hertzBeatIntegrationIncidentStatuses = ['active', 'resolved'] as const;
export type HertzBeatIntegrationIncidentStatus = typeof hertzBeatIntegrationIncidentStatuses[number];
export const hertzBeatIntegrationIncidentStatusFilters = ['active', 'resolved', 'all'] as const;
export type HertzBeatIntegrationIncidentStatusFilter = typeof hertzBeatIntegrationIncidentStatusFilters[number];
export const hertzBeatIntegrationIncidentSeverities = ['critical', 'warning'] as const;
export type HertzBeatIntegrationIncidentSeverity = typeof hertzBeatIntegrationIncidentSeverities[number];
export const hertzBeatIntegrationResolutionCodes = ['RECOVERED', 'INTEGRATION_DISABLED', 'SOURCE_CHANGED'] as const;
export type HertzBeatIntegrationResolutionCode = typeof hertzBeatIntegrationResolutionCodes[number];

const integrationIncidentItemProps = {
  id, sourceId: shortStr,
  incidentKind: lit(hertzBeatIntegrationIncidentKinds),
  status: lit(hertzBeatIntegrationIncidentStatuses),
  severity: lit(hertzBeatIntegrationIncidentSeverities),
  reasonCode: shortStr,
  summary: Type.String({ minLength: 1, maxLength: 255 }),
  firstSeenAt: id, lastSeenAt: id, resolvedAt: instant,
  resolutionCode: Type.Union([...hertzBeatIntegrationResolutionCodes.map(v => Type.Literal(v)), Type.Null()]),
  occurrenceCount: u32Pos, consecutiveFailures: u32Pos,
};

export const HertzBeatIntegrationIncidentItem = Type.Object(integrationIncidentItemProps, {
  ...strict, $id: 'HertzBeatIntegrationIncidentItem',
});
export const HertzBeatIntegrationIncidentListQuery = Type.Object({
  status: Type.Optional(lit(hertzBeatIntegrationIncidentStatusFilters)),
  limit: limitProp, offset: offsetProp,
}, { ...strict, $id: 'HertzBeatIntegrationIncidentListQuery' });
export const HertzBeatIntegrationIncidentList = Type.Object({
  enabled: Type.Boolean(), sourceId: Type.Union([shortStr, Type.Null()]),
  activeCount: count, resolvedCount: count, total: count,
  items: Type.Array(Type.Object(integrationIncidentItemProps, strict), { maxItems: 50 }),
  nextOffset: instant,
}, { ...strict, $id: 'HertzBeatIntegrationIncidentList' });

export const HertzBeatEventSchemas = {
  HertzBeatEventListQuery, HertzBeatEventList, HertzBeatEventItem, HertzBeatInvestigationLaunch,
  HertzBeatIntegrationIncidentItem, HertzBeatIntegrationIncidentListQuery, HertzBeatIntegrationIncidentList,
};
export type HertzBeatEventItem = Static<typeof HertzBeatEventItem>;
export type AlertPulse12hSummary = Static<typeof AlertPulse12h>;
export type HertzBeatInvestigationLaunch = Static<typeof HertzBeatInvestigationLaunch>;
export type HertzBeatIntegrationIncidentItem = Static<typeof HertzBeatIntegrationIncidentItem>;
export type HertzBeatIntegrationIncidentList = Static<typeof HertzBeatIntegrationIncidentList>;
