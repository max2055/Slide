import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false } as const;
const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const instant = Type.Union([id, Type.Null()]);
const sourceStatus = Type.Union(['firing', 'resolved', 'unknown'].map(value => Type.Literal(value)));
const state = Type.Union(['firing', 'resolved', 'unknown', 'pending'].map(value => Type.Literal(value)));
const uuid = Type.String({ pattern: '^[a-f0-9-]{36}$' });
const resource = Type.Union([
  Type.Object({
    type: Type.Union([Type.Literal('instance'), Type.Literal('server'), Type.Literal('network_device'), Type.Literal('platform')]),
    id,
  }, strict),
  Type.Object({
    type: Type.Literal('tier2_monitor'),
    id,
    app: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  }, strict),
]);
const summary = {
  id, title: Type.String(), status: state, sourceStatus, startedAt: id, activeAt: instant, endedAt: instant,
  lastSeenAt: id, sourceHref: Type.Optional(Type.String()), resource: Type.Union([resource, Type.Null()]),
  severity: Type.Union([Type.Literal('emergency'), Type.Literal('critical'), Type.Literal('warning'), Type.Literal('info'), Type.Null()]),
};
const investigationLink = {
  investigationId: Type.Optional(uuid), investigationStatus: Type.Optional(Type.String()),
};
const member = Type.Object({ ...summary, ...investigationLink, kind: Type.Literal('alert') }, strict);
const item = {
  ...summary, kind: Type.Union([Type.Literal('alert'), Type.Literal('group')]),
  memberCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  members: Type.Optional(Type.Array(member, { maxItems: 500 })),
  upstreamId: Type.Optional(id), ruleId: Type.Optional(instant),
  mappingIssue: Type.Optional(Type.Union([Type.Literal('monitor_unverified'), Type.Literal('binding_changed'), Type.Literal('rule_unmapped')])),
  investigationBlock: Type.Optional(Type.Union([Type.Literal('resource_limit'), Type.Literal('snapshot_limit'), Type.Literal('platform'), Type.Literal('tier2')])),
  ...investigationLink,
};
export const HertzBeatEventItem = Type.Object(item, { ...strict, $id: 'HertzBeatEventItem' });

export const hertzBeatAlertListStatuses = ['open', 'resolved'] as const;
export type HertzBeatAlertListStatus = typeof hertzBeatAlertListStatuses[number];
export const HertzBeatEventListQuery = Type.Object({
  kind: Type.Optional(Type.Union([Type.Literal('alert'), Type.Literal('group'), Type.Literal('unmapped')])),
  status: Type.Optional(Type.Union(hertzBeatAlertListStatuses.map(value => Type.Literal(value)))),
  groupStatus: Type.Optional(Type.Union(hertzBeatAlertListStatuses.map(value => Type.Literal(value)))),
  resource: Type.Optional(Type.String({ pattern: '^(instance|server|network_device):[1-9]\\d*$' })),
  from: Type.Optional(Type.String({ format: 'date-time' })),
  to: Type.Optional(Type.String({ format: 'date-time' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
}, { ...strict, $id: 'HertzBeatEventListQuery' });
export const HertzBeatEventList = Type.Object({
  enabled: Type.Boolean(), sourceId: Type.Union([Type.String(), Type.Null()]),
  upstreamStatus: Type.Union([Type.Literal('fresh'), Type.Literal('stale'), Type.Literal('unavailable'), Type.Literal('disabled')]),
  lastSuccessAt: instant,
  lastCompleteAt: Type.Optional(instant),
  scanStatus: Type.Optional(Type.Union([Type.Literal('complete'), Type.Literal('incomplete'), Type.Literal('unavailable')])),
  items: Type.Array(Type.Object(item, strict), { maxItems: 50 }), nextOffset: instant,
  total: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}, { ...strict, $id: 'HertzBeatEventList' });

export const HertzBeatInvestigationLaunch = Type.Object({
  id: uuid, investigationId: uuid, requestId: uuid, status: Type.String(),
}, { ...strict, $id: 'HertzBeatInvestigationLaunch' });

export const hertzBeatIntegrationIncidentKinds = [
  'upstream_unavailable',
  'auth_failed',
  'sync_stale',
  'sync_incomplete',
  'warehouse_unavailable',
] as const;
export type HertzBeatIntegrationIncidentKind = typeof hertzBeatIntegrationIncidentKinds[number];

export const hertzBeatIntegrationIncidentStatuses = ['active', 'resolved'] as const;
export type HertzBeatIntegrationIncidentStatus = typeof hertzBeatIntegrationIncidentStatuses[number];

export const hertzBeatIntegrationIncidentStatusFilters = ['active', 'resolved', 'all'] as const;
export type HertzBeatIntegrationIncidentStatusFilter = typeof hertzBeatIntegrationIncidentStatusFilters[number];

export const hertzBeatIntegrationIncidentSeverities = ['critical', 'warning'] as const;
export type HertzBeatIntegrationIncidentSeverity = typeof hertzBeatIntegrationIncidentSeverities[number];

export const hertzBeatIntegrationResolutionCodes = [
  'RECOVERED',
  'INTEGRATION_DISABLED',
  'SOURCE_CHANGED',
] as const;
export type HertzBeatIntegrationResolutionCode = typeof hertzBeatIntegrationResolutionCodes[number];

const integrationIncidentItemProps = {
  id,
  sourceId: Type.String({ minLength: 1, maxLength: 64 }),
  incidentKind: Type.Union(hertzBeatIntegrationIncidentKinds.map((value) => Type.Literal(value))),
  status: Type.Union(hertzBeatIntegrationIncidentStatuses.map((value) => Type.Literal(value))),
  severity: Type.Union(hertzBeatIntegrationIncidentSeverities.map((value) => Type.Literal(value))),
  reasonCode: Type.String({ minLength: 1, maxLength: 64 }),
  summary: Type.String({ minLength: 1, maxLength: 255 }),
  firstSeenAt: id,
  lastSeenAt: id,
  resolvedAt: instant,
  resolutionCode: Type.Union([
    ...hertzBeatIntegrationResolutionCodes.map((value) => Type.Literal(value)),
    Type.Null(),
  ]),
  occurrenceCount: Type.Integer({ minimum: 1, maximum: 4_294_967_295 }),
  consecutiveFailures: Type.Integer({ minimum: 1, maximum: 4_294_967_295 }),
};

export const HertzBeatIntegrationIncidentItem = Type.Object(integrationIncidentItemProps, {
  ...strict,
  $id: 'HertzBeatIntegrationIncidentItem',
});

export const HertzBeatIntegrationIncidentListQuery = Type.Object({
  status: Type.Optional(Type.Union(hertzBeatIntegrationIncidentStatusFilters.map((value) => Type.Literal(value)))),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
}, { ...strict, $id: 'HertzBeatIntegrationIncidentListQuery' });

export const HertzBeatIntegrationIncidentList = Type.Object({
  enabled: Type.Boolean(),
  sourceId: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
  activeCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  resolvedCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  total: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  items: Type.Array(Type.Object(integrationIncidentItemProps, strict), { maxItems: 50 }),
  nextOffset: instant,
}, { ...strict, $id: 'HertzBeatIntegrationIncidentList' });

export const HertzBeatEventSchemas = {
  HertzBeatEventListQuery,
  HertzBeatEventList,
  HertzBeatEventItem,
  HertzBeatInvestigationLaunch,
  HertzBeatIntegrationIncidentItem,
  HertzBeatIntegrationIncidentListQuery,
  HertzBeatIntegrationIncidentList,
};
export type HertzBeatEventItem = Static<typeof HertzBeatEventItem>;
export type HertzBeatInvestigationLaunch = Static<typeof HertzBeatInvestigationLaunch>;
export type HertzBeatIntegrationIncidentItem = Static<typeof HertzBeatIntegrationIncidentItem>;
export type HertzBeatIntegrationIncidentList = Static<typeof HertzBeatIntegrationIncidentList>;
