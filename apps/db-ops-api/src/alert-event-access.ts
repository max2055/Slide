import { ActorAuthenticationError, actorContextService, type ActorContext } from './auth/actor-context.js';
import { hasInstanceAccess, getAccessibleInstanceIds } from './auth/require-instance-access.js';
import { hasPermission, requirePermission } from './auth/require-permission.js';
import { dbConnection } from './db-connection.js';
import { canReadResource, canManageResource } from './resources/resource-service.js';
import { RefSchema } from './resources/policy-primitives.js';
import { alertEventService } from './alert-event-service.js';
import { SLIDE_MONITORING_CUTOVER } from './monitoring/hertzbeat/cutover.js';
import type { RowDataPacket } from 'mysql2/promise';
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { EventInvestigationAccessError, readEventInvestigations } from './alert-event-investigations.js';
import { MAX_EVENT_INVESTIGATION_IDS } from './contracts/event-investigation.js';
const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);

function hasResourceScopePermission(actor: ActorContext, permission: 'servers:view' | 'network_devices:view') {
  const [resource] = permission.split(':');
  return actor.permissions.includes('*')
    || actor.permissions.includes(permission)
    || actor.permissions.includes(`${resource}:*`);
}

export function hasEventResourceAccess(
  actor: ActorContext,
  event: { instance_id: number | null; server_id?: number | null; network_device_id?: number | null },
  episode: unknown,
  write = false,
) {
  if (episode !== null && episode !== undefined) {
    const r = parse(episode).resource;
    const ref = RefSchema.parse({ ...r, id: Number(r.id) });
    return write ? canManageResource(actor, ref) : canReadResource(actor, ref);
  }
  const targets = [
    event.instance_id !== null && event.instance_id !== undefined ? 'instance' : null,
    event.server_id !== null && event.server_id !== undefined ? 'server' : null,
    event.network_device_id !== null && event.network_device_id !== undefined ? 'network_device' : null,
  ].filter(Boolean);
  if (targets.length !== 1) return false;
  if (event.instance_id !== null && event.instance_id !== undefined) {
    return hasInstanceAccess(actor, Number(event.instance_id), write ? 'read-write' : 'read-only');
  }
  const ref = event.server_id !== null && event.server_id !== undefined
    ? { type: 'server' as const, id: Number(event.server_id) }
    : { type: 'network_device' as const, id: Number(event.network_device_id) };
  return write ? canManageResource(actor, ref) : canReadResource(actor, ref);
}

export async function eventResourceAccess(actor: ActorContext, event: any, write = false) {
  const pool = dbConnection.getPool();
  if (!pool) return false;
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT payload FROM metric_trigger_episodes WHERE event_id=?',
    [event.id],
  );
  return hasEventResourceAccess(actor, event, rows[0]?.payload, write);
}
export async function requireEventAccess(
  request: any,
  reply: any,
  id: number,
  level = 'read-only',
  options?: { identityOnly?: boolean },
) {
  const actor = await actorContextService.revalidateActor(request.user, request.id);
  let event: any;
  try {
    event = options?.identityOnly
      ? await alertEventService.getEventIdentityById(id)
      : await alertEventService.getEventById(id, { strict: true });
  } catch {
    reply.code(503).send({ error: options?.identityOnly ? 'EVENT_LOGS_UNAVAILABLE' : 'EVENT_READ_UNAVAILABLE' });
    return null;
  }
  if (!event) {
    reply.code(404).send({ error: '事件未找到' });
    return null;
  }
  let allowed = false;
  try {
    allowed = await eventResourceAccess(actor, event, level === 'read-write');
  } catch {
    reply.code(503).send({ error: options?.identityOnly ? 'EVENT_LOGS_UNAVAILABLE' : 'EVENT_READ_UNAVAILABLE' });
    return null;
  }
  if (!allowed) {
    reply.code(404).send({ error: '事件未找到' });
    return null;
  }
  return event;
}
async function scope(actor: ActorContext) {
  const pool = dbConnection.getPool();
  if (!pool) throw Error('EVENT_STORE_UNAVAILABLE');
  const [rows] = await pool.execute<RowDataPacket[]>('SELECT event_id,payload FROM metric_trigger_episodes');
  const ids = rows
    .filter((row) => {
      const r = parse(row.payload).resource;
      return canReadResource(actor, RefSchema.parse({ ...r, id: Number(r.id) }));
    })
    .map((row) => Number(row.event_id));
  const allowed_server_ids = hasResourceScopePermission(actor, 'servers:view')
    ? (actor.resourceBoundary ? actor.resourceBoundary.serverIds : null)
    : [];
  const allowed_network_device_ids = hasResourceScopePermission(actor, 'network_devices:view')
    ? (actor.resourceBoundary ? actor.resourceBoundary.networkDeviceIds : null)
    : [];
  return {
    allowed_instance_ids: getAccessibleInstanceIds(actor),
    allowed_event_ids: ids,
    allowed_server_ids,
    allowed_network_device_ids,
  };
}

function eventInvestigationIds(request: FastifyRequest, batch: boolean): number[] | null {
  const query = request.query as Record<string, unknown>;
  if (Object.keys(query).some(key => !batch || key !== 'ids')) return null;
  const raw = batch ? query.ids : (request.params as { id: string }).id;
  if (typeof raw !== 'string') return null;
  const values = batch ? raw.split(',') : [raw];
  if (values.length > MAX_EVENT_INVESTIGATION_IDS || values.some(value => !/^[1-9]\d*$/.test(value))) return null;
  const ids = values.map(Number);
  return ids.some(id => !Number.isSafeInteger(id)) || new Set(ids).size !== ids.length ? null : ids;
}

/** Same read handlers mounted by production and the isolated browser host. */
export async function registerEventReadRoutes(app: FastifyInstance, verify: preHandlerHookHandler) {
  for (const batch of [false, true]) {
    app.get(batch ? '/api/alerts/events/investigations' : '/api/alerts/events/:id/investigation', {
      onRequest: async (_request, reply) => { reply.header('Cache-Control', 'private, no-store'); },
      preHandler: [verify, requirePermission('alert:view')],
    }, async (request, reply) => {
      const ids = eventInvestigationIds(request, batch);
      if (!ids) return reply.code(400).send({ error: 'INVALID_EVENT_IDS' });
      try {
        const items = await readEventInvestigations((request as FastifyRequest & { user: ActorContext }).user, ids,
          (actor, event) => hasEventResourceAccess(actor, event, event.episode));
        if (batch) return { items };
        if (!items.length) return reply.code(404).send({ error: '事件未找到' });
        return { investigation: items[0].investigation };
      } catch (error) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'UNAUTHORIZED' });
        if (error instanceof EventInvestigationAccessError) return reply.code(403).send({ error: 'FORBIDDEN' });
        request.log.error({ code: 'EVENT_INVESTIGATION_READ_UNAVAILABLE', requestId: request.id }, 'Event investigation read failed');
        return reply.code(503).send({ error: 'EVENT_INVESTIGATION_READ_UNAVAILABLE' });
      }
    });
  }
  for (const path of ['', '/stats', '/mttr', '/search', '/:id', '/:id/logs'])
    app.get(
      '/api/alerts/events' + path,
      { preHandler: [verify, requirePermission('alert:view')] },
      async (req: any, reply) => {
        const actor = await actorContextService.revalidateActor(req.user, req.id);
        if (!hasPermission(new Set(actor.permissions), 'alert:view'))
          return reply.code(403).send({ error: 'FORBIDDEN' });
        let result: any;
        if (path.startsWith('/:id')) {
          const isLogs = path.endsWith('/logs');
          const event = await requireEventAccess(req, reply, Number(req.params.id), 'read-only', { identityOnly: isLogs });
          if (!event) return;
          if (isLogs) {
            try {
              result = await alertEventService.getEventLogs(event.id);
            } catch {
              return reply.code(503).send({ error: 'EVENT_LOGS_UNAVAILABLE' });
            }
          } else {
            result = event;
          }
        } else {
          const query = req.query as any;
          let resource: {type:'instance'|'server'|'network_device';id:number}|undefined;
          let from:string|undefined,to:string|undefined;
          if(query.resource!==undefined){
            const match=typeof query.resource==='string'?/^(instance|server|network_device):([1-9]\d*)$/.exec(query.resource):null;
            const parsed=RefSchema.safeParse(match?{type:match[1],id:Number(match[2])}:null);
            if(!parsed.success||path!==''||typeof query.from!=='string'||typeof query.to!=='string'||!Number.isFinite(Date.parse(query.from))||!Number.isFinite(Date.parse(query.to))||Date.parse(query.from)>=Date.parse(query.to)||Date.parse(query.to)-Date.parse(query.from)>31*86400000)return reply.code(400).send({error:'INVALID_RESOURCE_WINDOW'});
            resource=parsed.data;from=new Date(query.from).toISOString();to=new Date(query.to).toISOString();
            if(!canReadResource(actor,resource))return reply.code(403).send({error:'FORBIDDEN'});
          }
          const instanceId = query.instance_id === undefined ? undefined : Number(query.instance_id);
          if (instanceId !== undefined && (!Number.isSafeInteger(instanceId) || instanceId <= 0))
            return reply.code(400).send({ error: 'INVALID_INSTANCE' });
          if (instanceId !== undefined && !hasInstanceAccess(actor, instanceId))
            return reply.code(403).send({ error: 'FORBIDDEN' });
          try {
            // Exact authorized resource filtering replaces global instance scope
            // and preserves legacy server/network event identities.
            const s = resource
              ? { allowed_instance_ids: null, allowed_event_ids: undefined, allowed_server_ids: undefined, allowed_network_device_ids: undefined }
              : await scope(actor);
            result = path === '/stats'
              ? await alertEventService.getEventStats(s.allowed_instance_ids, s.allowed_event_ids, {
                strict: true, allowed_server_ids: s.allowed_server_ids, allowed_network_device_ids: s.allowed_network_device_ids,
              })
              : path === '/mttr'
                ? await alertEventService.getMTTRStats(s.allowed_instance_ids, s.allowed_event_ids, {
                  strict: true, allowed_server_ids: s.allowed_server_ids, allowed_network_device_ids: s.allowed_network_device_ids,
                })
                : path === '/search'
                  ? await alertEventService.searchEvents({ ...query, ...s, instance_id: instanceId, strict: true })
                  : await alertEventService.getEvents({ ...query, ...s, instance_id: instanceId, ...(resource ? { resource, from, to } : {}), strict: true });
          } catch (error) {
            req.log.error({ code: 'EVENT_READ_UNAVAILABLE', requestId: req.id }, 'Event list or statistics read failed');
            return reply.code(503).send({ error: 'EVENT_READ_UNAVAILABLE' });
          }
        }
        const final = await actorContextService.revalidateActor(actor, req.id);
        if (
          JSON.stringify(final.permissions) !== JSON.stringify(actor.permissions) ||
          JSON.stringify(final.instanceScopes) !== JSON.stringify(actor.instanceScopes) ||
          JSON.stringify(final.resourceBoundary) !== JSON.stringify(actor.resourceBoundary)
        )
          return reply.code(403).send({ error: 'AUTHORITY_CHANGED' });
        return result;
      },
    );
}

/**
 * 历史归档聚合事件写保护路由：保留认证、权限与目标范围校验，
 * 拒绝任何新建、修改、状态流转或删除（返回 409 SLIDE_MONITORING_CUTOVER）。
 */
export async function registerArchivedEventCutoverRoutes(app: FastifyInstance, verify: preHandlerHookHandler) {
  app.post('/api/alerts/events', { preHandler: [verify, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const body = request.body as any;
      const instanceId = Number(body?.instance_id);
      if (!Number.isSafeInteger(instanceId) || instanceId <= 0) {
        return reply.code(400).send({ error: 'instance_id 必须为正整数' });
      }
      if (!hasInstanceAccess((request as any).user, instanceId, 'read-write')) {
        return reply.code(403).send({ error: '无权以读写级别访问该实例' });
      }
      reply.header('Cache-Control', 'private, no-store');
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  const handleArchivedMutation = async (request: any, reply: any) => {
    try {
      const { id } = request.params as any;
      if (!await requireEventAccess(request, reply, Number(id), 'read-write')) return reply;
      reply.header('Cache-Control', 'private, no-store');
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  };

  app.put('/api/alerts/events/:id', { preHandler: [verify, requirePermission('alert:manage')] }, handleArchivedMutation);
  app.delete('/api/alerts/events/:id', { preHandler: [verify, requirePermission('alert:manage')] }, handleArchivedMutation);
  for (const action of ['assign', 'investigate', 'note', 'rca', 'resolve', 'close', 'verify-recovery', 'postmortem']) {
    app.post(`/api/alerts/events/:id/${action}`, { preHandler: [verify, requirePermission('alert:manage')] }, handleArchivedMutation);
  }
}
