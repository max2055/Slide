import type { ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { dbConnection } from '../../db-connection.js';
import { canReadIdentity } from '../../resources/identity-read-access.js';
import { instanceAccessLifecycle } from '../../resources/instance-access-lifecycle.js';
import { normalizeServerOs } from '../../server-os-profile.js';
import { unbracketHost, type HertzBeatBinding } from './bindings.js';

type ResourceTarget = Pick<HertzBeatBinding, 'resourceKind' | 'resourceId'>;
export type HertzBeatResourceAccessOptions = { allowService?: boolean };
interface ResourceEndpointExecutor { execute(sql: string, values: [number]): Promise<unknown>; }
interface ResourceEndpointRow { host: string; port: number; type: string; database_name?: string | null; }

const endpointQueries = {
  instance: "SELECT host, port, db_type AS type, database_name FROM database_instances WHERE id = ? AND lifecycle_state = 'available'",
  server: "SELECT host, port, os_type AS type FROM servers WHERE id = ? AND lifecycle_state = 'available'",
  'network-device': "SELECT host, snmp_port AS port, vendor AS type FROM network_devices WHERE id = ? AND lifecycle_state = 'available'",
} as const;

export function hasHertzBeatResourceGrant(actor: ActorContext | undefined, binding: ResourceTarget, options?: HertzBeatResourceAccessOptions): boolean {
  if (!actor || (!options?.allowService && actor.principalKind === 'service')) return false;
  const type = binding.resourceKind === 'network-device' ? 'network_device' : binding.resourceKind;
  const permission = type === 'instance' ? 'instance:view' : type === 'server' ? 'servers:view' : 'network_devices:view';
  return hasPermission(new Set(actor.permissions), permission) && canReadIdentity(actor, { type, id: binding.resourceId });
}

async function readResourceEndpoint(target: ResourceTarget, connection?: ResourceEndpointExecutor): Promise<ResourceEndpointRow | undefined> {
  const { resourceKind, resourceId } = target;
  if (resourceKind === 'instance' && instanceAccessLifecycle.isRevoked(resourceId)) return;
  const executor: ResourceEndpointExecutor | null = connection ?? dbConnection.getPool();
  if (!executor) throw new Error('PLATFORM_UNAVAILABLE');
  const [rows] = await executor.execute(endpointQueries[resourceKind] + (connection ? ' FOR SHARE' : ''), [resourceId]) as [ResourceEndpointRow[]];
  if (rows.length === 1 && !(resourceKind === 'instance' && instanceAccessLifecycle.isRevoked(resourceId))) return rows[0];
}

export const canReadHertzBeatResourceScope = async (actor: ActorContext, target: ResourceTarget, connection: ResourceEndpointExecutor, options?: HertzBeatResourceAccessOptions): Promise<boolean> =>
  hasHertzBeatResourceGrant(actor, target, options) && Boolean(await readResourceEndpoint(target, connection));

export async function hasHertzBeatResourceEndpoint(binding: HertzBeatBinding, connection?: ResourceEndpointExecutor): Promise<boolean> {
  const row = await readResourceEndpoint(binding, connection);
  if (!row || unbracketHost(row.host) !== unbracketHost(binding.resourceHost) || row.port !== binding.resourcePort) return false;
  if (binding.resourceKind === 'server') return row.type.trim().toLowerCase() === 'ubuntu' || normalizeServerOs(row.type) !== null;
  if (binding.resourceKind === 'network-device') {
    return binding.app === 'huawei_switch' ? row.type === 'huawei' : binding.app === 'snmp_if_mib' && (row.type === 'huawei' || row.type === 'cisco');
  }
  return row.type === (binding.app === 'dm' ? 'dameng' : binding.app) && (binding.database === undefined || row.database_name === binding.database);
}

export const canReadHertzBeatResource = async (actor: ActorContext | undefined, binding: HertzBeatBinding, connection?: ResourceEndpointExecutor, options?: HertzBeatResourceAccessOptions): Promise<boolean> =>
  hasHertzBeatResourceGrant(actor, binding, options) && await hasHertzBeatResourceEndpoint(binding, connection);
