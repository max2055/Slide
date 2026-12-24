/**
 * 审计日志系统 — 记录危险操作、审批流程、配置与访问变更及 SQL 执行历史
 */

import { EventEmitter } from 'node:events';
import type { SystemRole } from '../auth/role-permissions.js';
import type { ApprovalRequest } from '../auth/approval-flow.js';
import type mysql from 'mysql2/promise';

export type AuditEventType =
  | 'tool_call'
  | 'approval_request'
  | 'approval_approved'
  | 'approval_rejected'
  | 'approval_expired'
  | 'login'
  | 'logout'
  | 'config_change'
  | 'user_change'
  | 'instance_change'
  | 'config_backup_access'
  | 'permission_denied'
  | 'system_operation'
  | 'sql_execution';

export type AuditLevel = 'info' | 'warning' | 'error' | 'critical';

export interface AuditLogEntry {
  id: string;
  eventType: AuditEventType;
  level: AuditLevel;
  userId?: string;
  username?: string;
  userRole?: SystemRole;
  action: string;
  resourceType?: string;
  resourceId?: string;
  details?: Record<string, unknown>;
  approvalRequestId?: string;
  clientIp?: string;
  userAgent?: string;
  result: 'success' | 'failure' | 'pending';
  errorMessage?: string;
  timestamp: number;
}

export interface AuditLogQuery {
  eventType?: AuditEventType;
  userId?: string;
  userRole?: SystemRole;
  action?: string;
  resourceType?: string;
  startTime?: number;
  endTime?: number;
  result?: 'success' | 'failure' | 'pending';
  requestCategory?: 'business' | 'background';
  resourceId?: string;
  approvedSql?: { requestId: number; operationId: string };
  search?: string;
  limit?: number;
  offset?: number;
}

const BACKGROUND_REQUEST_ACTIONS = [
  'POST /api/device/register',
  'POST /api/device/challenge',
  'PUT /api/user/preferences',
];

export interface AuditLogHandler {
  write(entry: AuditLogEntry): Promise<void>;
  query(params: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }>;
  export(params: AuditLogQuery): Promise<string>;
}

// MySQL VARCHAR(512) counts characters; keep astral characters intact.
function normalizeUserAgent(value: string | undefined): string | undefined {
  return value === undefined ? undefined : Array.from(value).slice(0, 512).join('');
}

function parseOptionalInt(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

export class MemoryAuditLogStore implements AuditLogHandler {
  private logs: AuditLogEntry[] = [];
  private events = new EventEmitter();

  // Process-local mirror only; authoritative history lives in the persistent store.
  constructor(private readonly capacity = 1000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('AUDIT_MEMORY_CAPACITY_INVALID');
  }

  async write(entry: AuditLogEntry): Promise<void> {
    this.logs.push(entry);
    if (this.logs.length > this.capacity) this.logs.splice(0, this.logs.length - this.capacity);
    this.events.emit('log:written', entry);
  }

  async query(params: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }> {
    if (params.approvedSql) return { entries: [], total: 0 };
    const lowerSearch = params.search?.toLowerCase();
    const selectBackground = params.requestCategory === 'background';

    const filtered = this.logs.filter((log) => {
      if (params.eventType && log.eventType !== params.eventType) return false;
      if (params.userId && log.userId !== params.userId) return false;
      if (params.userRole && log.userRole !== params.userRole) return false;
      if (params.action && log.action !== params.action) return false;
      if (params.resourceType && log.resourceType !== params.resourceType) return false;
      if (params.resourceId && log.resourceId !== params.resourceId) return false;
      if (params.startTime !== undefined && log.timestamp < params.startTime) return false;
      if (params.endTime !== undefined && log.timestamp > params.endTime) return false;
      if (params.result && log.result !== params.result) return false;
      if (params.requestCategory) {
        const isBackground = log.eventType === 'system_operation' && BACKGROUND_REQUEST_ACTIONS.includes(log.action);
        if (isBackground !== selectBackground) return false;
      }
      if (lowerSearch) {
        const haystack = [
          log.eventType, log.username, log.userId, log.action,
          log.resourceType, log.resourceId, log.clientIp, log.errorMessage,
          log.details === undefined ? undefined : JSON.stringify(log.details),
        ];
        if (!haystack.some((v) => String(v ?? '').toLowerCase().includes(lowerSearch))) return false;
      }
      return true;
    });

    filtered.sort((a, b) => b.timestamp - a.timestamp);
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 100;
    return { entries: filtered.slice(offset, offset + limit), total: filtered.length };
  }

  async export(params: AuditLogQuery): Promise<string> {
    const result = await this.query(params);
    return JSON.stringify(result.entries, null, 2);
  }

  on(event: string, handler: (...args: any[]) => void): void {
    this.events.on(event, handler);
  }

  clear(): void {
    this.logs = [];
  }

  getCount(): number {
    return this.logs.length;
  }
}

export class DatabaseAuditLogStore implements AuditLogHandler {
  constructor(private pool: mysql.Pool) {}

  async write(entry: AuditLogEntry): Promise<void> {
    if (entry.eventType !== 'sql_execution') {
      await (this.pool as any).execute(
        `INSERT INTO audit_log_entries
         (id, event_type, level, user_id, username, user_role, action, resource_type, resource_id,
          details_json, approval_request_id, client_ip, user_agent, result, error_message, timestamp_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          entry.eventType,
          entry.level,
          entry.userId ?? null,
          entry.username ?? null,
          entry.userRole ?? null,
          entry.action,
          entry.resourceType ?? null,
          entry.resourceId ?? null,
          entry.details === undefined ? null : JSON.stringify(entry.details),
          entry.approvalRequestId ?? null,
          entry.clientIp ?? null,
          normalizeUserAgent(entry.userAgent) ?? null,
          entry.result,
          entry.errorMessage ?? null,
          entry.timestamp,
        ],
      );
      return;
    }

    await (this.pool as any).execute(
      `INSERT INTO sql_execution_history
       (user_id, username, instance_id, instance_name, db_type, database_name,
        sql_text, status, duration_ms, row_count, error_message, ip_address, approval_request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        parseOptionalInt(entry.userId),
        entry.username ?? null,
        parseOptionalInt(entry.resourceId),
        entry.details?.instanceName ?? null,
        entry.details?.dbType ?? null,
        entry.details?.database ?? null,
        entry.details?.sql ? String(entry.details.sql).substring(0, 5000) : null,
        entry.result === 'failure' ? 'error' : 'success',
        entry.details?.durationMs ?? 0,
        entry.details?.rowCount ?? 0,
        entry.details?.errorMessage ?? null,
        entry.clientIp ?? null,
        entry.approvalRequestId ? parseInt(entry.approvalRequestId, 10) : null,
      ],
    );
  }

  async query(filter: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }> {
    if (filter.eventType !== 'sql_execution') return this.queryAuditEntries(filter);
    if (filter.requestCategory === 'background') return { entries: [], total: 0 };

    const conditions: string[] = [];
    const params: any[] = [];
    const uid = parseOptionalInt(filter.userId);
    if (uid !== null) { conditions.push('h.user_id = ?'); params.push(uid); }
    if (filter.resourceId) { conditions.push('h.instance_id = ?'); params.push(Number(filter.resourceId)); }
    if (filter.approvedSql) {
      conditions.push(`h.approval_request_id = ? AND EXISTS (
        SELECT 1 FROM sql_execution_intents i
        JOIN approval_requests a ON a.id = i.approval_request_id
          AND CAST(a.operation_id AS BINARY) = CAST(i.operation_id AS BINARY)
        WHERE i.operation_id = ? AND i.approval_request_id = h.approval_request_id
          AND i.instance_id = h.instance_id AND a.instance_id = h.instance_id
      )`);
      params.push(filter.approvedSql.requestId, filter.approvedSql.operationId);
    }
    if (filter.startTime !== undefined) {
      conditions.push('h.created_at >= FROM_UNIXTIME(?)');
      params.push(Math.floor(filter.startTime / 1000));
    }
    if (filter.endTime !== undefined) {
      conditions.push('h.created_at <= FROM_UNIXTIME(?)');
      params.push(Math.floor(filter.endTime / 1000));
    }
    if (filter.search) { conditions.push('h.sql_text LIKE ?'); params.push(`%${filter.search}%`); }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const [countRows] = await this.pool.query(`SELECT COUNT(*) as total FROM sql_execution_history h ${where}`, params) as any;
    const total = Number(countRows[0]?.total ?? 0);
    const limit = Math.min(filter.limit ?? 50, 200);
    const offset = filter.offset ?? 0;

    const [rows] = await this.pool.query(
      `SELECT h.*, i.lifecycle_state AS instance_lifecycle_state FROM sql_execution_history h LEFT JOIN database_instances i ON i.id = h.instance_id ${where} ORDER BY h.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    ) as any;

    const entries: AuditLogEntry[] = (rows as any[]).map((row: any) => {
      const timestamp = row.created_at instanceof Date
        ? row.created_at.getTime()
        : typeof row.created_at === 'string'
          ? new Date(row.created_at).getTime()
          : typeof row.created_at === 'number'
            ? row.created_at
            : Date.now();
      return {
        id: String(row.id),
        timestamp,
        eventType: 'sql_execution' as const,
        level: row.status === 'error' ? 'error' as const : 'info' as const,
        userId: row.user_id != null ? String(row.user_id) : undefined,
        username: row.username || undefined,
        action: 'sql_execute',
        resourceType: 'database',
        resourceId: row.instance_id != null ? String(row.instance_id) : undefined,
        ...(filter.approvedSql ? { approvalRequestId: String(row.approval_request_id) } : {}),
        clientIp: row.ip_address || undefined,
        result: row.status === 'error' ? 'failure' as const : 'success' as const,
        errorMessage: row.error_message || undefined,
        details: {
          instanceName: row.instance_name,
          instanceLifecycleState: row.instance_lifecycle_state ?? null,
          dbType: row.db_type,
          database: row.database_name,
          sql: row.sql_text,
          durationMs: row.duration_ms,
          rowCount: row.row_count,
          errorMessage: row.error_message,
        },
      };
    });
    return { entries, total };
  }

  async export(params: AuditLogQuery): Promise<string> {
    const result = await this.query({ ...params, limit: 10000, offset: 0 });
    return JSON.stringify(result.entries, null, 2);
  }

  private async queryAuditEntries(filter: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => { conditions.push(sql); params.push(value); };
    if (filter.eventType) add('event_type = ?', filter.eventType);
    if (filter.userId) add('user_id = ?', filter.userId);
    if (filter.userRole) add('user_role = ?', filter.userRole);
    if (filter.action) add('action = ?', filter.action);
    if (filter.resourceType) add('resource_type = ?', filter.resourceType);
    if (filter.resourceId) add('resource_id = ?', filter.resourceId);
    if (filter.result) add('result = ?', filter.result);
    if (filter.requestCategory) {
      // Use byte comparisons to match exact method and route even in a case-insensitive schema.
      const placeholders = BACKGROUND_REQUEST_ACTIONS.map(() => '?').join(', ');
      const background = `(CAST(event_type AS BINARY) = 'system_operation' AND CAST(action AS BINARY) IN (${placeholders}))`;
      conditions.push(filter.requestCategory === 'background' ? background : `NOT ${background}`);
      params.push(...BACKGROUND_REQUEST_ACTIONS);
    }
    if (filter.startTime !== undefined) add('timestamp_ms >= ?', filter.startTime);
    if (filter.endTime !== undefined) add('timestamp_ms <= ?', filter.endTime);
    if (filter.search) {
      const search = `%${filter.search}%`;
      const searchCols = ['event_type', 'username', 'user_id', 'action', 'resource_type', 'resource_id', 'details_json', 'client_ip', 'error_message'];
      conditions.push(`(${searchCols.map((c) => `${c} LIKE ?`).join(' OR ')})`);
      params.push(...searchCols.map(() => search));
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);
    const [countRows] = await (this.pool as any).query(`SELECT COUNT(*) AS total FROM audit_log_entries ${where}`, params);
    const [rows] = await (this.pool as any).query(
      `SELECT audit_log_entries.*, (SELECT lifecycle_state FROM database_instances
        WHERE id = CAST(audit_log_entries.resource_id AS UNSIGNED) AND audit_log_entries.resource_type
          IN ('database','database-instance','database_instance','instance')) AS instance_lifecycle_state
        FROM audit_log_entries ${where} ORDER BY timestamp_ms DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const entries = (rows as any[]).map((row): AuditLogEntry => {
      const parsedDetails = typeof row.details_json === 'string' ? JSON.parse(row.details_json) : row.details_json ?? undefined;
      return {
        id: String(row.id),
        eventType: row.event_type as AuditEventType,
        level: row.level as AuditLevel,
        userId: row.user_id ?? undefined,
        username: row.username ?? undefined,
        userRole: row.user_role ?? undefined,
        action: row.action,
        resourceType: row.resource_type ?? undefined,
        resourceId: row.resource_id ?? undefined,
        details: row.instance_lifecycle_state
          ? { ...(parsedDetails ?? {}), instanceLifecycleState: row.instance_lifecycle_state }
          : parsedDetails,
        approvalRequestId: row.approval_request_id ?? undefined,
        clientIp: row.client_ip ?? undefined,
        userAgent: row.user_agent ?? undefined,
        result: row.result,
        errorMessage: row.error_message ?? undefined,
        timestamp: Number(row.timestamp_ms),
      };
    });
    return { entries, total: Number(countRows[0]?.total ?? 0) };
  }
}

export class AuditLogManager {
  private events = new EventEmitter();

  constructor(
    private handler: AuditLogHandler,
    private persistentStore?: AuditLogHandler,
  ) {}

  private async record(
    eventType: AuditEventType,
    fields: Omit<AuditLogEntry, 'id' | 'eventType' | 'timestamp'> & { id?: string },
    emitEvent = true,
  ): Promise<void> {
    const entry: AuditLogEntry = {
      ...fields,
      id: fields.id ?? this.generateId(),
      eventType,
      timestamp: Date.now(),
    };
    await this.write(entry);
    if (emitEvent) this.events.emit(`log:${eventType}`, entry);
  }

  async logToolCall(params: {
    userId?: string;
    username?: string;
    userRole?: SystemRole;
    toolName: string;
    toolParams?: Record<string, unknown>;
    result?: 'success' | 'failure' | 'pending';
    errorMessage?: string;
    clientIp?: string;
  }): Promise<void> {
    await this.record('tool_call', {
      level: this.determineLevel('tool_call', params.result),
      userId: params.userId,
      username: params.username,
      userRole: params.userRole,
      action: params.toolName,
      resourceType: 'tool',
      details: params.toolParams,
      result: params.result ?? 'success',
      errorMessage: params.errorMessage,
      clientIp: params.clientIp,
    });
  }

  async logApprovalRequest(request: ApprovalRequest): Promise<void> {
    await this.record('approval_request', {
      level: this.determineLevel('approval_request', 'pending'),
      userId: request.requesterId,
      userRole: request.requesterRole,
      action: request.operationName,
      resourceType: 'operation',
      details: request.operationParams,
      approvalRequestId: request.requestId,
      result: 'pending',
    });
  }

  async logApprovalApproved(request: ApprovalRequest, approverId: string, approverRole: SystemRole): Promise<void> {
    await this.record('approval_approved', {
      level: 'info',
      userId: approverId,
      userRole: approverRole,
      action: request.operationName,
      resourceType: 'operation',
      details: { originalRequester: request.requesterId, approvalNote: request.approvalNote },
      approvalRequestId: request.requestId,
      result: 'success',
    });
  }

  async logApprovalRejected(request: ApprovalRequest, approverId: string, approverRole: SystemRole, reason: string): Promise<void> {
    await this.record('approval_rejected', {
      level: 'warning',
      userId: approverId,
      userRole: approverRole,
      action: request.operationName,
      resourceType: 'operation',
      details: { originalRequester: request.requesterId, rejectionReason: reason },
      approvalRequestId: request.requestId,
      result: 'failure',
      errorMessage: reason,
    });
  }

  async logApprovalExpired(request: ApprovalRequest): Promise<void> {
    await this.record('approval_expired', {
      level: 'warning',
      userId: request.requesterId,
      userRole: request.requesterRole,
      action: request.operationName,
      resourceType: 'operation',
      details: request.operationParams,
      approvalRequestId: request.requestId,
      result: 'failure',
      errorMessage: '审批已过期',
    });
  }

  async logPermissionDenied(params: {
    userId?: string;
    username?: string;
    userRole?: SystemRole;
    action: string;
    reason: string;
    clientIp?: string;
  }): Promise<void> {
    await this.record('permission_denied', {
      level: 'warning',
      userId: params.userId,
      username: params.username,
      userRole: params.userRole,
      action: params.action,
      resourceType: 'permission',
      result: 'failure',
      errorMessage: params.reason,
      clientIp: params.clientIp,
    });
  }

  async logConfigChange(params: {
    userId?: string;
    username?: string;
    userRole?: SystemRole;
    configKey: string;
    oldValue?: unknown;
    newValue: unknown;
    clientIp?: string;
    result?: 'success' | 'failure';
    errorMessage?: string;
  }): Promise<void> {
    await this.record('config_change', {
      level: params.result === 'failure' ? 'error' : 'info',
      userId: params.userId,
      username: params.username,
      userRole: params.userRole,
      action: 'update_config',
      resourceType: 'config',
      resourceId: params.configKey,
      details: { oldValue: params.oldValue, newValue: params.newValue },
      result: params.result ?? 'success',
      errorMessage: params.errorMessage,
      clientIp: params.clientIp,
    });
  }

  /** Record configuration-backup access using metadata only (no raw config or credentials). */
  async logConfigBackupAccess(params: {
    auditId?: string;
    userId?: string;
    action: 'collect' | 'read_raw' | 'read_denied' | 'failed';
    deviceId: number;
    backupId?: number;
    reason?: string;
    contentSha256?: string;
    sizeBytes?: number;
  }): Promise<void> {
    const failed = params.action === 'read_denied' || params.action === 'failed';
    await this.record('config_backup_access', {
      id: params.auditId,
      level: failed ? 'warning' : 'info',
      userId: params.userId,
      action: `config_backup_${params.action}`,
      resourceType: 'network_device_config_backup',
      resourceId: String(params.backupId ?? params.deviceId),
      details: {
        deviceId: params.deviceId,
        ...(params.backupId === undefined ? {} : { backupId: params.backupId }),
        ...(params.contentSha256 === undefined ? {} : { contentSha256: params.contentSha256 }),
        ...(params.sizeBytes === undefined ? {} : { sizeBytes: params.sizeBytes }),
      },
      result: failed ? 'failure' : 'success',
      errorMessage: params.reason,
    });
  }

  async logUserChange(params: {
    userId?: string;
    username?: string;
    userRole?: SystemRole;
    targetUserId: string;
    action: string;
    details?: Record<string, unknown>;
    clientIp?: string;
  }): Promise<void> {
    await this.record('user_change', {
      level: this.determineLevel('user_change', 'success'),
      userId: params.userId,
      username: params.username,
      userRole: params.userRole,
      action: params.action,
      resourceType: 'user',
      resourceId: params.targetUserId,
      details: params.details,
      result: 'success',
      clientIp: params.clientIp,
    });
  }

  async logInstanceChange(params: {
    userId?: string;
    username?: string;
    userRole?: SystemRole;
    targetInstanceId: string;
    action: string;
    details?: Record<string, unknown>;
    clientIp?: string;
  }): Promise<void> {
    await this.record('instance_change', {
      level: 'info',
      userId: params.userId,
      username: params.username,
      userRole: params.userRole,
      action: params.action,
      resourceType: 'instance',
      resourceId: params.targetInstanceId,
      details: params.details,
      result: 'success',
      clientIp: params.clientIp,
    });
  }

  async logLogin(params: {
    userId?: string;
    username: string;
    userRole?: SystemRole;
    success: boolean;
    errorMessage?: string;
    clientIp?: string;
    userAgent?: string;
  }): Promise<void> {
    await this.record('login', {
      level: params.success ? 'info' : 'warning',
      userId: params.userId,
      username: params.username,
      userRole: params.userRole,
      action: params.success ? 'login_success' : 'login_failed',
      result: params.success ? 'success' : 'failure',
      errorMessage: params.errorMessage,
      clientIp: params.clientIp,
      userAgent: normalizeUserAgent(params.userAgent),
    });
  }

  async logLogout(params: { userId: string; username: string; clientIp?: string }): Promise<void> {
    await this.record('logout', {
      level: 'info',
      userId: params.userId,
      username: params.username,
      action: 'logout',
      result: 'success',
      clientIp: params.clientIp,
    });
  }

  /** Record an authenticated state-changing HTTP request without its body. */
  async logSystemOperation(params: {
    userId: string;
    username: string;
    method: string;
    route: string;
    statusCode: number;
    resourceType?: string;
    resourceId?: string;
    requestId?: string;
    clientIp?: string;
    userAgent?: string;
  }): Promise<void> {
    const method = params.method.toUpperCase();
    const failed = params.statusCode >= 400;
    await this.record('system_operation', {
      level: params.statusCode >= 500 ? 'error' : failed ? 'warning' : 'info',
      userId: params.userId,
      username: params.username,
      action: `${method} ${params.route}`,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      details: {
        method,
        route: params.route,
        statusCode: params.statusCode,
        ...(params.requestId ? { requestId: params.requestId } : {}),
      },
      result: failed ? 'failure' : 'success',
      errorMessage: failed ? `HTTP_${params.statusCode}` : undefined,
      clientIp: params.clientIp,
      userAgent: normalizeUserAgent(params.userAgent),
    });
  }

  async logSqlExecution(params: {
    userId: string;
    username: string;
    instanceId: number;
    instanceName: string;
    dbType: string;
    sqlText: string;
    durationMs: number;
    status: 'success' | 'error';
    rowCount?: number;
    errorMessage?: string;
    ipAddress?: string;
    approvalRequestId?: number;
  }): Promise<void> {
    await this.record('sql_execution', {
      level: params.status === 'error' ? 'error' : 'info',
      userId: params.userId,
      username: params.username,
      action: 'sql_execute',
      resourceType: 'database',
      resourceId: String(params.instanceId),
      details: {
        instanceName: params.instanceName,
        dbType: params.dbType,
        sql: params.sqlText,
        durationMs: params.durationMs,
        rowCount: params.rowCount,
        errorMessage: params.errorMessage,
      },
      clientIp: params.ipAddress,
      approvalRequestId: params.approvalRequestId != null ? String(params.approvalRequestId) : undefined,
      result: params.status === 'success' ? 'success' : 'failure',
    }, false);
  }

  async query(params: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }> {
    return (this.persistentStore ?? this.handler).query(params);
  }

  async export(params: AuditLogQuery): Promise<string> {
    return (this.persistentStore ?? this.handler).export(params);
  }

  on(event: string, handler: (...args: any[]) => void): void {
    this.events.on(event, handler);
  }

  setPersistentStore(store: AuditLogHandler): void {
    this.persistentStore = store;
  }

  private determineLevel(eventType: AuditEventType, result?: string): AuditLevel {
    if (result === 'failure') return 'warning';
    if (eventType === 'permission_denied' || eventType === 'approval_rejected' || eventType === 'approval_expired') {
      return 'warning';
    }
    return 'info';
  }

  private async write(entry: AuditLogEntry): Promise<void> {
    await this.handler.write(entry);
    if (this.persistentStore && this.persistentStore !== this.handler) {
      await this.persistentStore.write(entry);
    }
  }

  private generateId(): string {
    return `audit_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
  }
}

export const memoryAuditLogStore = new MemoryAuditLogStore();
export const auditLogManager = new AuditLogManager(memoryAuditLogStore);

export const auditToolCall = (params: Parameters<AuditLogManager['logToolCall']>[0]) =>
  auditLogManager.logToolCall(params);

export const auditPermissionDenied = (params: Parameters<AuditLogManager['logPermissionDenied']>[0]) =>
  auditLogManager.logPermissionDenied(params);

export const queryAuditLogs = (params: AuditLogQuery) => auditLogManager.query(params);

export const exportAuditLogs = (params: AuditLogQuery) => auditLogManager.export(params);
