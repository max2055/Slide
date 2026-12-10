import { enqueueNotificationTransition } from './notification-transition.js';
import { publicMaintenanceTags } from './maintenance-public-tags.js';
/**
 * 告警数据库服务
 */
import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection';
import { admitPersistedAlert } from './investigations/automatic-alert-admission.js';

const dimensionKey = (dimensions?: Record<string, string> | null) =>
  JSON.stringify(Object.fromEntries(Object.entries(dimensions ?? {}).sort(([a], [b]) => a.localeCompare(b))));

export type ResolvedAlertTargetType = 'instance' | 'server' | 'network_device' | 'unknown';
export type AlertTargetAnomaly = 'TARGET_CONFLICT' | 'TARGET_MISSING' | null;

export interface ResolvedAlertTarget {
  target_type: ResolvedAlertTargetType;
  instance_id: number | null;
  server_id: number | null;
  network_device_id: number | null;
  recovered: boolean;
  anomaly: AlertTargetAnomaly;
}

function positiveTargetId(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * Resolve an alert row's effective target from its persisted reference columns.
 * When exactly one target ID is populated, that target is unambiguous even if
 * a legacy/default target_type column disagrees. Rows with multiple target IDs
 * or zero target IDs are explicitly flagged as anomalous instead of fabricating
 * invalid links such as "实例 #null".
 */
export function resolveAlertTarget(row: {
  target_type?: string | null;
  instance_id?: unknown;
  server_id?: unknown;
  network_device_id?: unknown;
}): ResolvedAlertTarget {
  const instance_id = positiveTargetId(row.instance_id);
  const server_id = positiveTargetId(row.server_id);
  const network_device_id = positiveTargetId(row.network_device_id);
  const present: Array<'instance' | 'server' | 'network_device'> = [];
  if (instance_id !== null) present.push('instance');
  if (server_id !== null) present.push('server');
  if (network_device_id !== null) present.push('network_device');

  if (present.length === 1) {
    const resolvedType = present[0];
    return {
      target_type: resolvedType,
      instance_id,
      server_id,
      network_device_id,
      recovered: Boolean(row.target_type && row.target_type !== resolvedType),
      anomaly: null,
    };
  }
  if (present.length > 1) {
    return {
      target_type: 'unknown',
      instance_id,
      server_id,
      network_device_id,
      recovered: false,
      anomaly: 'TARGET_CONFLICT',
    };
  }
  const declared = row.target_type === 'instance' || row.target_type === 'server' || row.target_type === 'network_device'
    ? row.target_type
    : 'unknown';
  return {
    target_type: declared,
    instance_id: null,
    server_id: null,
    network_device_id: null,
    recovered: false,
    anomaly: 'TARGET_MISSING',
  };
}

export interface Alert {
  id: number;
  instance_id: number | null;
  server_id: number | null;
  target_type?: 'instance' | 'server' | 'network_device';
  network_device_id?: number | null;
  network_device_name?: string;
  alert_type: 'performance' | 'availability' | 'security' | 'backup' | 'replication' | 'capacity';
  level: 'info' | 'warning' | 'error' | 'critical' | 'p0';
  title: string;
  message: string;
  description: string | null;
  status: 'unread' | 'read' | 'acknowledged' | 'resolved' | 'closed';
  acknowledged_by: number | null;
  acknowledged_at: Date | null;
  resolved_by: number | null;
  resolved_at: Date | null;
  assigned_to: number | null;
  source: string | null;
  metric_name: string | null;
  metric_value: string | null;
  threshold_value: string | null;
  tags: any;
  created_at: Date;
  updated_at: Date;
}

export interface AlertRule {
  id: number;
  name: string;
  description: string | null;
  metric_name: string;
  operator: '>' | '<' | '>=' | '<=' | '=' | '!=';
  threshold: number;
  threshold_template?: { warning: number; error: number; critical: number } | null;
  duration_seconds: number;
  severity: 'info' | 'warning' | 'error' | 'critical';
  enabled: boolean;
  notification_channels: any;
  threshold_type: 'static' | 'dynamic';
  dynamic_config?: { sigma?: number; lookback_days?: number; } | null;
  silence_minutes: number;
  db_types?: string[] | null;
  instance_ids?: number[] | null;
  /** @deprecated metric_templates system removed (Phase 130) — kept for backward compat with existing data */
  template_id?: number | null;
  target_type?: 'instance' | 'server' | 'network_device';
  network_device_id?: number | null;
  server_id?: number | null;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
}

class AlertDatabaseService {
  /**
   * 将数据库行转为 Alert 对象
   */
  private _rowToAlert(row: any): Alert {
    return {
      id: row.id,
      instance_id: row.instance_id,
      server_id: row.server_id,
      target_type: row.target_type,
      network_device_id: row.network_device_id == null ? null : Number(row.network_device_id),
      alert_type: row.alert_type,
      level: row.level,
      title: row.title,
      message: row.message,
      description: row.description,
      status: row.status,
      acknowledged_by: row.acknowledged_by,
      acknowledged_at: row.acknowledged_at,
      resolved_by: row.resolved_by,
      resolved_at: row.resolved_at,
      assigned_to: row.assigned_to,
      source: row.source,
      metric_name: row.metric_name,
      metric_value: row.metric_value,
      threshold_value: row.threshold_value,
      tags: publicMaintenanceTags(row.tags) ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /**
   * 获取数据库连接池
   */
  private getPool(): mysql.Pool | null {
    return dbConnection.getPool();
  }

  /**
   * 检查数据库是否已连接
   */
  private isConnected(): boolean {
    return dbConnection.isConnected();
  }

  /**
   * 创建告警
   */
  async createAlert(data: {
    instance_id?: number;
    server_id?: number;
    target_type?: 'instance' | 'server' | 'network_device';
    network_device_id?: number;
    alert_type: string;
    level: string;
    title: string;
    message: string;
    description?: string;
    source?: string;
    metric_name?: string;
    metric_value?: string;
    threshold_value?: string;
    tags?: any;
  }, connection?: mysql.PoolConnection): Promise<{ success: boolean; alertId?: number; error?: string }> {
    const pool = connection ?? this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute(
        `INSERT INTO alerts
         (instance_id, server_id, target_type, network_device_id, alert_type, level, title, message, description, source, metric_name, metric_value, threshold_value, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.instance_id || null,
          data.server_id || null,
          data.target_type || (data.network_device_id ? 'network_device' : data.server_id ? 'server' : 'instance'),
          data.network_device_id || null,
          data.alert_type,
          data.level,
          data.title,
          data.message,
          data.description || null,
          data.source || null,
          data.metric_name || null,
          data.metric_value || null,
          data.threshold_value || null,
          JSON.stringify({ ...(data.tags && typeof data.tags === 'object' && !Array.isArray(data.tags) ? data.tags : {}),
            auto_analysis: { status: 'pending' } }),
        ]
      ) as any;

      // Explicit transactions are recovered only after their commit is visible.
      if (!connection) await admitPersistedAlert(Number(result.insertId)).catch(() => {
        console.warn(`[AutomaticAlertAdmission] interrupted after persisted alert #${result.insertId}`);
      });
      return { success: true, alertId: result.insertId };
    } catch (error: any) {
      console.error('创建告警失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 获取告警列表
   */
  async getAlerts(options?: {
    alert_id?: number;
    instance_id?: number;
    /** Only alerts bound to database instances, excluding global/server/network rows. */
    instance_only?: boolean;
    allowed_instance_ids?: readonly number[] | null;
    /** Target-specific scopes: null is unrestricted, [] denies that target class. */
    allowed_server_ids?: readonly number[] | null;
    allowed_network_device_ids?: readonly number[] | null;
    server_id?: number;
    status?: string;
    active_only?: boolean;
    since?: Date;
    level?: string;
    limit?: number;
    offset?: number;
    strict?: boolean;
  }): Promise<any> {
    const pool = this.getPool();
    if (!pool) {
      if (options?.strict) throw new Error('ALERTS_UNAVAILABLE');
      return [];
    }

    try {
      const targetScopeEnabled = options?.allowed_server_ids !== undefined
        || options?.allowed_network_device_ids !== undefined;

      const buildWhere = (includeStatusAndLevel = true, includeLevel = true): { clause: string; params: any[] } => {
        const whereParts: string[] = [];
        const whereParams: any[] = [];

        if (options?.instance_only) {
          whereParts.push("(a.target_type = 'instance' OR a.target_type IS NULL) AND a.instance_id IS NOT NULL AND a.server_id IS NULL AND a.network_device_id IS NULL");
        }

        if (options?.alert_id !== undefined) {
          whereParts.push('a.id = ?');
          whereParams.push(options.alert_id);
        }

        if (options?.instance_id !== undefined) {
          whereParts.push('a.instance_id = ?');
          whereParams.push(options.instance_id);
        }

        if (targetScopeEnabled) {
          const targetBranches: string[] = [];
          const targetExpression = {
            instance: "(a.target_type = 'instance' AND a.server_id IS NULL AND a.network_device_id IS NULL OR (a.target_type IS NULL AND a.server_id IS NULL AND a.network_device_id IS NULL) OR (a.instance_id IS NOT NULL AND a.server_id IS NULL AND a.network_device_id IS NULL))",
            server: "(a.target_type = 'server' AND a.instance_id IS NULL AND a.network_device_id IS NULL OR (a.server_id IS NOT NULL AND a.instance_id IS NULL AND a.network_device_id IS NULL))",
            networkDevice: "(a.target_type = 'network_device' AND a.instance_id IS NULL AND a.server_id IS NULL OR (a.network_device_id IS NOT NULL AND a.instance_id IS NULL AND a.server_id IS NULL))",
          };

          // Callers that do not provide an instance scope retain the historical
          // unrestricted behavior. Scoped routes pass an explicit list.
          if (options?.allowed_instance_ids === null || options?.allowed_instance_ids === undefined) {
            targetBranches.push(targetExpression.instance);
          } else if (options.allowed_instance_ids.length === 0) {
            // Global instance alerts remain visible, but null instance IDs on
            // server/network rows are no longer an implicit authorization.
            targetBranches.push(`${targetExpression.instance} AND a.instance_id IS NULL`);
          } else {
            targetBranches.push(`${targetExpression.instance} AND (a.instance_id IS NULL OR a.instance_id IN (${options.allowed_instance_ids.map(() => '?').join(', ')}))`);
            whereParams.push(...options.allowed_instance_ids);
          }

          const addTargetBranch = (
            allowedIds: readonly number[] | null | undefined,
            expression: string,
            column: string,
          ) => {
            if (allowedIds === undefined) return;
            if (allowedIds === null) {
              targetBranches.push(expression);
              return;
            }
            if (allowedIds.length === 0) return;
            targetBranches.push(`${expression} AND ${column} IN (${allowedIds.map(() => '?').join(', ')})`);
            whereParams.push(...allowedIds);
          };

          addTargetBranch(options?.allowed_server_ids, targetExpression.server, 'a.server_id');
          addTargetBranch(options?.allowed_network_device_ids, targetExpression.networkDevice, 'a.network_device_id');
          // Unrestricted callers can inspect historical conflicting multi-target rows for diagnosis.
          if ((options?.allowed_instance_ids === null || options?.allowed_instance_ids === undefined)
            && options?.allowed_server_ids === null
            && options?.allowed_network_device_ids === null) {
            targetBranches.push('((a.instance_id IS NOT NULL) + (a.server_id IS NOT NULL) + (a.network_device_id IS NOT NULL) > 1)');
          }
          whereParts.push(targetBranches.length ? `(${targetBranches.join(' OR ')})` : '1=0');
        } else if (options?.allowed_instance_ids !== undefined && options.allowed_instance_ids !== null) {
          // Preserve the legacy behavior for callers that have not opted into
          // target-specific scopes yet.
          if (options.allowed_instance_ids.length === 0) {
            whereParts.push('a.instance_id IS NULL');
          } else {
            whereParts.push(`(a.instance_id IS NULL OR a.instance_id IN (${options.allowed_instance_ids.map(() => '?').join(', ')}))`);
            whereParams.push(...options.allowed_instance_ids);
          }
        }

        if (options?.server_id !== undefined) {
          whereParts.push('a.server_id = ?');
          whereParams.push(options.server_id);
        }

        if (includeStatusAndLevel && options?.active_only) {
          whereParts.push("(a.status IS NULL OR a.status NOT IN ('resolved', 'closed'))");
        }

        if (includeStatusAndLevel && options?.since) {
          whereParts.push('a.created_at >= ?');
          whereParams.push(options.since);
        }

        if (includeStatusAndLevel && options?.status) {
          const statuses = options.status.split(',').map(s => s.trim()).filter(Boolean);
          if (statuses.length === 1) {
            whereParts.push('a.status = ?');
            whereParams.push(statuses[0]);
          } else if (statuses.length > 1) {
            whereParts.push(`a.status IN (${statuses.map(() => '?').join(',')})`);
            whereParams.push(...statuses);
          }
        }

        if (includeStatusAndLevel && includeLevel && options?.level) {
          whereParts.push('a.level = ?');
          whereParams.push(options.level);
        }

        return { clause: whereParts.length ? whereParts.join(' AND ') : '1=1', params: whereParams };
      };

      const baseWhere = buildWhere();
      let sql = `
        SELECT a.id, a.instance_id, COALESCE(d.name, '') as instance_name,
               a.server_id, COALESCE(s.label, s.host, '') as server_name,
               a.target_type, a.network_device_id,
               COALESCE(n.label, n.name, '') as network_device_name,
               a.alert_type, a.level, a.title, a.message, a.description,
               a.status, a.acknowledged_by, a.acknowledged_at, a.resolved_by, a.resolved_at,
               a.assigned_to, a.source, a.metric_name, a.metric_value, a.threshold_value,
               a.tags, a.created_at, a.updated_at
        FROM alerts a
        LEFT JOIN database_instances d ON a.instance_id = d.id
        LEFT JOIN servers s ON a.server_id = s.id
        LEFT JOIN network_devices n ON a.network_device_id = n.id
        WHERE ${baseWhere.clause}
      `;
      const params: any[] = [...baseWhere.params];

      sql += ' ORDER BY a.created_at DESC, a.id DESC';

      if (options?.limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(options.limit);
      }
      if (options?.offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(options.offset);
      }

      const [rows] = await pool.query(sql, params) as any;

      // Get total and breakdown counts for pagination
      let total = rows.length;
      let unread = 0, critical = 0, warning = 0, resolved = 0;
      // Preserve raw values, including future/invalid persisted levels. Scope is
      // the selected status/authorized targets, independent of page and level.
      const levelWhere = buildWhere(true, false);
      const [levelRows] = options?.limit === undefined && !options?.level
        ? [rows.reduce((counts: any[], row: any) => {
            const entry = counts.find(count => count.level === row.level);
            if (entry) entry.total++; else counts.push({ level: row.level, total: 1 });
            return counts;
          }, [])]
        : await pool.query(
            `SELECT a.level, COUNT(*) AS total FROM alerts a WHERE ${levelWhere.clause} GROUP BY a.level`,
            levelWhere.params,
          ) as any;
      const level_counts: Record<string, number> = Object.fromEntries(levelRows.map((row: any) => [row.level, Number(row.total)]));
      critical = level_counts.critical ?? 0;
      warning = level_counts.warning ?? 0;
      if (options?.limit !== undefined) {
        const whereClause = `WHERE ${baseWhere.clause}`;
        const countParams = baseWhere.params;
        const [[{ total: t }]] = await pool.query(`SELECT COUNT(*) AS total FROM alerts a ${whereClause}`, countParams) as any;
        total = t ?? rows.length;
        const [[{ total: ur }]] = await pool.query(`SELECT COUNT(*) AS total FROM alerts a WHERE ${levelWhere.clause} AND a.status NOT IN ('acknowledged','resolved','closed','read')`, levelWhere.params) as any;
        unread = ur ?? 0;
        // Resolved count: always cross-tab (ignores status filter)
        const resolvedWhereData = buildWhere(false);
        const [[{ total: rv }]] = await pool.query(
          `SELECT COUNT(*) AS total FROM alerts a WHERE ${resolvedWhereData.clause} AND a.status IN ('resolved','closed')`,
          resolvedWhereData.params
        ) as any;
        resolved = rv ?? 0;
      }

      return {
        items: rows.map((row: any) => {
        const resolved = resolveAlertTarget(row);
        return {
        id: row.id,
        instance_id: resolved.instance_id,
        instance_name: resolved.instance_id != null ? (row.instance_name || `实例 #${resolved.instance_id}`) : undefined,
        server_id: resolved.server_id,
        server_name: resolved.server_id != null ? (row.server_name || `服务器 #${resolved.server_id}`) : undefined,
        target_type: resolved.target_type,
        ...(resolved.anomaly ? { target_anomaly: resolved.anomaly } : {}),
        network_device_id: resolved.network_device_id,
        network_device_name: resolved.network_device_id != null ? (row.network_device_name || `网络设备 #${resolved.network_device_id}`) : undefined,
        alert_type: row.alert_type,
        severity: row.level,
        title: row.title,
        message: row.message,
        description: row.description,
        status: row.status,
        acknowledged: row.source === 'template-trigger' && row.status === 'closed' && row.resolved_by
          ? Boolean(row.acknowledged_at) : ['acknowledged', 'resolved', 'closed'].includes(row.status),
        acknowledged_by: row.acknowledged_by ? String(row.acknowledged_by) : undefined,
        acknowledged_at: row.acknowledged_at ? new Date(row.acknowledged_at).toISOString() : undefined,
        resolved_at: row.resolved_at ? new Date(row.resolved_at).toISOString() : undefined,
        resolved_by: row.resolved_by ? String(row.resolved_by) : (row.status === 'resolved' ? 'auto' : undefined),
        metric_name: row.metric_name || null,
        metric_value: row.metric_value || null,
        threshold_value: row.threshold_value || null,
        created_at: new Date(row.created_at).toISOString(),
      }; }),
      total,
      unread,
      critical,
      warning,
      resolved,
      level_counts,
      };
    } catch (error) {
      console.error('获取告警列表失败:', error);
      if (options?.strict) throw new Error('ALERTS_QUERY_FAILED', { cause: error });
      return { items: [], total: 0, unread: 0, critical: 0, warning: 0, resolved: 0, level_counts: {} };
    }
  }

  async getAlertAccessTarget(alertId: number): Promise<{ instance_id: number | null; server_id: number | null; network_device_id: number | null; target_type?: string } | null> {
    const pool = this.getPool();
    if (!pool || !Number.isSafeInteger(alertId) || alertId <= 0) return null;
    const [rows] = await pool.execute(
      'SELECT instance_id, server_id, network_device_id, target_type FROM alerts WHERE id = ? LIMIT 1',
      [alertId],
    ) as any;
    return Array.isArray(rows) && rows.length > 0
      ? { instance_id: rows[0].instance_id == null ? null : Number(rows[0].instance_id), server_id: rows[0].server_id == null ? null : Number(rows[0].server_id), network_device_id: rows[0].network_device_id == null ? null : Number(rows[0].network_device_id), target_type: rows[0].target_type }
      : null;
  }

  /**
   * 获取告警数量
   */
  async getAlertCount(options?: {
    instance_id?: number;
    status?: string;
    level?: string;
  }): Promise<number> {
    const pool = this.getPool();
    if (!pool) {
      return 0;
    }

    try {
      let sql = 'SELECT COUNT(*) as count FROM alerts WHERE 1=1';
      const params: any[] = [];

      if (options?.instance_id !== undefined) {
        sql += ' AND instance_id = ?';
        params.push(options.instance_id);
      }
      if (options?.status) {
        const statuses = options.status.split(',').map(s => s.trim()).filter(Boolean);
        if (statuses.length === 1) {
          sql += ' AND status = ?';
          params.push(statuses[0]);
        } else if (statuses.length > 1) {
          sql += ` AND status IN (${statuses.map(() => '?').join(',')})`;
          params.push(...statuses);
        }
      }
      if (options?.level) {
        sql += ' AND level = ?';
        params.push(options.level);
      }

      const [rows] = await pool.query(sql, params) as any;
      return rows[0]?.count || 0;
    } catch (error) {
      console.error('获取告警数量失败:', error);
      return 0;
    }
  }

  /**
   * 获取未读告警数量
   */
  async getUnreadAlertCount(): Promise<number> {
    return this.getAlertCount({ status: 'unread' });
  }

  /**
   * 标记告警已读
   */
  async markAlertAsRead(alertId: number, userId?: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      await pool.execute(
        'UPDATE alerts SET status = "read", acknowledged_by = ?, acknowledged_at = NOW() WHERE id = ? AND (NOT (source <=> "template-trigger") OR status IN (\"unread\",\"read\"))',
        [userId || null, alertId]
      );
      return { success: true };
    } catch (error: any) {
      console.error('标记告警已读失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 确认告警（人工确认：设置 status = 'acknowledged'）
   */
  async acknowledgeAlert(alertId: number, userId?: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute<mysql.ResultSetHeader>(
        `UPDATE alerts a SET a.status = 'acknowledged', a.acknowledged_by = ?, a.acknowledged_at = NOW()
         WHERE a.id = ? AND a.status IN ('unread','read') AND (
           (a.instance_id IS NOT NULL AND a.server_id IS NULL AND a.network_device_id IS NULL AND EXISTS (SELECT 1 FROM database_instances d WHERE d.id=a.instance_id AND d.lifecycle_state='available')) OR
           (a.server_id IS NOT NULL AND a.instance_id IS NULL AND a.network_device_id IS NULL AND EXISTS (SELECT 1 FROM servers s WHERE s.id=a.server_id)) OR
           (a.network_device_id IS NOT NULL AND a.instance_id IS NULL AND a.server_id IS NULL AND EXISTS (SELECT 1 FROM network_devices n WHERE n.id=a.network_device_id))
         )`,
        [userId || null, alertId]
      );
      return result.affectedRows === 1 ? { success: true } : { success: false, error: 'ALERT_NOT_ACKNOWLEDGEABLE' };
    } catch (error: any) {
      console.error('确认告警失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 标记所有告警已读
   */
  async markAllAlertsAsRead(userId?: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      await pool.execute(
        'UPDATE alerts SET status = "read", acknowledged_by = ?, acknowledged_at = NOW() WHERE status = "unread"',
        [userId || null]
      );
      return { success: true };
    } catch (error: any) {
      console.error('标记所有告警已读失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 清除告警（默认保留最近 30 天）
   */
  async clearAllAlerts(retentionDays: number = 30): Promise<{ success: boolean; error?: string; deletedCount?: number }> {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 0) {
      return { success: false, error: 'retentionDays 必须为非负整数' };
    }
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      if (retentionDays === 0) {
        // 显式传 0 才允许清除所有（需确认操作）
        const [rows] = await pool.execute('SELECT COUNT(*) as count FROM alerts WHERE NOT (source <=> \"template-trigger\")') as any;
        const total = rows[0]?.count || 0;
        await pool.execute('DELETE FROM alerts WHERE NOT (source <=> \"template-trigger\")');
        console.log(`⚠️ 已清除全部 ${total} 条告警记录（retentionDays=${retentionDays}）`);
        return { success: true, deletedCount: total };
      }

      // 默认行为：只清除超过 retentionDays 的旧告警
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
      const [result] = await pool.execute('DELETE FROM alerts WHERE created_at < ? AND NOT (source <=> \"template-trigger\")', [cutoff]) as any;
      const deletedCount = result.affectedRows ?? 0;
      if (deletedCount > 0) {
        console.log(`已清除 ${deletedCount} 条超过 ${retentionDays} 天的旧告警`);
      }
      return { success: true, deletedCount };
    } catch (error: any) {
      console.error('清除告警失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 解决告警
   */
  async resolveAlert(alertId: number, userId?: number, connection?: mysql.PoolConnection): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!connection && !pool) return {success:false,error:'数据库未连接'};
    const c=connection??await pool!.getConnection();let reusable=false;
    try {
      if(!connection)await c.beginTransaction();
      const [rows]=await c.execute<mysql.RowDataPacket[]>('SELECT status,source FROM alerts WHERE id=? FOR UPDATE',[alertId]);
      if (!rows.length) throw Error('告警不存在');
      if (rows[0].source === 'template-trigger') throw Error('模板告警按触发器配置的恢复方式处理');
      if(!['resolved','closed'].includes(rows[0].status)){
        await c.execute('UPDATE alerts SET status="resolved",resolved_by=?,resolved_at=NOW() WHERE id=?',[userId??null,alertId]);
        await enqueueNotificationTransition(c,alertId,{id:'recovery',phase:'recovery',at:new Date().toISOString()});
      }
      if(!connection)await c.commit();reusable=true;return {success:true};
    } catch(error) {
      if(connection)throw error;
      try{await c.rollback();reusable=true;}catch{}
      return {success:false,error:error instanceof Error?error.message:'ALERT_RECOVERY_UNKNOWN'};
    } finally {if(!connection){if(reusable)c.release();else c.destroy();}}
  }

  /**
   * 查找未解决的告警（去重用）
   */
  async findActiveAlert(instanceId: number, metricName: string, ruleId: number): Promise<Alert | null> {
    const pool = this.getPool();
    if (!pool) return null;

    try {
      // 先按 rule_id 精确匹配
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT * FROM alerts
         WHERE instance_id = ? AND metric_name = ?
         AND JSON_EXTRACT(tags, '$.rule_id') = ?
         AND status IN ('unread', 'read', 'acknowledged')
         ORDER BY created_at DESC LIMIT 1`,
        [instanceId, metricName, ruleId]
      );
      if (rows.length > 0) return this._rowToAlert(rows[0]);

      // 回退：rule_id 可能因旧数据为 null 而没匹配到，按 instance+metric 匹配
      const [fallbackRows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT * FROM alerts
         WHERE instance_id = ? AND metric_name = ?
         AND status IN ('unread', 'read', 'acknowledged')
         ORDER BY created_at DESC LIMIT 1`,
        [instanceId, metricName]
      );
      return fallbackRows.length > 0 ? this._rowToAlert(fallbackRows[0]) : null;
    } catch (error) {
      console.error('查找活跃告警失败:', error);
      return null;
    }
  }

  /**
   * 查找未解决的服务器告警（去重用）
   */
  async findActiveServerAlert(serverId: number, metricName: string, ruleId: number,
    dimensions?: Record<string, string> | null): Promise<Alert | null> {
    const candidates = await this.findActiveServerAlerts(serverId, metricName, ruleId);
    return candidates.find(alert => dimensionKey(alert.tags?.dimensions) === dimensionKey(dimensions)) ?? null;
  }

  /** Recovery must evaluate each active dimension, never borrow another rule's row. */
  async findActiveServerAlerts(serverId: number, metricName: string, ruleId: number): Promise<Alert[]> {
    const pool = this.getPool();
    if (!pool) return [];

    try {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT * FROM alerts
         WHERE server_id = ? AND metric_name = ?
         AND (JSON_EXTRACT(tags, '$.rule_id') = CAST(? AS JSON)
           OR JSON_EXTRACT(tags, '$.rule_id') IS NULL
           OR JSON_TYPE(JSON_EXTRACT(tags, '$.rule_id')) = 'NULL')
         AND status IN ('unread', 'read', 'acknowledged')
         ORDER BY (JSON_EXTRACT(tags, '$.rule_id') = CAST(? AS JSON)) DESC,
           created_at DESC, id DESC`,
        [serverId, metricName, ruleId, ruleId]
      );
      // Prefer the exact rule over legacy rows separately for each dimension.
      const seen = new Set<string>();
      return rows.map(row => this._rowToAlert(row)).filter(alert => {
        const key = dimensionKey(alert.tags?.dimensions);
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
    } catch (error) {
      console.error('查找活跃服务器告警失败:', error);
      return [];
    }
  }

  /** Find an active network-device alert, preserving interface dimensions. */
  async findActiveNetworkDeviceAlert(
    networkDeviceId: number,
    metricName: string,
    ruleId: number,
    dimensions?: Record<string, string>,
  ): Promise<Alert | null> {
    const pool = this.getPool();
    if (!pool) throw new Error('RESOURCE_STORE_UNAVAILABLE');
    try {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT * FROM alerts
         WHERE network_device_id = ? AND target_type = 'network_device' AND metric_name = ?
         AND JSON_EXTRACT(tags, '$.rule_id') = CAST(? AS JSON)
         AND status IN ('unread', 'read', 'acknowledged')
         ORDER BY created_at DESC, id DESC`,
        [networkDeviceId, metricName, ruleId],
      );
      const canonical = dimensionKey(dimensions);
      for (const row of rows) {
        const tags = row.tags ? (typeof row.tags === 'string' ? JSON.parse(row.tags) : row.tags) : {};
        const rowDimensions = dimensionKey(tags?.dimensions);
        if (canonical === rowDimensions) return this._rowToAlert(row);
      }
      return null;
    } catch (error) {
      console.error('查找网络设备活跃告警失败:', error);
      throw error;
    }
  }

  /**
   * 更新已有告警的指标值和更新时间（去重 touch）
   */
  async touchAlert(alertId: number, metricValue: number, observation?: { tags: Record<string, unknown>; message: string; thresholdValue?: string }, strict = false): Promise<void> {
    const pool = this.getPool();
    if (!pool) { if (strict) throw new Error('RESOURCE_STORE_UNAVAILABLE'); return; }

    try {
      if (observation) await pool.execute(
        `UPDATE alerts SET metric_value = ?, message = ?, threshold_value = COALESCE(?, threshold_value),
          tags = JSON_MERGE_PATCH(CASE WHEN JSON_VALID(tags) THEN tags ELSE JSON_OBJECT() END, CAST(? AS JSON)),
          updated_at = NOW() WHERE id = ?`,
        [metricValue, observation.message, observation.thresholdValue ?? null, JSON.stringify(observation.tags), alertId]
      );
      else await pool.execute(
        `UPDATE alerts SET metric_value = ?, updated_at = NOW() WHERE id = ?`,
        [metricValue, alertId]
      );
    } catch (error) {
      if (strict) throw error;
      console.error('更新告警指标值失败:', error);
    }
  }

  /**
   * 获取所有未解决的告警
   */
  async getActiveAlerts(strict = false): Promise<Alert[]> {
    const pool = this.getPool();
    if (!pool) { if (strict) throw new Error('RESOURCE_STORE_UNAVAILABLE'); return []; }

    try {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT * FROM alerts WHERE status IN ('unread', 'read', 'acknowledged')`
      );
      return rows.map(r => this._rowToAlert(r));
    } catch (error) {
      if (strict) throw error;
      console.error('获取活跃告警失败:', error);
      return [];
    }
  }

  /**
   * 删除告警
   */
  async deleteAlert(alertId: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute<mysql.ResultSetHeader>('DELETE FROM alerts WHERE id = ? AND NOT (source <=> \"template-trigger\")', [alertId]);
      return { success: result.affectedRows === 1 };
    } catch (error: any) {
      console.error('删除告警失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 根据 ID 获取告警规则
   */
  async getRuleById(ruleId: number): Promise<AlertRule | null> {
    const pool = this.getPool();
    if (!pool) return null;

    try {
      const [rows] = await pool.execute<mysql.RowDataPacket[]>(
        `SELECT id, name, description, metric_name, operator, threshold,
                threshold_template, threshold_type, dynamic_config, silence_minutes,
                db_types, instance_ids, template_id,
                duration_seconds, severity, enabled, notification_channels,
                target_type, server_id, network_device_id,
                created_by, created_at, updated_at
         FROM alert_rules WHERE id = ?`,
        [ruleId]
      );
      return rows.length > 0 ? rows[0] as AlertRule : null;
    } catch (error) {
      console.error('获取告警规则失败:', error);
      return null;
    }
  }

  /**
   * 获取告警规则列表
   */
  async getAlertRules(enabled?: boolean, strict = false): Promise<AlertRule[]> {
    const pool = this.getPool();
    if (!pool) {
      if (strict) throw new Error('RESOURCE_STORE_UNAVAILABLE');
      return [];
    }

    try {
      let sql = `
        SELECT id, name, description, metric_name, operator, threshold,
               threshold_template, threshold_type, dynamic_config, silence_minutes,
               db_types, instance_ids, template_id, duration_seconds, severity,
               enabled, notification_channels,
               target_type, server_id, network_device_id,
               created_by, created_at, updated_at
        FROM alert_rules
      `;
      const params: any[] = [];

      if (enabled !== undefined) {
        sql += ' WHERE enabled = ?';
        params.push(enabled ? 1 : 0);
      }

      sql += ' ORDER BY name';

      const [rows] = await pool.query(sql, params) as any;
      return rows.map((row: any) => ({
        ...row,
        enabled: Boolean(row.enabled),
      })) as AlertRule[];
    } catch (error) {
      if (strict) throw error;
      console.error('获取告警规则失败:', error);
      return [];
    }
  }

  /**
   * 创建告警规则
   */
  async createAlertRule(data: {
    name: string;
    description?: string;
    metric_name: string;
    operator: string;
    threshold: number;
    threshold_template?: { warning: number; error: number; critical: number } | null;
    threshold_type?: string;
    dynamic_config?: any;
    silence_minutes?: number;
    duration_seconds?: number;
    severity: string;
    notification_channels?: any;
    db_types?: string[] | null;
    instance_ids?: number[] | null;
    /** @deprecated metric_templates system removed (Phase 130), kept for data compat */
    template_id?: number | null;
    target_type?: 'instance' | 'server' | 'network_device';
    server_id?: number;
    network_device_id?: number;
    created_by?: number;
  }): Promise<{ success: boolean; ruleId?: number; error?: string }> {
    if (data.duration_seconds !== undefined && (!Number.isInteger(data.duration_seconds)
      || data.duration_seconds === null || data.duration_seconds < 0 || data.duration_seconds > 2147483647)) {
      return { success: false, error: '持续秒数必须为 0–2147483647 的整数；不能为 null' };
    }
    if ((data.threshold_type !== undefined && data.threshold_type !== 'static' && data.threshold_type !== 'dynamic')
      || (data.silence_minutes !== undefined && (!Number.isInteger(data.silence_minutes) || data.silence_minutes === null || data.silence_minutes < 0 || data.silence_minutes > 2147483647))) {
      return { success: false, error: '阈值类型必须为 static/dynamic，静默分钟必须为 0–2147483647 的整数；不能为 null' };
    }
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute(
        `INSERT INTO alert_rules
         (name, description, metric_name, operator, threshold, threshold_template,
          threshold_type, dynamic_config, silence_minutes, duration_seconds,
          severity, notification_channels, db_types, instance_ids, template_id,
          target_type, server_id, network_device_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.name,
          data.description || null,
          data.metric_name,
          data.operator,
          data.threshold,
          data.threshold_template ? JSON.stringify(data.threshold_template) : null,
          data.threshold_type || 'static',
          data.dynamic_config ? JSON.stringify(data.dynamic_config) : null,
          data.silence_minutes ?? 5,
          data.duration_seconds ?? 60,
          data.severity,
          data.notification_channels ? JSON.stringify(data.notification_channels) : null,
          data.db_types ? JSON.stringify(data.db_types) : null,
          data.instance_ids ? JSON.stringify(data.instance_ids) : null,
          data.template_id || null,
          data.target_type || 'instance',
          data.server_id || null,
          data.network_device_id || null,
          data.created_by || null,
        ]
      ) as any;

      return { success: true, ruleId: result.insertId };
    } catch (error: any) {
      console.error('创建告警规则失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 更新告警规则
   */
  async updateAlertRule(
    ruleId: number,
    data: {
      name?: string;
      description?: string;
      metric_name?: string;
      operator?: string;
      threshold?: number;
      threshold_type?: string;
      threshold_template?: any;
      dynamic_config?: any;
      silence_minutes?: number;
      duration_seconds?: number;
      severity?: string;
      enabled?: boolean;
      notification_channels?: any;
      db_types?: string[] | null;
      instance_ids?: number[] | null;
      /** @deprecated metric_templates system removed (Phase 130), kept for data compat */
      template_id?: number | null;
      target_type?: 'instance' | 'server' | 'network_device';
      server_id?: number | null;
      network_device_id?: number | null;
    }
  ): Promise<{ success: boolean; error?: string }> {
    if (data.duration_seconds !== undefined && (!Number.isInteger(data.duration_seconds)
      || data.duration_seconds === null || data.duration_seconds < 0 || data.duration_seconds > 2147483647)) {
      return { success: false, error: '持续秒数必须为 0–2147483647 的整数；不能为 null' };
    }
    if ((data.threshold_type !== undefined && data.threshold_type !== 'static' && data.threshold_type !== 'dynamic')
      || (data.silence_minutes !== undefined && (!Number.isInteger(data.silence_minutes) || data.silence_minutes === null || data.silence_minutes < 0 || data.silence_minutes > 2147483647))) {
      return { success: false, error: '阈值类型必须为 static/dynamic，静默分钟必须为 0–2147483647 的整数；不能为 null' };
    }
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const updates: string[] = [];
      const values: any[] = [];

      if (data.name !== undefined) {
        updates.push('name = ?');
        values.push(data.name);
      }
      if (data.description !== undefined) {
        updates.push('description = ?');
        values.push(data.description);
      }
      if (data.metric_name !== undefined) {
        updates.push('metric_name = ?');
        values.push(data.metric_name);
      }
      if (data.operator !== undefined) {
        updates.push('operator = ?');
        values.push(data.operator);
      }
      if (data.threshold !== undefined) {
        updates.push('threshold = ?');
        values.push(data.threshold);
      }
      if (data.duration_seconds !== undefined) {
        updates.push('duration_seconds = ?');
        values.push(data.duration_seconds);
      }
      if (data.severity !== undefined) {
        updates.push('severity = ?');
        values.push(data.severity);
      }
      if (data.enabled !== undefined) {
        updates.push('enabled = ?');
        values.push(data.enabled ? 1 : 0);
      }
      if (data.notification_channels !== undefined) {
        updates.push('notification_channels = ?');
        values.push(JSON.stringify(data.notification_channels));
      }
      if (data.threshold_type !== undefined) {
        updates.push('threshold_type = ?');
        values.push(data.threshold_type);
      }
      if (data.threshold_template !== undefined) {
        updates.push('threshold_template = ?');
        values.push(JSON.stringify(data.threshold_template));
      }
      if (data.dynamic_config !== undefined) {
        updates.push('dynamic_config = ?');
        values.push(data.dynamic_config ? JSON.stringify(data.dynamic_config) : null);
      }
      if (data.silence_minutes !== undefined) {
        updates.push('silence_minutes = ?');
        values.push(data.silence_minutes);
      }
      if (data.db_types !== undefined) {
        updates.push('db_types = ?');
        values.push(data.db_types ? JSON.stringify(data.db_types) : null);
      }
      if (data.instance_ids !== undefined) {
        updates.push('instance_ids = ?');
        values.push(data.instance_ids ? JSON.stringify(data.instance_ids) : null);
      }
      if (data.template_id !== undefined) {
        updates.push('template_id = ?');
        values.push(data.template_id);
      }
      if (data.target_type !== undefined) {
        updates.push('target_type = ?');
        values.push(data.target_type);
      }
      if (data.server_id !== undefined) {
        updates.push('server_id = ?');
        values.push(data.server_id);
      }
      if (data.network_device_id !== undefined) {
        updates.push('network_device_id = ?');
        values.push(data.network_device_id);
      }

      if (updates.length === 0) {
        return { success: true };
      }

      values.push(ruleId);

      const [result] = await pool.execute(
        `UPDATE alert_rules SET ${updates.join(', ')} WHERE id = ?`,
        values
      ) as any;

      if (result.affectedRows === 0) {
        return { success: false, error: '规则不存在' };
      }

      return { success: true };
    } catch (error: any) {
      console.error('更新告警规则失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 删除告警规则
   */
  async deleteAlertRule(ruleId: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute('DELETE FROM alert_rules WHERE id = ?', [ruleId]) as any;
      if (result.affectedRows === 0) {
        return { success: false, error: '规则不存在' };
      }
      return { success: true };
    } catch (error: any) {
      console.error('删除告警规则失败:', error);
      return { success: false, error: error.message };
    }
  }
}

// 单例
export const alertDatabaseService = new AlertDatabaseService();
