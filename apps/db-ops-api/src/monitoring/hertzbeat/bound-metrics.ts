import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import type { ResourceRef } from '../../resources/types.js';
import { createHertzBeatMetricReader } from './metrics.js';
import { canReadHertzBeatResource, hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant, type HertzBeatResourceAccessOptions } from './resource-access.js';
import { hertzBeatRuntime } from './runtime.js';

export const hertzBeatTarget = (ref: ResourceRef) => ({
  resourceKind: ref.type === 'network_device' ? 'network-device' as const : ref.type,
  resourceId: ref.id,
});

export async function boundMetricSource(signal?: AbortSignal) {
  const runtime = await hertzBeatRuntime.resolve();
  if (!runtime) {
    const state = typeof hertzBeatRuntime.inspectConfigState === 'function'
      ? await hertzBeatRuntime.inspectConfigState().catch(() => 'error' as const)
      : 'error' as const;
    if (state === 'disabled' || state === 'absent') throw new Error('HERTZBEAT_NOT_ENABLED');
    if (state === 'unusable') throw new Error('HERTZBEAT_CREDENTIALS_UNUSABLE');
    throw new Error('HERTZBEAT_MONITORING_UNAVAILABLE');
  }
  return {
    sourceId: runtime.sourceId,
    reader: runtime.createReader(signal),
    bindings: (await runtime.bindings()).filter(binding => binding.sourceId === runtime.sourceId),
    dynamicBindings: true,
  };
}

/** An omitted actor is reserved for platform jobs already scoped to persisted report targets. */
export async function openBoundMetrics(
  resource: ResourceRef,
  actor: ActorContext | undefined,
  signal?: AbortSignal,
  accessOptions?: HertzBeatResourceAccessOptions,
) {
  const target = hertzBeatTarget(resource);
  const live = actor && (() => actorContextService.revalidateActor(actor, actor.requestId));
  if (actor && (!hasHertzBeatResourceGrant(actor, target, accessOptions) || !hasHertzBeatResourceGrant(await live!(), target, accessOptions))) {
    throw new Error('RESOURCE_FORBIDDEN');
  }
  const config = await boundMetricSource(signal);
  const binding = config.bindings.find(binding =>
    binding.resourceKind === target.resourceKind && binding.resourceId === target.resourceId);
  if (!binding) throw new Error('HERTZBEAT_NOT_BOUND');
  const reauthorize = async () => {
    signal?.throwIfAborted();
    return live ? canReadHertzBeatResource(await live(), binding, undefined, accessOptions) : hasHertzBeatResourceEndpoint(binding);
  };
  if (!await reauthorize()) throw new Error('HERTZBEAT_BINDING_UNAVAILABLE');
  return { binding, reauthorize, reader: createHertzBeatMetricReader(config.reader) };
}
