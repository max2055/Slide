import { EventEmitter } from 'node:events';
import type mysql from 'mysql2/promise';
import type { SystemRole } from '../auth/role-permissions.js';
import type { ApprovalRequest } from '../auth/approval-flow.js';

export type AuditEventType =
  | 'tool_call' | 'approval_request' | 'approval_approved' | 'approval_rejected' | 'approval_expired'
  | 'login' | 'logout' | 'config_change' | 'user_change' | 'instance_change'
  | 'config_backup_access' | 'permission_denied' | 'system_operation' | 'sql_execution';
export type AuditLevel = 'info' | 'warning' | 'error' | 'critical';

export interface AuditLogEntry {
  id: string; eventType: AuditEventType; level: AuditLevel;
  userId?: string; username?: string; userRole?: SystemRole; action: string;
  resourceType?: string; resourceId?: string; details?: Record<string, unknown>;
  approvalRequestId?: string; clientIp?: string; userAgent?: string;
  result: 'success' | 'failure' | 'pending'; errorMessage?: string; timestamp: number;
}

export interface AuditLogQuery {
  eventType?: AuditEventType; userId?: string; userRole?: SystemRole; action?: string;
  resourceType?: string; startTime?: number; endTime?: number;
  result?: 'success' | 'failure' | 'pending'; requestCategory?: 'business' | 'background';
  resourceId?: string; approvedSql?: { requestId: number; operationId: string };
  search?: string; limit?: number; offset?: number;
}

export interface AuditLogHandler {
  write(entry: AuditLogEntry): Promise<void>;
  query(params: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }>;
  export(params: AuditLogQuery): Promise<string>;
}

const BACKGROUND_REQUEST_ACTIONS = ['POST /api/device/register', 'POST /api/device/challenge', 'PUT /api/user/preferences'];
const normalizeUserAgent = (value?: string) => (value === undefined ? undefined : Array.from(value).slice(0, 512).join(''));
const parseOptionalInt = (value?: string) => { if (!value) return null; const n = Number.parseInt(value, 10); return Number.isNaN(n) ? null : n; };

export class MemoryAuditLogStore implements AuditLogHandler {
  private logs: AuditLogEntry[] = [];
  private events = new EventEmitter();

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
    const filtered = this.logs.filter(log => {
      if ((params.eventType && log.eventType !== params.eventType) || (params.userId && log.userId !== params.userId)
        || (params.userRole && log.userRole !== params.userRole) || (params.action && log.action !== params.action)
        || (params.resourceType && log.resourceType !== params.resourceType) || (params.resourceId && log.resourceId !== params.resourceId)
        || (params.startTime !== undefined && log.timestamp < params.startTime) || (params.endTime !== undefined && log.timestamp > params.endTime)
        || (params.result && log.result !== params.result)) return false;
      if (params.requestCategory && (log.eventType === 'system_operation' && BACKGROUND_REQUEST_ACTIONS.includes(log.action)) !== selectBackground) return false;
      if (lowerSearch) {
        const fields = [log.eventType, log.username, log.userId, log.action, log.resourceType, log.resourceId, log.clientIp, log.errorMessage, log.details === undefined ? undefined : JSON.stringify(log.details)];
        if (!fields.some(v => String(v ?? '').toLowerCase().includes(lowerSearch))) return false;
      }
      return true;
    }).sort((a, b) => b.timestamp - a.timestamp);
    const offset = params.offset ?? 0, limit = params.limit ?? 100;
    return { entries: filtered.slice(offset, offset + limit), total: filtered.length };
  }

  async export(params: AuditLogQuery): Promise<string> { return JSON.stringify((await this.query(params)).entries, null, 2); }
  on(event: string, handler: (...args: any[]) => void): void { this.events.on(event, handler); }
  clear(): void { this.logs = []; }
  getCount(): number { return this.logs.length; }
}

export class DatabaseAuditLogStore implements AuditLogHandler {
  constructor(private pool: mysql.Pool) {}

  async write(entry: AuditLogEntry): Promise<void> {
    if (entry.eventType !== 'sql_execution') {
      await (this.pool as any).execute(
        `INSERT INTO audit_log_entries (id, event_type, level, user_id, username, user_role, action, resource_type, resource_id, details_json, approval_request_id, client_ip, user_agent, result, error_message, timestamp_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [entry.id, entry.eventType, entry.level, entry.userId ?? null, entry.username ?? null, entry.userRole ?? null, entry.action,
          entry.resourceType ?? null, entry.resourceId ?? null, entry.details === undefined ? null : JSON.stringify(entry.details),
          entry.approvalRequestId ?? null, entry.clientIp ?? null, normalizeUserAgent(entry.userAgent) ?? null, entry.result, entry.errorMessage ?? null, entry.timestamp],
      );
      return;
    }
    await (this.pool as any).execute(
      `INSERT INTO sql_execution_history (user_id, username, instance_id, instance_name, db_type, database_name, sql_text, status, duration_ms, row_count, error_message, ip_address, approval_request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [parseOptionalInt(entry.userId), entry.username ?? null, parseOptionalInt(entry.resourceId), entry.details?.instanceName ?? null,
        entry.details?.dbType ?? null, entry.details?.database ?? null, entry.details?.sql ? String(entry.details.sql).substring(0, 5000) : null,
        entry.result === 'failure' ? 'error' : 'success', entry.details?.durationMs ?? 0, entry.details?.rowCount ?? 0,
        entry.details?.errorMessage ?? null, entry.clientIp ?? null, entry.approvalRequestId ? parseInt(entry.approvalRequestId, 10) : null],
    );
  }

  async query(filter: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }> {
    if (filter.eventType !== 'sql_execution') return this.queryAuditEntries(filter);
    if (filter.requestCategory === 'background') return { entries: [], total: 0 };
    const conditions: string[] = [], params: any[] = [];
    const uid = parseOptionalInt(filter.userId);
    if (uid !== null) { conditions.push('h.user_id = ?'); params.push(uid); }
    if (filter.resourceId) { conditions.push('h.instance_id = ?'); params.push(Number(filter.resourceId)); }
    if (filter.approvedSql) {
      conditions.push(`h.approval_request_id = ? AND EXISTS (SELECT 1 FROM sql_execution_intents i JOIN approval_requests a ON a.id = i.approval_request_id AND CAST(a.operation_id AS BINARY) = CAST(i.operation_id AS BINARY) WHERE i.operation_id = ? AND i.approval_request_id = h.approval_request_id AND i.instance_id = h.instance_id AND a.instance_id = h.instance_id)`);
      params.push(filter.approvedSql.requestId, filter.approvedSql.operationId);
    }
    if (filter.startTime !== undefined) { conditions.push('h.created_at >= FROM_UNIXTIME(?)'); params.push(Math.floor(filter.startTime / 1000)); }
    if (filter.endTime !== undefined) { conditions.push('h.created_at <= FROM_UNIXTIME(?)'); params.push(Math.floor(filter.endTime / 1000)); }
    if (filter.search) { conditions.push('h.sql_text LIKE ?'); params.push(`%${filter.search}%`); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [countRows] = await this.pool.query(`SELECT COUNT(*) as total FROM sql_execution_history h ${where}`, params) as any;
    const limit = Math.min(filter.limit ?? 50, 200), offset = filter.offset ?? 0;
    const [rows] = await this.pool.query(`SELECT h.*, i.lifecycle_state AS instance_lifecycle_state FROM sql_execution_history h LEFT JOIN database_instances i ON i.id = h.instance_id ${where} ORDER BY h.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]) as any;
    return {
      total: Number(countRows[0]?.total ?? 0),
      entries: (rows as any[]).map(row => ({
        id: String(row.id),
        timestamp: row.created_at instanceof Date ? row.created_at.getTime() : typeof row.created_at === 'string' ? new Date(row.created_at).getTime() : typeof row.created_at === 'number' ? row.created_at : Date.now(),
        eventType: 'sql_execution' as const, level: row.status === 'error' ? 'error' as const : 'info' as const,
        userId: row.user_id != null ? String(row.user_id) : undefined, username: row.username || undefined,
        action: 'sql_execute', resourceType: 'database', resourceId: row.instance_id != null ? String(row.instance_id) : undefined,
        ...(filter.approvedSql ? { approvalRequestId: String(row.approval_request_id) } : {}),
        clientIp: row.ip_address || undefined, result: row.status === 'error' ? 'failure' as const : 'success' as const, errorMessage: row.error_message || undefined,
        details: { instanceName: row.instance_name, instanceLifecycleState: row.instance_lifecycle_state ?? null, dbType: row.db_type, database: row.database_name, sql: row.sql_text, durationMs: row.duration_ms, rowCount: row.row_count, errorMessage: row.error_message },
      })),
    };
  }

  async export(params: AuditLogQuery): Promise<string> { return JSON.stringify((await this.query({ ...params, limit: 10000, offset: 0 })).entries, null, 2); }

  private async queryAuditEntries(filter: AuditLogQuery): Promise<{ entries: AuditLogEntry[]; total: number }> {
    const conditions: string[] = [], params: unknown[] = [];
    const add = (sql: string, value: unknown) => { conditions.push(sql); params.push(value); };
    if (filter.eventType) add('event_type = ?', filter.eventType);
    if (filter.userId) add('user_id = ?', filter.userId);
    if (filter.userRole) add('user_role = ?', filter.userRole);
    if (filter.action) add('action = ?', filter.action);
    if (filter.resourceType) add('resource_type = ?', filter.resourceType);
    if (filter.resourceId) add('resource_id = ?', filter.resourceId);
    if (filter.result) add('result = ?', filter.result);
    if (filter.requestCategory) {
      const bg = `(CAST(event_type AS BINARY) = 'system_operation' AND CAST(action AS BINARY) IN (${BACKGROUND_REQUEST_ACTIONS.map(() => '?').join(', ')}))`;
      conditions.push(filter.requestCategory === 'background' ? bg : `NOT ${bg}`);
      params.push(...BACKGROUND_REQUEST_ACTIONS);
    }
    if (filter.startTime !== undefined) add('timestamp_ms >= ?', filter.startTime);
    if (filter.endTime !== undefined) add('timestamp_ms <= ?', filter.endTime);
    if (filter.search) {
      const cols = ['event_type', 'username', 'user_id', 'action', 'resource_type', 'resource_id', 'details_json', 'client_ip', 'error_message'];
      conditions.push(`(${cols.map(c => `${c} LIKE ?`).join(' OR ')})`);
      params.push(...cols.map(() => `%${filter.search}%`));
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200), offset = Math.max(filter.offset ?? 0, 0);
    const [countRows] = await (this.pool as any).query(`SELECT COUNT(*) AS total FROM audit_log_entries ${where}`, params);
    const [rows] = await (this.pool as any).query(
      `SELECT audit_log_entries.*, (SELECT lifecycle_state FROM database_instances WHERE id = CAST(audit_log_entries.resource_id AS UNSIGNED) AND audit_log_entries.resource_type IN ('database','database-instance','database_instance','instance')) AS instance_lifecycle_state
       FROM audit_log_entries ${where} ORDER BY timestamp_ms DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return {
      total: Number(countRows[0]?.total ?? 0),
      entries: (rows as any[]).map((row): AuditLogEntry => {
        const parsed = typeof row.details_json === 'string' ? JSON.parse(row.details_json) : row.details_json ?? undefined;
        return {
          id: String(row.id), eventType: row.event_type as AuditEventType, level: row.level as AuditLevel,
          userId: row.user_id ?? undefined, username: row.username ?? undefined, userRole: row.user_role ?? undefined,
          action: row.action, resourceType: row.resource_type ?? undefined, resourceId: row.resource_id ?? undefined,
          details: row.instance_lifecycle_state ? { ...(parsed ?? {}), instanceLifecycleState: row.instance_lifecycle_state } : parsed,
          approvalRequestId: row.approval_request_id ?? undefined, clientIp: row.client_ip ?? undefined,
          userAgent: row.user_agent ?? undefined, result: row.result, errorMessage: row.error_message ?? undefined, timestamp: Number(row.timestamp_ms),
        };
      }),
    };
  }
}

export class AuditLogManager {
  private events = new EventEmitter();
  constructor(private handler: AuditLogHandler, private persistentStore?: AuditLogHandler) {}

  private async record(eventType: AuditEventType, fields: Omit<AuditLogEntry, 'id' | 'eventType' | 'timestamp'> & { id?: string }, emitEvent = true): Promise<void> {
    const entry: AuditLogEntry = { ...fields, id: fields.id ?? `audit_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`, eventType, timestamp: Date.now() };
    await this.handler.write(entry);
    if (this.persistentStore && this.persistentStore !== this.handler) await this.persistentStore.write(entry);
    if (emitEvent) this.events.emit(`log:${eventType}`, entry);
  }

  logToolCall(p: { userId?: string; username?: string; userRole?: SystemRole; toolName: string; toolParams?: Record<string, unknown>; result?: 'success' | 'failure' | 'pending'; errorMessage?: string; clientIp?: string }) {
    return this.record('tool_call', { level: p.result === 'failure' ? 'warning' : 'info', userId: p.userId, username: p.username, userRole: p.userRole, action: p.toolName, resourceType: 'tool', details: p.toolParams, result: p.result ?? 'success', errorMessage: p.errorMessage, clientIp: p.clientIp });
  }
  logApprovalRequest(r: ApprovalRequest) {
    return this.record('approval_request', { level: 'info', userId: r.requesterId, userRole: r.requesterRole, action: r.operationName, resourceType: 'operation', details: r.operationParams, approvalRequestId: r.requestId, result: 'pending' });
  }
  logApprovalApproved(r: ApprovalRequest, approverId: string, approverRole: SystemRole) {
    return this.record('approval_approved', { level: 'info', userId: approverId, userRole: approverRole, action: r.operationName, resourceType: 'operation', details: { originalRequester: r.requesterId, approvalNote: r.approvalNote }, approvalRequestId: r.requestId, result: 'success' });
  }
  logApprovalRejected(r: ApprovalRequest, approverId: string, approverRole: SystemRole, reason: string) {
    return this.record('approval_rejected', { level: 'warning', userId: approverId, userRole: approverRole, action: r.operationName, resourceType: 'operation', details: { originalRequester: r.requesterId, rejectionReason: reason }, approvalRequestId: r.requestId, result: 'failure', errorMessage: reason });
  }
  logApprovalExpired(r: ApprovalRequest) {
    return this.record('approval_expired', { level: 'warning', userId: r.requesterId, userRole: r.requesterRole, action: r.operationName, resourceType: 'operation', details: r.operationParams, approvalRequestId: r.requestId, result: 'failure', errorMessage: '审批已过期' });
  }
  logPermissionDenied(p: { userId?: string; username?: string; userRole?: SystemRole; action: string; reason: string; clientIp?: string }) {
    return this.record('permission_denied', { level: 'warning', userId: p.userId, username: p.username, userRole: p.userRole, action: p.action, resourceType: 'permission', result: 'failure', errorMessage: p.reason, clientIp: p.clientIp });
  }
  logConfigChange(p: { userId?: string; username?: string; userRole?: SystemRole; configKey: string; oldValue?: unknown; newValue: unknown; clientIp?: string; result?: 'success' | 'failure'; errorMessage?: string }) {
    return this.record('config_change', { level: p.result === 'failure' ? 'error' : 'info', userId: p.userId, username: p.username, userRole: p.userRole, action: 'update_config', resourceType: 'config', resourceId: p.configKey, details: { oldValue: p.oldValue, newValue: p.newValue }, result: p.result ?? 'success', errorMessage: p.errorMessage, clientIp: p.clientIp });
  }
  logConfigBackupAccess(p: { auditId?: string; userId?: string; action: 'collect' | 'read_raw' | 'read_denied' | 'failed'; deviceId: number; backupId?: number; reason?: string; contentSha256?: string; sizeBytes?: number }) {
    const failed = p.action === 'read_denied' || p.action === 'failed';
    return this.record('config_backup_access', {
      id: p.auditId, level: failed ? 'warning' : 'info', userId: p.userId, action: `config_backup_${p.action}`,
      resourceType: 'network_device_config_backup', resourceId: String(p.backupId ?? p.deviceId),
      details: { deviceId: p.deviceId, ...(p.backupId !== undefined ? { backupId: p.backupId } : {}), ...(p.contentSha256 !== undefined ? { contentSha256: p.contentSha256 } : {}), ...(p.sizeBytes !== undefined ? { sizeBytes: p.sizeBytes } : {}) },
      result: failed ? 'failure' : 'success', errorMessage: p.reason,
    });
  }
  logUserChange(p: { userId?: string; username?: string; userRole?: SystemRole; targetUserId: string; action: string; details?: Record<string, unknown>; clientIp?: string }) {
    return this.record('user_change', { level: 'info', userId: p.userId, username: p.username, userRole: p.userRole, action: p.action, resourceType: 'user', resourceId: p.targetUserId, details: p.details, result: 'success', clientIp: p.clientIp });
  }
  logInstanceChange(p: { userId?: string; username?: string; userRole?: SystemRole; targetInstanceId: string; action: string; details?: Record<string, unknown>; clientIp?: string }) {
    return this.record('instance_change', { level: 'info', userId: p.userId, username: p.username, userRole: p.userRole, action: p.action, resourceType: 'instance', resourceId: p.targetInstanceId, details: p.details, result: 'success', clientIp: p.clientIp });
  }
  logLogin(p: { userId?: string; username: string; userRole?: SystemRole; success: boolean; errorMessage?: string; clientIp?: string; userAgent?: string }) {
    return this.record('login', { level: p.success ? 'info' : 'warning', userId: p.userId, username: p.username, userRole: p.userRole, action: p.success ? 'login_success' : 'login_failed', result: p.success ? 'success' : 'failure', errorMessage: p.errorMessage, clientIp: p.clientIp, userAgent: normalizeUserAgent(p.userAgent) });
  }
  logLogout(p: { userId: string; username: string; clientIp?: string }) {
    return this.record('logout', { level: 'info', userId: p.userId, username: p.username, action: 'logout', result: 'success', clientIp: p.clientIp });
  }
  logSystemOperation(p: { userId: string; username: string; method: string; route: string; statusCode: number; resourceType?: string; resourceId?: string; requestId?: string; clientIp?: string; userAgent?: string }) {
    const method = p.method.toUpperCase(), failed = p.statusCode >= 400;
    return this.record('system_operation', {
      level: p.statusCode >= 500 ? 'error' : failed ? 'warning' : 'info', userId: p.userId, username: p.username, action: `${method} ${p.route}`,
      resourceType: p.resourceType, resourceId: p.resourceId,
      details: { method, route: p.route, statusCode: p.statusCode, ...(p.requestId ? { requestId: p.requestId } : {}) },
      result: failed ? 'failure' : 'success', errorMessage: failed ? `HTTP_${p.statusCode}` : undefined, clientIp: p.clientIp, userAgent: normalizeUserAgent(p.userAgent),
    });
  }
  logSqlExecution(p: { userId: string; username: string; instanceId: number; instanceName: string; dbType: string; sqlText: string; durationMs: number; status: 'success' | 'error'; rowCount?: number; errorMessage?: string; ipAddress?: string; approvalRequestId?: number }) {
    return this.record('sql_execution', {
      level: p.status === 'error' ? 'error' : 'info', userId: p.userId, username: p.username, action: 'sql_execute', resourceType: 'database', resourceId: String(p.instanceId),
      details: { instanceName: p.instanceName, dbType: p.dbType, sql: p.sqlText, durationMs: p.durationMs, rowCount: p.rowCount, errorMessage: p.errorMessage },
      clientIp: p.ipAddress, approvalRequestId: p.approvalRequestId != null ? String(p.approvalRequestId) : undefined, result: p.status === 'success' ? 'success' : 'failure',
    }, false);
  }

  query(params: AuditLogQuery) { return (this.persistentStore ?? this.handler).query(params); }
  export(params: AuditLogQuery) { return (this.persistentStore ?? this.handler).export(params); }
  on(event: string, handler: (...args: any[]) => void) { this.events.on(event, handler); }
  setPersistentStore(store: AuditLogHandler) { this.persistentStore = store; }
}

export const memoryAuditLogStore = new MemoryAuditLogStore();
export const auditLogManager = new AuditLogManager(memoryAuditLogStore);
export const auditToolCall = (p: Parameters<AuditLogManager['logToolCall']>[0]) => auditLogManager.logToolCall(p);
export const auditPermissionDenied = (p: Parameters<AuditLogManager['logPermissionDenied']>[0]) => auditLogManager.logPermissionDenied(p);
export const queryAuditLogs = (p: AuditLogQuery) => auditLogManager.query(p);
export const exportAuditLogs = (p: AuditLogQuery) => auditLogManager.export(p);
