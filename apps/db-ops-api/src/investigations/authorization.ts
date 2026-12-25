import { ActorAuthenticationError, ActorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { getToolSecurityDefinition } from '../tools/security-catalog.js';
import type { TransactionConnection } from '../workflows/outbox-service.js';
import { investigationProfileHash, resolveInvestigationProfile } from './profiles.js';
import { sourceToolCeiling } from './source-tool-ceiling.js';
import { InvestigationStoreError, type AdmissionAuthorizer, type AdmissionInvestigation, type InvestigationActor, type InvestigationOperation, type InvestigationResource } from './store.js';

export type AuthorityExecutor = Pick<TransactionConnection, 'execute'>;
export type InvestigationAction = InvestigationOperation | 'continue' | 'cancel' | 'watch' | 'content' | 'action-scope';
export interface InvestigationAuthoritySnapshot {
  schemaVersion: 1; investigationId: string; sessionId: string; actor: InvestigationActor; sessionVersion: number;
  permissions: readonly string[]; instanceScopes: ActorContext['instanceScopes']; globalInstanceAccess: boolean;
  resourceBoundary: NonNullable<ActorContext['resourceBoundary']>; profileId: string; profileVersion: number;
  profileHash: string; scopeVersion: string; toolAllowlist: readonly string[];
}
export interface InvestigationAuthority { actor: ActorContext; investigation: Readonly<AdmissionInvestigation>; tools: readonly string[]; globalInstanceAccess: boolean; }
export type LiveInvestigationToolPolicy = (name: string) => boolean;

const invisible = () => new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
const forbidden = () => new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
const rows = async (c: AuthorityExecutor, sql: string, values: unknown[]): Promise<any[]> => (await c.execute(sql, values) as [any[], unknown])[0];
const TABLES = { instance: 'database_instances', server: 'servers', network_device: 'network_devices' } as const;
const resourcePermission = (t: InvestigationResource['type']) => t === 'instance' ? 'instance:view' : t === 'server' ? 'servers:view' : 'network_devices:view';
const boundaryKey = (t: InvestigationResource['type']) => t === 'instance' ? 'instanceIds' : t === 'server' ? 'serverIds' : 'networkDeviceIds';
const permission = (a: ActorContext, req: string) => hasPermission(new Set(a.permissions), req);
const canRead = (a: ActorContext, r: Pick<InvestigationResource, 'type' | 'id'>) =>
  (!a.resourceBoundary || a.resourceBoundary[boundaryKey(r.type)].includes(r.id))
  && permission(a, resourcePermission(r.type))
  && (r.type !== 'instance' || !!a.instanceScopes[r.id] || (!a.resourceBoundary && (a.permissions.includes('*') || a.permissions.includes('instance:*'))));

export function freezeInvestigationCaller(actor: ActorContext): ActorContext {
  return Object.freeze({
    ...actor, roles: Object.freeze([...actor.roles]), permissions: Object.freeze([...actor.permissions]),
    instanceScopes: Object.freeze({ ...actor.instanceScopes }),
    resourceBoundary: actor.resourceBoundary ? Object.freeze({
      instanceIds: Object.freeze([...actor.resourceBoundary.instanceIds]),
      serverIds: Object.freeze([...actor.resourceBoundary.serverIds]),
      networkDeviceIds: Object.freeze([...actor.resourceBoundary.networkDeviceIds]),
    }) : undefined,
  });
}

interface ListReadFacts { current?: ActorContext; authenticationFailed: boolean; members: Map<string, 'operator' | 'viewer'>; live: Set<string>; }

export class InvestigationAuthorization {
  private readonly listReads = new WeakMap<AuthorityExecutor, ListReadFacts>();
  constructor(private readonly contexts = new ActorContextService(), private readonly toolPolicy: LiveInvestigationToolPolicy = () => true,
    private readonly toolCeiling: readonly string[] | undefined = sourceToolCeiling()) {}

  forActor(caller: ActorContext): AdmissionAuthorizer {
    const ceiling = freezeInvestigationCaller(caller);
    const bound = (a: InvestigationActor) => { if (a.id !== ceiling.userId || a.kind !== (ceiling.principalKind ?? 'user')) throw forbidden(); };
    const auth = async (c: AuthorityExecutor, a: InvestigationActor, inv: Readonly<AdmissionInvestigation>, op: InvestigationAction) => {
      bound(a);
      await this.authorize(c, ceiling, inv, op, [], undefined, op === 'read' ? this.listReads.get(c) : undefined);
    };
    return Object.assign(auth, {
      prepareReadList: async (c: AuthorityExecutor, a: InvestigationActor, invs: readonly Readonly<AdmissionInvestigation>[]) => {
        bound(a); this.listReads.set(c, await this.loadListReadFacts(c, ceiling, invs));
      },
      clearReadList: (c: AuthorityExecutor) => { this.listReads.delete(c); },
    });
  }

  private async loadListReadFacts(c: AuthorityExecutor, ceiling: ActorContext, invs: readonly Readonly<AdmissionInvestigation>[]): Promise<ListReadFacts> {
    const kind = ceiling.principalKind ?? 'user', facts: ListReadFacts = { authenticationFailed: false, members: new Map(), live: new Set() };
    if (kind === 'service' && !ceiling.resourceBoundary) return facts;
    try { facts.current = await this.contexts.loadInvestigationActorFrom(c, ceiling.userId, kind, ceiling.sessionVersion, ceiling.requestId); }
    catch (e) { if (e instanceof ActorAuthenticationError) { facts.authenticationFailed = true; return facts; } throw e; }
    if (kind === 'user') {
      for (const m of await rows(c, `SELECT investigation_id, role FROM investigation_members WHERE user_id = ? AND (expires_at IS NULL OR expires_at > NOW()) FOR SHARE`, [facts.current.userId])) {
        if (m.role === 'operator' || m.role === 'viewer') facts.members.set(String(m.investigation_id), m.role);
      }
    }
    const needed: Record<keyof typeof TABLES, Set<number>> = { instance: new Set(), server: new Set(), network_device: new Set() };
    const perm = (req: string) => permission(facts.current!, req) && permission(ceiling, req);
    const globalInst = !ceiling.resourceBoundary && perm('instance:*');
    for (const inv of invs) {
      const role = inv.owner.id === facts.current.userId && inv.owner.kind === kind ? 'operator' : kind === 'user' ? facts.members.get(inv.id) : undefined;
      if (!role || !perm('chat:view') || (resolveInvestigationProfile(inv.profileId, inv.profileVersion).id === 'system' && !perm('config:view'))) continue;
      for (const ref of inv.resources) {
        if (!(ref.type in TABLES) || !Number.isSafeInteger(ref.id) || ref.id <= 0 || !canRead(facts.current, ref) || !canRead(ceiling, ref) || (ref.type === 'instance' && !facts.current.instanceScopes[ref.id] && !globalInst)) break;
        needed[ref.type].add(ref.id);
      }
    }
    for (const type of ['instance', 'server', 'network_device'] as const) {
      const ids = [...needed[type]];
      for (let off = 0; off < ids.length; off += 1000) {
        const chunk = ids.slice(off, off + 1000);
        for (const r of await rows(c, `SELECT id FROM ${TABLES[type]} WHERE id IN (${chunk.map(() => '?').join(',')}) AND lifecycle_state = 'available' FOR SHARE`, chunk)) facts.live.add(`${type}:${Number(r.id)}`);
      }
    }
    return facts;
  }

  async load(c: AuthorityExecutor, id: string): Promise<Readonly<AdmissionInvestigation>> {
    const [rec] = await rows(c, 'SELECT * FROM investigations WHERE id = ? FOR SHARE', [id]);
    if (!rec) throw invisible();
    const res = await rows(c, `SELECT resource_type, resource_id, role FROM investigation_resources WHERE investigation_id = ? ORDER BY resource_type, resource_id FOR SHARE`, [id]);
    return Object.freeze({
      id: rec.id, sessionId: rec.session_id, profileId: rec.profile_id, profileVersion: Number(rec.profile_version),
      scopeVersion: rec.scope_version, scopeRevision: Number(rec.scope_revision ?? 0), version: Number(rec.version),
      ...(rec.external_source === 'hertzbeat' ? { externalSource: 'hertzbeat' as const } : {}),
      lifecycle: rec.lifecycle, owner: Object.freeze({ kind: rec.owner_kind, id: Number(rec.owner_id) }),
      resources: Object.freeze(res.map(r => Object.freeze({ type: r.resource_type, id: Number(r.resource_id), role: r.role }))),
    });
  }

  async authorize(c: AuthorityExecutor, caller: ActorContext, inv: Readonly<AdmissionInvestigation>, action: InvestigationAction,
    contentResources: readonly Pick<InvestigationResource, 'type' | 'id'>[] = [], frozen?: InvestigationAuthoritySnapshot, facts?: ListReadFacts): Promise<InvestigationAuthority> {
    const ceiling = freezeInvestigationCaller(caller), kind = ceiling.principalKind ?? 'user';
    if (kind === 'service' && !ceiling.resourceBoundary) throw invisible();
    const useFacts = !(inv.scopeRevision ?? 0) && !!facts && action === 'read' && !frozen && !contentResources.length;
    let current: ActorContext;
    if (useFacts) { if (facts.authenticationFailed || !facts.current) throw invisible(); current = facts.current; }
    else {
      try { current = await this.contexts.loadInvestigationActorFrom(c, ceiling.userId, kind, ceiling.sessionVersion, ceiling.requestId); }
      catch (e) { if (e instanceof ActorAuthenticationError) throw invisible(); throw e; }
    }
    let role: 'operator' | 'viewer' | undefined;
    if (inv.owner.id === current.userId && inv.owner.kind === kind) role = 'operator';
    else if (action !== 'create' && kind === 'user') {
      role = useFacts ? facts.members.get(inv.id) : (await rows(c, `SELECT role FROM investigation_members WHERE investigation_id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > NOW()) FOR SHARE`, [inv.id, current.userId]))[0]?.role;
    }
    if (!role) throw invisible();
    const profile = resolveInvestigationProfile(inv.profileId, inv.profileVersion);
    if (frozen && (frozen.schemaVersion !== 1 || frozen.investigationId !== inv.id || frozen.sessionId !== inv.sessionId || frozen.actor.id !== current.userId
      || frozen.actor.kind !== kind || frozen.sessionVersion !== current.sessionVersion || frozen.profileId !== profile.id || frozen.profileVersion !== profile.version
      || frozen.profileHash !== investigationProfileHash(profile) || frozen.scopeVersion !== inv.scopeVersion)) throw invisible();
    const frozenActor = frozen ? { ...ceiling, permissions: frozen.permissions, instanceScopes: frozen.instanceScopes, resourceBoundary: frozen.resourceBoundary } : undefined;
    const permitted = (req: string) => permission(current, req) && permission(ceiling, req) && (!frozenActor || permission(frozenActor, req));
    const globalInstanceAccess = !ceiling.resourceBoundary && permission(current, 'instance:*') && permission(ceiling, 'instance:*') && (!frozen || frozen.globalInstanceAccess === true);
    if (!permitted(action === 'action-scope' ? 'operations:actions:view' : 'chat:view') || (profile.id === 'system' && !permitted('config:view')) || (inv.externalSource === 'hertzbeat' && !permitted('alert:view'))) throw invisible();
    const historical = (inv.scopeRevision ?? 0) > 0
      ? (await rows(c, 'SELECT resource_type,resource_id FROM investigation_scope_resources WHERE investigation_id=? FOR SHARE', [inv.id])).map(r => ({ type: r.resource_type, id: Number(r.resource_id) })) : [];
    for (const ref of [...inv.resources, ...contentResources, ...historical]) {
      if (!(ref.type in TABLES) || !Number.isSafeInteger(ref.id) || ref.id <= 0 || !canRead(current, ref) || !canRead(ceiling, ref)
        || (frozenActor && [...inv.resources, ...contentResources].some(r => r.type === ref.type && r.id === ref.id) && !canRead(frozenActor, ref))
        || (ref.type === 'instance' && !current.instanceScopes[ref.id] && !globalInstanceAccess)) throw invisible();
      if (useFacts ? !facts.live.has(`${ref.type}:${ref.id}`) : !(await rows(c, `SELECT id FROM ${TABLES[ref.type as keyof typeof TABLES]} WHERE id = ? AND lifecycle_state = 'available' FOR SHARE`, [ref.id])).length) throw invisible();
    }
    if (!['read', 'watch', 'content', 'action-scope'].includes(action) && role !== 'operator') throw forbidden();
    const tools = (action === 'action-scope' ? [] : profile.toolAllowlist).filter(name => {
      const s = getToolSecurityDefinition(name);
      return (!this.toolCeiling || this.toolCeiling.includes(name)) && !!s && s.audience === 'actor' && s.effect === 'read' && s.credentials !== 'read' && s.approval === 'never'
        && this.toolPolicy(name) && (!frozen || frozen.toolAllowlist.includes(name)) && s.permissions.every(permitted)
        && (!s.anyPermissions?.length || s.anyPermissions.some(permitted)) && (name !== 'get_server_alerts' || permitted('alert:view'));
    });
    const perms = new Set([
      ...(action === 'action-scope' ? [] : ['chat:view']), ...(profile.id === 'system' ? ['config:view'] : []),
      ...(inv.externalSource === 'hertzbeat' || tools.includes('get_server_alerts') ? ['alert:view'] : []),
      ...inv.resources.map(r => resourcePermission(r.type)), ...tools.flatMap(n => [...getToolSecurityDefinition(n)!.permissions]),
    ]);
    const boundary = Object.freeze({
      instanceIds: Object.freeze(inv.resources.filter(r => r.type === 'instance').map(r => r.id)),
      serverIds: Object.freeze(inv.resources.filter(r => r.type === 'server').map(r => r.id)),
      networkDeviceIds: Object.freeze(inv.resources.filter(r => r.type === 'network_device').map(r => r.id)),
    });
    return {
      investigation: inv, globalInstanceAccess, tools: Object.freeze(tools),
      actor: Object.freeze({ ...current, username: `investigation-actor-${current.userId}`, roles: Object.freeze([]), permissions: Object.freeze([...perms]), resourceBoundary: boundary, instanceScopes: Object.freeze(Object.fromEntries(boundary.instanceIds.map(id => [id, 'read-only' as const]))) }),
    };
  }

  freeze({ actor, investigation: inv, tools, globalInstanceAccess }: InvestigationAuthority): InvestigationAuthoritySnapshot {
    return Object.freeze({
      schemaVersion: 1, investigationId: inv.id, sessionId: inv.sessionId, actor: Object.freeze({ kind: actor.principalKind ?? 'user', id: actor.userId }),
      sessionVersion: actor.sessionVersion, permissions: actor.permissions, instanceScopes: actor.instanceScopes, globalInstanceAccess,
      resourceBoundary: actor.resourceBoundary!, profileId: inv.profileId, profileVersion: inv.profileVersion,
      profileHash: investigationProfileHash(resolveInvestigationProfile(inv.profileId, inv.profileVersion)), scopeVersion: inv.scopeVersion, toolAllowlist: tools,
    });
  }

  async authorizeTool(c: AuthorityExecutor, caller: ActorContext, inv: Readonly<AdmissionInvestigation>, frozen: InvestigationAuthoritySnapshot,
    tool: string, targets: readonly Pick<InvestigationResource, 'type' | 'id'>[]): Promise<InvestigationAuthority> {
    const auth = await this.authorize(c, caller, inv, 'continue', targets, frozen), sec = getToolSecurityDefinition(tool);
    if (!auth.tools.includes(tool) || !sec || targets.some(t => !inv.resources.some(r => r.type === t.type && r.id === t.id))
      || (sec.resourceTypes ? (!targets.length || targets.some(t => !sec.resourceTypes!.includes(t.type))) : (sec.resource in TABLES && (!targets.length || targets.some(t => t.type !== sec.resource))))) throw forbidden();
    return auth;
  }
}

export const investigationAuthorization = new InvestigationAuthorization();

export async function provisionInvestigationServiceIdentity(c: AuthorityExecutor, name: string): Promise<number> {
  const { INVESTIGATION_SERVICE_PREFIX, INVESTIGATION_SERVICE_PASSWORD } = await import('../auth/investigation-service-identity.js');
  if (!/^[a-z0-9-]{1,30}$/.test(name)) throw new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
  const username = `${INVESTIGATION_SERVICE_PREFIX}${name}`;
  await c.execute('INSERT INTO users (username, password_hash) VALUES (?, ?)', [username, INVESTIGATION_SERVICE_PASSWORD]);
  const [user] = await rows(c, 'SELECT id FROM users WHERE username = ? FOR SHARE', [username]);
  if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id) <= 0) throw forbidden();
  return Number(user.id);
}
