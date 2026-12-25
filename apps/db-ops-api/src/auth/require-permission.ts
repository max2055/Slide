export function requirePermission(...requiredCodes: string[]) {
  return async (request: any, reply: any) => {
    const user = (request as any).user;
    if (!user) return reply.code(401).send({ error: '请先登录' });
    const userPermissions = new Set<string>(Array.isArray(user.permissions) ? user.permissions : []);
    const isAdmin = user.username?.toLowerCase?.() === 'admin' || user.roles?.includes?.('admin') === true;
    if (!isAdmin && !requiredCodes.some(code => hasPermission(userPermissions, code))) {
      return reply.code(403).send({ error: '权限不足' });
    }
  };
}

export function hasPermission(userPermissions: Set<string>, requiredCode: string): boolean {
  if (userPermissions.has(requiredCode) || userPermissions.has('*')) return true;
  const colonIdx = requiredCode.indexOf(':');
  return colonIdx !== -1 && (
    userPermissions.has(`${requiredCode.substring(0, colonIdx)}:*`) ||
    userPermissions.has(`*:${requiredCode.substring(colonIdx + 1)}`)
  );
}
