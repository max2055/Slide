/**
 * 历史归档告警列表只读路由（HertzBeat 监控切换后保留事件中心历史归档视图只读查询）。
 */
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import { actorContextService, ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { hasPermission, requirePermission } from './auth/require-permission.js';
import { getAccessibleInstanceIds, hasInstanceAccess } from './auth/require-instance-access.js';
import { dbConnection } from './db-connection.js';
import { PlatformUnavailableError, platformUnavailableResponse } from './lifecycle/platform-unavailable.js';
import { RefSchema } from './resources/policy-primitives.js';
import { canReadResource } from './resources/resource-service.js';

function positiveTargetId(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function resolveAlertTarget(row: {
  target_type?: string | null;
  instance_id?: unknown;
  server_id?: unknown;
  network_device_id?: unknown;
}) {
  const instance_id = positiveTargetId(row.instance_id);
  const server_id = positiveTargetId(row.server_id);
  const network_device_id = positiveTargetId(row.network_device_id);
  const present: Array<'instance' | 'server' | 'network_device'> = [];
  if (instance_id !== null) present.push('instance');
  if (server_id !== null) present.push('server');
  if (network_device_id !== null) present.push('network_device');

  if (present.length === 1) {
    return { target_type: present[0], instance_id, server_id, network_device_id, anomaly: null as string | null };
  }
  if (present.length > 1) {
    return { target_type: 'unknown' as const, instance_id, server_id, network_device_id, anomaly: 'TARGET_CONFLICT' };
  }
  const declared = row.target_type === 'instance' || row.target_type === 'server' || row.target_type === 'network_device'
    ? row.target_type
    : ('unknown' as const);
  return { target_type: declared, instance_id: null, server_id: null, network_device_id: null, anomaly: 'TARGET_MISSING' };
}

async function queryArchivedAlerts(options: {
  alert_id?: number;
  instance_id?: number;
  allowed_instance_ids: readonly number[] | null;
  allowed_server_ids: readonly number[] | null;
  allowed_network_device_ids: readonly number[] | null;
  limit?: number;
  offset?: number;
  status?: string;
  level?: string;
}) {
  const pool = dbConnection.getPool();
  if (!pool) throw new PlatformUnavailableError('ALERTS_UNAVAILABLE');

  const buildWhere = (includeStatusAndLevel = true, includeLevel = true): { clause: string; params: any[] } => {
    const whereParts: string[] = [];
    const whereParams: any[] = [];
    if (options.alert_id !== undefined) {
      whereParts.push('a.id = ?');
      whereParams.push(options.alert_id);
    }
    if (options.instance_id !== undefined) {
      whereParts.push('a.instance_id = ?');
      whereParams.push(options.instance_id);
    }

    const targetBranches: string[] = [];
    const targetExpression = {
      instance: "(a.target_type = 'instance' AND a.server_id IS NULL AND a.network_device_id IS NULL OR (a.target_type IS NULL AND a.server_id IS NULL AND a.network_device_id IS NULL) OR (a.instance_id IS NOT NULL AND a.server_id IS NULL AND a.network_device_id IS NULL))",
      server: "(a.target_type = 'server' AND a.instance_id IS NULL AND a.network_device_id IS NULL OR (a.server_id IS NOT NULL AND a.instance_id IS NULL AND a.network_device_id IS NULL))",
      networkDevice: "(a.target_type = 'network_device' AND a.instance_id IS NULL AND a.server_id IS NULL OR (a.network_device_id IS NOT NULL AND a.instance_id IS NULL AND a.server_id IS NULL))",
    };

    if (options.allowed_instance_ids === null) {
      targetBranches.push(targetExpression.instance);
    } else if (options.allowed_instance_ids.length === 0) {
      targetBranches.push(`${targetExpression.instance} AND a.instance_id IS NULL`);
    } else {
      targetBranches.push(`${targetExpression.instance} AND (a.instance_id IS NULL OR a.instance_id IN (${options.allowed_instance_ids.map(() => '?').join(', ')}))`);
      whereParams.push(...options.allowed_instance_ids);
    }

    const addTargetBranch = (allowedIds: readonly number[] | null, expression: string, column: string) => {
      if (allowedIds === null) {
        targetBranches.push(expression);
        return;
      }
      if (allowedIds.length === 0) return;
      targetBranches.push(`${expression} AND ${column} IN (${allowedIds.map(() => '?').join(', ')})`);
      whereParams.push(...allowedIds);
    };

    addTargetBranch(options.allowed_server_ids, targetExpression.server, 'a.server_id');
    addTargetBranch(options.allowed_network_device_ids, targetExpression.networkDevice, 'a.network_device_id');
    if (options.allowed_instance_ids === null && options.allowed_server_ids === null && options.allowed_network_device_ids === null) {
      targetBranches.push('((a.instance_id IS NOT NULL) + (a.server_id IS NOT NULL) + (a.network_device_id IS NOT NULL) > 1)');
    }
    whereParts.push(targetBranches.length ? `(${targetBranches.join(' OR ')})` : '1=0');

    if (includeStatusAndLevel && options.status) {
      const statuses = options.status.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        whereParts.push('a.status = ?');
        whereParams.push(statuses[0]);
      } else if (statuses.length > 1) {
        whereParts.push(`a.status IN (${statuses.map(() => '?').join(',')})`);
        whereParams.push(...statuses);
      }
    }
    if (includeStatusAndLevel && includeLevel && options.level) {
      whereParts.push('a.level = ?');
      whereParams.push(options.level);
    }
    return { clause: whereParts.length ? whereParts.join(' AND ') : '1=1', params: whereParams };
  };

  const baseWhere = buildWhere();
  let sql = `
    SELECT a.id, a.instance_id, COALESCE(d.name, '') AS instance_name,
           a.server_id, COALESCE(s.label, s.host, '') AS server_name,
           a.target_type, a.network_device_id,
           COALESCE(n.label, n.name, '') AS network_device_name,
           a.alert_type, a.level, a.title, a.message, a.description,
           a.status, a.acknowledged_by, a.acknowledged_at, a.resolved_by, a.resolved_at,
           a.assigned_to, a.source, a.metric_name, a.metric_value, a.threshold_value,
           a.tags, a.created_at, a.updated_at
    FROM alerts a
    LEFT JOIN database_instances d ON a.instance_id = d.id
    LEFT JOIN servers s ON a.server_id = s.id
    LEFT JOIN network_devices n ON a.network_device_id = n.id
    WHERE ${baseWhere.clause}
    ORDER BY a.created_at DESC, a.id DESC
  `;
  const params: any[] = [...baseWhere.params];
  if (options.limit !== undefined) {
    sql += ' LIMIT ?';
    params.push(options.limit);
  }
  if (options.offset !== undefined) {
    sql += ' OFFSET ?';
    params.push(options.offset);
  }
  const [rows] = await pool.query<RowDataPacket[]>(sql, params);

  let total = rows.length;
  let unread = 0;
  let resolved = 0;
  const levelWhere = buildWhere(true, false);
  const [levelRows] = options.limit === undefined && !options.level
    ? [rows.reduce((counts: any[], row: any) => {
        const entry = counts.find(count => count.level === row.level);
        if (entry) entry.total++;
        else counts.push({ level: row.level, total: 1 });
        return counts;
      }, [])]
    : await pool.query<RowDataPacket[]>(
        `SELECT a.level, COUNT(*) AS total FROM alerts a WHERE ${levelWhere.clause} GROUP BY a.level`,
        levelWhere.params,
      );
  const level_counts: Record<string, number> = Object.fromEntries(
    levelRows.map((row: any) => [row.level, Number(row.total)]),
  );
  const critical = level_counts.critical ?? 0;
  const warning = level_counts.warning ?? 0;
  if (options.limit !== undefined) {
    const [[{ total: t }]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM alerts a WHERE ${baseWhere.clause}`,
      baseWhere.params,
    );
    total = Number(t ?? rows.length);
    const [[{ total: ur }]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM alerts a WHERE ${levelWhere.clause} AND a.status NOT IN ('acknowledged','resolved','closed','read')`,
      levelWhere.params,
    );
    unread = Number(ur ?? 0);
    const resolvedWhere = buildWhere(false);
    const [[{ total: rv }]] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM alerts a WHERE ${resolvedWhere.clause} AND a.status IN ('resolved','closed')`,
      resolvedWhere.params,
    );
    resolved = Number(rv ?? 0);
  }

  return {
    items: rows.map((row: any) => {
      const target = resolveAlertTarget(row);
      return {
        id: row.id,
        instance_id: target.instance_id,
        instance_name: target.instance_id != null ? (row.instance_name || `实例 #${target.instance_id}`) : undefined,
        server_id: target.server_id,
        server_name: target.server_id != null ? (row.server_name || `服务器 #${target.server_id}`) : undefined,
        target_type: target.target_type,
        ...(target.anomaly ? { target_anomaly: target.anomaly } : {}),
        network_device_id: target.network_device_id,
        network_device_name: target.network_device_id != null ? (row.network_device_name || `网络设备 #${target.network_device_id}`) : undefined,
        alert_type: row.alert_type,
        severity: row.level,
        title: row.title,
        message: row.message,
        description: row.description,
        status: row.status,
        acknowledged: row.source === 'template-trigger' && row.status === 'closed' && row.resolved_by
          ? Boolean(row.acknowledged_at)
          : ['acknowledged', 'resolved', 'closed'].includes(row.status),
        acknowledged_by: row.acknowledged_by ? String(row.acknowledged_by) : undefined,
        acknowledged_at: row.acknowledged_at ? new Date(row.acknowledged_at).toISOString() : undefined,
        resolved_at: row.resolved_at ? new Date(row.resolved_at).toISOString() : undefined,
        resolved_by: row.resolved_by ? String(row.resolved_by) : (row.status === 'resolved' ? 'auto' : undefined),
        metric_name: row.metric_name || null,
        metric_value: row.metric_value || null,
        threshold_value: row.threshold_value || null,
        created_at: new Date(row.created_at).toISOString(),
      };
    }),
    total,
    unread,
    critical,
    warning,
    resolved,
    level_counts,
  };
}

async function attachTemplateEventIds(items: { id: number; template_event_id?: number }[], actor: ActorContext) {
  if (!items.length || !hasPermission(new Set(actor.permissions), 'alert:view')) return;
  const pageByAlertId = new Map(
    items.map(item => [Number(item.id), item] as const).filter(([id]) => Number.isSafeInteger(id) && id > 0),
  );
  if (!pageByAlertId.size) return;
  const pool = dbConnection.getPool();
  if (!pool) throw new PlatformUnavailableError('ALERTS_UNAVAILABLE');
  const [episodes] = await pool.query<RowDataPacket[]>(
    "SELECT alert_id, event_id, JSON_EXTRACT(payload, '$.resource') AS resource FROM metric_trigger_episodes WHERE alert_id IN (?)",
    [[...pageByAlertId.keys()]],
  );
  for (const episode of episodes) {
    const item = pageByAlertId.get(Number(episode.alert_id));
    const raw = typeof episode.resource === 'string' ? JSON.parse(episode.resource) : episode.resource;
    const ref = RefSchema.safeParse({ type: raw?.type, id: Number(raw?.id) });
    const eventId = Number(episode.event_id);
    if (!item || !ref.success || !Number.isSafeInteger(eventId) || eventId < 1) continue;
    if (canReadResource(actor, ref.data)) item.template_event_id = eventId;
  }
}

async function attachAggregateEventIds(items: { id: number; related_event_id?: number }[]) {
  const byAlertId = new Map(items.map(item => [item.id, item]));
  if (!byAlertId.size) return;
  const pool = dbConnection.getPool();
  if (!pool) throw new PlatformUnavailableError('ALERTS_UNAVAILABLE');
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT m.alert_id, MAX(e.id) AS event_id FROM alert_event_members m
     JOIN alerts a ON a.id=m.alert_id AND (a.target_type IS NULL OR a.target_type='instance')
     JOIN alert_events e ON e.id=m.event_id AND e.instance_id=a.instance_id
     WHERE m.alert_id IN (?) AND NOT (e.source_type <=> 'template-trigger')
     GROUP BY m.alert_id`,
    [[...byAlertId.keys()]],
  );
  for (const row of rows) {
    const item = byAlertId.get(Number(row.alert_id));
    const eventId = Number(row.event_id);
    if (item && Number.isSafeInteger(eventId) && eventId > 0) item.related_event_id = eventId;
  }
}

export async function registerAlertListRoute(fastify: FastifyInstance, verifyToken: preHandlerHookHandler) {
  fastify.get('/api/alerts', { preHandler: [verifyToken, requirePermission('alert:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try {
      const actor = (request as FastifyRequest & { user: ActorContext }).user;
      const permissions = new Set(actor.permissions);
      const q = request.query as any;
      const alertId = q.alert_id === undefined ? undefined : Number(q.alert_id);
      if (alertId !== undefined && (!Number.isSafeInteger(alertId) || alertId <= 0)) {
        return reply.code(400).send({ error: 'alert_id 必须为正整数' });
      }
      const instanceId = q.instance_id === undefined ? undefined : Number(q.instance_id);
      if (instanceId !== undefined && (!Number.isSafeInteger(instanceId) || instanceId <= 0)) {
        return reply.code(400).send({ error: 'instance_id 必须为正整数' });
      }
      if (instanceId !== undefined && !hasInstanceAccess(actor, instanceId, 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      const alerts = await queryArchivedAlerts({
        alert_id: alertId,
        instance_id: instanceId,
        allowed_instance_ids: getAccessibleInstanceIds(actor),
        allowed_server_ids: hasPermission(permissions, 'servers:view') ? actor.resourceBoundary?.serverIds ?? null : [],
        allowed_network_device_ids: hasPermission(permissions, 'network_devices:view') ? actor.resourceBoundary?.networkDeviceIds ?? null : [],
        limit: q.limit ? parseInt(q.limit, 10) : undefined,
        offset: q.offset ? parseInt(q.offset, 10) : undefined,
        status: q.status || undefined,
        level: q.level || undefined,
      });
      await attachTemplateEventIds(alerts.items, actor);
      await attachAggregateEventIds(alerts.items);
      const live = await actorContextService.revalidateActor(actor, request.id);
      if (
        JSON.stringify([actor.permissions, actor.roles, actor.instanceScopes, actor.resourceBoundary])
        !== JSON.stringify([live.permissions, live.roles, live.instanceScopes, live.resourceBoundary])
      ) {
        return reply.code(403).send({ error: 'AUTHORITY_CHANGED' });
      }
      return reply.send(alerts);
    } catch (error) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'UNAUTHORIZED' });
      if (error instanceof PlatformUnavailableError) return reply.code(503).send(platformUnavailableResponse);
      request.log.error({ code: 'ALERTS_QUERY_FAILED', requestId: request.id }, 'Alert list read failed');
      return reply.code(500).send({ error: '获取告警列表失败' });
    }
  });
}
