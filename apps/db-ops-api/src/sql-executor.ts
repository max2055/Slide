import mysql from 'mysql2/promise';
import { sqlExecutionIntent } from './audit/sql-execution-intent.js';
import { databaseService } from './database-service';
import { auditLogManager } from './audit/audit-log';
import { classifySql, postgresTrailingTerminator, stripPostgresTrailingTerminator } from './sql-validator.js';
import { redactSensitiveText } from './security/log-redaction.js';
import { dbConnection } from './db-connection.js';
import { authorizeApprovedSqlExecution, hashApprovalTargetIdentity, isSqlWorkbenchWriteEnabled, type ApprovalExecutionGrant } from './security/approval-execution-authorizer.js';
import { resolveEffectiveTargetDatabase, targetDatabaseMatches } from './security/sql-target-binding.js';
import { securityEventService } from './security/security-event-service.js';
import { withInstanceExecutionLock } from './instance-execution-lock.js';

const DEFAULT_SQL_TIMEOUT_MS = 15_000, MAX_SQL_TIMEOUT_MS = 30_000, MAX_SQL_ROWS = 1_000;
const MYSQL_KILL_ACQUIRE_BUDGET_MS = 1_000, MYSQL_KILL_RECEIPT_BUDGET_MS = 1_000, MYSQL_STOP_PROOF_BUDGET_MS = 1_000;
const MYSQL_PROCESSLIST_SQL = 'SELECT COMMAND AS command, INFO AS info FROM information_schema.processlist WHERE ID = ?';
const MYSQL_TRX_PROOF_SQL = 'SELECT COUNT(*) AS transactions FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ?';

type DamengSession = {
  execute: (sql: string, binds?: unknown[], options?: { maxRows?: number; autoCommit?: boolean }) => Promise<any>;
  commit: () => Promise<void>; rollback: () => Promise<void>; close?: () => Promise<void>; conn_prop_sessionTimeout?: number;
};
type MysqlSession = { threadId?: number; query: (sql: string, values?: unknown[]) => Promise<[unknown, unknown]>; release: () => void; destroy: () => void };
type MysqlPool = { getConnection: () => Promise<MysqlSession> };
type MysqlBudget<T> = { status: 'ok'; value: T } | { status: 'error'; error: unknown } | { status: 'budget' };
type MysqlQueryOutcome = { ok: true; value: [unknown, unknown] } | { ok: false; error: unknown };
type MysqlTerminal = 'pending' | 'interrupted' | 'finished' | 'statement' | 'transport';
type MysqlSettlement = 'open' | 'succeeded' | 'interrupted' | 'statement' | 'transport';
type PgReceipt = 'not_executed' | 'rolled_back' | 'unknown';
type SqlExecContext = {
  userId?: string; username?: string; ipAddress?: string; database?: string; timeoutMs?: number; maxRows?: number;
  dialectHint?: 'mysql' | 'postgresql' | 'oracle' | 'dameng'; requiredDbType?: 'mysql'; approvalGrant?: ApprovalExecutionGrant;
};
type SqlExecResult = {
  success: boolean; columns?: string[]; rows?: any[]; rowCount?: number; truncated?: boolean; duration_ms?: number;
  error?: string; executionState?: 'succeeded' | 'unknown' | 'not_started' | 'rolled_back' | 'not_executed';
  operationId?: string; retryable?: boolean; auditStatus?: 'failed'; auditError?: 'AUDIT_LOG_FAILED';
};

const pgReceiptTag = Symbol('pgReceipt');
const ORACLE_AMBIGUOUS_ERROR_NUMS = new Set([28, 31, 1013, 1089, 1090, 1092, 2396, 3113, 3114, 3135, 3156, 24324, 24338, 28547]);
const MYSQL_TRANSPORT_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_QUIT', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'PROTOCOL_SEQUENCE_TIMEOUT',
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED',
]);

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const boundedPostgresReadOnlySql = (sql: string, limit: number) => `SELECT * FROM (${stripPostgresTrailingTerminator(sql).sql}) AS slide_read_limit LIMIT ${limit}`;
const damengTimeoutSeconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const quoteDamengIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const positiveThreadId = (v: unknown) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

function damengCell(result: any): string {
  const row = result?.rows?.[0], val = Array.isArray(row) ? row[0] : row && Object.values(row)[0];
  if (typeof val !== 'string' || !val.trim()) throw new Error('DAMENG_SCHEMA_UNAVAILABLE');
  return val;
}

function mapTabularRows(res: { metaData?: any[]; rows?: any[]; rowsAffected?: unknown }) {
  const fields = res.metaData?.map((m: any) => ({ name: m.name })) || [];
  const rows = Array.isArray(res.rows) && res.rows.length > 0 && !Array.isArray(res.rows[0])
    ? res.rows
    : (res.rows || []).map((row: any) => Object.fromEntries(fields.map((f: any, i: number) => [f.name, row[i]])));
  return { rows, fields, affectedRows: res.rowsAffected };
}

function budgeted<T>(work: Promise<T>, budgetMs: number): Promise<MysqlBudget<T>> {
  const guarded = work.then(value => ({ status: 'ok' as const, value }), error => ({ status: 'error' as const, error }));
  if (budgetMs <= 0) return Promise.resolve({ status: 'budget' });
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ status: 'budget' }), budgetMs);
    void guarded.then(r => { clearTimeout(timer); resolve(r); });
  });
}

function codedError(code: string, message: string): Error {
  const err = new Error(message);
  (err as Error & { code: string }).code = code;
  return err;
}
const hasCode = (e: unknown, code: string) => Boolean(e && typeof e === 'object' && (e as { code?: string }).code === code);
const mysqlStatementTimeoutError = (stopConfirmed: boolean) => codedError('MYSQL_STATEMENT_TIMEOUT',
  `MYSQL_STATEMENT_TIMEOUT: ${stopConfirmed ? 'the statement was cancelled or hit the server lock wait limit'
    : 'the statement exceeded its timeout and the session was isolated; server stop was not confirmed'}; outcome may be unknown; do not retry or claim a confirmed rollback`);
const mysqlInstanceIsolatedError = (detail: string) => codedError('MYSQL_INSTANCE_ISOLATED',
  `MYSQL_INSTANCE_ISOLATED: a previous statement's server stop was not confirmed; this statement was not sent; ${detail}; do not retry the original write`);

function isOracleDeterministicStatementRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (/^(NJS|DPI)-/i.test(String((error as { code?: unknown }).code ?? ''))) return false;
  const n = (error as { errorNum?: unknown }).errorNum;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0 || ORACLE_AMBIGUOUS_ERROR_NUMS.has(n)) return false;
  return !(n >= 12150 && n <= 12699) && !(n >= 25401 && n <= 25409);
}

const tagPgReceipt = (e: unknown, receipt: PgReceipt) => { if (e && typeof e === 'object') Object.defineProperty(e, pgReceiptTag, { value: receipt, enumerable: false }); };
const readPgReceipt = (e: unknown): PgReceipt | undefined => {
  const r = e && typeof e === 'object' ? (e as { [pgReceiptTag]?: unknown })[pgReceiptTag] : undefined;
  return r === 'not_executed' || r === 'rolled_back' || r === 'unknown' ? r : undefined;
};

function isMysqlServerTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errno = Number((error as { errno?: unknown }).errno), code = String((error as { code?: unknown }).code ?? '');
  return errno === 1205 || errno === 1317 || code === 'ER_LOCK_WAIT_TIMEOUT' || code === 'ER_QUERY_INTERRUPTED';
}

function mysqlDriverFate(error: unknown): 'interrupted' | 'statement' | 'transport' {
  if (isMysqlServerTimeout(error)) return 'interrupted';
  if (!error || typeof error !== 'object') return 'transport';
  const code = String((error as { code?: unknown }).code ?? '');
  if (MYSQL_TRANSPORT_CODES.has(code) || code.startsWith('PROTOCOL_') || /^E[A-Z]+$/.test(code)) return 'transport';
  const errno = (error as { errno?: unknown }).errno;
  if (typeof errno !== 'number' || !Number.isSafeInteger(errno) || errno <= 0) return 'transport';
  const sqlState = (error as { sqlState?: unknown }).sqlState;
  return code.startsWith('ER_') || (typeof sqlState === 'string' && sqlState.length > 0) ? 'statement' : 'transport';
}

function mysqlLockWaitSeconds(timeoutMs: number): number {
  const seconds = Math.ceil(timeoutMs / 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 30) throw new Error('MYSQL_LOCK_WAIT_TIMEOUT_INVALID');
  return seconds;
}

class SqlExecutor {
  private readonly retiredDamengSessions = new WeakSet<object>();
  private readonly mysqlQuarantines = new Map<number, { threadId: number | null; quarantinedAt: number }>();

  private clamp = (val: number | undefined, def: number, min: number, max: number) =>
    Number.isFinite(val) ? Math.max(min, Math.min(Math.trunc(val!), max)) : def;
  private serializeForInstance = <T>(id: number, action: () => Promise<T>) => withInstanceExecutionLock(id, action);
  private releaseMysqlSession = (c: MysqlSession) => { try { c.release(); } catch { this.destroyMysqlSession(c); } };
  private destroyMysqlSession = (c: MysqlSession) => { try { c.destroy(); } catch { /* closing */ } };

  private logAudit(instanceId: number, instanceName: string, dbType: string, sql: string, durationMs: number,
    status: 'success' | 'error', context: SqlExecContext | undefined, extra: { rowCount?: number; errorMessage?: string } = {}) {
    const userId = context?.userId || (context?.approvalGrant ? String(context.approvalGrant.reviewerId) : '');
    if (!userId) return Promise.resolve();
    return auditLogManager.logSqlExecution({
      userId, username: context?.username || 'unknown', instanceId, instanceName, dbType,
      sqlText: redactSensitiveText(sql).substring(0, 500), durationMs, status,
      ipAddress: context?.ipAddress, approvalRequestId: context?.approvalGrant?.approvalRequestId, ...extra,
    });
  }

  private async mysqlThreadId(c: MysqlSession): Promise<number | null> {
    const direct = positiveThreadId(c.threadId);
    if (direct) return direct;
    const [rows] = await c.query('SELECT CONNECTION_ID() AS connection_id');
    const row = Array.isArray(rows) ? rows[0] : undefined;
    return row && typeof row === 'object' ? positiveThreadId((row as { connection_id?: unknown }).connection_id) : null;
  }

  private async borrowMysqlSession(pool: MysqlPool, budgetMs: number, abandon: { current: boolean }, finished: () => boolean): Promise<MysqlSession | undefined> {
    const acquired = pool.getConnection().then(cand => {
      if (abandon.current || finished()) { this.releaseMysqlSession(cand); return undefined; }
      return cand;
    }, () => undefined);
    const winner = await budgeted(acquired, budgetMs);
    if (winner.status !== 'ok' || !winner.value) { abandon.current = true; return undefined; }
    return winner.value;
  }

  private async mysqlStatementStillRunning(killer: MysqlSession, threadId: number): Promise<boolean | 'budget' | 'error'> {
    const seen = await budgeted(killer.query(MYSQL_PROCESSLIST_SQL, [threadId]), MYSQL_KILL_RECEIPT_BUDGET_MS);
    if (seen.status !== 'ok') return seen.status;
    const row = Array.isArray(seen.value[0]) ? seen.value[0][0] : undefined;
    if (!row || typeof row !== 'object') return false;
    const cmd = String((row as { command?: unknown }).command ?? '').toLowerCase();
    return Boolean(cmd && cmd !== 'sleep');
  }

  private async proveMysqlStopped(pool: MysqlPool, threadId: number): Promise<boolean> {
    const deadline = Date.now() + MYSQL_STOP_PROOF_BUDGET_MS;
    while (Date.now() < deadline) {
      const obs = await this.borrowMysqlSession(pool, Math.max(1, deadline - Date.now()), { current: false }, () => false);
      if (!obs) return false;
      const threads = await budgeted(obs.query(MYSQL_PROCESSLIST_SQL, [threadId]), Math.max(1, deadline - Date.now()));
      if (threads.status === 'budget') { this.destroyMysqlSession(obs); return false; }
      const trxs = threads.status === 'ok' ? await budgeted(obs.query(MYSQL_TRX_PROOF_SQL, [threadId]), Math.max(1, deadline - Date.now())) : threads;
      if (trxs.status === 'budget') { this.destroyMysqlSession(obs); return false; }
      if (threads.status !== 'ok' || trxs.status !== 'ok') {
        this.destroyMysqlSession(obs);
        if (Date.now() >= deadline) return false;
        await new Promise(r => setTimeout(r, 40)); continue;
      }
      this.releaseMysqlSession(obs);
      const tRow = Array.isArray(threads.value[0]) ? threads.value[0][0] : undefined;
      const xRow = Array.isArray(trxs.value[0]) ? trxs.value[0][0] : undefined;
      const cmd = String((tRow as { command?: unknown } | undefined)?.command ?? '').toLowerCase();
      if ((!tRow || cmd === '' || cmd === 'sleep') && Number((xRow as { transactions?: unknown } | undefined)?.transactions) === 0) return true;
      if (Date.now() >= deadline) return false;
      await new Promise(r => setTimeout(r, 40));
    }
    return false;
  }

  private quarantineMysql(instanceId: number, threadId: number | null) {
    if (!this.mysqlQuarantines.has(instanceId)) this.mysqlQuarantines.set(instanceId, { threadId, quarantinedAt: Date.now() });
  }

  private async admitMysqlInstance(instanceId: number, pool: MysqlPool): Promise<{ admitted: true } | { admitted: false; detail: string }> {
    const hold = this.mysqlQuarantines.get(instanceId);
    if (!hold) return { admitted: true };
    if (hold.threadId === null) return { admitted: false, detail: 'the server thread was not identified, so this process cannot prove it stopped' };
    if (!(await this.proveMysqlStopped(pool, hold.threadId)))
      return { admitted: false, detail: `thread ${hold.threadId} or its transaction is still present; the next attempt repeats this bounded proof` };
    this.mysqlQuarantines.delete(instanceId);
    return { admitted: true };
  }

  private async finishMysqlCancel(pool: MysqlPool, threadId: number | null, state: MysqlTerminal, retire: () => void): Promise<'aborted' | 'stopped' | 'unconfirmed'> {
    if (state === 'finished' || state === 'statement') return 'aborted';
    retire();
    return threadId !== null && await this.proveMysqlStopped(pool, threadId) ? 'stopped' : 'unconfirmed';
  }

  private async cancelMysqlStatement(pool: MysqlPool, c: MysqlSession, threadId: number | null,
    lease: { querySettled: boolean; sideEffect: 'none' | 'kill' | 'destroy'; settlement: MysqlSettlement },
    terminal: () => Promise<MysqlTerminal>): Promise<'aborted' | 'stopped' | 'unconfirmed'> {
    const finished = () => lease.sideEffect === 'none' && (lease.settlement === 'succeeded' || lease.settlement === 'statement');
    const retire = () => { if (!finished()) { if (lease.sideEffect === 'none') lease.sideEffect = 'destroy'; this.destroyMysqlSession(c); } };
    const confirmStop = async () => this.finishMysqlCancel(pool, threadId, await terminal(), retire);
    if (threadId === null) { if (finished()) return 'aborted'; retire(); return 'unconfirmed'; }
    const pooled = await this.borrowMysqlSession(pool, MYSQL_KILL_ACQUIRE_BUDGET_MS, { current: false }, finished);
    const pooledAttempt = pooled ? await this.issueMysqlKill(pooled, threadId, lease, finished, 'pool') : 'failed' as const;
    if (pooledAttempt === 'accepted') return confirmStop();
    if (finished()) return 'aborted';
    if (pooledAttempt === 'aborted') return confirmStop();
    const direct = await this.openDirectMysqlSession(pool);
    if (!direct) return confirmStop();
    const directAttempt = await this.issueMysqlKill(direct, threadId, lease, finished, 'direct');
    if (directAttempt === 'accepted') return confirmStop();
    return finished() ? 'aborted' : confirmStop();
  }

  private async issueMysqlKill(killer: MysqlSession, threadId: number,
    lease: { querySettled: boolean; sideEffect: 'none' | 'kill' | 'destroy' }, finished: () => boolean, kind: 'pool' | 'direct'): Promise<'aborted' | 'accepted' | 'failed'> {
    let dispose: 'release' | 'destroy' = kind === 'direct' ? 'destroy' : 'release';
    try {
      if (finished()) return 'aborted';
      const running = await this.mysqlStatementStillRunning(killer, threadId);
      if (finished() || running === false) return 'aborted';
      if (running !== true) { dispose = 'destroy'; return 'failed'; }
      if (finished()) return 'aborted';
      lease.sideEffect = 'kill';
      const receipt = await budgeted(killer.query(`KILL QUERY ${threadId}`), MYSQL_KILL_RECEIPT_BUDGET_MS);
      if (receipt.status !== 'ok') { dispose = 'destroy'; return 'failed'; }
      return 'accepted';
    } finally {
      if (dispose === 'release') this.releaseMysqlSession(killer); else this.destroyMysqlSession(killer);
    }
  }

  private async openDirectMysqlSession(pool: MysqlPool): Promise<MysqlSession | undefined> {
    const src = (pool as { pool?: { config?: { connectionConfig?: Record<string, unknown> } } }).pool?.config?.connectionConfig;
    if (!src || typeof src.user !== 'string' || (typeof src.host !== 'string' && typeof src.socketPath !== 'string')) return undefined;
    let abandon = false;
    const opened = await budgeted(mysql.createConnection({
      host: typeof src.host === 'string' ? src.host : undefined, port: typeof src.port === 'number' ? src.port : undefined,
      user: src.user, password: typeof src.password === 'string' ? src.password : undefined,
      database: typeof src.database === 'string' ? src.database : undefined, socketPath: typeof src.socketPath === 'string' ? src.socketPath : undefined,
      ssl: src.ssl as never, connectTimeout: MYSQL_KILL_ACQUIRE_BUDGET_MS, multipleStatements: false,
    }).then(c => {
      if (abandon) { this.destroyMysqlSession(c as unknown as MysqlSession); return undefined; }
      return c as unknown as MysqlSession;
    }), MYSQL_KILL_ACQUIRE_BUDGET_MS);
    if (opened.status !== 'ok' || !opened.value) { abandon = true; return undefined; }
    return opened.value;
  }

  private async queryMysql(pool: MysqlPool, c: MysqlSession, sql: string, timeoutMs: number, instanceId: number): Promise<[unknown, unknown]> {
    if (timeoutMs <= 0) return c.query(sql);
    const threadId = await this.mysqlThreadId(c);
    const lease: { querySettled: boolean; sideEffect: 'none' | 'kill' | 'destroy'; settlement: MysqlSettlement } = { querySettled: false, sideEffect: 'none', settlement: 'open' };
    const pending: Promise<MysqlQueryOutcome> = c.query(sql).then(
      value => { lease.querySettled = true; lease.settlement = 'succeeded'; return { ok: true as const, value }; },
      (error: unknown) => { lease.querySettled = true; lease.settlement = mysqlDriverFate(error); return { ok: false as const, error }; },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      pending.then(result => ({ kind: 'done' as const, result })),
      new Promise<{ kind: 'timeout' }>(r => { timer = setTimeout(() => r({ kind: 'timeout' }), timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
    if (first.kind === 'done') {
      if (first.result.ok === false) {
        if (lease.settlement === 'interrupted') throw mysqlStatementTimeoutError(true);
        if (lease.settlement === 'statement') throw first.result.error;
        this.quarantineMysql(instanceId, threadId);
        throw mysqlStatementTimeoutError(false);
      }
      return first.result.value;
    }
    const terminal = async (): Promise<MysqlTerminal> => {
      if (!lease.querySettled) await Promise.resolve();
      return lease.settlement === 'open' ? 'pending' : lease.settlement === 'succeeded' ? 'finished' : lease.settlement;
    };
    const outcome = await this.cancelMysqlStatement(pool, c, threadId, lease, terminal);
    if (!lease.querySettled) await Promise.resolve();
    if (lease.settlement === 'succeeded') { const d = await pending; if (d.ok) return d.value; }
    if (lease.settlement === 'statement') { const d = await pending; if (d.ok === false) throw d.error; }
    if ((lease.settlement === 'interrupted' && outcome !== 'unconfirmed') || outcome === 'stopped') throw mysqlStatementTimeoutError(true);
    this.quarantineMysql(instanceId, threadId);
    throw mysqlStatementTimeoutError(false);
  }

  private async acquireOwnedDameng(instanceId: number) {
    let conn = databaseService.getConnection(instanceId);
    if (conn?.dmConnection && this.retiredDamengSessions.has(conn.dmConnection)) {
      conn.connected = false;
      if (!(await databaseService.reconnect(instanceId).catch(() => false))) throw new Error('实例未连接或重连失败');
    }
    if (!(await databaseService.ensureConnectionAlive(instanceId))) throw new Error('实例未连接或重连失败');
    conn = databaseService.getConnection(instanceId);
    if (!conn?.dmConnection || conn.db_type !== 'dameng' || this.retiredDamengSessions.has(conn.dmConnection)) throw new Error('实例未连接或重连失败');
    return conn;
  }

  private async quarantineDamengSession(instanceId: number, dm: DamengSession, context: SqlExecContext | undefined, sql: string, instanceName: string, detail: string) {
    this.retiredDamengSessions.add(dm);
    const cur = databaseService.getConnection(instanceId);
    if (cur?.dmConnection === dm) cur.connected = false;
    try { await dm.close?.(); } catch { /* unusable */ }
    let rebuilt = false;
    try { rebuilt = await databaseService.reconnect(instanceId); } catch { rebuilt = false; }
    await this.logAudit(instanceId, instanceName, 'dameng', sql, 0, 'error', context, { errorMessage: `${detail} reconnect=${rebuilt ? 'ok' : 'failed'}` }).catch(() => undefined);
  }

  async executeSql(instanceId: number, sql: string, context?: SqlExecContext): Promise<SqlExecResult> {
    const startTime = Date.now();
    let approvalAuthorized = false;
    const verifyApproval = async (targetIdentityHash?: string | null): Promise<boolean> => {
      if (approvalAuthorized && targetIdentityHash === undefined) return true;
      const pool = dbConnection.getPool();
      if (!pool || !context?.approvalGrant) return false;
      let resolvedHash = targetIdentityHash, requireTargetBinding = false;
      if (resolvedHash === undefined && typeof (pool as any).query === 'function') {
        requireTargetBinding = true;
        try {
          const [instRows] = await (pool as any).query('SELECT db_type, host, port, username, database_name, lifecycle_state FROM database_instances WHERE id = ?', [instanceId]);
          const inst = Array.isArray(instRows) ? instRows[0] : undefined;
          if (!inst || (inst.lifecycle_state && inst.lifecycle_state !== 'available') || !isSqlWorkbenchWriteEnabled(String(inst.db_type || ''))) return false;
          resolvedHash = hashApprovalTargetIdentity({
            dbType: inst.db_type, host: inst.host, port: inst.port, username: inst.username,
            instanceDefaultDatabase: inst.database_name || null,
            effectiveDatabase: resolveEffectiveTargetDatabase(inst.db_type, inst.database_name, inst.username, context.database),
          });
        } catch { return false; }
      }
      approvalAuthorized = Boolean(await authorizeApprovedSqlExecution(pool as any, context.approvalGrant, { instanceId, sql, targetIdentityHash: resolvedHash, requireTargetBinding }));
      return approvalAuthorized;
    };

    const cls = classifySql(sql, context?.dialectHint ?? 'mysql');
    if (cls.commandType !== 'read') {
      if (cls.reasonCode === 'MULTI_STATEMENT' || ['transaction', 'session', 'procedure'].includes(cls.commandType))
        return { success: false, error: `SQL_STATEMENT_NOT_ALLOWED_${cls.reasonCode === 'UNCLASSIFIED' ? cls.commandType : cls.reasonCode}` };
      if (!(await verifyApproval())) {
        await securityEventService.record({ eventType: 'approval_execution_denied', reasonCode: cls.reasonCode, actorId: context?.approvalGrant?.reviewerId, resourceType: 'database-instance', resourceId: String(instanceId) }).catch(() => undefined);
        return { success: false, error: `SQL_APPROVAL_REQUIRED_${cls.reasonCode}` };
      }
    }
    if (typeof databaseService.withConnection === 'function' && databaseService.isOnDemandMode?.()) {
      const leased = await databaseService.withConnection(instanceId, () => this.executeSqlOnConnection(instanceId, sql, context, startTime, verifyApproval), { destroyOnError: true });
      return leased ?? { success: false, error: '实例未连接或重连失败' };
    }
    return this.executeSqlOnConnection(instanceId, sql, context, startTime, verifyApproval);
  }

  private async executeSqlOnConnection(instanceId: number, sql: string, context: SqlExecContext | undefined, startTime: number, verifyApproval: () => Promise<boolean>): Promise<SqlExecResult> {
    const preview = databaseService.getConnection(instanceId);
    const damengOwned = preview?.db_type === 'dameng' && Boolean(preview.dmConnection);
    if (!damengOwned && !(await databaseService.ensureConnectionAlive(instanceId))) return { success: false, error: '实例未连接或重连失败' };
    let conn = databaseService.getConnection(instanceId);
    if (!conn) return { success: false, error: '实例未连接' };
    if (context?.requiredDbType && conn.db_type !== context.requiredDbType) return { success: false, error: 'SQL_TARGET_DB_TYPE_CHANGED' };

    const recls = classifySql(sql, conn.db_type as 'mysql' | 'postgresql' | 'oracle' | 'dameng');
    if (recls.commandType !== 'read') {
      if (!['write', 'ddl'].includes(recls.commandType))
        return { success: false, error: `SQL_STATEMENT_NOT_ALLOWED_${recls.reasonCode === 'UNCLASSIFIED' ? recls.commandType : recls.reasonCode}` };
      if (!(await verifyApproval())) return { success: false, error: `SQL_APPROVAL_REQUIRED_${recls.reasonCode}` };
    }

    const isMutation = recls.commandType !== 'read', operationId = context?.approvalGrant?.operationId;
    let intentStarted = false, targetAcknowledged = false, oracleReceipt: PgReceipt | undefined;
    const rejectIntent = (error: { message?: string }): SqlExecResult => ({
      success: false, executionState: error.message === 'SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY' ? 'unknown' : 'not_started',
      operationId, retryable: false, error: `SQL_INTENT_REJECTED: ${error.message}; inspect operation before any retry`,
    });
    const beginIntent = async () => {
      await sqlExecutionIntent.begin({
        instanceId, sql, database: context?.database, userId: context?.userId,
        liveTargetDatabase: resolveEffectiveTargetDatabase(conn!.db_type, conn!.config?.database, conn!.config?.user, context?.database),
      }, context!.approvalGrant!);
      intentStarted = true;
    };
    const mysqlPooled = conn.db_type === 'mysql' && Boolean(conn.pool);
    if (isMutation && !damengOwned && !mysqlPooled) {
      try { await beginIntent(); } catch (error: any) { return rejectIntent(error); }
    }
    try {
      let result: { rows?: unknown; fields?: unknown; affectedRows?: unknown };
      const isReadOnly = recls.commandType === 'read';
      const timeoutMs = this.clamp(context?.timeoutMs, DEFAULT_SQL_TIMEOUT_MS, 100, MAX_SQL_TIMEOUT_MS);
      const maxRows = this.clamp(context?.maxRows, MAX_SQL_ROWS, 1, MAX_SQL_ROWS);

      if (conn.db_type === 'mysql' && conn.pool) {
        const pool = conn.pool as unknown as MysqlPool;
        const mysqlResult = await this.serializeForInstance(instanceId, async () => {
          const admission = await this.admitMysqlInstance(instanceId, pool);
          if (admission.admitted === false) throw mysqlInstanceIsolatedError(admission.detail);
          if (isMutation && !intentStarted) { try { await beginIntent(); } catch (error: any) { return { intentRejected: error as { message?: string } }; } }
          const c = await pool.getConnection();
          let txStarted = false, selectedDb: string | undefined, discard = false;
          const discardConn = () => { if (!discard) { discard = true; this.destroyMysqlSession(c); } };
          try {
            if (isReadOnly) {
              await c.query(`SET SESSION max_execution_time = ${timeoutMs}`);
              await c.query(`SET SESSION sql_select_limit = ${maxRows + 1}`);
            }
            if (context?.database) { await c.query('USE `' + context.database.replace(/`/g, '``') + '`'); selectedDb = context.database; }
            if (isReadOnly) { await c.query('START TRANSACTION READ ONLY'); txStarted = true; }
            else {
              const lockSec = mysqlLockWaitSeconds(timeoutMs);
              await c.query(`SET SESSION innodb_lock_wait_timeout = ${lockSec}`);
              await c.query(`SET SESSION lock_wait_timeout = ${lockSec}`);
            }
            const [rows, fields] = await this.queryMysql(pool, c, sql, isReadOnly ? 0 : timeoutMs, instanceId);
            if (txStarted) { await c.query('COMMIT'); txStarted = false; }
            return { rows, fields, affectedRows: rows && typeof rows === 'object' && 'affectedRows' in rows ? rows.affectedRows : undefined };
          } catch (error) {
            if (txStarted) await c.query('ROLLBACK').catch(() => undefined);
            if (!isReadOnly && hasCode(error, 'MYSQL_STATEMENT_TIMEOUT')) {
              discardConn();
              await this.logAudit(instanceId, conn!.name, 'mysql', sql, Date.now() - startTime, 'error', context, { errorMessage: errorText(error) }).catch(() => undefined);
            }
            throw error;
          } finally {
            if (!discard) {
              try {
                if (isReadOnly) { await c.query('SET SESSION max_execution_time = 0'); await c.query('SET SESSION sql_select_limit = DEFAULT'); }
                else { await c.query('SET SESSION innodb_lock_wait_timeout = DEFAULT'); await c.query('SET SESSION lock_wait_timeout = DEFAULT'); }
              } catch { discardConn(); }
            }
            const defDb = conn!.config?.database;
            if (!discard && selectedDb && selectedDb !== defDb) {
              if (!defDb) discardConn();
              else try { await c.query('USE `' + defDb.replace(/`/g, '``') + '`'); } catch { discardConn(); }
            }
            if (!discard) c.release();
          }
        });
        if (mysqlResult && typeof mysqlResult === 'object' && 'intentRejected' in mysqlResult) return rejectIntent(mysqlResult.intentRejected);
        result = mysqlResult;
      } else if (conn.db_type === 'postgresql' && conn.pgClient) {
        if (isReadOnly && postgresTrailingTerminator(sql.trim()).multiple) return { success: false, error: 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT' };
        const pgDb = typeof context?.database === 'string' && context.database.trim() ? context.database.trim() : undefined;
        if (pgDb && conn.config?.database && pgDb !== conn.config.database)
          return { success: false, error: `PostgreSQL 当前连接已固定到数据库 "${conn.config.database}"，不支持直接切换到 "${pgDb}"（请使用对应数据库实例配置）`, executionState: 'not_started' };
        const pgClient = conn.pgClient;
        result = await this.serializeForInstance(instanceId, async () => {
          let began = false, sent = false, commitAttempted = false, commitAck = false, rbAck = false;
          try {
            await pgClient.query(isReadOnly ? 'BEGIN READ ONLY' : 'BEGIN'); began = true;
            await pgClient.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
            sent = true;
            const pgRes = await pgClient.query(isReadOnly ? boundedPostgresReadOnlySql(sql, maxRows + 1) : sql.trim().replace(/;+\s*$/, ''));
            commitAttempted = true; await pgClient.query('COMMIT'); commitAck = true;
            return { rows: pgRes.rows, fields: pgRes.fields, affectedRows: pgRes.rowCount };
          } catch (error) {
            if (began && !commitAck) { try { await pgClient.query('ROLLBACK'); if (!commitAttempted) rbAck = true; } catch { /* stays unknown */ } }
            tagPgReceipt(error, commitAttempted || commitAck ? 'unknown' : rbAck ? (sent ? 'rolled_back' : 'not_executed') : !began ? 'not_executed' : 'unknown');
            throw error;
          }
        });
      } else if (conn.db_type === 'oracle' && conn.oracleConnection) {
        result = await this.serializeForInstance(instanceId, async () => {
          const fromPool = Boolean(conn!.oraclePool);
          const oc = fromPool ? await conn!.oraclePool!.getConnection() : conn!.oracleConnection!;
          const prevTimeout = oc.callTimeout, isDml = recls.commandType === 'write';
          const selSchema = typeof context?.database === 'string' && context.database.trim() ? context.database.trim() : undefined;
          let restoreSchema: string | null = null, roTx = false, sent = false, commitAttempted = false;
          try {
            oc.callTimeout = timeoutMs;
            if (selSchema) {
              if (/[\0\r\n]/.test(selSchema)) throw new Error('Oracle Schema 名称无效');
              const cur = await oc.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL", [], { maxRows: 1, autoCommit: false });
              const r0 = cur?.rows?.[0], val = Array.isArray(r0) ? r0[0] : r0 ? Object.values(r0)[0] : null;
              restoreSchema = typeof val === 'string' && val.trim() ? val.trim() : null;
              if (!restoreSchema || !targetDatabaseMatches('oracle', restoreSchema, selSchema))
                await oc.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteDamengIdent(selSchema)}`, [], { autoCommit: false });
            }
            if (isReadOnly) { await oc.execute('SET TRANSACTION READ ONLY', [], { autoCommit: false }); roTx = true; }
            sent = true;
            const res = await oc.execute(sql, [], { maxRows: isReadOnly ? maxRows + 1 : 0, autoCommit: false });
            if (roTx) { await oc.rollback(); roTx = false; }
            else if (isDml) { commitAttempted = true; await oc.commit(); }
            return mapTabularRows(res);
          } catch (error) {
            if (!sent) oracleReceipt = 'not_executed';
            if (roTx || isDml) {
              try { await oc.rollback(); if (isDml && sent && !commitAttempted) oracleReceipt = 'rolled_back'; } catch { /* unknown */ }
            } else if (!isReadOnly && sent && !commitAttempted && isOracleDeterministicStatementRejection(error)) oracleReceipt = 'not_executed';
            throw error;
          } finally {
            if (restoreSchema && selSchema && !targetDatabaseMatches('oracle', restoreSchema, selSchema))
              await oc.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteDamengIdent(restoreSchema)}`, [], { autoCommit: false }).catch(() => undefined);
            oc.callTimeout = prevTimeout;
            if (fromPool) await oc.close().catch(() => undefined);
          }
        });
      } else if (conn.db_type === 'dameng' && conn.dmConnection) {
        const owned = await this.serializeForInstance(instanceId, async () => {
          const live = await this.acquireOwnedDameng(instanceId); conn = live;
          if (isMutation && !intentStarted) { try { await beginIntent(); } catch (error: any) { return { intentRejected: error as { message?: string } }; } }
          const dm = live.dmConnection as DamengSession, prevTimeout = dm.conn_prop_sessionTimeout;
          dm.conn_prop_sessionTimeout = damengTimeoutSeconds(timeoutMs);
          let roTx = false, restoreSchema: string | null = null, primaryErr: unknown, rbErr: unknown, restoreErr: unknown;
          try {
            if (context?.database) {
              restoreSchema = damengCell(await dm.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL", [], { maxRows: 1, autoCommit: true }));
              await dm.execute(`SET SCHEMA ${quoteDamengIdent(context.database)}`, [], { autoCommit: true });
            }
            if (isReadOnly) { await dm.execute('SET TRANSACTION READ ONLY', [], { autoCommit: false }); roTx = true; }
            const res = await dm.execute(sql, [], { maxRows: isReadOnly ? maxRows + 1 : 0, autoCommit: false });
            if (roTx) { await dm.rollback(); roTx = false; } else if (recls.commandType === 'write') await dm.commit();
            return { statement: mapTabularRows(res) };
          } catch (error) {
            primaryErr = error;
            if (roTx || recls.commandType === 'write') { try { await dm.rollback(); roTx = false; } catch (e) { rbErr = e; } }
            throw error;
          } finally {
            if (restoreSchema && !rbErr) { try { await dm.execute(`SET SCHEMA ${quoteDamengIdent(restoreSchema)}`, [], { autoCommit: true }); } catch (e) { restoreErr = e; } }
            if (rbErr || restoreErr) {
              const parts = ['DAMENG_SESSION_QUARANTINED', ...(rbErr ? [`rollback=${errorText(rbErr)}`] : []), ...(restoreErr ? [`schema=${errorText(restoreErr)}`] : []), ...(primaryErr ? [`cause=${errorText(primaryErr)}`] : [])];
              await this.quarantineDamengSession(instanceId, dm, context, sql, live.name, parts.join(' ')).catch(() => undefined);
            } else dm.conn_prop_sessionTimeout = prevTimeout;
            if (restoreErr && !primaryErr) throw restoreErr;
          }
        });
        if (owned.intentRejected) return rejectIntent(owned.intentRejected);
        if (!owned.statement) throw new Error('实例未连接或重连失败');
        result = owned.statement;
      } else return { success: false, error: `不支持的数据库类型: ${conn.db_type}` };

      targetAcknowledged = true;
      const duration_ms = Date.now() - startTime;
      const allRows = Array.isArray(result.rows) ? result.rows : [];
      const truncated = isReadOnly && allRows.length > maxRows;
      const rows = truncated ? allRows.slice(0, maxRows) : allRows;
      const columns = Array.isArray(result.fields) ? result.fields.map((f: any) => f.name) : Object.keys(rows[0] || {});
      const aff = result.affectedRows;
      const rowCount = recls.commandType === 'write' && typeof aff === 'number' && Number.isSafeInteger(aff) && aff >= 0 ? aff : rows.length;

      let auditStatus: 'recorded' | 'failed' | undefined;
      if (context?.userId || isMutation) {
        try { await this.logAudit(instanceId, conn.name, conn.db_type, sql, duration_ms, 'success', context, { rowCount }); if (isMutation) auditStatus = 'recorded'; }
        catch { if (isMutation) auditStatus = 'failed'; }
      }
      if (isMutation) {
        await sqlExecutionIntent.finish(operationId!, 'succeeded', {
          duration_ms, targetAcknowledged: true, rowCount,
          ...(auditStatus ? { auditStatus, ...(auditStatus === 'failed' ? { auditError: 'AUDIT_LOG_FAILED' } : {}) } : {}),
        });
      }
      return {
        success: true, columns, rows, rowCount, truncated, duration_ms,
        ...(isMutation ? { executionState: 'succeeded' as const, operationId, retryable: false as const, ...(auditStatus === 'failed' ? { auditStatus: 'failed' as const, auditError: 'AUDIT_LOG_FAILED' as const } : {}) } : {}),
      };
    } catch (error: any) {
      if (hasCode(error, 'MYSQL_INSTANCE_ISOLATED'))
        return { success: false, error: error.message, ...(isMutation ? { executionState: 'not_started' as const, operationId, retryable: false as const } : {}) };
      const receipt = oracleReceipt ?? readPgReceipt(error);
      if (isMutation && intentStarted && (receipt === 'rolled_back' || receipt === 'not_executed')) {
        const duration_ms = Date.now() - startTime;
        let recorded = false;
        try { await sqlExecutionIntent.finish(operationId!, receipt, { targetAcknowledged: false, receipt }); recorded = true; } catch { /* unknown */ }
        if (!recorded) {
          await sqlExecutionIntent.finish(operationId!, 'unknown', { targetAcknowledged: false, error: 'SQL_RECEIPT_NOT_RECORDED' }).catch(() => undefined);
          return { success: false, executionState: 'unknown', operationId, retryable: false, error: 'SQL_OUTCOME_REQUIRES_RECONCILIATION: SQL may have committed; do not retry; inspect durable intent and target database' };
        }
        await this.logAudit(instanceId, conn.name, conn.db_type, sql, duration_ms, 'error', context, { errorMessage: typeof error?.message === 'string' ? error.message : receipt }).catch(() => undefined);
        return { success: false, executionState: receipt, operationId, retryable: true, duration_ms, error: typeof error?.message === 'string' && error.message ? error.message : 'SQL_EXECUTION_FAILED' };
      }
      if (isMutation && intentStarted) {
        await sqlExecutionIntent.finish(operationId!, 'unknown', { targetAcknowledged, error: 'SQL_EXECUTION_OR_AUDIT_FAILED' }).catch(() => undefined);
        return {
          success: false, executionState: 'unknown', operationId, retryable: false,
          error: hasCode(error, 'MYSQL_STATEMENT_TIMEOUT')
            ? `${error.message}; inspect durable intent and target database`
            : 'SQL_OUTCOME_REQUIRES_RECONCILIATION: SQL may have committed; do not retry; inspect durable intent and target database',
        };
      }
      if (isMutation) return { success: false, executionState: 'not_started', operationId, retryable: false, error: error.message };
      if (context?.userId) await this.logAudit(instanceId, conn.name, conn.db_type, sql, Date.now() - startTime, 'error', context, { errorMessage: error.message }).catch(() => undefined);
      return { success: false, error: error.message };
    }
  }
}

export const sqlExecutor = new SqlExecutor();
