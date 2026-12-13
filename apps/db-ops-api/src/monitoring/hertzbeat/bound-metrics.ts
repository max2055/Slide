import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import type { ResourceRef } from '../../resources/types.js';
import { platformManagedBindings } from './managed-bindings.js';
import { createHertzBeatMetricReader } from './metrics.js';
import { canReadHertzBeatResource, hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant, type HertzBeatResourceAccessOptions } from './resource-access.js';
import { createHertzBeatReader, readHertzBeatConnection } from './transport.js';

export const hertzBeatTarget = (ref: ResourceRef) => ({
  resourceKind: ref.type === 'network_device' ? 'network-device' as const : ref.type,
  resourceId: ref.id,
});

export async function boundMetricSource(signal?: AbortSignal) {
  const connection = readHertzBeatConnection();
  if (!connection) throw new Error('HERTZBEAT_MONITORING_UNAVAILABLE');
  return {
    sourceId: connection.sourceId,
    reader: createHertzBeatReader(connection, fetch, signal),
    bindings: (await platformManagedBindings()).filter(binding => binding.sourceId === connection.sourceId),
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
