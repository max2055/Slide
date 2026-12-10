import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export type PlatformProbeName = 'liveness' | 'readiness';
const paths = {
  liveness: { resourceId: 1, uri: '/api/health', label: 'Slide API 存活检查失败' },
  readiness: { resourceId: 2, uri: '/api/health/ready', label: 'Slide API 就绪检查失败' },
} as const;
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const configSchema = Type.Array(Type.Object({
  probe: Type.Union([Type.Literal('liveness'), Type.Literal('readiness')]),
  monitorId: positive, ruleId: positive, verifiedFromMs: positive,
  monitorHost: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$' }),
  monitorPort: Type.Integer({ minimum: 1, maximum: 65535 }),
  monitorInstance: Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,100}$' }),
  monitorRevision: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?(Z|[+-]\\d{2}:\\d{2})?$' }),
  https: Type.Boolean(),
}, { additionalProperties: false }), { maxItems: 2 });

export interface HertzBeatPlatformBinding {
  readonly sourceId: string;
  readonly resourceKind: 'platform';
  readonly resourceId: 1 | 2;
  readonly app: 'website';
  readonly monitorId: number;
  readonly ruleId: number;
  readonly monitorHost: string;
  readonly monitorPort: number;
  readonly monitorInstance: string;
  readonly monitorRevision: string;
  readonly verifiedFromMs: number;
  readonly https: boolean;
  readonly uri: string;
  readonly label: string;
}

export function readHertzBeatPlatformBindings(sourceId: string, env: NodeJS.ProcessEnv): HertzBeatPlatformBinding[] {
  const raw = env.SLIDE_HERTZBEAT_PLATFORM_ALERTS;
  if (!raw) return [];
  try {
    const config: unknown = JSON.parse(raw);
    if (!Value.Check(configSchema, config)) throw new Error();
    const result = config.map(({ probe, ...binding }) =>
      ({ ...binding, ...paths[probe], sourceId, resourceKind: 'platform', app: 'website' } as const));
    if ([new Set(result.map(b => b.resourceId)), new Set(result.map(b => b.monitorId)), new Set(result.map(b => b.ruleId))]
      .some(ids => ids.size !== result.length)) throw new Error();
    return result;
  } catch {
    throw new Error('HERTZBEAT_PLATFORM_ALERT_BINDINGS_INVALID');
  }
}

export function platformAlertExpression(monitorId: number): string {
  return `equals(__app__,"website") && equals(__metrics__,"summary") && equals(__instance__,"${monitorId}") && equals(__available__,"down")`;
}
