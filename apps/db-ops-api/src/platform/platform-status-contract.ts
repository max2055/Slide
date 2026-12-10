import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false };
const time = Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]);
const count = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);

export const PlatformProbeSchema = Type.Object({
  state: Type.Union((['up', 'down', 'paused', 'stale', 'unknown', 'unconfigured'] as const).map(value => Type.Literal(value))),
  checkedAt: time,
  lastSuccessAt: time,
}, strict);

const runtimeStatus = <const State extends string>(states: readonly State[]) => Type.Object({
  state: Type.Union(states.map(value => Type.Literal(value))),
  checkedAt: time,
}, strict);

export const PlatformStatusSchema = Type.Object({
  liveness: PlatformProbeSchema,
  readiness: PlatformProbeSchema,
  agent: runtimeStatus(['running', 'standby', 'unknown'] as const),
  websocket: runtimeStatus(['listening', 'not_listening', 'unknown'] as const),
  queue: Type.Object({
    state: Type.Union((['idle', 'waiting', 'attention', 'unknown'] as const).map(value => Type.Literal(value))),
    checkedAt: time,
    ready: count,
    deadLetter: count,
    expiredLeases: count,
    oldestReadyWaitMs: count,
  }, strict),
  sync: Type.Object({
    state: Type.Union((['fresh', 'stale', 'unavailable', 'unknown', 'unconfigured'] as const).map(value => Type.Literal(value))),
    checkedAt: time,
    lastSuccessAt: time,
    lagMs: count,
  }, strict),
}, { ...strict, $id: 'PlatformStatus' });

export const PlatformSelfCheckSchema = Type.Object({
  checkedAt: Type.String(),
  checks: Type.Array(Type.Object({
    id: Type.String(),
    label: Type.String(),
    category: Type.String(),
    status: Type.Union((['pass', 'warn', 'fail', 'deferred'] as const).map(value => Type.Literal(value))),
    severity: Type.Union((['info', 'minor', 'major', 'critical'] as const).map(value => Type.Literal(value))),
    summary: Type.String(),
    recommendation: Type.Optional(Type.String()),
  }, strict)),
}, { ...strict, $id: 'PlatformSelfCheck' });
export type PlatformStatus = Static<typeof PlatformStatusSchema>;
