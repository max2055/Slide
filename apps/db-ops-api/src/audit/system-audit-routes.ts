import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission, requirePermission } from '../auth/require-permission.js';
import { canReadResource } from '../resources/resource-service.js';
import { RefSchema } from '../resources/policy-primitives.js';
import { auditLogManager, type AuditEventType, type AuditLogManager, type AuditLogQuery } from './audit-log.js';

type VerifyToken = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const QUERYABLE_EVENT_TYPES = new Set<AuditEventType>([
  'tool_call', 'approval_request', 'approval_approved', 'approval_rejected', 'approval_expired',
  'login', 'logout', 'config_change', 'user_change', 'instance_change',
  'config_backup_access', 'permission_denied', 'system_operation',
]);

const parseTimestamp = (v: unknown): number | undefined => {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 64) return NaN;
  const ts = Date.parse(v);
  return Number.isFinite(ts) ? ts : NaN;
};
const parseInteger = (v: unknown, fallback: number, min: number, max: number): number => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : NaN;
};

function resourceFromRequest(request: FastifyRequest, route: string): { resourceType?: string; resourceId?: string } {
  const segs = route.split('/').filter(Boolean);
  const family = segs[0] === 'api' ? segs[1] : segs[0];
  const resourceType = family === 'database' && segs[2] === 'instances' ? 'instance' : family === 'servers' ? 'server' : family === 'network-devices' ? 'network_device' : family;
  const params = request.params as Record<string, unknown> | undefined;
  if (family === 'metrics' && params && ['instance', 'server', 'network_device'].includes(String(params.type)) && /^[1-9]\d*$/.test(String(params.id)) && Number.isSafeInteger(Number(params.id))) {
    return { resourceType: String(params.type), resourceId: String(params.id) };
  }
  const rv = params && Object.values(params).find(v => typeof v === 'string' || typeof v === 'number');
  return { resourceType, resourceId: rv === undefined ? undefined : String(rv).slice(0, 255) };
}

export async function registerSystemAuditRoutes(fastify: FastifyInstance, verifyToken: VerifyToken, manager: AuditLogManager = auditLogManager): Promise<void> {
  fastify.addHook('onResponse', async (request, reply) => {
    if (!MUTATION_METHODS.has(request.method)) return;
    const actor = (request as FastifyRequest & { user?: ActorContext }).user;
    const route = request.routeOptions.url || request.url.split('?')[0] || '/api';
    if (!actor || !route.startsWith('/api/')) return;
    try {
      await manager.logSystemOperation({
        userId: String(actor.userId), username: actor.username, method: request.method, route, statusCode: reply.statusCode,
        ...resourceFromRequest(request, route), requestId: String(request.id), clientIp: request.ip,
        userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
      });
    } catch (error) { console.error('[SystemAudit] Failed to persist operation:', error); }
  });

  fastify.get('/api/audit/logs', { preHandler: [verifyToken, requirePermission('audit:view')] }, async (request, reply) => {
    const q = request.query as Record<string, unknown>;
    const startTime = parseTimestamp(q.startTime), endTime = parseTimestamp(q.endTime);
    const limit = parseInteger(q.limit, 25, 1, 200), offset = parseInteger(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const keyword = typeof q.keyword === 'string' ? q.keyword.trim() : '';
    const hasApprovalScope = q.approvalRequestId !== undefined || q.operationId !== undefined;
    const approvalRequestId = typeof q.approvalRequestId === 'string' && /^[1-9]\d*$/.test(q.approvalRequestId) ? Number(q.approvalRequestId) : NaN;
    const operationId = typeof q.operationId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(q.operationId) ? q.operationId : undefined;

    if ((q.eventType !== undefined && (typeof q.eventType !== 'string' || !QUERYABLE_EVENT_TYPES.has(q.eventType as AuditEventType)))
      || (q.result !== undefined && q.result !== 'success' && q.result !== 'failure' && q.result !== 'pending')
      || (q.requestCategory !== undefined && q.requestCategory !== 'business' && q.requestCategory !== 'background')
      || Number.isNaN(startTime) || Number.isNaN(endTime) || Number.isNaN(limit) || Number.isNaN(offset)
      || keyword.length > 200 || (startTime !== undefined && endTime !== undefined && startTime > endTime)) {
      return reply.code(400).send({ error: '审计查询参数无效' });
    }
    let resource: { type: 'instance' | 'server' | 'network_device'; id: number } | null = null;
    if (q.resource !== undefined) {
      const m = typeof q.resource === 'string' ? /^(instance|server|network_device):([1-9]\d*)$/.exec(q.resource) : null;
      const parsed = RefSchema.safeParse(m ? { type: m[1], id: Number(m[2]) } : null);
      if (!parsed.success) return reply.code(400).send({ error: '审计资源参数无效' });
      resource = parsed.data;
    }
    if (hasApprovalScope && (resource?.type !== 'instance' || !Number.isSafeInteger(approvalRequestId) || !operationId || q.eventType !== undefined)) {
      return reply.code(400).send({ error: '审批审计范围无效' });
    }
    const canReadAuditScope = async () => {
      if (!resource) return true;
      const actor = await actorContextService.revalidateActor((request as any).user, request.id);
      const perms = new Set(actor.permissions);
      return hasPermission(perms, 'audit:view') && (!hasApprovalScope || hasPermission(perms, 'approval:view')) && canReadResource(actor, resource);
    };
    if (!await canReadAuditScope()) return reply.code(403).send({ error: '无权访问该资源审计' });
    const { entries, total } = await manager.query({
      ...(resource ? { resourceType: resource.type, resourceId: String(resource.id) } : {}),
      ...(operationId ? { approvedSql: { requestId: approvalRequestId, operationId } } : {}),
      eventType: hasApprovalScope ? 'sql_execution' : q.eventType as AuditEventType | undefined,
      result: q.result as AuditLogQuery['result'], requestCategory: q.requestCategory as AuditLogQuery['requestCategory'],
      startTime, endTime, search: keyword || undefined, limit, offset,
    });
    if (!await canReadAuditScope()) return reply.code(403).send({ error: '无权访问该资源审计' });
    return reply.send({ items: entries, total, limit, offset });
  });
}
