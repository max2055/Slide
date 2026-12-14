/**
 * 历史归档告警事件只读查询服务（HertzBeat 监控切换后保留历史归档与 AI 工作台事件队列只读能力，
 * 不包含已退役的 V1/V2 事件写入、模板触发状态机或自动恢复逻辑）。
 */
import type mysql from 'mysql2/promise';
import { dbConnection } from './db-connection.js';

class AlertEventService {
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

  async getEvents(options?: {
    resource?: { type: 'instance' | 'server' | 'network_device'; id: number };
    from?: string;
    to?: string;
    strict?: boolean;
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
        ? 'LEFT JOIN metric_trigger_episodes target_episode ON target_episode.event_id = e.id'
        : '';
      const targetColumns = { instance: 'instance_id', server: 'server_id', network_device: 'network_device_id' };
      const episodeResourceId = "(target_episode.payload->>'$.resource.id')";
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

      const [rows] = await pool.query(sql, pageParams) as any;
      const [countRows] = await pool.query(
        `SELECT COUNT(DISTINCT e.id) AS total FROM alert_events e ${episodeJoin} ${where}`,
        params,
      ) as any;
      const total = Number(countRows[0]?.total ?? 0);
      return { items: rows, total };
    } catch (error) {
      if (options?.strict) throw error;
      console.error('获取事件列表失败:', error);
      return { items: [], total: 0 };
    }
  }

  async getEventIdentityById(eventId: number): Promise<{
    id: number;
    instance_id: number | null;
    server_id: number | null;
    network_device_id: number | null;
  } | null> {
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

  async getEventById(eventId: number, options?: { strict?: boolean }): Promise<any | null> {
    const pool = this.getPool();
    if (!pool) {
      if (options?.strict) throw new Error('EVENT_STORE_UNAVAILABLE');
      return null;
    }

    try {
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
        [eventId],
      ) as any;

      if (!Array.isArray(events) || events.length === 0) return null;

      const [alerts] = await pool.execute(
        `SELECT a.id, a.level, a.status, a.title, a.metric_name, a.metric_value, a.created_at
         FROM alert_event_members m
         JOIN alerts a ON m.alert_id = a.id
         WHERE m.event_id = ?
         ORDER BY a.created_at ASC`,
        [eventId],
      ) as any;

      const [logs] = await pool.execute(
        `SELECT id, action, actor_id, details, created_at
         FROM alert_event_logs
         WHERE event_id = ?
         ORDER BY created_at DESC`,
        [eventId],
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
         ORDER BY mttr_minutes`,
        scope.params,
      ) as any;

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

      sql += ' GROUP BY e.id ORDER BY e.created_at DESC LIMIT ? OFFSET ?';
      params.push(Number(query.limit ?? 50), Number(query.offset ?? 0));

      const [rows] = await pool.query(sql, params) as any;
      return rows;
    } catch (error) {
      if (query.strict) throw error;
      console.error('搜索事件失败:', error);
      return [];
    }
  }

  async getEventStats(
    allowedInstanceIds: readonly number[] | null = null,
    allowedEventIds?: readonly number[],
    options?: {
      strict?: boolean;
      allowed_server_ids?: readonly number[] | null;
      allowed_network_device_ids?: readonly number[] | null;
    },
  ): Promise<{
    total: number;
    open: number;
    investigating: number;
    handled: number;
    resolved: number;
    closed: number;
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
        [eventId],
      ) as any;
      return rows.map((row: any) => ({
        ...row,
        actor: row.actor_name || (row.actor_id ? `用户 #${row.actor_id}` : undefined),
        note: typeof row.details === 'string' ? row.details : JSON.stringify(row.details),
      }));
    } catch (error) {
      throw new Error(
        error instanceof Error && error.message === 'EVENT_LOGS_UNAVAILABLE'
          ? error.message
          : 'EVENT_LOGS_UNAVAILABLE',
      );
    }
  }
}

export const alertEventService = new AlertEventService();
