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

export const HertzBeatEventSchemas = {
  HertzBeatEventListQuery, HertzBeatEventList, HertzBeatEventItem, HertzBeatInvestigationLaunch,
};
export type HertzBeatEventItem = Static<typeof HertzBeatEventItem>;
export type HertzBeatInvestigationLaunch = Static<typeof HertzBeatInvestigationLaunch>;
