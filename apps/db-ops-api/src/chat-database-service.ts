import { PlatformUnavailableError, rethrowAuthorityReadError } from './lifecycle/platform-unavailable.js';
import { ChatAuthorization } from './auth/chat-authorization.js';
/**
 * Actor-scoped chat persistence and sharing boundary.
 */

import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { dbConnection } from './db-connection.js';
import type { ActorContext } from './auth/actor-context.js';
import { recordMessageParts, persistedMessageParts } from './adapter/message-parts.js';
import { investigationAuthorization, type AuthorityExecutor, type InvestigationAuthorization } from './investigations/authorization.js';
import { InvestigationStoreError } from './investigations/store.js';
import { assertSessionRetentionDays } from './session-retention.js';

export type ChatAction =
  | 'read'
  | 'history'
  | 'watch'
  | 'append'
  | 'patch'
  | 'delete'
  | 'cap'
  | 'share';

export type ChatSharePermission = 'read';

export class ChatSessionNotFoundError extends Error {
  readonly code = 'CHAT_SESSION_NOT_FOUND';
  constructor() {
    super('Chat session not found');
    this.name = 'ChatSessionNotFoundError';
  }
}

export class ChatRetentionDeniedError extends Error {
  constructor(readonly code: 'UNSETTLED_INTENT_RETENTION_DENIED' | 'RETENTION_AUDIT_CAPACITY_EXCEEDED' | 'INVESTIGATION_RETENTION_DENIED') {
    super(code);
    this.name = 'ChatRetentionDeniedError';
  }
}

export class ChatMaintenanceCapDeadlockError extends Error {
  readonly code = 'CHAT_MAINTENANCE_CAP_DEADLOCK';
  constructor(cause: unknown) {
    super('Session message cap transaction rolled back after a deadlock', { cause });
    this.name = 'ChatMaintenanceCapDeadlockError';
  }
}

export interface ChatSessionRecord {
  id: number;
  session_id: string;
  user_id: number;
  title: string;
  instance_id: number | null;
  message_count: number;
  last_message_at: Date | null;
  metadata: string | Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

export interface ChatMessageRecord {
  messageParts?: import('@slide/agent-core').MessageParts;
  id: number;
  /** Global database sequence; monotonic across processes and sessions. */
  sequence: number;
  message_id: string;
  parent_id: string | null;
  session_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  related_tool: string | null;
  related_skill: string | null;
  metadata: string | Record<string, unknown> | null;
  created_at: Date;
}

export interface NewChatMessage {
  messageId: string;
  role: ChatMessageRecord['role'];
  content: string;
  relatedTool?: string | null;
  relatedSkill?: string | null;
  metadata?: Record<string, unknown> | null;
  parentId?: string | null;
}

interface QueryExecutor {
  query<T = any>(sql: string, values?: unknown[]): Promise<[T, unknown?]>;
}

interface TransactionConnection extends QueryExecutor {
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
  destroy(): void;
}

interface ChatPool extends QueryExecutor {
  getConnection?(): Promise<TransactionConnection>;
}

export const CHAT_SESSION_METADATA_INVALID_CODE = 'CHAT_SESSION_METADATA_INVALID' as const;

export interface SessionMetadataWarnLogger {
  warn(payload: { code: typeof CHAT_SESSION_METADATA_INVALID_CODE; sessionId: string }, message: string): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseSessionMetadata(
  raw: unknown,
  sessionId: string,
  logger?: SessionMetadataWarnLogger,
): Record<string, unknown> | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      const payload = { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId };
      if (logger) {
        logger.warn(payload, 'Chat session metadata is invalid JSON');
      } else {
        console.warn('Chat session metadata is invalid JSON', payload);
      }
      return null;
    }
  }
  return isPlainObject(raw) ? raw : null;
}

const READ_ACTIONS = new Set<ChatAction>(['read', 'history', 'watch']);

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
    try { return await executor.query<T>(sql, values); }
    catch (error) { rethrowAuthorityReadError(error); }
  }

  private accessPredicate(action: ChatAction, sessionAlias = 'cs'): string {
    if (!READ_ACTIONS.has(action)) return `${sessionAlias}.user_id = ? AND NOT EXISTS
      (SELECT 1 FROM investigations i WHERE i.session_id = ${sessionAlias}.session_id)`;
    return `(${sessionAlias}.user_id = ? OR EXISTS (
      SELECT 1 FROM chat_session_shares chat_share
      WHERE chat_share.session_id = ${sessionAlias}.session_id
        AND chat_share.recipient_user_id = ?
        AND chat_share.permission = 'read'
    ))`;
  }

  private accessValues(actor: ActorContext, action: ChatAction): number[] {
    return READ_ACTIONS.has(action) ? [actor.userId, actor.userId] : [actor.userId];
  }

  async authorizeSession(
    actor: ActorContext,
    sessionId: string,
    action: ChatAction,
    executor: QueryExecutor = this.getPool(),
    lock = false,
  ): Promise<ChatSessionRecord> {
    try {
      await this.chatAccess.require(actor, { execute: (sql, values) => executor.query(sql, values) });
      const [rows] = await executor.query<RowDataPacket[]>(
        `SELECT cs.* FROM chat_sessions cs
         WHERE cs.session_id = ?
           AND ${this.accessPredicate(action)}
         ${lock ? 'FOR UPDATE' : ''}`,
        [sessionId, ...this.accessValues(actor, action)],
      );
      if (!rows[0]) throw new ChatSessionNotFoundError();
      if (Number(rows[0].user_id) !== actor.userId
        && !await this.chatAccess.ownerReadable(Number(rows[0].user_id), { execute: (sql, values) => executor.query(sql, values) })) throw new ChatSessionNotFoundError();
      await this.authorizeLinkedInvestigation(actor, sessionId, action, executor);
      return this.mapSessionRow(rows[0]);
    } catch (error) { rethrowAuthorityReadError(error); }
  }

  private async authorizeLinkedInvestigation(actor: ActorContext, sessionId: string, action: ChatAction,
    executor: QueryExecutor): Promise<void> {
    const [bindings] = await executor.query<RowDataPacket[]>('SELECT id FROM investigations WHERE session_id = ?', [sessionId]);
    if (!bindings.length) return;
    if (!READ_ACTIONS.has(action)) throw new ChatSessionNotFoundError();
    const connection: AuthorityExecutor = { execute: (sql, values) => executor.query(sql, values) };
    try {
      const investigation = await this.investigations.load(connection, bindings[0].id);
      await this.investigations.authorize(connection, actor, investigation, 'read');
    } catch (error) {
      if (error instanceof InvestigationStoreError && error.code === 'INVESTIGATION_NOT_FOUND') throw new ChatSessionNotFoundError();
      throw error;
    }
  }

  /** Cancellation carries no content and does not restore chat authority. */
  async authorizeCancellation(actor: ActorContext, sessionId: string): Promise<void> {
    try {
      const executor = { execute: (sql: string, values?: unknown[]) => this.getPool().query(sql, values) };
      await this.chatAccess.actors.revalidateActorOn(executor, actor);
      const [rows] = await this.getPool().query<any[]>(`SELECT session_id FROM chat_sessions
        WHERE session_id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.session_id = chat_sessions.session_id)`, [sessionId, actor.userId]);
      if (!rows.length) throw new ChatSessionNotFoundError();
    } catch (error) { rethrowAuthorityReadError(error); }
  }

  async createSession(
    actor: ActorContext,
    input: { title?: string; instanceId?: number | null } = {},
  ): Promise<ChatSessionRecord> {
    const pool = this.getPool();
    await this.chatAccess.require(actor, { execute: (sql, values) => pool.query(sql, values) });
    const sessionId = randomUUID();
    const title = input.title?.trim() || '新会话';
    const instanceId = input.instanceId ?? null;
    const [result] = await pool.query<ResultSetHeader>(
      `INSERT INTO chat_sessions
         (session_id, user_id, title, instance_id, message_count, last_message_at)
       VALUES (?, ?, ?, ?, 0, NOW())`,
      [sessionId, actor.userId, title, instanceId],
    );
    const now = new Date();
    return {
      id: result.insertId,
      session_id: sessionId,
      user_id: actor.userId,
      title,
      instance_id: instanceId,
      message_count: 0,
      last_message_at: now,
      metadata: null,
      created_at: now,
      updated_at: now,
    };
  }

  private async requireChatAccess(actor: ActorContext, executor: AuthorityExecutor): Promise<void> {
    try {
      await this.chatAccess.require(actor, executor);
    } catch (error) {
      rethrowAuthorityReadError(error);
    }
  }

  async getSessions(actor: ActorContext, limit = 20): Promise<ChatSessionRecord[]> {
    const normalizedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 200) : 20;
    const pool = this.getPool();
    const executor: AuthorityExecutor = { execute: (sql, values) => pool.query(sql, values) };
    await this.requireChatAccess(actor, executor);

    const batchSize = Math.min(Math.max(normalizedLimit * 2, 40), 200);
    const visible: ChatSessionRecord[] = [];
    const seenSessionIds = new Set<string>();
    let offset = 0;
    let fetchedBatches = 0;

    while (visible.length < normalizedLimit) {
      const ownerReadableCache = new Map<number, boolean>();
      // Project only cs.session_id during ORDER BY so large JSON metadata columns
      // never enter MySQL's sort buffer (ER_OUT_OF_SORTMEMORY when metadata > sort_buffer_size).
      // cs.id DESC guarantees deterministic cross-batch pagination on tied timestamps.
      const [idRows] = await this.authorityRead<RowDataPacket[]>(
        pool,
        `SELECT cs.session_id FROM chat_sessions cs
         WHERE ${this.accessPredicate('read')}
         ORDER BY cs.last_message_at DESC, cs.created_at DESC, cs.id DESC
         LIMIT ? OFFSET ?`,
        [...this.accessValues(actor, 'read'), batchSize, offset],
      );
      fetchedBatches += 1;
      if (idRows.length === 0) break;

      const batchIds: string[] = [];
      for (const row of idRows) {
        const sid = String(row.session_id);
        if (!seenSessionIds.has(sid)) {
          seenSessionIds.add(sid);
          batchIds.push(sid);
        }
      }

      if (batchIds.length > 0) {
        const placeholders = batchIds.map(() => '?').join(', ');
        // Hydrate full rows + optional linked investigation id in one query (investigations.session_id is UNIQUE).
        // Re-apply accessPredicate so shares/ownership revoked after the ID scan fail closed.
        const [detailRows] = await this.authorityRead<RowDataPacket[]>(
          pool,
          `SELECT cs.*, i.id AS linked_investigation_id
           FROM chat_sessions cs
           LEFT JOIN investigations i ON i.session_id = cs.session_id
           WHERE cs.session_id IN (${placeholders})
             AND ${this.accessPredicate('read')}`,
          [...batchIds, ...this.accessValues(actor, 'read')],
        );
        const bySessionId = new Map<string, RowDataPacket>();
        for (const detail of detailRows) {
          bySessionId.set(String(detail.session_id), detail);
        }

        for (const sessionId of batchIds) {
          const detail = bySessionId.get(sessionId);
          if (!detail) continue;

          const ownerId = Number(detail.user_id);
          if (ownerId !== actor.userId) {
            let readable = ownerReadableCache.get(ownerId);
            if (readable === undefined) {
              try {
                readable = await this.chatAccess.ownerReadable(ownerId, executor);
              } catch (error) {
                rethrowAuthorityReadError(error);
              }
              ownerReadableCache.set(ownerId, readable);
            }
            if (!readable) continue;
          }

          if (detail.linked_investigation_id !== null && detail.linked_investigation_id !== undefined) {
            try {
              const investigation = await this.investigations.load(executor, String(detail.linked_investigation_id));
              await this.investigations.authorize(executor, actor, investigation, 'read');
            } catch (error) {
              if (error instanceof InvestigationStoreError && error.code === 'INVESTIGATION_NOT_FOUND') continue;
              if (error instanceof ChatSessionNotFoundError) continue;
              rethrowAuthorityReadError(error);
            }
          }

          visible.push(this.mapSessionRow(detail));
          if (visible.length >= normalizedLimit) break;
        }
      }

      if (idRows.length < batchSize) break;
      offset += idRows.length;
    }

    // Final TOCTOU revalidation so concurrent actor/permission revocation fails closed before returning.
    if (fetchedBatches > 0) {
      await this.requireChatAccess(actor, executor);
    }

    return visible;
  }

  async getSessionsForMaintenance(limit: number, beforeId?: number): Promise<ChatSessionRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Maintenance batch size must be a positive integer');
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT cs.* FROM chat_sessions cs
       ${beforeId === undefined ? '' : 'WHERE cs.id < ?'}
       ORDER BY cs.id DESC
       LIMIT ?`,
      [...(beforeId === undefined ? [] : [beforeId]), limit],
    );
    return rows.map((row) => this.mapSessionRow(row));
  }

  async getSession(actor: ActorContext, sessionId: string): Promise<ChatSessionRecord> {
    return this.authorizeSession(actor, sessionId, 'read');
  }

  async getSessionMetadata(
    actor: ActorContext,
    sessionId: string,
    action: 'read' | 'append' = 'read',
    logger?: SessionMetadataWarnLogger,
  ): Promise<Record<string, unknown> | null> {
    const session = await this.authorizeSession(actor, sessionId, action);
    return parseSessionMetadata(session.metadata, session.session_id, logger);
  }

  async getMessages(
    actor: ActorContext,
    sessionId: string,
    limit = 200,
  ): Promise<ChatMessageRecord[]> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(this.getPool(),
      `SELECT cm.*, cs.id AS authorized_session_id
       FROM chat_sessions cs
       LEFT JOIN chat_messages cm ON cm.session_id = cs.session_id
       WHERE cs.session_id = ?
         AND ${this.accessPredicate('history')}
       ORDER BY cm.created_at DESC, cm.id DESC
       LIMIT ?`,
      [sessionId, ...this.accessValues(actor, 'history'), limit],
    );
    if (!rows[0]) throw new ChatSessionNotFoundError();
    return rows
      .filter((row) => row.id !== null && row.message_id !== null)
      .reverse()
      .map((row) => this.mapMessageRow(row));
  }

  /** Cursor pages use the monotonic database ID, including for equal timestamps. */
  async getMessagePage(
    actor: ActorContext,
    sessionId: string,
    limit: number,
    before?: number,
  ): Promise<{ messages: ChatMessageRecord[]; nextBefore: number | null }> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(this.getPool(),
      `SELECT cm.* FROM chat_messages cm
       JOIN chat_sessions cs ON cs.session_id = cm.session_id
       WHERE cm.session_id = ? AND ${this.accessPredicate('history')}
         ${before === undefined ? '' : 'AND cm.id < ?'}
       ORDER BY cm.id DESC LIMIT ?`,
      [sessionId, ...this.accessValues(actor, 'history'), ...(before === undefined ? [] : [before]), limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      nextBefore: rows.length > limit ? Number(page[page.length - 1].id) : null,
      messages: page.reverse().map((row) => this.mapMessageRow(row)),
    };
  }

  async getMessageWithParents(
    actor: ActorContext,
    messageId: string,
    sessionId: string,
    maxDepth = 10,
  ): Promise<ChatMessageRecord[]> {
    await this.authorizeSession(actor, sessionId, 'history');
    const messages: ChatMessageRecord[] = [];
    let currentParentId: string | null = messageId;
    for (let depth = 0; currentParentId && depth < maxDepth; depth += 1) {
      const [rows] = await this.authorityRead<RowDataPacket[]>(this.getPool(),
        `SELECT cm.* FROM chat_messages cm
         JOIN chat_sessions cs ON cs.session_id = cm.session_id
         WHERE cm.message_id = ? AND cm.session_id = ?
           AND ${this.accessPredicate('history')}`,
        [currentParentId, sessionId, ...this.accessValues(actor, 'history')],
      );
      if (!rows[0]) break;
      const message = this.mapMessageRow(rows[0]);
      messages.unshift(message);
      currentParentId = message.parent_id;
    }
    return messages;
  }

  async getMessageChildren(
    actor: ActorContext,
    parentId: string,
    sessionId: string,
  ): Promise<ChatMessageRecord[]> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(this.getPool(),
      `SELECT cm.* FROM chat_messages cm
       JOIN chat_sessions cs ON cs.session_id = cm.session_id
       WHERE cm.parent_id = ? AND cm.session_id = ?
         AND ${this.accessPredicate('history')}
       ORDER BY cm.created_at ASC, cm.id ASC`,
      [parentId, sessionId, ...this.accessValues(actor, 'history')],
    );
    return rows.map((row) => this.mapMessageRow(row));
  }

  async addMessage(actor: ActorContext, sessionId: string, message: NewChatMessage): Promise<number | undefined> {
    await this.authorizeSession(actor, sessionId, 'append');
    const [result] = await this.getPool().query<ResultSetHeader>(
      `INSERT INTO chat_messages
         (session_id, message_id, parent_id, role, content, related_tool, related_skill, metadata)
       SELECT cs.session_id, ?, ?, ?, ?, ?, ?, ?
       FROM chat_sessions cs
       WHERE cs.session_id = ? AND ${this.accessPredicate('append')}
         AND (SELECT COUNT(*) FROM chat_messages bounded WHERE bounded.session_id = cs.session_id) < 99999`,
      [
        message.messageId,
        message.parentId ?? null,
        message.role,
        message.content,
        message.relatedTool ?? null,
        message.relatedSkill ?? null,
        JSON.stringify({ ...message.metadata, messageParts: persistedMessageParts({ id: message.messageId, role: message.role, content: message.content,
          runId: message.metadata?.canonicalRunId as string | undefined, turnId: message.metadata?.canonicalTurnId as string | undefined,
          metadata: message.metadata, messageParts: message.metadata?.messageParts as import('@slide/agent-core').MessageParts | undefined }).messageParts }),
        sessionId,
        ...this.accessValues(actor, 'append'),
      ],
    );
    if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
    await this.updateSessionStats(this.getPool(), sessionId, actor.userId);
    return Number.isFinite(Number(result.insertId)) && Number(result.insertId) > 0 ? Number(result.insertId) : undefined;
  }

  /** Only an active authorized admission may append its exact request message
   * on the existing connection. No maintenance bypass or nested transaction. */
  async appendInvestigationMessage(actor: ActorContext, investigationId: string, expectedVersion: number,
    requestId: string, message: NewChatMessage, connection: AuthorityExecutor): Promise<number> {
    const investigation = await this.investigations.load(connection, investigationId);
    await this.investigations.authorize(connection, actor, investigation, 'continue');
    if (investigation.version !== expectedVersion) throw new InvestigationStoreError('VERSION_CONFLICT');
    const [requestRows] = await connection.execute(`SELECT r.*, i.active_request_id FROM investigation_requests r
      JOIN investigations i ON i.id = r.investigation_id WHERE r.id = ? AND i.id = ? FOR UPDATE`,
    [requestId, investigationId]) as [RowDataPacket[], unknown];
    const request = requestRows[0];
    const snapshot = request && (typeof request.request_snapshot === 'string' ? JSON.parse(request.request_snapshot) : request.request_snapshot);
    if (!request || request.active_request_id !== requestId || Number(request.accepted_version) !== expectedVersion
      || Number(request.actor_id) !== actor.userId || request.actor_kind !== (actor.principalKind ?? 'user')
      || request.message_id !== null || message.role !== 'user' || snapshot.message !== message.content
      || message.parentId || message.relatedTool || message.relatedSkill || !snapshot.authority
      || !/^[a-f0-9-]{36}$/.test(message.messageId)) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    await this.investigations.authorize(connection, actor, investigation, 'continue', [], snapshot.authority);
    const [result] = await connection.execute(`INSERT INTO chat_messages (session_id, message_id, role, content, metadata)
      SELECT cs.session_id, ?, 'user', ?, ? FROM chat_sessions cs
      WHERE cs.session_id = ? AND cs.user_id = ?
        AND (SELECT COUNT(*) FROM chat_messages bounded WHERE bounded.session_id = cs.session_id) < 99999`,
    [message.messageId, message.content, JSON.stringify({ investigationId, requestId,
      messageParts: persistedMessageParts({ id: message.messageId, role: 'user', content: message.content }).messageParts }),
    investigation.sessionId, investigation.owner.id]) as [ResultSetHeader, unknown];
    if (result.affectedRows !== 1) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    const [binding] = await connection.execute('UPDATE investigation_requests SET message_id = ? WHERE id = ? AND message_id IS NULL', [message.messageId, requestId]) as [ResultSetHeader, unknown];
    if (binding.affectedRows !== 1) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    const [stats] = await connection.execute(`UPDATE chat_sessions SET message_count = (SELECT COUNT(*) FROM chat_messages WHERE session_id = ?),
      last_message_at = (SELECT MAX(created_at) FROM chat_messages WHERE session_id = ?) WHERE session_id = ?`,
    [investigation.sessionId, investigation.sessionId, investigation.sessionId]) as [ResultSetHeader, unknown];
    if (stats.affectedRows !== 1) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    return Number(result.insertId);
  }

  async addMessageForMaintenance(sessionId: string, message: NewChatMessage): Promise<number | undefined> {
    const [result] = await this.getPool().query<ResultSetHeader>(
      `INSERT INTO chat_messages
         (session_id, message_id, parent_id, role, content, related_tool, related_skill, metadata)
       SELECT cs.session_id, ?, ?, ?, ?, ?, ?, ?
       FROM chat_sessions cs WHERE cs.session_id = ?`,
      [
        message.messageId,
        message.parentId ?? null,
        message.role,
        message.content,
        message.relatedTool ?? null,
        message.relatedSkill ?? null,
        JSON.stringify({ ...message.metadata, messageParts: persistedMessageParts({ id: message.messageId, role: message.role, content: message.content,
          runId: message.metadata?.canonicalRunId as string | undefined, turnId: message.metadata?.canonicalTurnId as string | undefined,
          metadata: message.metadata, messageParts: message.metadata?.messageParts as import('@slide/agent-core').MessageParts | undefined }).messageParts }),
        sessionId,
      ],
    );
    if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
    await this.updateSessionStats(this.getPool(), sessionId);
    return Number.isFinite(Number(result.insertId)) && Number(result.insertId) > 0 ? Number(result.insertId) : undefined;
  }

  private async updateSessionStats(
    executor: QueryExecutor,
    sessionId: string,
    ownerId?: number,
  ): Promise<void> {
    const ownerClause = ownerId === undefined ? '' : ' AND user_id = ?';
    await executor.query(
      `UPDATE chat_sessions
       SET message_count = (SELECT COUNT(*) FROM chat_messages WHERE session_id = ?),
           last_message_at = (SELECT MAX(created_at) FROM chat_messages WHERE session_id = ?)
       WHERE session_id = ?${ownerClause}`,
      ownerId === undefined
        ? [sessionId, sessionId, sessionId]
        : [sessionId, sessionId, sessionId, ownerId],
    );
  }

  async updateSessionSettings(
    actor: ActorContext,
    sessionId: string,
    settings: { model?: string | null; thinkingLevel?: string | null },
  ): Promise<boolean> {
    const assignments: string[] = [];
    const values: unknown[] = [];
    if (settings.model !== undefined) {
      assignments.push("'$.model', ?");
      values.push(settings.model || null);
    }
    if (settings.thinkingLevel !== undefined) {
      assignments.push("'$.thinkingLevel', ?");
      values.push(settings.thinkingLevel || null);
    }
    if (assignments.length === 0) return true;
    const [result] = await this.getPool().query<ResultSetHeader>(
      `UPDATE chat_sessions cs
       SET cs.metadata = JSON_SET(COALESCE(cs.metadata, JSON_OBJECT()), ${assignments.join(', ')})
       WHERE cs.session_id = ? AND ${this.accessPredicate('patch')}`,
      [...values, sessionId, ...this.accessValues(actor, 'patch')],
    );
    if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
    return true;
  }

  async updateSessionTitle(actor: ActorContext, sessionId: string, title: string): Promise<boolean> {
    const [result] = await this.getPool().query<ResultSetHeader>(
      `UPDATE chat_sessions cs SET cs.title = ?
       WHERE cs.session_id = ? AND ${this.accessPredicate('patch')}`,
      [title, sessionId, ...this.accessValues(actor, 'patch')],
    );
    if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
    return true;
  }

  async updateSessionStatus(actor: ActorContext, sessionId: string, status: string): Promise<boolean> {
    const [result] = await this.getPool().query<ResultSetHeader>(
      `UPDATE chat_sessions cs
       SET cs.metadata = JSON_SET(COALESCE(cs.metadata, JSON_OBJECT()), '$.status', ?)
       WHERE cs.session_id = ? AND ${this.accessPredicate('patch')}`,
      [status, sessionId, ...this.accessValues(actor, 'patch')],
    );
    if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
    return true;
  }

  async grantSessionShare(
    actor: ActorContext,
    sessionId: string,
    recipientUserId: number,
    permission: ChatSharePermission,
  ): Promise<void> {
    const [result] = await this.getPool().query<ResultSetHeader>(
      `INSERT INTO chat_session_shares
         (session_id, granted_by, recipient_user_id, permission, created_at)
       SELECT ?, ?, ?, ?, NOW()
       FROM chat_sessions cs
       WHERE cs.session_id = ? AND ${this.accessPredicate('share')}
       ON DUPLICATE KEY UPDATE
         granted_by = VALUES(granted_by), permission = VALUES(permission)`,
      [sessionId, actor.userId, recipientUserId, permission, sessionId, ...this.accessValues(actor, 'share')],
    );
    if (result.affectedRows < 1) throw new ChatSessionNotFoundError();
  }

  async deleteSession(actor: ActorContext, sessionId: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool.getConnection) throw new Error('Chat transaction support is unavailable');
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await this.authorizeSession(actor, sessionId, 'delete', connection, true);
      await connection.query(
        `DELETE cm FROM chat_messages cm
         JOIN chat_sessions cs ON cs.session_id = cm.session_id
         WHERE cs.session_id = ? AND ${this.accessPredicate('delete')}`,
        [sessionId, ...this.accessValues(actor, 'delete')],
      );
      const [result] = await connection.query<ResultSetHeader>(
        `DELETE cs FROM chat_sessions cs
         WHERE cs.session_id = ? AND ${this.accessPredicate('delete')}`,
        [sessionId, ...this.accessValues(actor, 'delete')],
      );
      if (result.affectedRows !== 1) throw new ChatSessionNotFoundError();
      await connection.commit();
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async getSessionCount(actor: ActorContext, sessionId: string): Promise<number> {
    await this.authorizeSession(actor, sessionId, 'history');
    const [rows] = await this.authorityRead<RowDataPacket[]>(this.getPool(),
      `SELECT COUNT(cm.id) AS cnt
       FROM chat_sessions cs
       LEFT JOIN chat_messages cm ON cm.session_id = cs.session_id
       WHERE cs.session_id = ? AND ${this.accessPredicate('read')}
       GROUP BY cs.id`,
      [sessionId, ...this.accessValues(actor, 'read')],
    );
    if (!rows[0]) throw new ChatSessionNotFoundError();
    return Number(rows[0].cnt || 0);
  }

  async enforceMessageCap(
    actor: ActorContext,
    sessionId: string,
    maxMessages: number,
  ): Promise<number> {
    return this.capMessagesInTransaction(actor, sessionId, maxMessages);
  }

  async enforceMessageCapForMaintenance(sessionId: string, maxMessages: number): Promise<number> {
    return this.capMessagesInTransaction(null, sessionId, maxMessages);
  }

  private async capMessagesInTransaction(
    actor: ActorContext | null,
    sessionId: string,
    maxMessages: number,
  ): Promise<number> {
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 10_000) {
      throw new TypeError('maxMessages must be a positive integer up to 10000');
    }
    const pool = this.getPool();
    if (!pool.getConnection) throw new Error('Chat transaction support is unavailable');
    const connection = await pool.getConnection();
    let reusable = false;
    try {
      await connection.beginTransaction();
      let deleted: number;
      try {
        deleted = await this.capSessionMessages(connection, actor, sessionId, maxMessages);
      } catch (error) {
        try {
          await connection.rollback();
          reusable = true;
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Session message cap rollback failed', { cause: error });
        }
        // This transaction only caps one session. A server-reported deadlock
        // in its body is recoverable for maintenance once rollback succeeds.
        if (!actor && error instanceof Error && 'code' in error && error.code === 'ER_LOCK_DEADLOCK') {
          throw new ChatMaintenanceCapDeadlockError(error);
        }
        throw error;
      }
      await connection.commit();
      reusable = true;
      return deleted;
    } finally {
      if (reusable) connection.release();
      else connection.destroy();
    }
  }

  private async capSessionMessages(
    connection: TransactionConnection,
    actor: ActorContext | null,
    sessionId: string,
    maxMessages: number,
  ): Promise<number> {
    if (actor) {
      await this.authorizeSession(actor, sessionId, 'cap', connection, true);
    } else {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE',
        [sessionId],
      );
      if (!rows[0]) throw new ChatSessionNotFoundError();
      const [bindings] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM investigations WHERE session_id = ?', [sessionId]);
      if (bindings.length) throw new ChatRetentionDeniedError('INVESTIGATION_RETENTION_DENIED');
    }

    const [countRows] = await connection.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS cnt FROM chat_messages WHERE session_id = ?',
      [sessionId],
    );
    if (Number(countRows[0]?.cnt || 0) <= maxMessages) return 0;

    const [active] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM agent_runs WHERE session_id = ? AND state = 'running' LIMIT 1", [sessionId]);
    if (active.length) throw new ChatRetentionDeniedError('UNSETTLED_INTENT_RETENTION_DENIED');
    // Move the requested count boundary backwards to its complete user turn.
    const [boundaries] = await connection.query<RowDataPacket[]>(
      `SELECT MAX(id) AS boundary FROM chat_messages WHERE session_id = ? AND role = 'user' AND id <= (
        SELECT MIN(id) FROM (SELECT id FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?) retained
      )`, [sessionId, sessionId, maxMessages]);
    const boundary = Number(boundaries[0]?.boundary ?? 0);
    if (!boundary) return 0;
    const [checkpointRows] = await connection.query<RowDataPacket[]>(
      "SELECT metadata FROM chat_sessions WHERE session_id = ?", [sessionId]);
    const metadata = parseSessionMetadata(checkpointRows[0]?.metadata, sessionId);
    const cp = isPlainObject(metadata?.canonicalRuntimeCheckpoint) ? metadata.canonicalRuntimeCheckpoint : null;
    const pendingToolCalls = cp?.pendingToolCalls ?? cp?.pending_tool_calls;
    if (Array.isArray(pendingToolCalls) && pendingToolCalls.length) throw new ChatRetentionDeniedError('UNSETTLED_INTENT_RETENTION_DENIED');
    const prior = Array.isArray(metadata?.canonicalRetentionBoundaries) ? metadata.canonicalRetentionBoundaries : [];
    if (prior.length >= 1000) throw new ChatRetentionDeniedError('RETENTION_AUDIT_CAPACITY_EXCEEDED');
    await connection.query(
      "UPDATE chat_sessions SET metadata = JSON_SET(COALESCE(metadata, JSON_OBJECT()), '$.canonicalRetentionBoundaries', CAST(? AS JSON)) WHERE session_id = ?",
      [JSON.stringify([...prior, { beforeSequence: boundary, at: new Date().toISOString(), requestedMaxMessages: maxMessages, reason: 'explicit_message_cap' }]), sessionId]);
    await connection.query('DELETE FROM agent_canonical_facts WHERE session_id = ? AND turn_sequence < ?', [sessionId, boundary]);

    const [result] = await connection.query<ResultSetHeader>(
      `DELETE cm FROM chat_messages cm
       LEFT JOIN chat_messages parent_turn ON parent_turn.session_id = cm.session_id AND parent_turn.message_id = cm.parent_id AND parent_turn.role = 'user'
       WHERE cm.session_id = ? AND (cm.id < ? OR parent_turn.id < ?)`,
      [sessionId, boundary, boundary],
    );
    await this.updateSessionStats(connection, sessionId, actor?.userId);
    return result.affectedRows || 0;
  }

  async deleteOldSessionsForMaintenance(retentionDays: number): Promise<number> {
    assertSessionRetentionDays(retentionDays);
    const pool = this.getPool();
    const [result] = await pool.query<ResultSetHeader>(
      `DELETE FROM chat_sessions
       WHERE last_message_at < DATE_SUB(NOW(), INTERVAL ? DAY)
         AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.session_id = chat_sessions.session_id)`,
      [retentionDays],
    );
    await pool.query(
      'DELETE FROM chat_messages WHERE session_id NOT IN (SELECT session_id FROM chat_sessions)',
    );
    return result.affectedRows || 0;
  }

  private mapSessionRow(row: RowDataPacket): ChatSessionRecord {
    return {
      id: row.id,
      session_id: row.session_id,
      user_id: row.user_id,
      title: row.title,
      instance_id: row.instance_id,
      message_count: row.message_count,
      last_message_at: row.last_message_at,
      metadata: row.metadata,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private mapMessageRow(row: RowDataPacket): ChatMessageRecord {
    return {
      messageParts: recordMessageParts(row as any).messageParts,
      id: row.id,
      sequence: Number(row.id),
      message_id: row.message_id,
      parent_id: row.parent_id || null,
      session_id: row.session_id,
      role: row.role,
      content: row.content,
      related_tool: row.related_tool,
      related_skill: row.related_skill,
      metadata: row.metadata,
      created_at: row.created_at,
    };
  }
}

export const chatDatabaseService = new ChatDatabaseService();
