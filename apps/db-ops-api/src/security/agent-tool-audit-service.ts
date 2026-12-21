import { dbConnection } from '../db-connection.js';
import type { ActorContext } from '../auth/actor-context.js';
import { getToolSecurityDefinition } from '../tools/security-catalog.js';
import type { PolicyDecision, ToolResult } from '../tools/types.js';
import { redactSensitiveText } from './log-redaction.js';
import { redactSensitiveData } from './sensitive-data.js';
import type { AgentSecurityPolicy } from './agent-security-policy-service.js';

export interface AuditExecutor {
  execute(sql: string, values?: unknown[]): Promise<[any, unknown?]>;
}

export type AgentToolAuditPhase = 'decision' | 'result' | 'discovery';

interface AuditRow {
  id: number | string;
  phase: AgentToolAuditPhase;
  actor_id: number;
  actor_username?: string;
  agent_id: string;
  request_id: string;
  tool_name: string;
  allowed: number | boolean;
  reason_code: string;
  resource_json: unknown;
  policy_snapshot?: unknown;
  args_redacted?: unknown;
  result_redacted?: unknown;
  approval_id: number | string | null;
  created_at: Date | string;
}

export interface AgentToolAuditFilters {
  agentId?: string;
  actorId?: number;
  toolName?: string;
  phase?: AgentToolAuditPhase;
  allowed?: boolean;
  reasonCode?: string;
  from?: Date;
  to?: Date;
  cursor?: number;
  limit?: number;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function publicRow(row: AuditRow, detail = false): Record<string, unknown> {
  return {
    id: Number(row.id),
    phase: row.phase,
    actorId: Number(row.actor_id),
    actorUsername: row.actor_username ?? null,
    agentId: row.agent_id,
    requestId: row.request_id,
    toolName: row.tool_name,
    allowed: Boolean(row.allowed),
    reasonCode: row.reason_code,
    resource: parseJson(row.resource_json),
    approvalId: row.approval_id === null ? null : Number(row.approval_id),
    createdAt: new Date(row.created_at).toISOString(),
    ...(detail ? {
      policySnapshot: parseJson(row.policy_snapshot),
      args: parseJson(row.args_redacted),
      result: parseJson(row.result_redacted),
    } : {}),
  };
}

function codeExecutionAuditArgs(args: Record<string, unknown>): Record<string, unknown> {
  const files = Array.isArray(args.files) ? args.files : [];
  return {
    runtime: typeof args.runtime === 'string' ? args.runtime : 'invalid',
    codeBytes: typeof args.code === 'string' ? Buffer.byteLength(args.code, 'utf8') : 0,
    fileCount: files.length,
    filesBytes: files.reduce((total, file) => total + (
      file && typeof file === 'object' && typeof (file as Record<string, unknown>).content === 'string'
        ? Buffer.byteLength((file as Record<string, string>).content, 'utf8') : 0
    ), 0),
    timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : null,
  };
}

function codeExecutionAuditResult(result: ToolResult | undefined): unknown {
  if (!result) return null;
  if (!result.success || !result.data || typeof result.data !== 'object') {
    return { success: false, errorCode: result.errorCode ?? 'SANDBOX_EXECUTION_FAILED' };
  }
  const data = result.data as Record<string, unknown>;
  return {
    success: true,
    data: {
      jobId: typeof data.jobId === 'string' ? data.jobId : null,
      exitCode: typeof data.exitCode === 'number' || data.exitCode === null ? data.exitCode : null,
      timedOut: data.timedOut === true,
      outputTruncated: data.outputTruncated === true,
      stdoutBytes: typeof data.stdout === 'string' ? Buffer.byteLength(data.stdout, 'utf8') : 0,
      stderrBytes: typeof data.stderr === 'string' ? Buffer.byteLength(data.stderr, 'utf8') : 0,
    },
  };
}

const SUMMARY_AUDIT_DIRECT_TOOLS = new Set([
  'execute_sql_readonly',
  'slide_explain_sql',
  'slide_get_schema_objects',
  'collect_server_diagnostics',
  'execute_ssh_readonly',
]);

function boundedPreview(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const scrubbed = redactSensitiveText(value).trim();
  return scrubbed.length <= maxChars ? scrubbed : `${scrubbed.slice(0, maxChars)}...`;
}

const ALLOWED_AUDIT_OBJECT_TYPES = new Set(['all', 'schema', 'table']);
const ALLOWED_AUDIT_SECTIONS = new Set(['services', 'listeningPorts', 'topProcesses', 'systemLogs', 'interfaceErrors']);
const ALLOWED_AUDIT_SSH_PRESETS = new Set([
  'uptime', 'uname', 'free', 'df', 'vmstat', 'ss_listen', 'ps_top', 'systemctl_status', 'journalctl_tail',
]);
const ALLOWED_AUDIT_SSH_SORTS = new Set(['cpu', 'mem']);
const ALLOWED_AUDIT_JOURNAL_PRIORITIES = new Set(['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info']);

function auditAllowlistedEnum(value: unknown, allowlist: ReadonlySet<string>): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return 'invalid';
  return allowlist.has(value) ? value : 'invalid';
}

function directDiagnosticAuditArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName === 'execute_sql_readonly') {
    return {
      instance_id: typeof args.instance_id === 'number' ? args.instance_id : null,
      database: typeof args.database === 'string' ? boundedPreview(args.database, 128) : null,
      sqlPreview: boundedPreview(args.sql, 500),
      sqlBytes: typeof args.sql === 'string' ? Buffer.byteLength(args.sql, 'utf8') : 0,
      maxRows: typeof args.maxRows === 'number' ? args.maxRows : null,
      timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : null,
    };
  }
  if (toolName === 'slide_explain_sql') {
    return {
      instance_id: typeof args.instance_id === 'number' ? args.instance_id : null,
      database: typeof args.database === 'string' ? boundedPreview(args.database, 128) : null,
      sqlPreview: boundedPreview(args.sql, 500),
      sqlBytes: typeof args.sql === 'string' ? Buffer.byteLength(args.sql, 'utf8') : 0,
    };
  }
  if (toolName === 'slide_get_schema_objects') {
    return {
      instance_id: typeof args.instance_id === 'number' ? args.instance_id : null,
      database: typeof args.database === 'string' ? boundedPreview(args.database, 128) : null,
      objectType: auditAllowlistedEnum(args.objectType, ALLOWED_AUDIT_OBJECT_TYPES),
      keyword: typeof args.keyword === 'string' ? boundedPreview(args.keyword, 128) : null,
      include_columns: typeof args.include_columns === 'boolean' ? args.include_columns : null,
      limit: typeof args.limit === 'number' ? args.limit : null,
      offset: typeof args.offset === 'number' ? args.offset : null,
    };
  }
  if (toolName === 'collect_server_diagnostics') {
    return {
      serverId: typeof args.serverId === 'number' ? args.serverId : null,
      section: auditAllowlistedEnum(args.section, ALLOWED_AUDIT_SECTIONS),
      maxRows: typeof args.maxRows === 'number' ? args.maxRows : null,
    };
  }
  // execute_ssh_readonly
  return {
    serverId: typeof args.serverId === 'number' ? args.serverId : null,
    preset: auditAllowlistedEnum(args.preset, ALLOWED_AUDIT_SSH_PRESETS),
    sort: auditAllowlistedEnum(args.sort, ALLOWED_AUDIT_SSH_SORTS),
    unit: typeof args.unit === 'string' ? boundedPreview(args.unit, 128) : null,
    priority: auditAllowlistedEnum(args.priority, ALLOWED_AUDIT_JOURNAL_PRIORITIES),
    since_minutes: typeof args.since_minutes === 'number' ? args.since_minutes : null,
    lines: typeof args.lines === 'number' ? args.lines : null,
    timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : null,
  };
}

function directDiagnosticAuditResult(toolName: string, result: ToolResult | undefined): unknown {
  if (!result) return null;
  if (!result.success) {
    return {
      success: false,
      status: result.status ?? 'error',
      errorCode: result.errorCode ?? 'TOOL_EXECUTION_FAILED',
    };
  }
  const data = (result.data && typeof result.data === 'object' ? result.data : {}) as Record<string, unknown>;
  const details = (result.details && typeof result.details === 'object' ? result.details : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v: unknown) => (typeof v === 'string' ? v : null);

  if (toolName === 'execute_sql_readonly') {
    return {
      success: true,
      status: result.status ?? 'success',
      data: {
        instanceId: num(data.instanceId ?? details.instanceId),
        dbType: str(data.dbType ?? details.dbType),
        rowCount: num(data.rowCount ?? details.rowCount),
        columnCount: Array.isArray(data.columns) ? data.columns.length : num(details.columnCount),
        truncated: Boolean(data.truncated ?? details.truncated),
        budgetTruncated: Boolean(data.budgetTruncated ?? details.budgetTruncated),
        omittedRows: num(data.omittedRows ?? details.omittedRows) ?? 0,
        durationMs: num(data.durationMs ?? details.durationMs),
      },
    };
  }
  if (toolName === 'slide_explain_sql') {
    return {
      success: true,
      status: result.status ?? 'success',
      data: {
        instanceId: num(data.instanceId ?? details.instanceId),
        dbType: str(data.dbType ?? details.dbType),
        planBytes: num(data.planBytes ?? details.planBytes),
        planTruncated: Boolean(data.planTruncated ?? details.planTruncated),
        durationMs: num(data.durationMs ?? details.durationMs),
      },
    };
  }
  if (toolName === 'slide_get_schema_objects') {
    return {
      success: true,
      status: result.status ?? 'success',
      data: {
        instanceId: num(data.instanceId ?? details.instanceId),
        total: num(data.total ?? details.total),
        totalSchemas: num(data.totalSchemas ?? details.totalSchemas),
        returned: Array.isArray(data.items) ? data.items.length : num(details.returned),
        hasMore: Boolean(data.hasMore ?? details.hasMore),
        truncated: Boolean(data.truncated ?? details.truncated),
        columnsOmitted: Boolean(data.columnsOmitted ?? details.columnsOmitted),
        durationMs: num(data.durationMs ?? details.durationMs),
      },
    };
  }
  if (toolName === 'collect_server_diagnostics') {
    const rawCounts = (data.sectionCounts ?? details.sectionCounts) as Record<string, unknown> | undefined;
    const sectionCounts = rawCounts && typeof rawCounts === 'object' && !Array.isArray(rawCounts)
      ? Object.fromEntries(
        Object.entries(rawCounts).filter(([, count]) => typeof count === 'number' && Number.isFinite(count)),
      )
      : {};
    return {
      success: true,
      status: result.status ?? 'success',
      data: {
        serverId: num(data.serverId ?? details.serverId),
        osType: str(data.osType ?? details.osType),
        quality: str(data.quality ?? details.quality),
        truncated: Boolean(data.truncated ?? details.truncated),
        budgetTruncated: Boolean(data.budgetTruncated ?? details.budgetTruncated),
        sectionCounts,
        gapCount: Array.isArray(data.gaps) ? data.gaps.length : num(details.gapCount),
        durationMs: num(data.durationMs ?? details.durationMs),
      },
    };
  }
  // execute_ssh_readonly
  return {
    success: true,
    status: result.status ?? 'success',
    data: {
      serverId: num(data.serverId ?? details.serverId),
      preset: str(data.preset ?? details.preset),
      exitCode: num(data.exitCode ?? details.exitCode),
      signal: str(data.signal ?? details.signal),
      outputTruncated: Boolean(data.outputTruncated ?? details.outputTruncated),
      stdoutBytes: num(data.stdoutBytes ?? details.stdoutBytes) ?? 0,
      stderrBytes: num(data.stderrBytes ?? details.stderrBytes) ?? 0,
      durationMs: num(data.durationMs ?? details.durationMs),
    },
  };
}

export interface AgentToolAuditRecord {
  phase: 'decision' | 'result';
  actor: ActorContext;
  decision: PolicyDecision;
  args: Record<string, unknown>;
  result?: ToolResult;
  agentId?: string;
  agentPolicy?: AgentSecurityPolicy;
  invocationId?: string;
}

export class AgentToolAuditService {
  constructor(
    private readonly executorProvider: () => AuditExecutor | null = () => dbConnection.getPool() as AuditExecutor | null,
  ) {}

  async recordDiscovery(actor: ActorContext, agentId: string, names: readonly string[]): Promise<void> {
    const executor = this.executorProvider();
    if (!executor) throw new Error('AGENT_TOOL_AUDIT_STORE_UNAVAILABLE');
    const toolNames = [...new Set(names)].sort();
    const [result] = await executor.execute(
      `INSERT INTO agent_tool_audit
         (phase, actor_id, agent_id, request_id, tool_name, allowed, reason_code, resource_json,
          policy_snapshot, args_redacted, result_redacted)
       VALUES ('discovery', ?, ?, ?, 'tool_catalog', TRUE, 'TOOL_CATALOG_DISCOVERED',
               'null', ?, '{}', ?)`,
      [actor.userId, agentId, actor.requestId,
        JSON.stringify({ actorSessionVersion: actor.sessionVersion }), JSON.stringify({ toolNames })],
    );
    if (!result?.insertId && Number(result?.affectedRows) !== 1) {
      throw new Error('AGENT_TOOL_AUDIT_WRITE_FAILED');
    }
  }

  async record(record: AgentToolAuditRecord, transaction?: AuditExecutor): Promise<void> {
    const executor = transaction ?? this.executorProvider();
    if (!executor) throw new Error('AGENT_TOOL_AUDIT_STORE_UNAVAILABLE');
    const security = getToolSecurityDefinition(record.decision.tool);
    const isSummaryDirectTool = SUMMARY_AUDIT_DIRECT_TOOLS.has(record.decision.tool);
    const auditArgs = record.decision.tool === 'execute_code'
      ? codeExecutionAuditArgs(record.args)
      : isSummaryDirectTool
        ? directDiagnosticAuditArgs(record.decision.tool, record.args)
        : redactSensitiveData(record.args);
    const auditResult = record.decision.tool === 'execute_code'
      ? codeExecutionAuditResult(record.result)
      : isSummaryDirectTool
        ? directDiagnosticAuditResult(record.decision.tool, record.result)
        : record.result === undefined ? null : redactSensitiveData(record.result);
    const [result] = await executor.execute(
      `INSERT INTO agent_tool_audit
       (phase, actor_id, agent_id, request_id, tool_name, allowed, reason_code, resource_json,
        policy_snapshot, args_redacted, result_redacted, approval_id, invocation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.phase,
        record.actor.userId,
        record.agentId ?? 'slide-db-ops',
        record.actor.requestId,
        record.decision.tool,
        record.decision.allow,
        record.decision.reasonCode,
        JSON.stringify(record.decision.resource),
        JSON.stringify({
          actorSessionVersion: record.actor.sessionVersion,
          resourceBoundary: record.actor.resourceBoundary ?? null,
          roles: record.actor.roles,
          permissions: record.actor.permissions,
          security,
          ...(record.decision.riskLevel ? {
            riskLevel: record.decision.riskLevel,
            approvalScope: record.decision.approvalScope ?? null,
          } : {}),
          agentPolicy: record.agentPolicy ?? null,
        }),
        JSON.stringify(auditArgs),
        auditResult === null ? null : JSON.stringify(auditResult),
        record.decision.approvalId ?? null,
        record.invocationId ?? null,
      ],
    );
    if (!result?.insertId && Number(result?.affectedRows) !== 1) {
      throw new Error('AGENT_TOOL_AUDIT_WRITE_FAILED');
    }
  }

  async list(filters: AgentToolAuditFilters = {}): Promise<{ records: Record<string, unknown>[]; nextCursor: number | null }> {
    const executor = this.executorProvider();
    if (!executor) throw new Error('AGENT_TOOL_AUDIT_STORE_UNAVAILABLE');
    const limit = Number.isSafeInteger(filters.limit) ? Math.min(Math.max(Number(filters.limit), 1), 100) : 50;
    const clauses: string[] = [];
    const values: unknown[] = [];
    const add = (sql: string, value: unknown) => { clauses.push(sql); values.push(value); };
    if (filters.agentId) add('a.agent_id = ?', filters.agentId);
    if (filters.actorId) add('a.actor_id = ?', filters.actorId);
    if (filters.toolName && filters.phase && filters.phase !== 'discovery') add('a.tool_name = ?', filters.toolName);
    else if (filters.toolName) {
      clauses.push(`((a.phase <> 'discovery' AND a.tool_name = ?) OR
        (a.phase = 'discovery' AND JSON_CONTAINS(a.result_redacted, JSON_QUOTE(?), '$.toolNames')))`);
      values.push(filters.toolName, filters.toolName);
    }
    if (filters.phase) add('a.phase = ?', filters.phase);
    if (filters.allowed !== undefined) add('a.allowed = ?', filters.allowed);
    if (filters.reasonCode) add('a.reason_code = ?', filters.reasonCode);
    if (filters.from) add('a.created_at >= ?', filters.from);
    if (filters.to) add('a.created_at <= ?', filters.to);
    if (filters.cursor) add('a.id < ?', filters.cursor);
    const [rows] = await executor.execute(
      `SELECT a.id, a.phase, a.actor_id, u.username AS actor_username, a.agent_id, a.request_id,
              a.tool_name, a.allowed, a.reason_code, a.resource_json, a.approval_id, a.created_at
       FROM agent_tool_audit a
       LEFT JOIN users u ON u.id = a.actor_id
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY a.id DESC LIMIT ${limit + 1}`,
      values,
    );
    const page = rows as AuditRow[];
    const hasMore = page.length > limit;
    const selected = page.slice(0, limit);
    return {
      records: selected.map((row) => publicRow(row)),
      nextCursor: hasMore ? Number(selected[selected.length - 1]?.id) : null,
    };
  }

  async detail(id: number): Promise<(Record<string, unknown> & { relatedRecordId: number | null }) | null> {
    const executor = this.executorProvider();
    if (!executor) throw new Error('AGENT_TOOL_AUDIT_STORE_UNAVAILABLE');
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const [rows] = await executor.execute(
      `SELECT a.*, u.username AS actor_username, related.id AS related_record_id
       FROM agent_tool_audit a
       LEFT JOIN users u ON u.id = a.actor_id
       LEFT JOIN agent_tool_audit related ON related.invocation_id = a.invocation_id
         AND related.phase = CASE a.phase WHEN 'decision' THEN 'result' WHEN 'result' THEN 'decision' END
         AND related.actor_id = a.actor_id AND related.agent_id = a.agent_id AND related.tool_name = a.tool_name
       WHERE a.id = ?`,
      [id],
    );
    const row = (rows as Array<AuditRow & { related_record_id: number | string | null }>)[0];
    if (!row) return null;
    const relatedRecordId = Number(row.related_record_id);
    return {
      ...publicRow(row, true),
      relatedRecordId: Number.isSafeInteger(relatedRecordId) && relatedRecordId > 0 ? relatedRecordId : null,
    };
  }
}

export const agentToolAuditService = new AgentToolAuditService();
