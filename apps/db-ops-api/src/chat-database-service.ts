import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { PlatformUnavailableError, rethrowAuthorityReadError } from './lifecycle/platform-unavailable.js';
import { ChatAuthorization } from './auth/chat-authorization.js';
import { dbConnection } from './db-connection.js';
import type { ActorContext } from './auth/actor-context.js';
import { recordMessageParts, persistedMessageParts } from './adapter/message-parts.js';
import { investigationAuthorization, type AuthorityExecutor, type InvestigationAuthorization } from './investigations/authorization.js';
import { InvestigationStoreError } from './investigations/store.js';
import { assertSessionRetentionDays } from './session-retention.js';

export type ChatAction = 'read' | 'history' | 'watch' | 'append' | 'patch' | 'delete' | 'cap' | 'share';
export type ChatSharePermission = 'read';
export type ChatInvestigationSource = 'alert' | 'manual';

export class ChatSessionNotFoundError extends Error {
  readonly code = 'CHAT_SESSION_NOT_FOUND';
  constructor() { super('Chat session not found'); this.name = 'ChatSessionNotFoundError'; }
}
export class ChatSessionInvestigationReadonlyError extends Error {
  readonly code = 'CHAT_SESSION_INVESTIGATION_READONLY';
  constructor(readonly investigationId: string) {
    super('Chat session is bound to an investigation and is read-only');
    this.name = 'ChatSessionInvestigationReadonlyError';
  }
}
export class ChatRetentionDeniedError extends Error {
  constructor(readonly code: 'UNSETTLED_INTENT_RETENTION_DENIED' | 'RETENTION_AUDIT_CAPACITY_EXCEEDED' | 'INVESTIGATION_RETENTION_DENIED') {
    super(code); this.name = 'ChatRetentionDeniedError';
  }
}
export class ChatMaintenanceCapDeadlockError extends Error {
  readonly code = 'CHAT_MAINTENANCE_CAP_DEADLOCK';
  constructor(cause: unknown) { super('Session message cap transaction rolled back after a deadlock', { cause }); this.name = 'ChatMaintenanceCapDeadlockError'; }
}

export interface SessionCompactionV1 {
  schemaVersion: 1;
  format: 'markdown';
  summary: string;
  cursorMessageId: string;
  cursorMessageHash: string;
  generation: number;
  kind: 'llm' | 'deterministic-fallback';
  updatedAt: number;
  tokensBefore?: number;
  tokensAfter?: number;
  model?: string;
  /** True when summary was persisted under trusted intranet direct-credential mode. */
  preservedPlaintextCredentials?: boolean;
}

export function validateSessionCompaction(raw: unknown): SessionCompactionV1 | null {
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== 1 || raw.format !== 'markdown') return null;
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) return null;
  if (typeof raw.cursorMessageId !== 'string' || !raw.cursorMessageId.trim()) return null;
  if (typeof raw.cursorMessageHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.cursorMessageHash)) return null;
  if (typeof raw.generation !== 'number' || !Number.isSafeInteger(raw.generation) || raw.generation < 1) return null;
  if (raw.kind !== 'llm' && raw.kind !== 'deterministic-fallback') return null;
  if (typeof raw.updatedAt !== 'number' || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) return null;
  const optNonNeg = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const tokensBefore = optNonNeg(raw.tokensBefore);
  const tokensAfter = optNonNeg(raw.tokensAfter);
  return {
    schemaVersion: 1,
    format: 'markdown',
    summary: raw.summary.trim(),
    cursorMessageId: raw.cursorMessageId.trim(),
    cursorMessageHash: raw.cursorMessageHash,
    generation: raw.generation,
    kind: raw.kind,
    updatedAt: raw.updatedAt,
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim().slice(0, 256) } : {}),
    ...(raw.preservedPlaintextCredentials === true ? { preservedPlaintextCredentials: true } : {}),
  };
}

export interface ChatSessionRecord {
  id: number; session_id: string; user_id: number; title: string; instance_id: number | null;
  message_count: number; last_message_at: Date | null; metadata: string | Record<string, unknown> | null;
  created_at: Date; updated_at: Date;
  linked_investigation_id?: string | null;
  linked_investigation_source?: ChatInvestigationSource | null;
}
export interface ChatMessageRecord {
  messageParts?: import('@slide/agent-core').MessageParts;
  id: number; sequence: number; message_id: string; parent_id: string | null; session_id: string;
  role: 'user' | 'assistant' | 'system'; content: string; related_tool: string | null;
  related_skill: string | null; metadata: string | Record<string, unknown> | null; created_at: Date;
}
export interface NewChatMessage {
  messageId: string; role: ChatMessageRecord['role']; content: string;
  relatedTool?: string | null; relatedSkill?: string | null; metadata?: Record<string, unknown> | null; parentId?: string | null;
}

interface QueryExecutor { query<T = any>(sql: string, values?: unknown[]): Promise<[T, unknown?]>; }
interface TransactionConnection extends QueryExecutor {
  beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void>; release(): void; destroy(): void;
}
interface ChatPool extends QueryExecutor { getConnection?(): Promise<TransactionConnection>; }

export const CHAT_SESSION_METADATA_INVALID_CODE = 'CHAT_SESSION_METADATA_INVALID' as const;
export interface SessionMetadataWarnLogger {
  warn(payload: { code: typeof CHAT_SESSION_METADATA_INVALID_CODE; sessionId: string }, message: string): void;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function parseSessionMetadata(raw: unknown, sessionId: string, logger?: SessionMetadataWarnLogger): Record<string, unknown> | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    try { const parsed: unknown = JSON.parse(raw); return isPlainObject(parsed) ? parsed : null; }
    catch {
      const payload = { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId };
      if (logger) logger.warn(payload, 'Chat session metadata is invalid JSON');
      else console.warn('Chat session metadata is invalid JSON', payload);
      return null;
    }
  }
  return isPlainObject(raw) ? raw : null;
}

const READ_ACTIONS = new Set<ChatAction>(['read', 'history', 'watch']);
const toAuthExec = (ex: QueryExecutor): AuthorityExecutor => ({ execute: (sql, values) => ex.query(sql, values) });
const investigationSourceOf = (loaded: { externalSource?: string | null } | null | undefined): ChatInvestigationSource =>
  loaded?.externalSource ? 'alert' : 'manual';

export class ChatDatabaseService {
  private pool: ChatPool | null = null;
  constructor(
    private readonly poolProvider: () => ChatPool | null = () => dbConnection.getPool() as ChatPool | null,
    private readonly investigations: InvestigationAuthorization = investigationAuthorization,
    private readonly chatAccess = new ChatAuthorization(),
  ) {}

  private getPool(): ChatPool {
    if (!this.pool) this.pool = this.poolProvider();
    if (!this.pool) throw new PlatformUnavailableError();
    return this.pool;
  }

  private async authorityRead<T>(executor: QueryExecutor, sql: string, values?: unknown[]): Promise<[T, unknown?]> {
    try { return await executor.query<T>(sql, values); } catch (error) { rethrowAuthorityReadError(error); }
  }

  private accessPredicate(action: ChatAction, alias = 'cs'): string {
    if (!READ_ACTIONS.has(action)) return `${alias}.user_id = ? AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.session_id = ${alias}.session_id)`;
    return `(${alias}.user_id = ? OR EXISTS (SELECT 1 FROM chat_session_shares chat_share WHERE chat_share.session_id = ${alias}.session_id AND chat_share.recipient_user_id = ? AND chat_share.permission = 'read'))`;
  }

  private accessValues(actor: ActorContext, action: ChatAction): number[] {
    return READ_ACTIONS.has(action) ? [actor.userId, actor.userId] : [actor.userId];
  }

  private async requireChatAccess(actor: ActorContext, executor: AuthorityExecutor): Promise<void> {
    try { await this.chatAccess.require(actor, executor); } catch (error) { rethrowAuthorityReadError(error); }
  }

  async authorizeSession(actor: ActorContext, sessionId: string, action: ChatAction, executor: QueryExecutor = this.getPool(), lock = false): Promise<ChatSessionRecord> {
    try {
      const authExec = toAuthExec(executor);
      await this.chatAccess.require(actor, authExec);
      const [rows] = await executor.query<RowDataPacket[]>(
        `SELECT cs.* FROM chat_sessions cs WHERE cs.session_id = ? AND ${this.accessPredicate(action)} ${lock ? 'FOR UPDATE' : ''}`,
        [sessionId, ...this.accessValues(actor, action)],
      );
      if (!rows[0]) {
        if (!READ_ACTIONS.has(action)) await this.throwReadonlyIfReadableInvestigation(actor, sessionId, executor);
        throw new ChatSessionNotFoundError();
      }
      if (Number(rows[0].user_id) !== actor.userId && !(await this.chatAccess.ownerReadable(Number(rows[0].user_id), authExec))) throw new ChatSessionNotFoundError();
      const linked = await this.authorizeLinkedInvestigation(actor, sessionId, action, executor);
      return this.mapSessionRow(rows[0], linked);
    } catch (error) { rethrowAuthorityReadError(error); }
  }

  private async throwReadonlyIfReadableInvestigation(actor: ActorContext, sessionId: string, executor: QueryExecutor): Promise<void> {
    const authExec = toAuthExec(executor);
    await this.chatAccess.require(actor, authExec);
    const [rows] = await executor.query<RowDataPacket[]>(
      `SELECT cs.* FROM chat_sessions cs WHERE cs.session_id = ? AND ${this.accessPredicate('read')}`,
      [sessionId, ...this.accessValues(actor, 'read')],
    );
    if (!rows[0]) return;
    if (Number(rows[0].user_id) !== actor.userId && !(await this.chatAccess.ownerReadable(Number(rows[0].user_id), authExec))) return;
    await this.authorizeLinkedInvestigation(actor, sessionId, 'append', executor);
  }

  private async authorizeLinkedInvestigation(
    actor: ActorContext,
    sessionId: string,
    action: ChatAction,
    executor: QueryExecutor,
  ): Promise<{ id: string; source: ChatInvestigationSource } | null> {
    const [bindings] = await executor.query<RowDataPacket[]>('SELECT id FROM investigations WHERE session_id = ?', [sessionId]);
    if (!bindings.length) return null;
    const conn = toAuthExec(executor);
    let loaded: Awaited<ReturnType<InvestigationAuthorization['load']>>;
    try {
      loaded = await this.investigations.load(conn, bindings[0].id);
      await this.investigations.authorize(conn, actor, loaded, 'read');
    } catch (error) {
      if (error instanceof InvestigationStoreError && error.code === 'INVESTIGATION_NOT_FOUND') throw new ChatSessionNotFoundError();
      throw error;
    }
    if (!READ_ACTIONS.has(action)) throw new ChatSessionInvestigationReadonlyError(String(bindings[0].id));
    return { id: String(bindings[0].id), source: investigationSourceOf(loaded) };
  }

  async authorizeCancellation(actor: ActorContext, sessionId: string): Promise<void> {
    try {
      const pool = this.getPool();
      await this.chatAccess.actors.revalidateActorOn(toAuthExec(pool), actor);
      const [rows] = await pool.query<any[]>(
        `SELECT session_id FROM chat_sessions WHERE session_id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.session_id = chat_sessions.session_id)`,
        [sessionId, actor.userId],
      );
      if (!rows.length) throw new ChatSessionNotFoundError();
    } catch (error) { rethrowAuthorityReadError(error); }
  }

  async createSession(
    actor: ActorContext,
    input: { title?: string; instanceId?: number | null; metadata?: Record<string, unknown> | null } = {},
  ): Promise<ChatSessionRecord> {
    const pool = this.getPool();
    await this.chatAccess.require(actor, toAuthExec(pool));
    const sessionId = randomUUID(), title = input.title?.trim() || '新会话', instanceId = input.instanceId ?? null;
    const hasMeta = Boolean(input.metadata && Object.keys(input.metadata).length > 0);
    const metaJson = hasMeta ? JSON.stringify(input.metadata) : null;
    const [result] = hasMeta
      ? await pool.query<ResultSetHeader>(
        `INSERT INTO chat_sessions (session_id, user_id, title, instance_id, message_count, last_message_at, metadata) VALUES (?, ?, ?, ?, 0, NOW(), ?)`,
        [sessionId, actor.userId, title, instanceId, metaJson],
      )
      : await pool.query<ResultSetHeader>(
        `INSERT INTO chat_sessions (session_id, user_id, title, instance_id, message_count, last_message_at) VALUES (?, ?, ?, ?, 0, NOW())`,
        [sessionId, actor.userId, title, instanceId],
      );
    const now = new Date();
    return { id: result.insertId, session_id: sessionId, user_id: actor.userId, title, instance_id: instanceId, message_count: 0, last_message_at: now, metadata: metaJson, created_at: now, updated_at: now };
  }

  async getSessions(actor: ActorContext, limit = 50, opts?: { includeInvestigations?: boolean }): Promise<ChatSessionRecord[]> {
    const normalizedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 200) : 50;
    const includeInvestigations = opts?.includeInvestigations !== false;
    const pool = this.getPool(), executor = toAuthExec(pool);
    await this.requireChatAccess(actor, executor);

    const batchSize = Math.min(Math.max(normalizedLimit * 2, 40), 200);
    const visible: ChatSessionRecord[] = [], seen = new Set<string>();
    let offset = 0, fetchedBatches = 0;

    while (visible.length < normalizedLimit) {
      const ownerReadableCache = new Map<number, boolean>();
      const [idRows] = await this.authorityRead<RowDataPacket[]>(
        pool,
        `SELECT cs.session_id FROM chat_sessions cs WHERE ${this.accessPredicate('read')}${includeInvestigations ? '' : ' AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.session_id = cs.session_id)'} ORDER BY cs.last_message_at DESC, cs.created_at DESC, cs.id DESC LIMIT ? OFFSET ?`,
        [...this.accessValues(actor, 'read'), batchSize, offset],
      );
      fetchedBatches += 1;
      if (!idRows.length) break;

      const batchIds: string[] = [];
      for (const row of idRows) { const sid = String(row.session_id); if (!seen.has(sid)) { seen.add(sid); batchIds.push(sid); } }

      if (batchIds.length > 0) {
        const [detailRows] = await this.authorityRead<RowDataPacket[]>(
          pool,
          `SELECT cs.*, i.id AS linked_investigation_id FROM chat_sessions cs LEFT JOIN investigations i ON i.session_id = cs.session_id
           WHERE cs.session_id IN (${batchIds.map(() => '?').join(', ')}) AND ${this.accessPredicate('read')}`,
          [...batchIds, ...this.accessValues(actor, 'read')],
        );
        const byId = new Map<string, RowDataPacket>(detailRows.map(d => [String(d.session_id), d]));

        for (const sessionId of batchIds) {
          const detail = byId.get(sessionId);
          if (!detail) continue;
          const ownerId = Number(detail.user_id);
          if (ownerId !== actor.userId) {
            let readable = ownerReadableCache.get(ownerId);
            if (readable === undefined) {
              try { readable = await this.chatAccess.ownerReadable(ownerId, executor); } catch (error) { rethrowAuthorityReadError(error); }
              ownerReadableCache.set(ownerId, readable);
            }
            if (!readable) continue;
          }
          let linked: { id: string; source: ChatInvestigationSource } | null = null;
          if (detail.linked_investigation_id != null) {
            if (!includeInvestigations) continue;
            try {
              const loaded = await this.investigations.load(executor, String(detail.linked_investigation_id));
              await this.investigations.authorize(executor, actor, loaded, 'read');
              linked = { id: String(detail.linked_investigation_id), source: investigationSourceOf(loaded) };
            } catch (error) {
              if ((error instanceof InvestigationStoreError && error.code === 'INVESTIGATION_NOT_FOUND') || error instanceof ChatSessionNotFoundError) continue;
              rethrowAuthorityReadError(error);
            }
          }
          visible.push(this.mapSessionRow(detail, linked));
          if (visible.length >= normalizedLimit) break;
        }
      }
      if (idRows.length < batchSize) break;
      offset += idRows.length;
    }

    if (fetchedBatches > 0) await this.requireChatAccess(actor, executor);
    return visible;
  }

  async getSessionsForMaintenance(limit: number, beforeId?: number): Promise<ChatSessionRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Maintenance batch size must be a positive integer');
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT cs.* FROM chat_sessions cs ${beforeId === undefined ? '' : 'WHERE cs.id < ?'} ORDER BY cs.id DESC LIMIT ?`,
      [...(beforeId === undefined ? [] : [beforeId]), limit],
    );
    return rows.map(row => this.mapSessionRow(row));
  }

  async getSession(actor: ActorContext, sessionId: string): Promise<ChatSessionRecord> {
    return this.authorizeSession(actor, sessionId, 'read');
  }

  async getSessionMetadata(actor: ActorContext, sessionId: string, action: 'read' | 'append' = 'read', logger?: SessionMetadataWarnLogger): Promise<Record<string, unknown> | null> {
    const session = await this.authorizeSession(actor, sessionId, action);
    return parseSessionMetadata(session.metadata, session.session_id, logger);
  }

  async getMessages(actor: ActorContext, sessionId: string, limit = 200): Promise<ChatMessageRecord[]> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(
      this.getPool(),
      `SELECT cm.*, cs.id AS authorized_session_id FROM chat_sessions cs LEFT JOIN chat_messages cm ON cm.session_id = cs.session_id
       WHERE cs.session_id = ? AND ${this.accessPredicate('history')} ORDER BY cm.created_at DESC, cm.id DESC LIMIT ?`,
      [sessionId, ...this.accessValues(actor, 'history'), limit],
    );
    if (!rows[0]) throw new ChatSessionNotFoundError();
    return rows.filter(r => r.id !== null && r.message_id !== null).reverse().map(r => this.mapMessageRow(r));
  }

  async getMessagePage(actor: ActorContext, sessionId: string, limit: number, before?: number): Promise<{ messages: ChatMessageRecord[]; nextBefore: number | null }> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(
      this.getPool(),
      `SELECT cm.* FROM chat_messages cm JOIN chat_sessions cs ON cs.session_id = cm.session_id
       WHERE cm.session_id = ? AND ${this.accessPredicate('history')} ${before === undefined ? '' : 'AND cm.id < ?'}
       ORDER BY cm.id DESC LIMIT ?`,
      [sessionId, ...this.accessValues(actor, 'history'), ...(before === undefined ? [] : [before]), limit + 1],
    );
    const page = rows.slice(0, limit);
    return { nextBefore: rows.length > limit ? Number(page[page.length - 1].id) : null, messages: page.reverse().map(r => this.mapMessageRow(r)) };
  }

  async addMessage(actor: ActorContext, sessionId: string, message: NewChatMessage): Promise<number | undefined> {
    await this.authorizeSession(actor, sessionId, 'append');
    const metaJson = JSON.stringify({
      ...message.metadata,
      messageParts: persistedMessageParts({
        id: message.messageId, role: message.role, content: message.content,
        runId: message.metadata?.canonicalRunId as string | undefined,
        turnId: message.metadata?.canonicalTurnId as string | undefined,
        metadata: message.metadata,
        messageParts: message.metadata?.messageParts as import('@slide/agent-core').MessageParts | undefined,
      }).messageParts,
    });
    const [result] = await this.getPool().query<ResultSetHeader>(
      `INSERT INTO chat_messages (session_id, message_id, parent_id, role, content, related_tool, related_skill, metadata)
       SELECT cs.session_id, ?, ?, ?, ?, ?, ?, ? FROM chat_sessions cs
       WHERE cs.session_id = ? AND ${this.accessPredicate('append')}
         AND (SELECT COUNT(*) FROM chat_messages bounded WHERE bounded.session_id = cs.session_id) < 99999`,
      [message.messageId, message.parentId ?? null, message.role, message.content, message.relatedTool ?? null, message.relatedSkill ?? null, metaJson, sessionId, ...this.accessValues(actor, 'append')],
    );
    if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
    await this.updateSessionStats(this.getPool(), sessionId, actor.userId);
    return Number.isFinite(Number(result.insertId)) && Number(result.insertId) > 0 ? Number(result.insertId) : undefined;
  }

  async appendInvestigationMessage(actor: ActorContext, investigationId: string, expectedVersion: number, requestId: string, message: NewChatMessage, connection: AuthorityExecutor): Promise<number> {
    const investigation = await this.investigations.load(connection, investigationId);
    await this.investigations.authorize(connection, actor, investigation, 'continue');
    if (investigation.version !== expectedVersion) throw new InvestigationStoreError('VERSION_CONFLICT');
    const [requestRows] = await connection.execute(
      `SELECT r.*, i.active_request_id FROM investigation_requests r JOIN investigations i ON i.id = r.investigation_id WHERE r.id = ? AND i.id = ? FOR UPDATE`,
      [requestId, investigationId],
    ) as [RowDataPacket[], unknown];
    const req = requestRows[0];
    const snapshot = req && (typeof req.request_snapshot === 'string' ? JSON.parse(req.request_snapshot) : req.request_snapshot);
    if (!req || req.active_request_id !== requestId || Number(req.accepted_version) !== expectedVersion
      || Number(req.actor_id) !== actor.userId || req.actor_kind !== (actor.principalKind ?? 'user')
      || req.message_id !== null || message.role !== 'user' || snapshot.message !== message.content
      || message.parentId || message.relatedTool || message.relatedSkill || !snapshot.authority
      || !/^[a-f0-9-]{36}$/.test(message.messageId)) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    await this.investigations.authorize(connection, actor, investigation, 'continue', [], snapshot.authority);
    const [result] = await connection.execute(
      `INSERT INTO chat_messages (session_id, message_id, role, content, metadata)
       SELECT cs.session_id, ?, 'user', ?, ? FROM chat_sessions cs
       WHERE cs.session_id = ? AND cs.user_id = ? AND (SELECT COUNT(*) FROM chat_messages bounded WHERE bounded.session_id = cs.session_id) < 99999`,
      [message.messageId, message.content, JSON.stringify({ investigationId, requestId, messageParts: persistedMessageParts({ id: message.messageId, role: 'user', content: message.content }).messageParts }), investigation.sessionId, investigation.owner.id],
    ) as [ResultSetHeader, unknown];
    if (result.affectedRows !== 1) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    const [binding] = await connection.execute('UPDATE investigation_requests SET message_id = ? WHERE id = ? AND message_id IS NULL', [message.messageId, requestId]) as [ResultSetHeader, unknown];
    if (binding.affectedRows !== 1) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const [stats] = await connection.execute(
      `UPDATE chat_sessions SET message_count = (SELECT COUNT(*) FROM chat_messages WHERE session_id = ?), last_message_at = (SELECT MAX(created_at) FROM chat_messages WHERE session_id = ?) WHERE session_id = ?`,
      [investigation.sessionId, investigation.sessionId, investigation.sessionId],
    ) as [ResultSetHeader, unknown];
    if (stats.affectedRows !== 1) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    return Number(result.insertId);
  }

  private async updateSessionStats(executor: QueryExecutor, sessionId: string, ownerId?: number): Promise<void> {
    await executor.query(
      `UPDATE chat_sessions SET message_count = (SELECT COUNT(*) FROM chat_messages WHERE session_id = ?),
       last_message_at = (SELECT MAX(created_at) FROM chat_messages WHERE session_id = ?) WHERE session_id = ?${ownerId === undefined ? '' : ' AND user_id = ?'}`,
      ownerId === undefined ? [sessionId, sessionId, sessionId] : [sessionId, sessionId, sessionId, ownerId],
    );
  }

  async updateSessionSettings(actor: ActorContext, sessionId: string, settings: { model?: string | null; thinkingLevel?: string | null; title?: string | null }): Promise<boolean> {
    const assignments: string[] = [], values: unknown[] = [];
    if (settings.model !== undefined) { assignments.push("'$.model', ?"); values.push(settings.model || null); }
    if (settings.thinkingLevel !== undefined) { assignments.push("'$.thinkingLevel', ?"); values.push(settings.thinkingLevel || null); }
    const nextTitle = typeof settings.title === 'string' && settings.title.trim() ? settings.title.trim().slice(0, 120) : undefined;
    if (!assignments.length && !nextTitle) return true;
    const setClauses: string[] = [];
    const params: unknown[] = [];
    if (assignments.length) {
      setClauses.push(`cs.metadata = JSON_SET(COALESCE(cs.metadata, JSON_OBJECT()), ${assignments.join(', ')})`);
      params.push(...values);
    }
    if (nextTitle) {
      setClauses.push('cs.title = ?');
      params.push(nextTitle);
    }
    const [result] = await this.getPool().query<ResultSetHeader>(
      `UPDATE chat_sessions cs SET ${setClauses.join(', ')}
       WHERE cs.session_id = ? AND ${this.accessPredicate('patch')}`,
      [...params, sessionId, ...this.accessValues(actor, 'patch')],
    );
    if (result.affectedRows !== 1) {
      await this.throwReadonlyIfReadableInvestigation(actor, sessionId, this.getPool());
      throw new ChatSessionNotFoundError();
    }
    return true;
  }

  async recordSessionUsage(
    actor: ActorContext,
    sessionId: string,
    delta: { inputTokens?: number; outputTokens?: number; cachedTokens?: number; contextTokens?: number; lastPromptTokens?: number },
  ): Promise<void> {
    const inTok = Number.isSafeInteger(delta.inputTokens) && (delta.inputTokens ?? 0) > 0 ? delta.inputTokens! : 0;
    const outTok = Number.isSafeInteger(delta.outputTokens) && (delta.outputTokens ?? 0) > 0 ? delta.outputTokens! : 0;
    const cacheTok = Number.isSafeInteger(delta.cachedTokens) && (delta.cachedTokens ?? 0) > 0 ? delta.cachedTokens! : 0;
    const ctxTok = Number.isSafeInteger(delta.contextTokens) && (delta.contextTokens ?? 0) > 0 ? delta.contextTokens! : undefined;
    const lastPromptTok = Number.isSafeInteger(delta.lastPromptTokens) && (delta.lastPromptTokens ?? 0) > 0 ? delta.lastPromptTokens! : undefined;
    if (!inTok && !outTok && !cacheTok && ctxTok === undefined && lastPromptTok === undefined) return;
    await this.getPool().query<ResultSetHeader>(
      `UPDATE chat_sessions cs SET cs.metadata = JSON_SET(
        COALESCE(cs.metadata, JSON_OBJECT()),
        '$.inputTokens', COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(cs.metadata, '$.inputTokens')) AS UNSIGNED), 0) + ?,
        '$.outputTokens', COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(cs.metadata, '$.outputTokens')) AS UNSIGNED), 0) + ?,
        '$.cachedTokens', COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(cs.metadata, '$.cachedTokens')) AS UNSIGNED), 0) + ?,
        '$.totalTokens', COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(cs.metadata, '$.totalTokens')) AS UNSIGNED), 0) + ?
        ${ctxTok !== undefined ? ", '$.contextTokens', ?" : ''}
        ${lastPromptTok !== undefined ? ", '$.lastPromptTokens', ?" : ''}
      ) WHERE cs.session_id = ? AND ${this.accessPredicate('append')}`,
      [
        inTok, outTok, cacheTok, inTok + outTok,
        ...(ctxTok !== undefined ? [ctxTok] : []),
        ...(lastPromptTok !== undefined ? [lastPromptTok] : []),
        sessionId, ...this.accessValues(actor, 'append'),
      ],
    );
  }

  async saveSessionCompaction(actor: ActorContext, sessionId: string, compaction: SessionCompactionV1): Promise<void> {
    const validated = validateSessionCompaction(compaction);
    if (!validated) throw new Error('INVALID_SESSION_COMPACTION');
    const [result] = await this.getPool().query<ResultSetHeader>(
      `UPDATE chat_sessions cs SET cs.metadata = JSON_SET(
        COALESCE(cs.metadata, JSON_OBJECT()),
        '$.session_compaction_v1', CAST(? AS JSON)
      ) WHERE cs.session_id = ? AND ${this.accessPredicate('append')}`,
      [JSON.stringify(validated), sessionId, ...this.accessValues(actor, 'append')],
    );
    if (result.affectedRows !== 1) {
      await this.throwReadonlyIfReadableInvestigation(actor, sessionId, this.getPool());
      throw new ChatSessionNotFoundError();
    }
  }

  async grantSessionShare(actor: ActorContext, sessionId: string, recipientUserId: number, permission: ChatSharePermission): Promise<void> {
    const [result] = await this.getPool().query<ResultSetHeader>(
      `INSERT INTO chat_session_shares (session_id, granted_by, recipient_user_id, permission, created_at)
       SELECT ?, ?, ?, ?, NOW() FROM chat_sessions cs WHERE cs.session_id = ? AND ${this.accessPredicate('share')}
       ON DUPLICATE KEY UPDATE granted_by = VALUES(granted_by), permission = VALUES(permission)`,
      [sessionId, actor.userId, recipientUserId, permission, sessionId, ...this.accessValues(actor, 'share')],
    );
    if (result.affectedRows < 1) {
      await this.throwReadonlyIfReadableInvestigation(actor, sessionId, this.getPool());
      throw new ChatSessionNotFoundError();
    }
  }

  async deleteSession(actor: ActorContext, sessionId: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool.getConnection) throw new Error('Chat transaction support is unavailable');
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await this.authorizeSession(actor, sessionId, 'delete', conn, true);
      await conn.query(`DELETE cm FROM chat_messages cm JOIN chat_sessions cs ON cs.session_id = cm.session_id WHERE cs.session_id = ? AND ${this.accessPredicate('delete')}`, [sessionId, ...this.accessValues(actor, 'delete')]);
      const [result] = await conn.query<ResultSetHeader>(`DELETE cs FROM chat_sessions cs WHERE cs.session_id = ? AND ${this.accessPredicate('delete')}`, [sessionId, ...this.accessValues(actor, 'delete')]);
      if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
      await conn.commit();
      return true;
    } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
  }

  async getSessionCount(actor: ActorContext, sessionId: string): Promise<number> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(
      this.getPool(),
      `SELECT COUNT(cm.id) AS cnt FROM chat_sessions cs LEFT JOIN chat_messages cm ON cm.session_id = cs.session_id
       WHERE cs.session_id = ? AND ${this.accessPredicate('read')} GROUP BY cs.id`,
      [sessionId, ...this.accessValues(actor, 'read')],
    );
    if (!rows[0]) throw new ChatSessionNotFoundError();
    return Number(rows[0].cnt || 0);
  }

  async enforceMessageCap(actor: ActorContext, sessionId: string, maxMessages: number): Promise<number> {
    return this.capMessagesInTransaction(actor, sessionId, maxMessages);
  }
  async enforceMessageCapForMaintenance(sessionId: string, maxMessages: number): Promise<number> {
    return this.capMessagesInTransaction(null, sessionId, maxMessages);
  }

  private async capMessagesInTransaction(actor: ActorContext | null, sessionId: string, maxMessages: number): Promise<number> {
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 10_000) throw new TypeError('maxMessages must be a positive integer up to 10000');
    const pool = this.getPool();
    if (!pool.getConnection) throw new Error('Chat transaction support is unavailable');
    const conn = await pool.getConnection();
    let reusable = false;
    try {
      await conn.beginTransaction();
      let deleted: number;
      try { deleted = await this.capSessionMessages(conn, actor, sessionId, maxMessages); }
      catch (error) {
        try { await conn.rollback(); reusable = true; }
        catch (rbErr) { throw new AggregateError([error, rbErr], 'Session message cap rollback failed', { cause: error }); }
        if (!actor && error instanceof Error && 'code' in error && error.code === 'ER_LOCK_DEADLOCK') throw new ChatMaintenanceCapDeadlockError(error);
        throw error;
      }
      await conn.commit();
      reusable = true;
      return deleted;
    } finally { if (reusable) conn.release(); else conn.destroy(); }
  }

  private async capSessionMessages(conn: TransactionConnection, actor: ActorContext | null, sessionId: string, maxMessages: number): Promise<number> {
    if (actor) await this.authorizeSession(actor, sessionId, 'cap', conn, true);
    else {
      const [rows] = await conn.query<RowDataPacket[]>('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', [sessionId]);
      if (!rows[0]) throw new ChatSessionNotFoundError();
      const [bindings] = await conn.query<RowDataPacket[]>('SELECT id FROM investigations WHERE session_id = ?', [sessionId]);
      if (bindings.length) throw new ChatRetentionDeniedError('INVESTIGATION_RETENTION_DENIED');
    }

    const [countRows] = await conn.query<RowDataPacket[]>('SELECT COUNT(*) AS cnt FROM chat_messages WHERE session_id = ?', [sessionId]);
    if (Number(countRows[0]?.cnt || 0) <= maxMessages) return 0;
    const [active] = await conn.query<RowDataPacket[]>("SELECT id FROM agent_runs WHERE session_id = ? AND state = 'running' LIMIT 1", [sessionId]);
    if (active.length) throw new ChatRetentionDeniedError('UNSETTLED_INTENT_RETENTION_DENIED');

    const [boundaries] = await conn.query<RowDataPacket[]>(
      `SELECT MAX(id) AS boundary FROM chat_messages WHERE session_id = ? AND role = 'user' AND id <= (
        SELECT MIN(id) FROM (SELECT id FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?) retained)`,
      [sessionId, sessionId, maxMessages],
    );
    const boundary = Number(boundaries[0]?.boundary ?? 0);
    if (!boundary) return 0;
    const [cpRows] = await conn.query<RowDataPacket[]>('SELECT metadata FROM chat_sessions WHERE session_id = ?', [sessionId]);
    const meta = parseSessionMetadata(cpRows[0]?.metadata, sessionId);
    const cp = isPlainObject(meta?.canonicalRuntimeCheckpoint) ? meta.canonicalRuntimeCheckpoint : null;
    const pendingToolCalls = cp?.pendingToolCalls ?? cp?.pending_tool_calls;
    if (Array.isArray(pendingToolCalls) && pendingToolCalls.length) throw new ChatRetentionDeniedError('UNSETTLED_INTENT_RETENTION_DENIED');
    const prior = Array.isArray(meta?.canonicalRetentionBoundaries) ? meta.canonicalRetentionBoundaries : [];
    if (prior.length >= 1000) throw new ChatRetentionDeniedError('RETENTION_AUDIT_CAPACITY_EXCEEDED');

    await conn.query(
      "UPDATE chat_sessions SET metadata = JSON_SET(COALESCE(metadata, JSON_OBJECT()), '$.canonicalRetentionBoundaries', CAST(? AS JSON)) WHERE session_id = ?",
      [JSON.stringify([...prior, { beforeSequence: boundary, at: new Date().toISOString(), requestedMaxMessages: maxMessages, reason: 'explicit_message_cap' }]), sessionId],
    );
    await conn.query('DELETE FROM agent_canonical_facts WHERE session_id = ? AND turn_sequence < ?', [sessionId, boundary]);
    const [result] = await conn.query<ResultSetHeader>(
      `DELETE cm FROM chat_messages cm LEFT JOIN chat_messages parent_turn ON parent_turn.session_id = cm.session_id AND parent_turn.message_id = cm.parent_id AND parent_turn.role = 'user'
       WHERE cm.session_id = ? AND (cm.id < ? OR parent_turn.id < ?)`,
      [sessionId, boundary, boundary],
    );
    await this.updateSessionStats(conn, sessionId, actor?.userId);
    return result.affectedRows || 0;
  }

  async deleteOldSessionsForMaintenance(retentionDays: number): Promise<number> {
    assertSessionRetentionDays(retentionDays);
    const pool = this.getPool();
    const [result] = await pool.query<ResultSetHeader>(
      `DELETE FROM chat_sessions WHERE last_message_at < DATE_SUB(NOW(), INTERVAL ? DAY) AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.session_id = chat_sessions.session_id)`,
      [retentionDays],
    );
    await pool.query('DELETE FROM chat_messages WHERE session_id NOT IN (SELECT session_id FROM chat_sessions)');
    return result.affectedRows || 0;
  }

  private mapSessionRow(r: RowDataPacket, linked?: { id: string; source: ChatInvestigationSource } | null): ChatSessionRecord {
    return {
      id: r.id, session_id: r.session_id, user_id: r.user_id, title: r.title, instance_id: r.instance_id,
      message_count: r.message_count, last_message_at: r.last_message_at, metadata: r.metadata, created_at: r.created_at, updated_at: r.updated_at,
      ...(linked ? { linked_investigation_id: linked.id, linked_investigation_source: linked.source } : {}),
    };
  }

  private mapMessageRow(r: RowDataPacket): ChatMessageRecord {
    return {
      messageParts: recordMessageParts(r as any).messageParts, id: r.id, sequence: Number(r.id),
      message_id: r.message_id, parent_id: r.parent_id || null, session_id: r.session_id, role: r.role,
      content: r.content, related_tool: r.related_tool, related_skill: r.related_skill, metadata: r.metadata, created_at: r.created_at,
    };
  }
}

export const chatDatabaseService = new ChatDatabaseService();
