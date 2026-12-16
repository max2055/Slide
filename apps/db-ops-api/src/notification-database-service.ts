import { actorContextService,type ActorContext } from './auth/actor-context.js';
import { canReadResource } from './resources/resource-service.js';
import { publicMaintenanceTags } from './maintenance-public-tags.js';
import { boundMetricSource } from './monitoring/hertzbeat/bound-metrics.js';
import { configuredRules } from './monitoring/hertzbeat/events-sync.js';
import { alertAssociationBlocked } from './monitoring/hertzbeat/events-source.js';
import { eventResource } from './monitoring/hertzbeat/events-read.js';
/**
 * 通知数据库服务
 */
import mysql from 'mysql2/promise';
import { dbConnection, encryptData } from './db-connection';
import { applicableNotificationConfig, type NotificationChannelType } from './notification-channel-config.js';

export interface NotificationChannelConfig {
  webhook_url?: string;
  webhook_url_encrypted?: string;
  idempotency_contract?: 'receiver-deduplicates';
  idempotency_retention_seconds?: number;
  secret?: string;
  secret_encrypted?: string;
  severity?: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_username?: string;
  smtp_auth?: 'password' | 'oauth2';
  password?: string;
  password_encrypted?: string;
  oauth2_tenant?: string;
  oauth2_client_id?: string;
  oauth2_refresh_token?: string;
  oauth2_refresh_token_encrypted?: string;
  from?: string;
  to?: string;
  smtp_secure?: boolean;
  smtp_require_tls?: boolean;
}

export interface NotificationChannel {
  id: number;
  name: string;
  type: NotificationChannelType;
  config: NotificationChannelConfig;
  enabled: boolean;
  delivery_start_at?: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface NotificationRecord {
  id: number;
  alert_id: number;
  channel_id: number;
  status: 'pending' | 'sent' | 'failed' | 'suppressed';
  error: string | null;
  sent_at: Date | null;
  created_at: Date;
}

export interface PendingAlert {
  id: number;
  instance_id: number | null;
  source?: string | null;
  status?: string;
  alert_type: string;
  level: string;
  title: string;
  message: string;
  metric_name: string | null;
  metric_value: string | null;
  threshold_value: string | null;
  tags: any;
  created_at: Date;
  instance_name: string | null;
  instance_host: string | null;
}

class NotificationDatabaseService {
  private prepareConfigForStorage(type: string, config: Record<string, unknown>): Record<string, unknown> {
    const stored = applicableNotificationConfig(type, config);
    for (const field of ['webhook_url', 'password', 'secret', 'oauth2_refresh_token']) {
      if (!Object.hasOwn(stored, field)) continue;
      delete stored[field + '_encrypted'];
      if (typeof stored[field] === 'string' && stored[field].length > 0) {
        stored[field + '_encrypted'] = encryptData(stored[field]);
      }
      delete stored[field];
    }
    return stored;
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
   * 创建通知渠道
   */
  async createChannel(data: {
    name: string;
    type: string;
    config: any;
    enabled?: boolean;
  }): Promise<{ success: boolean; channelId?: number; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute(
        `INSERT INTO notification_channels (name, type, config, enabled, delivery_start_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [
          data.name,
          data.type,
          JSON.stringify(this.prepareConfigForStorage(data.type, data.config)),
          data.enabled !== undefined ? (data.enabled ? 1 : 0) : 1,
        ]
      ) as any;

      return { success: true, channelId: result.insertId };
    } catch (error: any) {
      console.error('创建通知渠道失败', { code: 'NOTIFICATION_CHANNEL_CREATE_FAILED' });
      return { success: false, error: 'NOTIFICATION_CHANNEL_CREATE_FAILED' };
    }
  }

  /**
   * 获取通知渠道列表
   */
  async getChannels(enabled?: boolean): Promise<NotificationChannel[]> {
    const pool = this.getPool();
    if (!pool) {
      if (enabled === true) throw new Error('NOTIFICATION_CHANNELS_UNAVAILABLE');
      return [];
    }

    try {
      let sql = `
        SELECT id, name, type, config, enabled, delivery_start_at, created_at, updated_at
        FROM notification_channels
      `;
      const params: any[] = [];

      if (enabled !== undefined) {
        sql += ' WHERE enabled = ?';
        params.push(enabled ? 1 : 0);
      }

      sql += ' ORDER BY name';

      const [rows] = await pool.execute(sql, params) as any;
      return rows.map((row: any) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
        enabled: Boolean(row.enabled),
        delivery_start_at: row.delivery_start_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }));
    } catch (error) {
      console.error('获取通知渠道失败', { code: 'NOTIFICATION_CHANNEL_UNAVAILABLE' });
      if (enabled === true) throw new Error('NOTIFICATION_CHANNELS_UNAVAILABLE');
      return [];
    }
  }

  /**
   * 按 ID 查询通知渠道
   */
  async getChannelById(id: number): Promise<NotificationChannel | null> {
    const pool = this.getPool();
    if (!pool) throw new Error('NOTIFICATION_CHANNEL_UNAVAILABLE');

    try {
      const [rows] = await pool.execute(
        `SELECT id, name, type, config, enabled, delivery_start_at, created_at, updated_at
         FROM notification_channels WHERE id = ?`,
        [id]
      ) as any;

      if (rows.length === 0) {
        return null;
      }

      const row = rows[0];
      return {
        id: row.id,
        name: row.name,
        type: row.type,
        config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
        enabled: Boolean(row.enabled),
        delivery_start_at: row.delivery_start_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    } catch (error) {
      console.error('获取通知渠道失败', { code: 'NOTIFICATION_CHANNEL_UNAVAILABLE' });
      throw new Error('NOTIFICATION_CHANNEL_UNAVAILABLE');
    }
  }

  /**
   * 更新通知渠道
   */
  async updateChannel(
    id: number,
    data: {
      name?: string;
      type?: string;
      config?: any;
      enabled?: boolean;
    }
  ): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    let connection: mysql.PoolConnection | undefined;
    try {
      const updates: string[] = [];
      const values: any[] = [];

      if (data.name !== undefined) {
        updates.push('name = ?');
        values.push(data.name);
      }
      if (data.type !== undefined) {
        updates.push('type = ?');
        values.push(data.type);
      }
      if (data.config !== undefined || data.type !== undefined) {
        // Serialize field edits with type switches and token rotation. All reads
        // and writes use this connection, including with a one-connection pool.
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [rows] = await connection.execute(
          'SELECT type, config FROM notification_channels WHERE id = ? FOR UPDATE', [id],
        ) as any;
        if (!rows[0]) {
          await connection.rollback();
          return { success: false, error: '通知渠道不存在' };
        }
        const existingType = rows[0].type;
        const existingConfig = typeof rows[0].config === 'string' ? JSON.parse(rows[0].config) : rows[0].config;
        const suppliedConfig = data.config && typeof data.config === 'object' ? data.config : {};
        const type = data.type ?? existingType;
        const config = this.prepareConfigForStorage(type, type === existingType
          ? { ...existingConfig, ...suppliedConfig } : suppliedConfig);
        updates.push('config = ?');
        values.push(JSON.stringify(config));
      }
      if (data.enabled !== undefined) {
        // Evaluate against the locked row's old enabled value, before assigning it.
        // A repeated save must not move pending alerts behind the activation fence.
        if (data.enabled) updates.push('delivery_start_at = IF(enabled = 0, CURRENT_TIMESTAMP, delivery_start_at)');
        updates.push('enabled = ?');
        values.push(data.enabled ? 1 : 0);
      }

      if (updates.length === 0) {
        return { success: true };
      }

      values.push(id);

      const [result] = await (connection ?? pool).execute(
        `UPDATE notification_channels SET ${updates.join(', ')} WHERE id = ?`,
        values
      ) as any;

      if (connection) await connection.commit();
      if (result.affectedRows === 0) {
        return { success: false, error: '通知渠道不存在' };
      }

      return { success: true };
    } catch (error: any) {
      if (connection) {
        try { await connection.rollback(); } catch { /* Unknown writes are never replayed. */ }
      }
      console.error('更新通知渠道失败', { code: 'NOTIFICATION_CHANNEL_UPDATE_FAILED' });
      return { success: false, error: 'NOTIFICATION_CHANNEL_UPDATE_FAILED' };
    } finally {
      connection?.release();
    }
  }

  /** Persists a Microsoft-issued rotated refresh token without reading or logging any channel secret. */
  async updateOAuth2RefreshToken(id: number, refreshToken: string, expected: NotificationChannelConfig): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    // MAX-590 review F1: a returned token belongs to the exact credential used
    // for the exchange. A single CAS also serializes competing rotations without
    // another pool connection or replaying a write whose outcome is unknown.
    if (!expected.oauth2_refresh_token_encrypted) return { success: false, error: 'NOTIFICATION_CREDENTIAL_CHANGED' };
    const identityFields = ['smtp_auth', 'smtp_host', 'smtp_port', 'smtp_username', 'smtp_secure', 'smtp_require_tls',
      'oauth2_tenant', 'oauth2_client_id', 'oauth2_refresh_token_encrypted'] as const;
    const identity = JSON.stringify(Object.fromEntries(identityFields.map(field => [field, expected[field]])));
    try {
      const [result] = await pool.execute(
        "UPDATE notification_channels SET config = JSON_SET(config, '$.oauth2_refresh_token_encrypted', ?), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND type = 'email' AND "
          + identityFields.map(field => `JSON_EXTRACT(config, '$.${field}') <=> JSON_EXTRACT(?, '$.${field}')`).join(' AND '),
        [encryptData(refreshToken), id, ...identityFields.map(() => identity)],
      ) as any;
      if (result.affectedRows === 0) return { success: false, error: 'NOTIFICATION_CREDENTIAL_CHANGED' };
      return { success: true };
    } catch (error: any) {
      console.error('更新 OAuth 刷新令牌失败', { code: 'NOTIFICATION_CREDENTIAL_UPDATE_FAILED' });
      return { success: false, error: 'NOTIFICATION_CREDENTIAL_UPDATE_FAILED' };
    }
  }

  /**
   * 删除通知渠道
   */
  async deleteChannel(id: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute('DELETE FROM notification_channels WHERE id = ?', [id]) as any;
      if (result.affectedRows === 0) {
        return { success: false, error: '通知渠道不存在' };
      }
      return { success: true };
    } catch {
      console.error('删除通知渠道失败', { code: 'NOTIFICATION_CHANNEL_DELETE_FAILED' });
      return { success: false, error: 'NOTIFICATION_CHANNEL_DELETE_FAILED' };
    }
  }

  /**
   * 获取待推送告警：status='unread' 且不存在于 notification_records 的告警
   * JOIN database_instances 获取实例名和主机
   */
  async getPendingAlerts(): Promise<PendingAlert[]> {
    const pool = this.getPool();
    if (!pool) throw new Error('NOTIFICATION_ALERTS_UNAVAILABLE');

    try {
      const [rows] = await pool.execute(
        `SELECT a.id, a.instance_id, a.source, a.status, a.alert_type, a.level, a.title, a.message,
                a.metric_name, a.metric_value, a.threshold_value, a.tags, a.created_at,
                di.name AS instance_name, di.host AS instance_host
         FROM alerts a
         LEFT JOIN database_instances di ON a.instance_id = di.id
         WHERE a.status = 'unread'
           AND NOT (a.source <=> 'template-trigger' AND COALESCE(a.tags->>'$.manual_silence_suppressed', 'false') = 'true')
         ORDER BY a.created_at ASC`
      ) as any;

      return rows.map((row: any) => ({
        id: row.id,
        instance_id: row.instance_id,
        source: row.source,
        status: row.status,
        alert_type: row.alert_type,
        level: row.level,
        title: row.title,
        message: row.message,
        metric_name: row.metric_name,
        metric_value: row.metric_value,
        threshold_value: row.threshold_value,
        tags: publicMaintenanceTags(row.tags),
        created_at: row.created_at,
        instance_name: row.instance_name,
        instance_host: row.instance_host,
      }));
    } catch (error) {
      console.error('获取待推送告警失败:', error);
      throw new Error('NOTIFICATION_ALERTS_UNAVAILABLE');
    }
  }

  /**
   * 获取已启用的通知渠道
   */
  async getEnabledChannels(): Promise<NotificationChannel[]> {
    return this.getChannels(true);
  }

  /**
   * 按 ID 获取告警（含实例名和主机信息），用于升级通知等场景
   */
  async getAlertById(alertId: number): Promise<PendingAlert | null> {
    const pool = this.getPool();
    if (!pool) return null;

    try {
      const [rows] = await pool.execute(
        `SELECT a.id, a.instance_id, a.source, a.status, a.alert_type, a.level, a.title, a.message,
                a.metric_name, a.metric_value, a.threshold_value, a.tags, a.created_at,
                d.name AS instance_name, d.host AS instance_host
         FROM alerts a
         LEFT JOIN database_instances d ON a.instance_id = d.id
         WHERE a.id = ?`,
        [alertId]
      ) as any;

      if (!Array.isArray(rows) || rows.length === 0) {
        return null;
      }

      const row = rows[0];
      return {
        id: row.id,
        instance_id: row.instance_id,
        source: row.source,
        status: row.status,
        alert_type: row.alert_type,
        level: row.level,
        title: row.title,
        message: row.message,
        metric_name: row.metric_name,
        metric_value: row.metric_value,
        threshold_value: row.threshold_value,
        tags: publicMaintenanceTags(row.tags),
        created_at: row.created_at,
        instance_name: row.instance_name,
        instance_host: row.instance_host,
      };
    } catch (error) {
      console.error('获取告警失败:', error);
      return null;
    }
  }

  /**
   * 记录通知发送结果
   */
  async recordNotification(data: {
    alert_id: number;
    channel_id: number;
    status: 'pending' | 'sent' | 'failed' | 'suppressed';
    error?: string;
    sent_at?: Date;
  }): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      await pool.execute(
        `INSERT INTO notification_records (alert_id, channel_id, status, error, sent_at)
         VALUES (?, ?, ?, ?, ?)`,
        [
          data.alert_id,
          data.channel_id,
          data.status,
          data.error || null,
          data.sent_at || null,
        ]
      );
      return { success: true };
    } catch (error: any) {
      console.error('记录通知失败:', error);
      return { success: false, error: error.message };
    }
  }

  async hasSuccessfulDelivery(alertId: number, channelId: number): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    const [rows] = await pool.execute(
      `SELECT 1 FROM notification_records
       WHERE alert_id = ? AND channel_id = ? AND status = 'sent' LIMIT 1`,
      [alertId, channelId],
    ) as any;
    return Array.isArray(rows) && rows.length > 0;
  }

  async recordDeliveryAttempt(data: {
    job_id: string; alert_id: number; channel_id: number; attempt_number: number;
    status: 'started' | 'sent' | 'failed'; error_code?: string; error_message?: string;
  }): Promise<void> {
    const pool = this.getPool();
    if (!pool) throw new Error('NOTIFICATION_AUDIT_UNAVAILABLE');
    await pool.execute(
      `INSERT INTO notification_delivery_attempts
       (workflow_job_id, alert_id, channel_id, attempt_number, status, error_code, error_message, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, IF(? IN ('sent', 'failed'), NOW(), NULL))
       ON DUPLICATE KEY UPDATE status = VALUES(status), error_code = VALUES(error_code),
       error_message = VALUES(error_message), finished_at = VALUES(finished_at)`,
      [data.job_id, data.alert_id, data.channel_id, data.attempt_number, data.status,
       data.error_code ?? null, data.error_message?.slice(0, 1024) ?? null, data.status],
    );
  }

  /**
   * 标记告警为已处理（用于维护窗口抑制等场景）
   */
  async markAlertAsNotified(alertId: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      await pool.execute(
        `INSERT INTO notification_records (alert_id, channel_id, status, sent_at)
         VALUES (?, 0, 'suppressed', NOW())`,
        [alertId]
      );
      return { success: true };
    } catch (error: any) {
      console.error('标记告警为已通知失败:', error);
      return { success: false, error: error.message };
    }
  }

  private static hasActorPermission(actor: ActorContext, permission: string): boolean {
    const [resource] = permission.split(':');
    return actor.permissions.includes('*')
      || actor.permissions.includes(permission)
      || actor.permissions.includes(`${resource}:*`);
  }

  private static canViewNotificationRecord(live: ActorContext, r: any): boolean {
    const ref = r.instance_id ? { type: 'instance' as const, id: Number(r.instance_id) }
      : r.server_id ? { type: 'server' as const, id: Number(r.server_id) }
        : r.network_device_id ? { type: 'network_device' as const, id: Number(r.network_device_id) }
          : null;
    return ref ? canReadResource(live, ref) : live.permissions.includes('*') && !live.resourceBoundary;
  }

  private static legacyVisibilityClause(live: ActorContext): { clause: string; params: any[] } | null {
    const branches: string[] = [];
    const params: any[] = [];
    const boundary = live.resourceBoundary;

    // 1. Instance-scoped legacy alerts (highest priority in canViewNotificationRecord)
    const allInstances = live.permissions.includes('*') || live.permissions.includes('instance:*');
    if (allInstances) {
      if (boundary) {
        if (boundary.instanceIds.length) {
          branches.push(`a.instance_id IN (${boundary.instanceIds.map(() => '?').join(', ')})`);
          params.push(...boundary.instanceIds);
        }
      } else {
        branches.push('a.instance_id IS NOT NULL');
      }
    } else {
      const scopedIds = Object.entries(live.instanceScopes)
        .filter(([, scope]) => Boolean(scope))
        .map(([id]) => Number(id))
        .filter(id => Number.isSafeInteger(id) && id > 0 && (!boundary || boundary.instanceIds.includes(id)));
      if (scopedIds.length) {
        branches.push(`a.instance_id IN (${scopedIds.map(() => '?').join(', ')})`);
        params.push(...scopedIds);
      }
    }

    // 2. Server-scoped legacy alerts
    if (NotificationDatabaseService.hasActorPermission(live, 'servers:view')) {
      if (boundary) {
        if (boundary.serverIds.length) {
          branches.push(`(a.instance_id IS NULL AND a.server_id IN (${boundary.serverIds.map(() => '?').join(', ')}))`);
          params.push(...boundary.serverIds);
        }
      } else {
        branches.push('(a.instance_id IS NULL AND a.server_id IS NOT NULL)');
      }
    }

    // 3. Network-device-scoped legacy alerts
    if (NotificationDatabaseService.hasActorPermission(live, 'network_devices:view')) {
      if (boundary) {
        if (boundary.networkDeviceIds.length) {
          branches.push(`(a.instance_id IS NULL AND a.server_id IS NULL AND a.network_device_id IN (${boundary.networkDeviceIds.map(() => '?').join(', ')}))`);
          params.push(...boundary.networkDeviceIds);
        }
      } else {
        branches.push('(a.instance_id IS NULL AND a.server_id IS NULL AND a.network_device_id IS NOT NULL)');
      }
    }

    // 4. Unbound platform legacy alerts (superadmin without resourceBoundary only)
    if (live.permissions.includes('*') && !boundary) {
      branches.push('(a.instance_id IS NULL AND a.server_id IS NULL AND a.network_device_id IS NULL)');
    }

    if (!branches.length) return null;
    return { clause: `(${branches.join(' OR ')})`, params };
  }

  private async readHertzBeatNotificationRecords(
    pool: mysql.Pool,
    filters?: { alert_id?: number; channel_id?: number; status?: string; limit?: number; offset?: number },
    live?: ActorContext,
  ): Promise<Array<NotificationRecord & { instance_id?: number | null; server_id?: number | null; network_device_id?: number | null; source?: string; attempt_id?: string; channel_name?: string }>> {
    // Legacy numeric channel_id only applies to Slide notification_channels; skip HertzBeat string channels when filtered.
    if (filters?.channel_id !== undefined) return [];
    const limit = filters?.limit !== undefined && Number.isFinite(filters.limit) ? Math.max(0, Math.floor(filters.limit)) : 50;
    const offset = filters?.offset !== undefined && Number.isFinite(filters.offset) ? Math.max(0, Math.floor(filters.offset)) : 0;
    if (limit === 0) return [];
    const statusMap: Record<string, 'sent' | 'failed' | 'pending'> = {
      accepted: 'sent',
      failed: 'failed',
      unknown: 'pending',
    };
    if (filters?.status === 'suppressed') return [];
    const outcomeFilter = filters?.status === 'sent' ? 'accepted'
      : filters?.status === 'failed' ? 'failed'
        : filters?.status === 'pending' ? 'unknown' : undefined;
    try {
      const config = await boundMetricSource();
      const rules = await configuredRules({ ...config, pool: () => pool });
      const ruleByKey = new Map<string, { type: 'instance' | 'server' | 'network_device'; id: number }>();
      const allowedKeys: Buffer[] = [];
      for (const rule of rules) {
        if (rule.binding.resourceKind === 'platform') continue;
        const ref = eventResource(rule.binding);
        if (live && !canReadResource(live, ref)) continue;
        const keyHex = rule.key.toString('hex');
        if (!ruleByKey.has(keyHex)) {
          ruleByKey.set(keyHex, ref);
          allowedKeys.push(rule.key);
        }
      }
      if (!allowedKeys.length) return [];
      let sql = `
        SELECT a.id AS alert_id, a.binding_key, r.attempt_id, r.channel, r.observed_ms, r.outcome, r.http_status, r.provider_code
        FROM hertzbeat_delivery_receipts r
        JOIN hertzbeat_delivery_receipt_members m ON m.source_id = r.source_id AND m.attempt_id = r.attempt_id
        JOIN hertzbeat_alert_occurrences a ON a.source_id = m.source_id AND a.upstream_id = m.upstream_id
          AND a.started_ms = m.started_ms AND a.fingerprint_hash = m.fingerprint_hash
        WHERE r.source_id = ? AND a.verification_pending <> ?
          AND a.binding_key IN (${allowedKeys.map(() => '?').join(', ')})
      `;
      const params: any[] = [config.sourceId, alertAssociationBlocked, ...allowedKeys];
      if (filters?.alert_id !== undefined) {
        sql += ' AND a.id = ?';
        params.push(filters.alert_id);
      }
      if (outcomeFilter) {
        sql += ' AND r.outcome = ?';
        params.push(outcomeFilter);
      }
      sql += ' ORDER BY r.observed_ms DESC, r.attempt_id DESC, a.id DESC LIMIT ?';
      params.push(limit + offset);
      const [rows] = await pool.execute(sql, params) as any;
      if (!Array.isArray(rows)) return [];
      const mapped: Array<NotificationRecord & { instance_id?: number | null; server_id?: number | null; network_device_id?: number | null; source?: string; attempt_id?: string; channel_name?: string }> = [];
      for (const row of rows) {
        if (typeof row?.attempt_id !== 'string' || !row.binding_key) continue;
        const keyHex = Buffer.isBuffer(row.binding_key) ? row.binding_key.toString('hex') : Buffer.from(row.binding_key).toString('hex');
        const ref = ruleByKey.get(keyHex);
        if (!ref) continue;
        const observed = new Date(Number(row.observed_ms));
        const outcome = String(row.outcome);
        const status = statusMap[outcome] ?? 'pending';
        const error = status === 'failed'
          ? `HTTP ${row.http_status ?? 'unknown'}${row.provider_code != null ? ` (code ${row.provider_code})` : ''}`
          : status === 'sent'
            ? null
            : `投递结果未知${row.http_status != null ? ` (HTTP ${row.http_status})` : ''}${row.provider_code != null ? ` (code ${row.provider_code})` : ''}`;
        mapped.push({
          id: Number(row.alert_id),
          alert_id: Number(row.alert_id),
          channel_id: 0,
          status,
          error,
          sent_at: status === 'sent' ? observed : null,
          created_at: observed,
          source: 'hertzbeat',
          attempt_id: row.attempt_id,
          channel_name: String(row.channel),
          instance_id: ref.type === 'instance' ? ref.id : null,
          server_id: ref.type === 'server' ? ref.id : null,
          network_device_id: ref.type === 'network_device' ? ref.id : null,
        });
      }
      return mapped;
    } catch {
      return [];
    }
  }

  /**
   * 查询通知记录（支持过滤，合并 HertzBeat 投递回执与历史归档通知记录）
   */
  async getRecords(filters?: {
    alert_id?: number;
    channel_id?: number;
    status?: string;
    limit?: number;
    offset?: number;
  },actor?:ActorContext): Promise<NotificationRecord[]> {
    const pool = this.getPool();
    if (!pool) throw Error('DELIVERY_QUERY_UNAVAILABLE');

    try {
      if (filters?.status) {
        const VALID_STATUSES = ['pending', 'sent', 'failed', 'suppressed'];
        if (!VALID_STATUSES.includes(filters.status)) {
          // 使用 throw 让上层 catch 捕获（与 pool.execute 失败的处理一致）
          throw new Error(`Invalid status filter: ${filters.status}. Valid values: ${VALID_STATUSES.join(', ')}`);
        }
      }
      const live = actor ? await actorContextService.revalidateActor(actor) : undefined;
      // Query HertzBeat delivery receipts before legacy notification_records so
      // legacy SQL call order/assertions stay deterministic when HertzBeat is disabled.
      const hertzBeatRows = await this.readHertzBeatNotificationRecords(pool, filters, live);

      if (hertzBeatRows.length) {
        const limit = filters?.limit !== undefined && Number.isFinite(filters.limit) ? Math.max(0, Math.floor(filters.limit)) : 50;
        const offset = filters?.offset !== undefined && Number.isFinite(filters.offset) ? Math.max(0, Math.floor(filters.offset)) : 0;
        const fetchWindow = limit + offset;
        let legacyRows: any[] = [];
        const visibility = live ? NotificationDatabaseService.legacyVisibilityClause(live) : { clause: '', params: [] };
        if (visibility && fetchWindow > 0) {
          let sql = `
            SELECT n.id, n.alert_id, n.channel_id, n.status, n.error, n.sent_at, n.created_at, a.instance_id,a.server_id,a.network_device_id
            FROM notification_records n JOIN alerts a ON a.id=n.alert_id
            WHERE 1=1
          `;
          const params: any[] = [];
          if (filters?.alert_id !== undefined) {
            sql += ' AND n.alert_id = ?';
            params.push(filters.alert_id);
          }
          if (filters?.channel_id !== undefined) {
            sql += ' AND n.channel_id = ?';
            params.push(filters.channel_id);
          }
          if (filters?.status) {
            sql += ' AND n.status = ?';
            params.push(filters.status);
          }
          if (visibility.clause) {
            sql += ` AND ${visibility.clause}`;
            params.push(...visibility.params);
          }
          sql += ' ORDER BY n.created_at DESC, n.id DESC LIMIT ?';
          params.push(fetchWindow);
          const [rows] = await pool.execute(sql, params) as any;
          if (Array.isArray(rows)) legacyRows = rows;
        }
        const merged = [...legacyRows, ...hertzBeatRows];
        const authorized = live
          ? merged.filter((r: any) => NotificationDatabaseService.canViewNotificationRecord(live, r))
          : merged;
        authorized.sort((a: any, b: any) => {
          const createdDiff = new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime();
          if (createdDiff !== 0) return createdDiff;
          const attemptA = String(a.attempt_id ?? '');
          const attemptB = String(b.attempt_id ?? '');
          if (attemptA !== attemptB) return attemptB > attemptA ? 1 : -1;
          return Number(b.id ?? 0) - Number(a.id ?? 0);
        });
        return authorized
          .slice(offset, offset + limit)
          .map(({ instance_id, server_id, network_device_id, ...r }: any) => r);
      }

      let sql = `
        SELECT n.id, n.alert_id, n.channel_id, n.status, n.error, n.sent_at, n.created_at, a.instance_id,a.server_id,a.network_device_id
        FROM notification_records n JOIN alerts a ON a.id=n.alert_id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (filters?.alert_id !== undefined) {
        sql += ' AND n.alert_id = ?';
        params.push(filters.alert_id);
      }
      if (filters?.channel_id !== undefined) {
        sql += ' AND n.channel_id = ?';
        params.push(filters.channel_id);
      }
      if (filters?.status) {
        sql += ' AND n.status = ?';
        params.push(filters.status);
      }

      sql += ' ORDER BY n.created_at DESC';

      if (filters?.limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(filters.limit);
      }
      if (filters?.offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(filters.offset);
      }

      const [rows] = await pool.execute(sql, params) as any;
      if (!live) return rows.map(({ instance_id, server_id, network_device_id, ...r }: any) => r);
      return rows
        .filter((r: any) => NotificationDatabaseService.canViewNotificationRecord(live, r))
        .map(({ instance_id, server_id, network_device_id, ...r }: any) => r);
    } catch (error) {
      throw Error('DELIVERY_QUERY_UNAVAILABLE');
    }
  }

  /**
   * 检查告警风暴：同一实例+同一等级+同一指标在 5 分钟窗口内是否已推送
   */
  async hasRecentNotification(
    instanceId: number | null,
    level: string,
    metricName: string | null,
    windowMinutes: number = 5
  ): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) {
      return false;
    }

    try {
      const [rows] = await pool.execute(
        `SELECT 1 FROM notification_records nr
         JOIN alerts a ON nr.alert_id = a.id
         WHERE a.instance_id <=> ?
           AND a.level = ?
           AND a.metric_name <=> ?
           AND nr.sent_at IS NOT NULL
           AND nr.sent_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
         LIMIT 1`,
        [instanceId, level, metricName, windowMinutes]
      ) as any;

      return rows.length > 0;
    } catch (error) {
      console.error('检查告警风暴失败:', error);
      return false;
    }
  }
}

// 单例
export const notificationDatabaseService = new NotificationDatabaseService();
