export type AccessLevel = 'read-only' | 'read-write' | 'admin';

const ACCESS_LEVEL_HIERARCHY: Record<AccessLevel, number> = { 'read-only': 0, 'read-write': 1, admin: 2 };

type InstanceScopedActor = {
  permissions?: readonly string[];
  roles?: readonly string[];
  instanceScopes?: Readonly<Record<number, AccessLevel>>;
  resourceBoundary?: { readonly instanceIds: readonly number[] };
};

function hasGlobalInstancePermission(actor: InstanceScopedActor | null | undefined): boolean {
  const perms = new Set(Array.isArray(actor?.permissions) ? actor.permissions : []);
  return perms.has('*') || perms.has('instance:*') || actor?.roles?.includes('admin') === true;
}

export const hasUnrestrictedInstanceAccess = (actor: InstanceScopedActor | null | undefined): boolean =>
  !actor?.resourceBoundary && hasGlobalInstancePermission(actor);

export function getAccessibleInstanceIds(actor: InstanceScopedActor | null | undefined): number[] | null {
  if (hasUnrestrictedInstanceAccess(actor)) return null;
  const candidates = hasGlobalInstancePermission(actor) ? actor!.resourceBoundary!.instanceIds : Object.keys(actor?.instanceScopes ?? {}).map(Number);
  return [...new Set(candidates)].filter(id => hasInstanceAccess(actor, id)).sort((a, b) => a - b);
}

export function hasInstanceAccess(actor: InstanceScopedActor | null | undefined, instanceId: number, minLevel: AccessLevel = 'read-only'): boolean {
  if (!actor || !Number.isSafeInteger(instanceId) || instanceId <= 0) return false;
  if (actor.resourceBoundary && !actor.resourceBoundary.instanceIds.includes(instanceId)) return false;
  if (hasGlobalInstancePermission(actor)) return true;
  const accessLevel = actor.instanceScopes?.[instanceId];
  return Boolean(accessLevel) && ACCESS_LEVEL_HIERARCHY[accessLevel!] >= ACCESS_LEVEL_HIERARCHY[minLevel];
}

export function filterByInstanceAccess<T>(actor: InstanceScopedActor | null | undefined, rows: readonly T[], instanceIdOf: (row: T) => number | null | undefined): T[] {
  return rows.filter(row => { const id = instanceIdOf(row); return id == null || hasInstanceAccess(actor, Number(id)); });
}

export function requireInstanceAccess(minLevel?: AccessLevel) {
  return async (request: any, reply: any) => {
    const user = (request as any).user;
    if (!user) return reply.code(401).send({ error: '请先登录' });
    const instanceId = request.params?.id || request.params?.instanceId;
    if (!instanceId) {
      if (request.body?.instanceId !== undefined) console.warn('[rbac] 发现 request.body.instanceId 但 request.params.id 缺失:', 'body.instanceId =', request.body.instanceId, '- 实例 ID 必须来自 URL params');
      return reply.code(400).send({ error: '缺少实例 ID' });
    }
    const numericId = Number(instanceId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return reply.code(400).send({ error: '无效的实例 ID' });
    if (!hasInstanceAccess(user, numericId)) return reply.code(403).send({ error: '无权访问该实例' });
    if (minLevel && !hasInstanceAccess(user, numericId, minLevel)) return reply.code(403).send({ error: '权限不足，需要 ' + minLevel + ' 级别' });
  };
}

export function requireUnrestrictedInstanceAccess() {
  return async (request: any, reply: any) => {
    if (!request.user) return reply.code(401).send({ error: '请先登录' });
    if (!hasUnrestrictedInstanceAccess(request.user)) return reply.code(403).send({ error: '该操作需要不受限的实例管理权限' });
  };
}
