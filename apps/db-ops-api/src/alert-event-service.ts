import { hertzBeatMonitoringCutoverEnabled } from './monitoring/hertzbeat/cutover.js';
import { enqueueNotificationTransition } from './notification-transition.js';
import { maintenanceAt } from './maintenance-intervals.js';
import { manualSilenceBlocksNotification } from './alert-silence-service.js';
import type { ActorContext } from './auth/actor-context.js';
import { assertWorkflowActive } from './workflows/execution-context.js';
/**
 * 告警事件生命周期管理服务
 * 完整事件流：open → investigating → handled → resolved → closed
 * 支持 AI 分析、处理记录、关闭、复盘。
 */
import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection';
import { alertRCAService } from './alert-rca-service';
import { alertDatabaseService } from './alert-database-service.js';
import { manuallyCloseTriggerEpisode, type TriggerEpisodeRecord } from './metrics/triggers/episode.js';
import type { TriggerResourceSnapshot, TriggerSample } from './contracts/metrics/triggers.js';
import { randomUUID } from 'node:crypto';
import { MysqlWorkflowStore } from './workflows/worker-runtime.js';
import { NotificationDispatchScheduler } from './workflows/notification-dispatch.js';
import { notificationService } from './notification-service.js';

const VALID_STATUS_TRANSITIONS: Record<string, string[]> = {
  open: ['investigating', 'resolved'],
  investigating: ['handled', 'resolved'],
  handled: ['resolved'],
  resolved: ['closed'],
  closed: [],
};

class AlertEventService {
  /** The caller holds the policy and incident row locks and owns the formal-sample transaction. */
  async persistTemplateTransition(connection: mysql.PoolConnection, previous: TriggerEpisodeRecord | null,
    next: TriggerEpisodeRecord, snapshot: TriggerResourceSnapshot,
    evidence: { sample_ids: string[]; attempt_ids: string[]; unit: string; dimensions: Record<string,string>; samples: Array<TriggerSample & {id:string}> }) {
    const key = `${next.resource.type}:${next.resource.id}`;
    if (!previous || previous.episode_id !== next.episode_id) {
      const rule = snapshot.rules.find(rule => rule.rule_id === next.rule_id && rule.version === next.version
        && rule.scope === next.scope);
      const severity = rule?.severity ?? 'warning';
      const message = rule?.inputs && next.opened.reason !== 'nodata'
        ? '模板组合条件已触发，事件详情包含各监控项的正式采样证据。'
        : `指标 ${next.opened.metric.id} = ${next.opened.value ?? '未知'} ${evidence.unit}`;
      let maintenance: {state:'active'|'inactive'|'unknown'; at:string; intervals?:unknown[]} = {state:'unknown',at:next.opened_at};
      try {
        const intervals = await maintenanceAt(connection,{type:next.resource.type,id:Number(next.resource.id)},Date.parse(next.opened_at));
        maintenance = {state:intervals.length?'active':'inactive',at:next.opened_at,intervals};
      } catch { /* Preserve problem facts; unknown suppresses delivery. */ }
      let manualSilenceSuppressed = false;
      if (next.resource.type === 'instance') {
        try {
          manualSilenceSuppressed = await manualSilenceBlocksNotification(
            connection, Number(next.resource.id), next.opened.metric.id, new Date(next.opened_at),
          );
        } catch { manualSilenceSuppressed = true; }
      }
      const result = await alertDatabaseService.createAlert({
        ...(next.resource.type === 'instance' ? { instance_id: Number(next.resource.id) }
          : next.resource.type === 'server' ? { server_id: Number(next.resource.id) }
          : { network_device_id: Number(next.resource.id) }),
        target_type: next.resource.type, alert_type: 'performance', level: severity,
        title: `模板触发器：${next.rule_id}`, message,
        source: 'template-trigger', metric_name: next.opened.metric.id,
        metric_value: next.opened.value === null ? undefined : String(next.opened.value),
        tags: { maintenance: {state:maintenance.state,at:maintenance.at}, template_trigger: true, episode_id: next.episode_id, config_revision: snapshot.config_revision,
          ...(manualSilenceSuppressed ? { manual_silence_suppressed: true } : {}) },
      }, connection);
      if (!result.success || !result.alertId) throw new Error('TRIGGER_ALERT_WRITE_FAILED');
      const [inserted] = await connection.execute<mysql.ResultSetHeader>(`INSERT INTO alert_events
        (event_id,title,description,instance_id,source_type,severity,status)
        VALUES(?,?,?,?,?,?,'open')`, [randomUUID(), `模板事件：${next.opened.metric.id}`,
        '问题与恢复由固定模板规则判定；确认仅代表处理。', next.resource.type === 'instance' ? Number(next.resource.id) : null, 'template-trigger', severity]);
      const eventId = inserted.insertId;
      await connection.execute('INSERT INTO maintenance_event_links(alert_id,payload) VALUES(?,?)', [result.alertId,JSON.stringify({alert_id:result.alertId,event_id:eventId,episode_id:next.episode_id,resource:next.resource,...maintenance})]);
      await connection.execute("UPDATE alerts SET tags=JSON_SET(tags,'$.template_event_id',?) WHERE id=?",[eventId,result.alertId]);
      await connection.execute("INSERT INTO alert_event_members(event_id,alert_id,role) VALUES(?,?,'triggered')", [eventId,result.alertId]);
      await connection.execute(`INSERT INTO metric_trigger_episodes
        (episode_id,identity_hash,resource_key,config_revision,event_id,alert_id,payload,snapshot) VALUES(?,?,?,?,?,?,?,?)`,
      [next.episode_id,next.identity_hash,key,snapshot.config_revision,eventId,result.alertId,JSON.stringify(next),
        JSON.stringify({ configuration: snapshot, opening: evidence })]);
      await connection.execute("INSERT INTO alert_event_logs(event_id,action,details) VALUES(?,'note_added',?)", [eventId,
        JSON.stringify({ action:'trigger_opened', episode_id:next.episode_id, ...evidence })]);
      if (maintenance.state !== 'inactive' || manualSilenceSuppressed || hertzBeatMonitoringCutoverEnabled()) return;
      // Reuse the existing routing, workflow outbox and delivery idempotency key.
      const [channels] = await connection.execute<mysql.RowDataPacket[]>('SELECT id,config,delivery_start_at FROM notification_channels WHERE enabled=1');
      const deliveryChannels = channels.map(row => ({ ...row, config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config }));
      const alert = { id: result.alertId, level:severity, created_at: new Date(next.opened_at) };
      await new NotificationDispatchScheduler({ getPendingAlerts: async () => [alert],
        getEnabledChannels: async () => deliveryChannels as any },
      { routeAlert: (a, cs) => notificationService.routeAlert(a as any, cs as any) },
      new MysqlWorkflowStore(() => connection as any)).enqueuePending();
      return;
    }
    if (previous.state === 'open' && next.state === 'closed') {
      await this.persistTemplateClosure(connection, next, {
        action: 'trigger_recovered', ...evidence, value: next.last.value,
      });
    } else {
      await connection.execute('UPDATE metric_trigger_episodes SET payload=? WHERE episode_id=?', [JSON.stringify(next),next.episode_id]);
    }
  }

  /** The route holds the head and episode locks, in the same order as the collector. */
  async closeTemplateEpisode(connection: mysql.PoolConnection, previous: TriggerEpisodeRecord,
    actor: ActorContext): Promise<TriggerEpisodeRecord> {
    const next = manuallyCloseTriggerEpisode(previous, actor.userId, new Date().toISOString());
    if (next === previous) return next;
    await this.persistTemplateClosure(connection, next, {
      action: 'trigger_manually_closed', request_id: actor.requestId,
    });
    await connection.execute(
      "UPDATE metric_trigger_heads SET payload=? WHERE identity_hash=? AND payload->>'$.episode_id'=?",
      [JSON.stringify(next), next.identity_hash, next.episode_id],
    );
    return next;
  }

  private async persistTemplateClosure(connection: mysql.PoolConnection, next: TriggerEpisodeRecord,
    details: { action: string } & Record<string, unknown>) {
    const [rows] = await connection.execute<mysql.RowDataPacket[]>(
      'SELECT alert_id,event_id FROM metric_trigger_episodes WHERE episode_id=? FOR UPDATE', [next.episode_id],
    );
    if (rows.length !== 1 || next.closed_at === null) throw new Error('TRIGGER_EPISODE_MISSING');
    const { alert_id, event_id } = rows[0];
    const at = new Date(next.closed_at);
    const actorId = next.manual_close?.actor_id ?? null;
    const status = actorId === null ? 'resolved' : 'closed';
    await connection.execute('UPDATE metric_trigger_episodes SET payload=? WHERE episode_id=?', [JSON.stringify(next), next.episode_id]);
    await connection.execute('UPDATE alerts SET status=?,resolved_at=?,resolved_by=COALESCE(?,resolved_by) WHERE id=?', [status, at, actorId, alert_id]);
    await connection.execute('UPDATE alert_events SET status=?,resolved_at=?,resolved_by=COALESCE(?,resolved_by) WHERE id=?', [status, at, actorId, event_id]);
    await connection.execute('INSERT INTO alert_event_logs(event_id,action,actor_id,details) VALUES(?,?,?,?)',
      [event_id, actorId === null ? 'resolved' : 'status_changed', actorId,
        JSON.stringify({ ...details, episode_id: next.episode_id, at: next.closed_at, ...(actorId === null ? {} : { to: 'closed' }) })]);
    await enqueueNotificationTransition(connection, Number(alert_id), {
      id: 'recovery', phase: 'recovery', at: next.closed_at, ...(actorId === null ? {} : { cause: 'manual' }),
    });
  }
  private getPool(): mysql.Pool | null {
    return dbConnection.getPool();
  }

  private targetBranch(
    column: string,
    otherColumns: readonly string[],
    allowedIds: readonly number[] | null | undefined,
    exclusive = true,
  ): { sql: string; params: number[] } | null {
    if (allowedIds === undefined) return null;
    if (Array.isArray(allowedIds) && allowedIds.length === 0) return null;
    const exclusiveSql = exclusive ? ` AND ${otherColumns.map(col => `${col} IS NULL`).join(' AND ')}` : '';
    if (allowedIds === null) return { sql: `(${column} IS NOT NULL${exclusiveSql})`, params: [] };
    return {
      sql: `(${column} IN (${allowedIds.map(() => '?').join(', ')})${exclusiveSql})`,
      params: [...allowedIds],
    };
  }

  private instanceScope(
    column: string,
    allowedInstanceIds?: readonly number[] | null,
    allowedEventIds?: readonly number[],
    allowedServerIds?: readonly number[] | null,
    allowedNetworkDeviceIds?: readonly number[] | null,
  ): { sql: string; params: number[] } {
    const serverCol = column.replace('instance_id', 'server_id');
    const netCol = column.replace('instance_id', 'network_device_id');
    const targetAware = allowedServerIds !== undefined || allowedNetworkDeviceIds !== undefined;
    if (allowedEventIds !== undefined || targetAware) {
      const id = column.replace('instance_id', 'id');
      const branches = [
        this.targetBranch(column, [serverCol, netCol], allowedInstanceIds === undefined ? null : allowedInstanceIds, targetAware),
        this.targetBranch(serverCol, [column, netCol], allowedServerIds, true),
        this.targetBranch(netCol, [column, serverCol], allowedNetworkDeviceIds, true),
      ].filter((branch): branch is { sql: string; params: number[] } => branch !== null);
      const legacySql = branches.length ? branches.map(b => b.sql).join(' OR ') : 'FALSE';
      const legacyParams = branches.flatMap(b => b.params);
      const episodeClause = allowedEventIds !== undefined
        ? (allowedEventIds.length ? ` OR ${id} IN (${allowedEventIds.map(() => '?').join(',')})` : '')
        : '';
      const episodeParams = allowedEventIds !== undefined ? [...allowedEventIds] : [];
      return {
        sql: ` AND (((${legacySql}) AND NOT EXISTS (SELECT 1 FROM metric_trigger_episodes te WHERE te.event_id=${id}))${episodeClause})`,
        params: [...legacyParams, ...episodeParams],
      };
    }
    if (allowedInstanceIds === undefined || allowedInstanceIds === null) return { sql: '', params: [] };
    if (allowedInstanceIds.length === 0) return { sql: ' AND 1 = 0', params: [] };
    return {
      sql: ` AND ${column} IN (${allowedInstanceIds.map(() => '?').join(', ')})`,
      params: [...allowedInstanceIds],
    };
  }

  /**
   * 获取事件列表，支持过滤和分页
   */
  async getEvents(options?: {
    resource?: {type:'instance'|'server'|'network_device';id:number}; from?:string; to?:string; strict?:boolean;
    instance_id?: number;
    allowed_instance_ids?: readonly number[] | null;
    allowed_event_ids?: readonly number[];
    allowed_server_ids?: readonly number[] | null;
    allowed_network_device_ids?: readonly number[] | null;
    status?: string;
    severity?: string;
    keyword?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: any[]; total: number }> {
    const pool = this.getPool();
    if (!pool) {
      if (options?.strict) throw new Error('EVENT_STORE_UNAVAILABLE');
      return { items: [], total: 0 };
    }

    try {
      let where = 'WHERE 1=1';
      const params: any[] = [];
      const keyword = typeof options?.keyword === 'string' ? options.keyword.trim().slice(0, 100) : '';
      const episodeJoin = options?.resource || keyword
        ? 'LEFT JOIN metric_trigger_episodes target_episode ON target_episode.event_id = e.id' : '';
      const targetColumns = { instance: 'instance_id', server: 'server_id', network_device: 'network_device_id' };
      const episodeResourceId = "(target_episode.payload->>'$.resource.id')";
      // Episode authorization uses payload.resource. A template row's legacy
      // columns may be empty, so use those columns only for events without an episode.
      const targetId = (type: keyof typeof targetColumns) => `(CASE
        WHEN target_episode.event_id IS NULL THEN e.${targetColumns[type]}
        WHEN target_episode.payload->>'$.resource.type' = '${type}'
          AND ${episodeResourceId} REGEXP '^[1-9][0-9]{0,15}$' THEN CAST(${episodeResourceId} AS UNSIGNED)
        END)`;
      if (options?.resource) {
        where += ` AND ${targetId(options.resource.type)} = ?`;
        params.push(options.resource.id);
      }
      if (options?.from && options?.to) {
        where += ' AND e.created_at < ? AND (e.resolved_at IS NULL OR e.resolved_at > ?)';
        params.push(new Date(options.to), new Date(options.from));
      }
      if (keyword) {
        // LIKE text uses an explicit escape so percent and underscore in metric IDs remain literal.
        const numericId = keyword.startsWith('#') ? keyword.slice(1) : keyword;
        const pattern = '%' + keyword.replace(/[!%_]/g, char => '!' + char) + '%';
        const idMatch = /^[1-9]\d*$/.test(numericId) ? ' OR e.id = ?' : '';
        where += ` AND (e.title LIKE ? ESCAPE '!' OR e.description LIKE ? ESCAPE '!'
          OR EXISTS (SELECT 1 FROM database_instances di WHERE di.id = ${targetId('instance')} AND di.name LIKE ? ESCAPE '!')
          OR EXISTS (SELECT 1 FROM servers sv WHERE sv.id = ${targetId('server')}
            AND (sv.label LIKE ? ESCAPE '!' OR sv.host LIKE ? ESCAPE '!'))
          OR EXISTS (SELECT 1 FROM network_devices nd WHERE nd.id = ${targetId('network_device')}
            AND (nd.label LIKE ? ESCAPE '!' OR nd.name LIKE ? ESCAPE '!'))${idMatch})`;
        params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, ...(idMatch ? [Number(numericId)] : []));
      }

      if (options?.instance_id !== undefined) {
        where += ' AND e.instance_id = ?';
        params.push(options.instance_id);
      }
      const listScope = this.instanceScope(
        'e.instance_id',
        options?.allowed_instance_ids,
        options?.allowed_event_ids,
        options?.allowed_server_ids,
        options?.allowed_network_device_ids,
      );
      where += listScope.sql;
      params.push(...listScope.params);
      if (options?.status) {
        const statuses = options.status.split(',').map(s => s.trim()).filter(Boolean);
        const exactStatuses = statuses.filter(status => status !== 'other');
        const predicates: string[] = [];
        if (exactStatuses.length === 1) predicates.push('e.status = ?');
        else if (exactStatuses.length > 1) predicates.push(`e.status IN (${exactStatuses.map(() => '?').join(',')})`);
        if (statuses.includes('other')) {
          predicates.push("e.status IS NULL OR e.status NOT IN ('open','investigating','handled','resolved','closed')");
        }
        if (predicates.length) where += ` AND (${predicates.join(' OR ')})`;
        params.push(...exactStatuses);
      }
      if (options?.severity) {
        where += ' AND e.severity = ?';
        params.push(options.severity);
      }

      let sql = `
        SELECT e.*, COUNT(DISTINCT m.alert_id) AS alert_count,
               d.name AS instance_name,
               COALESCE(s.label, s.host) AS server_name,
               COALESCE(nd.label, nd.name) AS network_device_name,
               u.username AS assignee
        FROM alert_events e
        ${episodeJoin}
        LEFT JOIN alert_event_members m ON e.id = m.event_id
        LEFT JOIN database_instances d ON e.instance_id = d.id
        LEFT JOIN servers s ON e.server_id = s.id
        LEFT JOIN network_devices nd ON e.network_device_id = nd.id
        LEFT JOIN users u ON e.assigned_to = u.id
        ${where}
        GROUP BY e.id ORDER BY e.created_at DESC, e.id DESC
        LIMIT ?
      `;
      const pageParams = [...params, Number(options?.limit ?? 50)];
      if (options?.offset !== undefined) {
        sql += ' OFFSET ?';
        pageParams.push(Number(options.offset));
      }

      // Use pool.query() instead of pool.execute() — mysql2 prepared statements
      // have issues with LIMIT/OFFSET parameters in some MySQL versions.
      const [rows] = await pool.query(sql, pageParams) as any;

      // Get total count for pagination (always needed since we apply default limit)
      const [countRows] = await pool.query(
        `SELECT COUNT(DISTINCT e.id) AS total FROM alert_events e ${episodeJoin} ${where}`, params,
      ) as any;
      const total = countRows[0]?.total ?? 0;

      return { items: rows, total };
    } catch (error) {
      if(options?.strict)throw error;
      console.error('获取事件列表失败:', error);
      return { items: [], total: 0 };
    }
  }

  /**
   * 仅读取事件最小身份字段用于权限前置检查，不读取关联日志，
   * 并在数据库不可用/查询失败时抛出异常，避免将存储故障误判为 404。
   */
  async getEventIdentityById(eventId: number): Promise<{ id: number; instance_id: number | null; server_id: number | null; network_device_id: number | null } | null> {
    const pool = this.getPool();
    if (!pool) throw new Error('EVENT_STORE_UNAVAILABLE');
    const [events] = await pool.execute(
      'SELECT id, instance_id, server_id, network_device_id FROM alert_events WHERE id = ?',
      [eventId],
    ) as any;
    if (!Array.isArray(events) || events.length === 0) return null;
    return {
      id: Number(events[0].id),
      instance_id: events[0].instance_id === null || events[0].instance_id === undefined ? null : Number(events[0].instance_id),
      server_id: events[0].server_id === null || events[0].server_id === undefined ? null : Number(events[0].server_id),
      network_device_id: events[0].network_device_id === null || events[0].network_device_id === undefined ? null : Number(events[0].network_device_id),
    };
  }

  /**
   * 获取事件详情 + 关联告警 + 操作日志
   */
  async getEventById(eventId: number, options?: { strict?: boolean }): Promise<any | null> {
    const pool = this.getPool();
    if (!pool) {
      if (options?.strict) throw new Error('EVENT_STORE_UNAVAILABLE');
      return null;
    }

    try {
      // 事件详情
      const [events] = await pool.execute(
        `SELECT e.*, d.name AS instance_name,
                COALESCE(s.label, s.host) AS server_name,
                COALESCE(nd.label, nd.name) AS network_device_name,
                u.username AS assignee
         FROM alert_events e
         LEFT JOIN database_instances d ON e.instance_id = d.id
         LEFT JOIN servers s ON e.server_id = s.id
         LEFT JOIN network_devices nd ON e.network_device_id = nd.id
         LEFT JOIN users u ON e.assigned_to = u.id
         WHERE e.id = ?`,
        [eventId]
      ) as any;

      if (!Array.isArray(events) || events.length === 0) return null;

      // 关联告警
      const [alerts] = await pool.execute(
        `SELECT a.id, a.level, a.status, a.title, a.metric_name, a.metric_value, a.created_at
         FROM alert_event_members m
         JOIN alerts a ON m.alert_id = a.id
         WHERE m.event_id = ?
         ORDER BY a.created_at ASC`,
        [eventId]
      ) as any;

      // 操作日志
      const [logs] = await pool.execute(
        `SELECT id, action, actor_id, details, created_at
         FROM alert_event_logs
         WHERE event_id = ?
         ORDER BY created_at DESC`,
        [eventId]
      ) as any;

      return {
        ...events[0],
        alerts: alerts || [],
        logs: logs || [],
      };
    } catch (error) {
      if (options?.strict) throw error;
      console.error('获取事件详情失败:', error);
      return null;
    }
  }

  /**
   * 创建事件（通常由 eventAggregator 自动调用）
   */
  async createEvent(data: {
    event_id: string;
    title: string;
    description?: string;
    instance_id: number;
    source_type?: string;
    severity: string;
  }): Promise<{ success: boolean; eventId?: number }> {
    const pool = this.getPool();
    if (!pool) return { success: false };

    try {
      const [result] = await pool.execute(
        `INSERT INTO alert_events (event_id, title, description, instance_id, source_type, severity, status)
         VALUES (?, ?, ?, ?, ?, ?, 'open')`,
        [data.event_id, data.title, data.description || null, data.instance_id, data.source_type || null, data.severity]
      ) as any;
      return { success: true, eventId: result.insertId };
    } catch (error) {
      console.error('创建事件失败:', error);
      return { success: false };
    }
  }

  /**
   * 更新事件属性（标题、描述、严重级别等）
   */
  async updateEvent(eventId: number, data: {
    title?: string;
    description?: string;
    severity?: string;
    source_type?: string;
  }): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      const sets: string[] = [];
      const params: any[] = [];
      if (data.title !== undefined) { sets.push('title = ?'); params.push(data.title); }
      if (data.description !== undefined) { sets.push('description = ?'); params.push(data.description); }
      if (data.severity !== undefined) { sets.push('severity = ?'); params.push(data.severity); }
      if (data.source_type !== undefined) { sets.push('source_type = ?'); params.push(data.source_type); }

      if (sets.length === 0) {
        return { success: false, error: '没有需要更新的字段' };
      }

      params.push(eventId);
      const [result] = await pool.execute(
        `UPDATE alert_events SET ${sets.join(', ')} WHERE id = ? AND NOT (source_type <=> 'template-trigger')`,
        params
      ) as any;

      if (result.affectedRows === 0) {
        return { success: false, error: '事件不存在' };
      }

      await this._logEvent(eventId, 'note_added', undefined, { action: 'updated', fields: data });
      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  /**
   * 删除事件
   */
  async deleteEvent(eventId: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    return this._withEventLock(eventId, async (connection, event) => {
      const [episodes] = await connection.execute<mysql.RowDataPacket[]>('SELECT episode_id FROM metric_trigger_episodes WHERE event_id=?',[eventId]);
      if (event.source_type === 'template-trigger' || episodes.length) throw new Error('模板事件历史不可删除');
      await connection.execute('DELETE FROM alert_event_members WHERE event_id=?',[eventId]);
      await connection.execute('DELETE FROM alert_event_logs WHERE event_id=?',[eventId]);
      await connection.execute('DELETE FROM alert_events WHERE id=?',[eventId]);
    });
  }

  /**
   * 分配事件处理人
   */
  async assignEvent(eventId: number, userId: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      await pool.execute('UPDATE alert_events SET assigned_to = ? WHERE id = ?', [userId, eventId]);
      await this._logEvent(eventId, 'note_added', userId, { action: 'assigned', user_id: userId });
      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  /**
   * 开始调查（接手处理并记录负责人）
   */
  async startInvestigation(eventId: number, userId?: number): Promise<{ success: boolean; error?: string }> {
    return this._transitionStatus(eventId, 'investigating', userId, { action: 'investigation_started', assigned_to: userId });
  }

  /**
   * 添加处理记录（支持 Idempotency-Key 去重）
   */
  async addHandlerNote(
    eventId: number,
    note: string,
    userId?: number,
    idempotencyKey?: string,
  ): Promise<{ success: boolean; error?: string; deduplicated?: boolean; conflict?: boolean; outcomeUnknown?: true }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      if (!idempotencyKey) {
        await this._logEvent(eventId, 'note_added', userId, { note, user_id: userId });
        return { success: true };
      }
      let deduplicated = false;
      let conflict = false;
      const result = await this._withEventLock(eventId, async (connection) => {
        const [existing] = await connection.execute<mysql.RowDataPacket[]>(
          `SELECT details FROM alert_event_logs
           WHERE event_id = ? AND action = 'note_added' AND actor_id <=> ?
             AND JSON_UNQUOTE(JSON_EXTRACT(details, '$.client_request_id')) = ?
           LIMIT 1`,
          [eventId, userId || null, idempotencyKey],
        );
        if (existing.length > 0) {
          const parsed = typeof existing[0].details === 'string' ? JSON.parse(existing[0].details) : existing[0].details;
          if (parsed?.note !== note) {
            conflict = true;
            throw new Error('幂等键已用于其他备注内容');
          }
          deduplicated = true;
          return;
        }
        await this._logEvent(eventId, 'note_added', userId, {
          note, user_id: userId, client_request_id: idempotencyKey,
        }, connection);
      }, { reportUnknownCommit: true });
      if (!result.success) return { ...result, ...(conflict ? { conflict: true } : {}) };
      return deduplicated ? { success: true, deduplicated: true } : { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  /**
   * 解决事件
   */
  async resolveEvent(eventId: number, resolutionNotes: string, userId?: number): Promise<{ success: boolean; error?: string }> {
    if (!Number.isSafeInteger(userId) || !userId || userId < 1) return { success: false, error: '缺少有效操作者' };
    return this._withEventLock(eventId, async (connection, event) => {
      if (event.source_type === 'template-trigger') throw new Error('模板事件按触发器配置的恢复方式处理');
      if (!VALID_STATUS_TRANSITIONS[event.status]?.includes('resolved')) throw new Error('当前状态不允许直接解决（重复操作或流转冲突）');
      await connection.execute(
        `UPDATE alert_events SET status = 'resolved', resolution_notes = ?, resolved_at = NOW(), resolved_by = ?,
         verification_passed_at = NULL, verification_actor_id = NULL, verification_reason = NULL WHERE id = ?`,
        [resolutionNotes, userId, eventId],
      );
      await this._logEvent(eventId, 'resolved', userId, { from: event.status, to: 'resolved', resolution_notes: resolutionNotes }, connection);
      await connection.execute(
        `UPDATE alerts SET status = 'resolved' WHERE id IN (
          SELECT alert_id FROM alert_event_members WHERE event_id = ?
        ) AND status IN ('unread', 'read', 'acknowledged')`,
        [eventId],
      );
    });
  }

  /** 仅已解决且已有人工恢复确认的事件可以关闭。 */
  async closeEvent(eventId: number, userId?: number): Promise<{ success: boolean; error?: string }> {
    if (!Number.isSafeInteger(userId) || !userId || userId < 1) return { success: false, error: '缺少有效操作者' };
    return this._withEventLock(eventId, async (connection, event) => {
      if (event.status !== 'resolved' || !event.verification_passed_at) throw new Error('仅已解决且已记录人工恢复确认的事件可以关闭（重复操作或流转冲突）');
      await connection.execute("UPDATE alert_events SET status = 'closed' WHERE id = ?", [eventId]);
      await this._logEvent(eventId, 'status_changed', userId, { from: 'resolved', to: 'closed', action: 'closed' }, connection);
    });
  }

  /** 人工确认，不等同于客观指标持续观察窗验证。旧 verification_* 字段保持兼容。 */
  async verifyRecovery(eventId: number, reason: string, userId?: number): Promise<{ success: boolean; error?: string }> {
    if (!Number.isSafeInteger(userId) || !userId || userId < 1) return { success: false, error: '缺少有效操作者' };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1024) return { success: false, error: '人工恢复确认依据须为 1–1024 字符' };
    const basis = reason.trim();
    return this._withEventLock(eventId, async (connection, event) => {
      if (event.status !== 'resolved' || event.verification_passed_at) throw new Error('仅已解决且尚未人工确认的事件可以确认恢复（重复操作或流转冲突）');
      await connection.execute(
        `UPDATE alert_events SET verification_passed_at = NOW(), verification_actor_id = ?, verification_reason = ? WHERE id = ?`,
        [userId, basis, eventId],
      );
      await this._logEvent(eventId, 'status_changed', userId, { action: 'manual_recovery_confirmed', confirmation_type: 'manual', reason: basis }, connection);
    });
  }

  /**
   * 为事件关联的所有告警触发 RCA 分析
   */
  async triggerRCAForEvent(eventId: number, userId?: number, actor?: ActorContext): Promise<{
    success: boolean; analysisIds?: number[]; sessionKeys?: string[]; investigationIds?: string[];
  }> {
    const pool = this.getPool();
    if (!pool) return { success: false };

    try {
      const [members] = await pool.execute(
        'SELECT alert_id FROM alert_event_members WHERE event_id = ?',
        [eventId]
      ) as any;

      if (!Array.isArray(members) || members.length === 0) {
        return { success: false };
      }

      const analysisIds: number[] = [];
      const sessionKeys: string[] = [];
      const investigationIds = new Set<string>();
      for (const member of members) {
        const result = await alertRCAService.analyzeAlert(member.alert_id, 'manual', actor);
        if (!result.success) continue;
        if (result.analysisId) {
          analysisIds.push(result.analysisId);
          if (result.sessionKey) sessionKeys.push(result.sessionKey);
        }
        if (result.investigationId) investigationIds.add(result.investigationId);
      }
      if (!analysisIds.length && !investigationIds.size) return { success: false };
      const linkedInvestigations = [...investigationIds];

      await this._logEvent(eventId, 'note_added', userId, {
        action: 'rca_triggered',
        analysis_ids: analysisIds,
        session_keys: sessionKeys,
        ...(linkedInvestigations.length ? { investigation_ids: linkedInvestigations } : {}),
        user_id: userId,
      });

      return { success: true, analysisIds, sessionKeys,
        ...(linkedInvestigations.length ? { investigationIds: linkedInvestigations } : {}) };
    } catch (error) {
      console.error('触发事件 RCA 失败:', error);
      return { success: false };
    }
  }

  /**
   * 添加事件复盘
   */
  async addPostmortem(eventId: number, postmortem: any, userId?: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      // Store postmortem as an event log entry instead of overwriting description
      await this._logEvent(eventId, 'note_added', userId, {
        action: 'postmortem_added',
        user_id: userId,
        postmortem,
      });

      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  /**
   * MTTR 统计（仅统计已解决/已关闭的事件）
   * MTTR = 从 created_at 到 resolved_at/closed_at 的时间（分钟）
   */
  async getMTTRStats(
    allowedInstanceIds: readonly number[] | null = null,
    allowedEventIds?: readonly number[],
    options?: {
      strict?: boolean;
      allowed_server_ids?: readonly number[] | null;
      allowed_network_device_ids?: readonly number[] | null;
    },
  ): Promise<{
    avg_mttr_minutes: number;
    median_mttr_minutes: number;
    p95_mttr_minutes: number;
    total_resolved: number;
  }> {
    const pool = this.getPool();
    if (!pool) {
      if (options?.strict) throw new Error('EVENT_STORE_UNAVAILABLE');
      return { avg_mttr_minutes: 0, median_mttr_minutes: 0, p95_mttr_minutes: 0, total_resolved: 0 };
    }

    try {
      // 获取所有已解决/已关闭事件的 MTTR 值
      const scope = this.instanceScope(
        'instance_id',
        allowedInstanceIds,
        allowedEventIds,
        options?.allowed_server_ids,
        options?.allowed_network_device_ids,
      );
      const [rows] = await pool.execute(
        `SELECT TIMESTAMPDIFF(MINUTE, created_at, COALESCE(resolved_at, updated_at)) AS mttr_minutes
         FROM alert_events
         WHERE status IN ('resolved', 'closed')
           AND resolved_at IS NOT NULL
           ${scope.sql}
         ORDER BY mttr_minutes`
      , scope.params) as any;

      if (!Array.isArray(rows) || rows.length === 0) {
        return { avg_mttr_minutes: 0, median_mttr_minutes: 0, p95_mttr_minutes: 0, total_resolved: 0 };
      }

      const values: number[] = rows
        .map((r: any) => Number(r.mttr_minutes))
        .filter((v: number) => !isNaN(v) && v >= 0)
        .sort((a: number, b: number) => a - b);

      if (values.length === 0) {
        return { avg_mttr_minutes: 0, median_mttr_minutes: 0, p95_mttr_minutes: 0, total_resolved: 0 };
      }

      const total = values.length;
      const avg = values.reduce((sum: number, v: number) => sum + v, 0) / total;
      const median = this._percentile(values, 50);
      const p95 = this._percentile(values, 95);

      return {
        avg_mttr_minutes: Math.round(avg * 100) / 100,
        median_mttr_minutes: Math.round(median * 100) / 100,
        p95_mttr_minutes: Math.round(p95 * 100) / 100,
        total_resolved: total,
      };
    } catch (error) {
      if (options?.strict) throw error;
      console.error('获取 MTTR 统计失败:', error);
      return { avg_mttr_minutes: 0, median_mttr_minutes: 0, p95_mttr_minutes: 0, total_resolved: 0 };
    }
  }

  /**
   * Auto-resolve events when all their member alerts are resolved.
   * Call this after an individual alert has been resolved (e.g. by auto-recovery).
   */
  async autoResolveByAlert(alertId: number): Promise<void> {
    const pool = this.getPool();
    if (!pool) return;

    try {
      // Find events this alert belongs to that are still in active statuses
      assertWorkflowActive();
      const [memberships] = await pool.execute(
        `SELECT DISTINCT m.event_id, e.status
         FROM alert_event_members m
         JOIN alert_events e ON e.id = m.event_id
         WHERE m.alert_id = ? AND e.status IN ('open', 'investigating', 'handled')`,
        [alertId]
      ) as any;

      if (!Array.isArray(memberships) || memberships.length === 0) return;

      for (const m of memberships) {
        // Re-read state after locking: a delayed worker must never overwrite a manual close.
        await this._withEventLock(m.event_id, async (connection, event) => {
          assertWorkflowActive();
          if (event.source_type === 'template-trigger') return;
          if (!VALID_STATUS_TRANSITIONS[event.status]?.includes('resolved')) throw new Error('事件状态已变化');
          const [alerts] = await connection.execute(
            `SELECT a.id, a.status FROM alert_event_members mem
             JOIN alerts a ON a.id = mem.alert_id WHERE mem.event_id = ? FOR UPDATE`, [m.event_id],
          ) as any;
          if (!alerts.length || alerts.some((a: any) => !['resolved', 'closed'].includes(a.status))) throw new Error('关联告警尚未全部解决');
          assertWorkflowActive();
          await connection.execute(
            `UPDATE alert_events SET status = 'resolved', resolved_at = NOW(),
             verification_passed_at = NULL, verification_actor_id = NULL, verification_reason = NULL WHERE id = ?`, [m.event_id],
          );
          await this._logEvent(m.event_id, 'resolved', undefined, {
            action: 'auto_resolved', from: event.status, to: 'resolved',
            note: '所有关联告警当前均已解决；尚需人工恢复确认', trigger_alert_id: alertId,
          }, connection);
        });
      }
    } catch (error) {
      assertWorkflowActive();
      console.error('[AlertEventService] autoResolveByAlert failed:', error);
    }
  }

  /**
   * Read-only startup inspection. Current alert state cannot prove historical resolution time.
   * Retain the legacy method/result field; never bulk backfill past transitions.
   */
  async retroactiveResolve(): Promise<{ resolved: number; candidates: number[] }> {
    const pool = this.getPool();
    if (!pool) return { resolved: 0, candidates: [] };

    try {
      // Find active events where no member alert is still active
      const [events] = await pool.execute(
        `SELECT e.id, e.status
         FROM alert_events e
         WHERE e.status IN ('open', 'investigating', 'handled')
           AND e.id IN (
             SELECT DISTINCT m.event_id FROM alert_event_members m
           )
           AND NOT EXISTS (
             SELECT 1 FROM alert_event_members mem
             LEFT JOIN alerts a ON a.id = mem.alert_id
             WHERE mem.event_id = e.id
               AND (a.id IS NULL OR a.status NOT IN ('resolved', 'closed'))
           ) ORDER BY e.id LIMIT 200`
      ) as any;

      if (!Array.isArray(events) || events.length === 0) {
        console.log('[AlertEventService] retroactiveResolve: no history inspection candidates');
        return { resolved: 0, candidates: [] };
      }

      return { resolved: 0, candidates: events.map((event: any) => Number(event.id)) };
    } catch (error) {
      console.error('[AlertEventService] retroactiveResolve failed:', error);
      return { resolved: 0, candidates: [] };
    }
  }

  /**
   * 计算百分位值（已排序数组）
   */
  private _percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    if (sorted.length === 1) return sorted[0];
    const index = (p / 100) * (sorted.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    if (lower === upper) return sorted[lower];
    const weight = index - lower;
    return sorted[lower] * (1 - weight) + sorted[upper] * weight;
  }

  /**
   * 搜索事件，支持关键词、实例、状态、严重级别、时间范围过滤
   */
  async searchEvents(query: {
    keyword?: string;
    instance_id?: number;
    status?: string;
    severity?: string;
    date_from?: string;
    date_to?: string;
    limit?: number;
    offset?: number;
    allowed_instance_ids?: readonly number[] | null;
    allowed_event_ids?: readonly number[];
    allowed_server_ids?: readonly number[] | null;
    allowed_network_device_ids?: readonly number[] | null;
    strict?: boolean;
  }): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) {
      if (query.strict) throw new Error('EVENT_STORE_UNAVAILABLE');
      return [];
    }

    try {
      let sql = `
        SELECT e.*, COUNT(DISTINCT m.alert_id) AS alert_count,
               d.name AS instance_name,
               COALESCE(s.label, s.host) AS server_name,
               COALESCE(nd.label, nd.name) AS network_device_name,
               u.username AS assignee
        FROM alert_events e
        LEFT JOIN alert_event_members m ON e.id = m.event_id
        LEFT JOIN database_instances d ON e.instance_id = d.id
        LEFT JOIN servers s ON e.server_id = s.id
        LEFT JOIN network_devices nd ON e.network_device_id = nd.id
        LEFT JOIN users u ON e.assigned_to = u.id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (query.keyword) {
        sql += ' AND (e.title LIKE ? OR e.description LIKE ?)';
        const kw = `%${query.keyword}%`;
        params.push(kw, kw);
      }
      if (query.instance_id !== undefined) {
        sql += ' AND e.instance_id = ?';
        params.push(query.instance_id);
      }
      const searchScope = this.instanceScope(
        'e.instance_id',
        query.allowed_instance_ids,
        query.allowed_event_ids,
        query.allowed_server_ids,
        query.allowed_network_device_ids,
      );
      sql += searchScope.sql;
      params.push(...searchScope.params);
      if (query.status) {
        const statuses = query.status.split(',').map(s => s.trim()).filter(Boolean);
        if (statuses.length === 1) {
          sql += ' AND e.status = ?';
          params.push(statuses[0]);
        } else if (statuses.length > 1) {
          sql += ` AND e.status IN (${statuses.map(() => '?').join(',')})`;
          params.push(...statuses);
        }
      }
      if (query.severity) {
        sql += ' AND e.severity = ?';
        params.push(query.severity);
      }
      if (query.date_from) {
        sql += ' AND e.created_at >= ?';
        params.push(query.date_from);
      }
      if (query.date_to) {
        sql += ' AND e.created_at <= ?';
        params.push(query.date_to);
      }

      sql += ' GROUP BY e.id ORDER BY e.created_at DESC';

      const limit = query.limit ?? 50;
      const offset = query.offset ?? 0;
      sql += ' LIMIT ? OFFSET ?';
      params.push(limit, offset);

      const [rows] = await pool.execute(sql, params) as any;
      return rows;
    } catch (error) {
      if (query.strict) throw error;
      console.error('搜索事件失败:', error);
      return [];
    }
  }

  /**
   * 事件统计
   */
  async getEventStats(
    allowedInstanceIds: readonly number[] | null = null,
    allowedEventIds?: readonly number[],
    options?: {
      strict?: boolean;
      allowed_server_ids?: readonly number[] | null;
      allowed_network_device_ids?: readonly number[] | null;
    },
  ): Promise<{
    total: number; open: number; investigating: number;
    handled: number; resolved: number; closed: number;
  }> {
    const pool = this.getPool();
    if (!pool) {
      if (options?.strict) throw new Error('EVENT_STORE_UNAVAILABLE');
      return { total: 0, open: 0, investigating: 0, handled: 0, resolved: 0, closed: 0 };
    }

    try {
      const scope = this.instanceScope(
        'instance_id',
        allowedInstanceIds,
        allowedEventIds,
        options?.allowed_server_ids,
        options?.allowed_network_device_ids,
      );
      const [rows] = await pool.execute(
        `SELECT
          COUNT(*) AS total,
          COUNT(CASE WHEN status = 'open' THEN 1 END) AS open,
          COUNT(CASE WHEN status = 'investigating' THEN 1 END) AS investigating,
          COUNT(CASE WHEN status = 'handled' THEN 1 END) AS handled,
          COUNT(CASE WHEN status = 'resolved' THEN 1 END) AS resolved,
          COUNT(CASE WHEN status = 'closed' THEN 1 END) AS closed
         FROM alert_events
         WHERE 1 = 1 ${scope.sql}`,
        scope.params,
      ) as any;

      return rows[0] || { total: 0, open: 0, investigating: 0, handled: 0, resolved: 0, closed: 0 };
    } catch (error) {
      if (options?.strict) throw error;
      console.error('获取事件统计失败:', error);
      return { total: 0, open: 0, investigating: 0, handled: 0, resolved: 0, closed: 0 };
    }
  }

  /** All lifecycle writes and their audit use one locked InnoDB transaction. */
  private async _withEventLock(
    eventId: number,
    operation: (connection: mysql.PoolConnection, event: any) => Promise<void>,
    options?: { reportUnknownCommit?: boolean },
  ): Promise<{ success: boolean; error?: string; outcomeUnknown?: true }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    let connection: mysql.PoolConnection | undefined;
    let committing = false;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [events] = await connection.execute('SELECT * FROM alert_events WHERE id = ? FOR UPDATE', [eventId]) as any;
      if (!events.length) throw new Error('事件不存在');
      await operation(connection, events[0]);
      assertWorkflowActive();
      committing = true;
      await connection.commit();
      return { success: true };
    } catch (error: any) {
      if (connection) {
        try { await connection.rollback(); } catch { connection.destroy(); }
      }
      return { success: false, error: error.message, ...(committing && options?.reportUnknownCommit ? { outcomeUnknown: true } : {}) };
    } finally {
      connection?.release();
    }
  }

  /** 执行状态流转；重复动作返回冲突，不覆盖首次审计。 */
  private async _transitionStatus(
    eventId: number,
    newStatus: string,
    userId: number | undefined,
    details: any,
  ): Promise<{ success: boolean; error?: string }> {
    if (!Number.isSafeInteger(userId) || !userId || userId < 1) return { success: false, error: '缺少有效操作者' };
    return this._withEventLock(eventId, async (connection, event) => {
      if (!VALID_STATUS_TRANSITIONS[event.status]?.includes(newStatus)) throw new Error(`不允许从当前状态转换到 ${newStatus}（重复操作或流转冲突）`);
      if (newStatus === 'investigating') {
        await connection.execute('UPDATE alert_events SET status = ?, assigned_to = ? WHERE id = ?', [newStatus, userId, eventId]);
      } else {
        await connection.execute('UPDATE alert_events SET status = ? WHERE id = ?', [newStatus, eventId]);
      }
      await this._logEvent(eventId, 'status_changed', userId, { from: event.status, to: newStatus, ...details }, connection);
    });
  }

  /**
   * 获取事件操作日志
   */
  async getEventLogs(eventId: number): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) throw new Error('EVENT_LOGS_UNAVAILABLE');

    try {
      const [rows] = await pool.execute(
        `SELECT l.id, l.event_id, l.action, l.actor_id, l.details, l.created_at, u.username AS actor_name
         FROM alert_event_logs l
         LEFT JOIN users u ON l.actor_id = u.id
         WHERE l.event_id = ?
         ORDER BY l.created_at ASC`,
        [eventId]
      ) as any;
      return rows.map((row: any) => ({
        ...row,
        actor: row.actor_name || (row.actor_id ? `用户 #${row.actor_id}` : undefined),
        note: typeof row.details === 'string' ? row.details : JSON.stringify(row.details),
      }));
    } catch (error) {
      throw new Error(error instanceof Error && error.message === 'EVENT_LOGS_UNAVAILABLE'
        ? error.message : 'EVENT_LOGS_UNAVAILABLE');
    }
  }

  /**
   * 记录事件日志
   */
  private async _logEvent(
    eventId: number,
    action: string,
    userId: number | undefined,
    details: any,
    connection?: mysql.PoolConnection,
  ): Promise<void> {
    const pool = connection ?? this.getPool();
    if (!pool) return;

    await pool.execute(
      `INSERT INTO alert_event_logs (event_id, action, actor_id, details, created_at)
       VALUES (?, ?, ?, ?, NOW())`,
      [eventId, action, userId || null, JSON.stringify(details)]
    );
  }
}

// 单例导出
export const alertEventService = new AlertEventService();
