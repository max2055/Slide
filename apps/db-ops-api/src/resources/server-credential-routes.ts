import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { actorContextService, ActorAuthenticationError, type ActorContext } from '../auth/actor-context.js';
import { hasPermission, requirePermission } from '../auth/require-permission.js';
import { auditLogManager } from '../audit/audit-log.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { sensitiveOperationRateLimitConfig } from '../security/http-security.js';
import { recordSshTrustRequest } from '../security/ssh-trust-audit.js';
import { effectiveKeySshTrustMode } from '../security/ssh-host-key.js';
import { serverDatabaseService, type DecryptedCredentials, type ServerRow } from '../server-database-service.js';
import { strictBody } from '../utils/strict-body.js';

const AUTH_TYPES = new Set(['password', 'key']);
const SSH_TRUST_MODES = new Set(['pinned', 'insecure', 'pending']);
const TEST_CONNECTION_FIELDS: string[] = [
  'host', 'port', 'credential_type', 'credential_username', 'credential_value', 'host_key_fingerprint', 'ssh_trust_mode',
];

export interface ServerCredentialRouteDeps {
  serverService?: Pick<typeof serverDatabaseService, 'getServerById' | 'getDecryptedCredentials' | 'testConnection'>;
  revalidateActor?: (actor: ActorContext, requestId?: string) => Promise<ActorContext>;
  recordSshTrust?: typeof recordSshTrustRequest;
  audit?: Pick<typeof auditLogManager, 'logSystemOperation'>;
}

function parseServerId(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function parseStrictPort(raw: unknown): number | null {
  let port: number;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return null;
    port = raw;
  } else if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) {
    port = Number(raw);
  } else {
    return null;
  }
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function canManageServerResource(actor: ActorContext, serverId: number): boolean {
  if (!hasPermission(new Set(actor.permissions), 'servers:manage')) return false;
  if (actor.resourceBoundary && !actor.resourceBoundary.serverIds.includes(serverId)) return false;
  return true;
}

async function revalidateServerManage(
  request: FastifyRequest,
  reply: FastifyReply,
  serverId: number,
  revalidateActor: (actor: ActorContext, requestId?: string) => Promise<ActorContext>,
): Promise<ActorContext | null> {
  try {
    const actor = (request as FastifyRequest & { user: ActorContext }).user;
    const current = await revalidateActor(actor, String(request.id));
    if (!canManageServerResource(current, serverId)) {
      reply.code(403).send({ error: '无权管理该服务器' });
      return null;
    }
    return current;
  } catch (error) {
    if (error instanceof ActorAuthenticationError) reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
    else reply.code(503).send({ error: 'PLATFORM_UNAVAILABLE' });
    return null;
  }
}

function resolveSavedSecret(server: Pick<ServerRow, 'credential_type'>, creds: DecryptedCredentials | null): string | undefined {
  if (!creds) return undefined;
  const value = server.credential_type === 'password' ? creds.password : creds.privateKey;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export async function registerServerCredentialRoutes(
  fastify: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  deps: ServerCredentialRouteDeps = {},
): Promise<void> {
  const serverService = deps.serverService ?? serverDatabaseService;
  const revalidateActor = deps.revalidateActor ?? ((actor, requestId) => actorContextService.revalidateActor(actor, requestId));
  const recordSshTrust = deps.recordSshTrust ?? recordSshTrustRequest;
  const audit = deps.audit ?? auditLogManager;

  fastify.post('/api/servers/:id/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('servers:manage')],
  }, async (request, reply) => {
    const serverId = parseServerId((request.params as { id?: unknown })?.id);
    if (serverId === null) return reply.code(400).send({ success: false, error: '无效的服务器 ID' });
    const initialActor = (request as FastifyRequest & { user: ActorContext }).user;
    if (!canManageServerResource(initialActor, serverId)) return reply.code(403).send({ success: false, error: '无权管理该服务器' });

    let body: Record<string, unknown> = {};
    if (request.body !== undefined) {
      const check = strictBody(request.body as Record<string, unknown>, TEST_CONNECTION_FIELDS, 'POST /api/servers/:id/test-connection');
      if (check.error) return reply.code(400).send({ success: false, ...check.error });
      body = check.body;
    }

    if (body.host !== undefined && (typeof body.host !== 'string' || !body.host.trim())) {
      return reply.code(400).send({ success: false, error: 'host 必须为非空字符串' });
    }
    let parsedPort: number | undefined;
    if (body.port !== undefined) {
      const strictPort = parseStrictPort(body.port);
      if (strictPort === null) {
        return reply.code(400).send({ success: false, error: 'port 必须为 1-65535 的整数' });
      }
      parsedPort = strictPort;
    }
    if (body.credential_type !== undefined && (typeof body.credential_type !== 'string' || !AUTH_TYPES.has(body.credential_type))) {
      return reply.code(400).send({ success: false, error: 'credential_type 必须为 password 或 key' });
    }
    if (body.credential_username !== undefined && typeof body.credential_username !== 'string') {
      return reply.code(400).send({ success: false, error: 'credential_username 必须为字符串' });
    }
    if (body.credential_value !== undefined && typeof body.credential_value !== 'string') {
      return reply.code(400).send({ success: false, error: 'credential_value 必须为字符串' });
    }
    if (body.host_key_fingerprint !== undefined && typeof body.host_key_fingerprint !== 'string') {
      return reply.code(400).send({ success: false, error: 'host_key_fingerprint 必须为字符串' });
    }
    if (body.ssh_trust_mode !== undefined && (typeof body.ssh_trust_mode !== 'string' || !SSH_TRUST_MODES.has(body.ssh_trust_mode))) {
      return reply.code(400).send({ success: false, error: 'ssh_trust_mode 必须为 pinned、insecure 或 pending' });
    }

    try {
      const server = await serverService.getServerById(serverId);
      const liveActor = await revalidateServerManage(request, reply, serverId, revalidateActor);
      if (!liveActor) return reply;
      if (!server) return reply.code(404).send({ success: false, error: '服务器不存在' });

      const providedHost = typeof body.host === 'string' ? body.host.trim() : undefined;
      const providedPort = parsedPort;
      const providedType = typeof body.credential_type === 'string' ? (body.credential_type as 'password' | 'key') : undefined;
      const providedUsername = typeof body.credential_username === 'string' && body.credential_username.trim() ? body.credential_username.trim() : undefined;
      const providedValue = typeof body.credential_value === 'string' && body.credential_value.length > 0 ? body.credential_value : undefined;

      const hostChanged = providedHost !== undefined && providedHost.toLowerCase() !== server.host.trim().toLowerCase();
      const portChanged = providedPort !== undefined && providedPort !== Number(server.port);
      const targetChanged = hostChanged || portChanged;

      const effectiveHost = providedHost ?? server.host;
      const effectivePort = providedPort ?? Number(server.port);
      const effectiveType = providedType ?? server.credential_type;
      const requestedFingerprint = typeof body.host_key_fingerprint === 'string' ? body.host_key_fingerprint.trim() : undefined;
      const requestedTrustMode = typeof body.ssh_trust_mode === 'string' ? body.ssh_trust_mode : undefined;
      const savedFingerprint = server.host_key_fingerprint?.trim() || undefined;
      const savedTrustMode = server.ssh_trust_mode ?? undefined;

      let effectiveFingerprint: string | undefined;
      let effectiveTrustMode: string | undefined;
      let effectiveUsername = providedUsername;
      let effectiveValue = providedValue;

      if (effectiveValue === undefined) {
        // Never transmit stored credentials to a modified host/port or mismatched auth type.
        if (targetChanged) {
          return reply.code(400).send({ success: false, error: '修改主机地址或端口后，请重新输入凭据再测试连接' });
        }
        if (providedType !== undefined && providedType !== server.credential_type) {
          return reply.code(400).send({ success: false, error: '切换 SSH 认证方式后，请重新输入新凭据再测试连接' });
        }
        // Never allow downgrading host-key trust policy while reusing saved credentials.
        if (savedFingerprint && requestedFingerprint !== undefined && requestedFingerprint !== savedFingerprint) {
          return reply.code(400).send({ success: false, error: '修改或清空已固定的 SSH 主机指纹后，请重新输入凭据再测试连接' });
        }
        if (requestedTrustMode === 'insecure' && savedTrustMode !== 'insecure') {
          return reply.code(400).send({ success: false, error: '降级 SSH 主机信任策略后，请重新输入凭据再测试连接' });
        }
        effectiveFingerprint = requestedFingerprint !== undefined && requestedFingerprint.length > 0
          ? requestedFingerprint
          : savedFingerprint;
        effectiveTrustMode = requestedTrustMode ?? savedTrustMode;

        let stored: DecryptedCredentials | null;
        try {
          stored = await serverService.getDecryptedCredentials(serverId);
        } catch (error) {
          if (error instanceof CredentialRotationRequiredError) {
            return reply.code(400).send({ success: false, error: '已保存的凭据需要轮换，请重新输入凭据再测试连接' });
          }
          return reply.code(400).send({ success: false, error: '已保存的凭据不可用，请重新输入凭据' });
        }
        effectiveValue = resolveSavedSecret(server, stored);
        effectiveUsername ??= stored?.username?.trim() || undefined;
        if (!effectiveValue) {
          return reply.code(400).send({ success: false, error: '已保存的凭据不可用或未配置，请重新输入凭据' });
        }
      } else {
        // When probing a new host/port with freshly supplied credentials, never inherit the old server's host-key policy.
        effectiveFingerprint = targetChanged
          ? (requestedFingerprint && requestedFingerprint.length > 0 ? requestedFingerprint : undefined)
          : (requestedFingerprint !== undefined ? (requestedFingerprint.length > 0 ? requestedFingerprint : undefined) : savedFingerprint);
        effectiveTrustMode = targetChanged
          ? requestedTrustMode
          : (requestedTrustMode ?? savedTrustMode);
        if (!effectiveUsername) {
          try {
            const stored = await serverService.getDecryptedCredentials(serverId);
            effectiveUsername = stored?.username?.trim() || undefined;
          } catch { /* require explicit username below */ }
        }
      }

      if (!effectiveUsername) {
        return reply.code(400).send({ success: false, error: '请先填写 SSH 用户名' });
      }

      if (effectiveType === 'key') {
        await recordSshTrust(liveActor.userId, 'server_probe', effectiveHost, effectiveKeySshTrustMode(effectiveTrustMode, effectiveFingerprint));
      }
      return reply.send(await serverService.testConnection(
        effectiveHost,
        effectivePort,
        effectiveType,
        effectiveValue,
        effectiveUsername,
        effectiveFingerprint,
        effectiveTrustMode,
      ));
    } catch (error: unknown) {
      if (error instanceof Error && error.message === 'SSH_TRUST_AUDIT_UNAVAILABLE') {
        return reply.code(503).send({ success: false, error: 'SSH_TRUST_AUDIT_UNAVAILABLE' });
      }
      return reply.code(500).send({ success: false, error: '测试连接失败，请稍后重试' });
    }
  });

  fastify.post('/api/servers/:id/reveal-credential', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('servers:manage')],
  }, async (request, reply) => {
    void reply.header('Cache-Control', 'private, no-store');
    void reply.header('Pragma', 'no-cache');

    const serverId = parseServerId((request.params as { id?: unknown })?.id);
    if (serverId === null) return reply.code(400).send({ error: '无效的服务器 ID' });
    const initialActor = (request as FastifyRequest & { user: ActorContext }).user;
    if (!canManageServerResource(initialActor, serverId)) return reply.code(403).send({ error: '无权查看该服务器凭据' });

    if (request.body !== undefined) {
      const check = strictBody(request.body as Record<string, unknown>, [], 'POST /api/servers/:id/reveal-credential');
      if (check.error) return reply.code(400).send(check.error);
    }

    try {
      const server = await serverService.getServerById(serverId);
      const liveActor = await revalidateServerManage(request, reply, serverId, revalidateActor);
      if (!liveActor) return reply;
      if (!server) return reply.code(404).send({ error: '服务器不存在', code: 'SERVER_NOT_FOUND' });
      if (server.credential_type !== 'password') {
        return reply.code(403).send({ error: '不支持查看已保存的 SSH 私钥', code: 'CREDENTIAL_REVEAL_UNSUPPORTED' });
      }
      if (!server.credential_encrypted || !server.credential_encrypted.trim()) {
        return reply.code(404).send({ error: '该服务器尚未保存凭据', code: 'CREDENTIAL_NOT_SAVED' });
      }

      let creds: DecryptedCredentials | null;
      try {
        creds = await serverService.getDecryptedCredentials(serverId);
      } catch (error) {
        if (error instanceof CredentialRotationRequiredError) {
          return reply.code(409).send({ error: '已保存的凭据需要轮换，请重新录入并保存', code: 'CREDENTIAL_ROTATION_REQUIRED' });
        }
        return reply.code(409).send({ error: '已保存的凭据不可用，请重新录入并保存', code: 'SERVER_CREDENTIALS_INVALID' });
      }

      const secret = resolveSavedSecret(server, creds);
      if (!creds || !secret) {
        return reply.code(409).send({ error: '已保存的凭据不可用，请重新录入并保存', code: 'SERVER_CREDENTIALS_INVALID' });
      }

      // Fail closed: never return plaintext credentials unless audit persistence succeeds.
      try {
        await audit.logSystemOperation({
          userId: String(liveActor.userId),
          username: liveActor.username,
          method: 'POST',
          route: '/api/servers/:id/reveal-credential',
          statusCode: 200,
          resourceType: 'server',
          resourceId: String(serverId),
          requestId: String(request.id),
          clientIp: request.ip,
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
        });
      } catch {
        return reply.code(503).send({ error: 'SSH_CREDENTIAL_READ_FAILED' });
      }

      return reply.send({
        credential_type: server.credential_type,
        credential_username: creds.username,
        credential_value: secret,
      });
    } catch {
      return reply.code(503).send({ error: 'SSH_CREDENTIAL_READ_FAILED' });
    }
  });
}
