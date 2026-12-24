/**
 * RBAC 管理 API 路由（/api/v1/rbac/*，所有端点均要求 admin:* 权限）
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { RbacService } from './rbac-service.js';
import { requirePermission } from './require-permission.js';

const rbacService = new RbacService();

function isPositiveId(value: unknown): boolean {
  return (typeof value === 'number' || (typeof value === 'string' && /^[0-9]+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

// Run after authentication/authorization, before destructuring or accessing storage.
async function validateRbacInput(request: FastifyRequest, reply: FastifyReply) {
  for (const [name, value] of Object.entries(request.params ?? {})) {
    if (!isPositiveId(value)) return reply.code(400).send({ error: `${name} 必须为正安全整数` });
  }
  if (request.method === 'POST' || request.method === 'PUT') {
    const body = request.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(body))) {
      return reply.code(400).send({ error: '请求体必须为 JSON 对象' });
    }
  }
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function validDescription(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.length <= 255);
}

function sendResult(reply: FastifyReply, result: { success: boolean; error?: string }, okCode = 200) {
  return result.success ? reply.code(okCode).send(result) : reply.code(400).send({ error: result.error });
}

export async function rbacApiRoutes(fastify: FastifyInstance, _options: any) {
  const verifyToken = (fastify as any).verifyToken;

  fastify.register(async function rbacScope(app) {
    const preHandler = [verifyToken, requirePermission('admin:*'), validateRbacInput];
    const adminRoute = (
      method: 'GET' | 'POST' | 'PUT' | 'DELETE',
      url: string,
      handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
    ) => {
      app.route({
        method,
        url,
        preHandler,
        handler: async (request, reply) => {
          try {
            return await handler(request, reply);
          } catch (error: any) {
            return reply.code(500).send({ error: error.message });
          }
        },
      });
    };

    // Roles
    adminRoute('GET', '/roles', async (_req, reply) => reply.send(await rbacService.listRoles()));

    adminRoute('POST', '/roles', async (request, reply) => {
      const { name, description } = request.body as { name: string; description?: string };
      if (!validText(name, 50)) return reply.code(400).send({ error: '角色名称为必填项，长度 1-50 字符' });
      if (!validDescription(description)) return reply.code(400).send({ error: '描述必须为不超过 255 字符的字符串或 null' });
      return sendResult(reply, await rbacService.createRole(name, description), 201);
    });

    adminRoute('GET', '/roles/:id', async (request, reply) => {
      const role = await rbacService.getRole(Number((request.params as any).id));
      return role ? reply.send(role) : reply.code(404).send({ error: '角色不存在' });
    });

    adminRoute('PUT', '/roles/:id', async (request, reply) => {
      const { name, description } = request.body as { name?: string; description?: string };
      if (name !== undefined && !validText(name, 50)) return reply.code(400).send({ error: '角色名称长度为 1-50 字符' });
      if (!validDescription(description)) return reply.code(400).send({ error: '描述必须为不超过 255 字符的字符串或 null' });
      return sendResult(reply, await rbacService.updateRole(Number((request.params as any).id), { name, description }));
    });

    adminRoute('DELETE', '/roles/:id', async (request, reply) =>
      sendResult(reply, await rbacService.deleteRole(Number((request.params as any).id))));

    // Permissions
    adminRoute('GET', '/permissions', async (request, reply) =>
      reply.send(await rbacService.listPermissions((request.query as { resource?: string }).resource)));

    adminRoute('POST', '/permissions', async (request, reply) => {
      const { code, name, resource, action, description } = request.body as {
        code: string; name: string; resource: string; action: string; description?: string;
      };
      if (!validText(code, 100) || !/^[a-z_]+:[a-z_]+$/.test(code)) {
        return reply.code(400).send({ error: '权限代码格式必须为 resource:action（如 instance:view）' });
      }
      if (!validText(name, 100) || !validText(resource, 50) || !validText(action, 50)) {
        return reply.code(400).send({ error: '权限名称、resource、action 为必填字符串，长度分别为 1-100、1-50、1-50 字符' });
      }
      if (code !== `${resource}:${action}`) return reply.code(400).send({ error: '权限代码必须与 resource:action 一致' });
      if (!validDescription(description)) return reply.code(400).send({ error: '描述必须为不超过 255 字符的字符串或 null' });
      return sendResult(reply, await rbacService.createPermission(code, name, resource, action, description), 201);
    });

    adminRoute('DELETE', '/permissions/:id', async (request, reply) =>
      sendResult(reply, await rbacService.deletePermission(Number((request.params as any).id))));

    // Role-Permission assignment
    adminRoute('POST', '/roles/:roleId/permissions', async (request, reply) => {
      const { permissionId } = request.body as { permissionId: number };
      if (!isPositiveId(permissionId)) return reply.code(400).send({ error: 'permissionId 必须为正安全整数' });
      return sendResult(reply, await rbacService.assignPermissionToRole(Number((request.params as any).roleId), Number(permissionId)), 201);
    });

    adminRoute('DELETE', '/roles/:roleId/permissions/:permissionId', async (request, reply) => {
      const { roleId, permissionId } = request.params as any;
      return sendResult(reply, await rbacService.revokePermissionFromRole(Number(roleId), Number(permissionId)));
    });

    app.get('/roles/:roleId/permissions', { preHandler }, async (request, reply) => {
      try {
        return reply.send(await rbacService.getRolePermissions(Number((request.params as any).roleId), { strict: true }));
      } catch {
        return reply.code(503).send({ error: '角色权限读取失败，请稍后重试' });
      }
    });

    // User-Role & Instance permissions
    const userPath = (suffix: string) => `/${'users'}/${suffix}`;

    app.put(userPath(':userId/roles'), { preHandler }, async (request, reply) => {
      const { roleIds, expectedRoleIds } = request.body as { roleIds: unknown; expectedRoleIds: unknown };
      const validIds = (ids: unknown): ids is number[] => Array.isArray(ids)
        && ids.every(id => typeof id === 'number' && isPositiveId(id)) && new Set(ids).size === ids.length;
      if (!validIds(roleIds) || !validIds(expectedRoleIds)) {
        return reply.code(400).send({ error: 'roleIds 和 expectedRoleIds 必须为无重复的正安全整数数组' });
      }
      const result = await rbacService.replaceUserRoles(Number((request.params as { userId: string }).userId), roleIds, expectedRoleIds);
      return reply.code(result.success ? 200 : result.conflict ? 409 : 400).send(result);
    });

    adminRoute('POST', userPath(':userId/roles'), async (request, reply) => {
      const { roleId } = request.body as { roleId: number };
      if (!isPositiveId(roleId)) return reply.code(400).send({ error: 'roleId 必须为正安全整数' });
      return sendResult(reply, await rbacService.assignRoleToUser(Number((request.params as any).userId), Number(roleId)), 201);
    });

    adminRoute('DELETE', userPath(':userId/roles/:roleId'), async (request, reply) => {
      const { userId, roleId } = request.params as any;
      return sendResult(reply, await rbacService.revokeRoleFromUser(Number(userId), Number(roleId)));
    });

    adminRoute('GET', userPath(':userId/roles'), async (request, reply) =>
      reply.send(await rbacService.getUserRoles(Number((request.params as any).userId))));

    adminRoute('POST', userPath(':userId/instances'), async (request, reply) => {
      const { instanceId, accessLevel } = request.body as { instanceId: number; accessLevel?: string };
      if (!isPositiveId(instanceId)) return reply.code(400).send({ error: 'instanceId 必须为正安全整数' });
      if (accessLevel && !['read-only', 'read-write', 'admin'].includes(accessLevel)) {
        return reply.code(400).send({ error: 'accessLevel 必须为 read-only/read-write/admin 之一' });
      }
      return sendResult(reply, await rbacService.grantInstanceAccess(Number((request.params as any).userId), Number(instanceId), accessLevel || 'read-only'), 201);
    });

    adminRoute('DELETE', userPath(':userId/instances/:instanceId'), async (request, reply) => {
      const { userId, instanceId } = request.params as any;
      return sendResult(reply, await rbacService.revokeInstanceAccess(Number(userId), Number(instanceId)));
    });

    app.get(userPath(':userId/instances'), { preHandler }, async (request, reply) => {
      try {
        return reply.send(await rbacService.getUserInstanceAccess(Number((request.params as any).userId), { strict: true }));
      } catch {
        return reply.code(503).send({ error: '用户实例权限读取失败，请稍后重试' });
      }
    });
  }, { prefix: '/api/v1/rbac' });
}
