import type { ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { instanceDatabaseService, type AvailableInstanceIdentity } from '../instance-database-service.js';
import { getToolSecurityDefinition } from './security-catalog.js';
import type { ToolPolicyResource } from './types.js';

export interface ToolResourceLookup {
  findInstanceIdByName(name: string): Promise<number | null>;
  listAvailableInstancesByNormalizedName?(name: string): Promise<AvailableInstanceIdentity[]>;
}

const defaultLookup: ToolResourceLookup = {
  findInstanceIdByName: (name) => instanceDatabaseService.findInstanceIdByName(name),
  listAvailableInstancesByNormalizedName: (name) => instanceDatabaseService.listAvailableInstancesByNormalizedName(name),
};

export function actorCanWriteInstance(actor: ActorContext, instanceId: number): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.instanceIds.includes(instanceId)) return false;
  if (actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin') || hasPermission(new Set(actor.permissions), 'instance:*')) return true;
  const level = actor.instanceScopes[instanceId];
  return level === 'read-write' || level === 'admin';
}

const positiveInt = (v: unknown): number | undefined => Number.isSafeInteger(v) && Number(v) > 0 ? Number(v) : undefined;
const hasOwn = (obj: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
const typedRef = (type: 'instance' | 'server' | 'network_device', id: number): ToolPolicyResource =>
  type === 'instance' ? { type, instanceId: id } : type === 'server' ? { type, serverId: id } : { type, networkDeviceId: id };

function extractIdRef(args: Record<string, unknown>, field: 'instanceId' | 'serverId' | 'networkDeviceId', keys: readonly string[]): Omit<ToolPolicyResource, 'type'> {
  const key = keys.find((k) => hasOwn(args, k));
  if (!key) return {};
  const id = positiveInt(args[key]);
  return id ? { [field]: id } : { error: 'RESOURCE_INVALID' };
}

const STRICT_CROSS_TOOLS = new Set(['slide_sync_monitor', 'slide_rebuild_monitor']);
const CROSS_TOOLS = new Set([...STRICT_CROSS_TOOLS, 'list_resources', 'get_resource_observations', 'get_resource_relations', 'diagnose_resource', 'query_metrics']);

export function resolveToolResourceFromArgs(toolName: string, args: Record<string, unknown>): ToolPolicyResource {
  const type = getToolSecurityDefinition(toolName)?.resource ?? 'none';

  if (toolName === 'slide_adopt_monitor') {
    const mode = args.mode, kind = args.resourceKind;
    if ((mode !== 'create' && mode !== 'link') || typeof kind !== 'string' || !['instance', 'server', 'network-device'].includes(kind)) {
      return { type: 'none', error: 'RESOURCE_INVALID' };
    }
    const mapped = kind === 'network-device' ? 'network_device' as const : kind as 'instance' | 'server';
    if (mode === 'create') return { type: mapped };
    const resourceId = positiveInt(args.resourceId);
    return resourceId === undefined ? { type: 'none', error: 'RESOURCE_INVALID' } : typedRef(mapped, resourceId);
  }

  if (CROSS_TOOLS.has(toolName) && (STRICT_CROSS_TOOLS.has(toolName) || hasOwn(args, 'resourceType'))) {
    const rt = args.resourceType, rid = positiveInt(args.resourceId);
    if (typeof rt !== 'string' || !['instance', 'server', 'network_device'].includes(rt) || rid === undefined) return { type: 'none', error: 'RESOURCE_INVALID' };
    return typedRef(rt as 'instance' | 'server' | 'network_device', rid);
  }

  if (type === 'instance') return { type, ...extractIdRef(args, 'instanceId', ['instance_id', 'instanceId']) };
  if (type === 'server') return { type, ...extractIdRef(args, 'serverId', ['serverId', 'server_id']) };
  if (type === 'network_device') return { type, ...extractIdRef(args, 'networkDeviceId', ['networkDeviceId', 'network_device_id']) };
  if (type === 'database-target') {
    const inst = extractIdRef(args, 'instanceId', ['instance_id', 'instanceId']);
    if (inst.error || (!hasOwn(args, 'host') && !hasOwn(args, 'port'))) return { type, ...inst };
    if (typeof args.host !== 'string' || !args.host.trim() || !positiveInt(args.port)) return { type, ...inst, error: 'RESOURCE_INVALID' };
    return { type, ...inst, databaseTarget: { host: args.host.trim(), port: Number(args.port) } };
  }
  return { type };
}

export async function resolveToolResource(
  toolName: string, args: Record<string, unknown>, lookup: ToolResourceLookup = defaultLookup, actor?: ActorContext,
): Promise<ToolPolicyResource> {
  const resource = resolveToolResourceFromArgs(toolName, args);
  if (resource.error || resource.instanceId !== undefined) return resource;
  if (hasOwn(args, 'instance_name') && resource.serverId === undefined && resource.networkDeviceId === undefined && (resource.type === 'instance' || resource.type === 'database-target')) {
    if (typeof args.instance_name !== 'string' || !args.instance_name.trim()) return { ...resource, error: 'RESOURCE_INVALID' };
    const normalized = args.instance_name.trim();
    try {
      if (lookup.listAvailableInstancesByNormalizedName) {
        const matches = await lookup.listAvailableInstancesByNormalizedName(normalized);
        if (matches.length === 1) return { ...resource, instanceId: matches[0].id };
        if (matches.length > 1 && (actor ? matches.filter((m) => actorCanWriteInstance(actor, m.id)) : []).length >= 2) return { ...resource, error: 'AMBIGUOUS_INSTANCE_NAME' };
        return { ...resource, error: 'RESOURCE_NOT_FOUND' };
      }
      const id = await lookup.findInstanceIdByName(normalized);
      return id ? { ...resource, instanceId: id } : { ...resource, error: 'RESOURCE_NOT_FOUND' };
    } catch { return { ...resource, error: 'RESOURCE_LOOKUP_UNAVAILABLE' }; }
  }
  return resource;
}
