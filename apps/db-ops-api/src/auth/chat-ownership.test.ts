import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from './actor-context.js';
import { dbConnection } from '../db-connection.js';
import { ChatDatabaseService, chatDatabaseService } from '../chat-database-service.js';
import { InvestigationStoreError } from '../investigations/store.js';

interface StoredSession {
  id: number;
  session_id: string;
  user_id: number;
  title: string;
  instance_id: number | null;
  message_count: number;
  last_message_at: Date | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

interface StoredMessage {
  id: number;
  session_id: string;
  message_id: string;
  parent_id: string | null;
  role: 'user' | 'assistant' | 'system';
  content: string;
  related_tool: string | null;
  related_skill: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
}

interface StoredShare {
  session_id: string;
  granted_by: number;
  recipient_user_id: number;
  permission: 'read';
  created_at: Date;
}

function makeActor(userId: number): ActorContext {
  return Object.freeze({
    userId,
    username: `user-${userId}`,
    roles: Object.freeze([]),
    permissions: Object.freeze(['chat:view']),
    sessionVersion: 1,
    instanceScopes: Object.freeze({}),
    requestId: `request-${userId}`,
  });
}

function session(id: number, sessionId: string, userId: number): StoredSession {
  const timestamp = new Date(`2026-07-17T00:00:0${id}.000Z`);
  return {
    id,
    session_id: sessionId,
    user_id: userId,
    title: sessionId,
    instance_id: null,
    message_count: 1,
    last_message_at: timestamp,
    metadata: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

class ChatAclPool {
  sessions: StoredSession[] = [];
  messages: StoredMessage[] = [];
  shares: StoredShare[] = [];
  investigations = new Map<string, string>();
  inactiveUsers = new Set<number>();
  revokedChatUsers = new Set<number>();
  persistenceCount = 0;
  query = vi.fn(this.execute.bind(this));

  reset(): void {
    this.sessions = [session(1, 'owner-session', 7), session(2, 'other-session', 8)];
    this.messages = [{
      id: 1,
      session_id: 'owner-session',
      message_id: 'message-1',
      parent_id: null,
      role: 'user',
      content: 'private',
      related_tool: null,
      related_skill: null,
      metadata: null,
      created_at: new Date('2026-07-17T00:00:01.000Z'),
    }];
    this.shares = [{
      session_id: 'owner-session',
      granted_by: 7,
      recipient_user_id: 9,
      permission: 'read',
      created_at: new Date('2026-07-17T00:00:02.000Z'),
    }];
    this.investigations.clear();
    this.inactiveUsers.clear();
    this.revokedChatUsers.clear();
    this.persistenceCount = 0;
    this.query.mockClear();
  }

  async getConnection() {
    return {
      query: this.query,
      beginTransaction: vi.fn(),
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn(),
    };
  }

  private canRead(item: StoredSession, userId: number): boolean {
    return item.user_id === userId || this.shares.some((share) =>
      share.session_id === item.session_id
      && share.recipient_user_id === userId
      && share.permission === 'read');
  }

  private async execute(sql: string, values: unknown[] = []): Promise<any> {
    if (sql.includes('FROM users u')) {
      const uid = Number(values[0]);
      if (this.inactiveUsers.has(uid)) {
        return [[{ id: uid, username: `user-${uid}`, status: 'inactive', session_version: 1, role_name: null, permission_code: 'chat:view', instance_id: null, access_level: null }]];
      }
      return [[{
        id: uid,
        username: `user-${uid}`,
        status: 'active',
        session_version: 1,
        role_name: null,
        permission_code: this.revokedChatUsers.has(uid) ? null : 'chat:view',
        instance_id: null,
        access_level: null,
      }]];
    }
    const compact = sql.replace(/\s+/g, ' ').trim();
    if (compact.startsWith('SELECT id FROM investigations WHERE session_id')) {
      const invId = this.investigations.get(String(values[0]));
      return [invId ? [{ id: invId }] : []];
    }

    if (compact.startsWith('INSERT INTO chat_sessions')) {
      const [sessionId, ownerId, title, instanceId] = values as [string, number, string, number | null];
      const item = session(this.sessions.length + 1, sessionId, ownerId);
      item.title = title;
      item.instance_id = instanceId;
      this.sessions.push(item);
      this.persistenceCount += 1;
      return [{ insertId: item.id, affectedRows: 1 }];
    }

    if (compact.includes('JOIN chat_messages cm') && compact.includes('FROM chat_sessions cs')) {
      const sessionId = String(values[0]);
      const actorId = Number(values[1]);
      const item = this.sessions.find((candidate) => candidate.session_id === sessionId);
      if (!item || !this.canRead(item, actorId)) return [[]];
      const messages = this.messages
        .filter((message) => message.session_id === sessionId)
        .map((message) => ({ ...message, authorized_session_id: item.id }));
      return [messages.length > 0 ? messages : [{ id: null, message_id: null, authorized_session_id: item.id }]];
    }

    if (compact.startsWith('SELECT cs.session_id') && compact.includes('ORDER BY')) {
      const actorId = Number(values[0]);
      const sorted = [...this.sessions]
        .filter((item) => this.canRead(item, actorId))
        .sort((a, b) => {
          const lm = (b.last_message_at?.getTime() ?? 0) - (a.last_message_at?.getTime() ?? 0);
          if (lm !== 0) return lm;
          const ca = b.created_at.getTime() - a.created_at.getTime();
          if (ca !== 0) return ca;
          return b.id - a.id;
        });
      if (compact.includes('LIMIT ? OFFSET ?')) {
        const limit = Number(values.at(-2));
        const offset = Number(values.at(-1));
        return [sorted.slice(offset, offset + limit).map((item) => ({ session_id: item.session_id }))];
      }
      const limit = compact.includes('LIMIT') ? Number(values.at(-1)) : sorted.length;
      return [sorted.slice(0, limit).map((item) => ({ session_id: item.session_id }))];
    }

    if (compact.startsWith('SELECT cs.*, i.id AS linked_investigation_id') && compact.includes('WHERE cs.session_id IN (')) {
      const actorId = Number(values.at(-1));
      const ids = new Set(values.slice(0, -2).map(String));
      const matched = this.sessions
        .filter((candidate) => ids.has(candidate.session_id) && this.canRead(candidate, actorId))
        .map((candidate) => ({ ...candidate, linked_investigation_id: this.investigations.get(candidate.session_id) ?? null }));
      return [matched];
    }

    if (compact.startsWith('SELECT cs.*') && compact.includes('WHERE cs.session_id')) {
      const sessionId = String(values[0]);
      const actorId = Number(values[1]);
      const item = this.sessions.find((candidate) =>
        candidate.session_id === sessionId
        && (compact.includes('chat_session_shares')
          ? this.canRead(candidate, actorId)
          : candidate.user_id === actorId));
      return [[...(item ? [item] : [])]];
    }

    if (compact.startsWith('INSERT INTO chat_messages') && compact.includes('SELECT')) {
      const [messageId, parentId, role, content, relatedTool, relatedSkill, metadata, sessionId, ownerId]
        = values as [string, string | null, StoredMessage['role'], string, string | null, string | null, string | null, string, number];
      const item = this.sessions.find((candidate) => candidate.session_id === sessionId && candidate.user_id === ownerId);
      if (!item) return [{ affectedRows: 0 }];
      this.messages.push({
        id: this.messages.length + 1,
        session_id: sessionId,
        message_id: messageId,
        parent_id: parentId,
        role,
        content,
        related_tool: relatedTool,
        related_skill: relatedSkill,
        metadata: metadata ? JSON.parse(metadata) : null,
        created_at: new Date(),
      });
      this.persistenceCount += 1;
      return [{ affectedRows: 1 }];
    }

    if (compact.startsWith('UPDATE chat_sessions cs')) {
      const sessionId = String(values.at(-2));
      const ownerId = Number(values.at(-1));
      const item = this.sessions.find((candidate) => candidate.session_id === sessionId && candidate.user_id === ownerId);
      if (!item) return [{ affectedRows: 0 }];
      this.persistenceCount += 1;
      return [{ affectedRows: 1 }];
    }

    if (compact.startsWith('UPDATE chat_sessions')) {
      return [{ affectedRows: 1 }];
    }

    if (compact.startsWith('DELETE cm FROM chat_messages')) {
      return [{ affectedRows: 0 }];
    }

    if (compact.startsWith('DELETE cs FROM chat_sessions cs')) {
      const [sessionId, ownerId] = values as [string, number];
      const index = this.sessions.findIndex((candidate) => candidate.session_id === sessionId && candidate.user_id === ownerId);
      if (index < 0) return [{ affectedRows: 0 }];
      this.sessions.splice(index, 1);
      this.persistenceCount += 1;
      return [{ affectedRows: 1 }];
    }

    if (compact.startsWith('INSERT INTO chat_session_shares')) {
      const [sessionId, grantor, recipient, permission, checkedSessionId, ownerId]
        = values as [string, number, number, 'read', string, number];
      if (checkedSessionId !== sessionId) return [{ affectedRows: 0 }];
      const item = this.sessions.find((candidate) => candidate.session_id === sessionId && candidate.user_id === ownerId);
      if (!item) return [{ affectedRows: 0 }];
      this.shares.push({
        session_id: sessionId,
        granted_by: grantor,
        recipient_user_id: recipient,
        permission,
        created_at: new Date(),
      });
      this.persistenceCount += 1;
      return [{ affectedRows: 1 }];
    }

    if (compact.includes('FOR UPDATE')) {
      const [sessionId, ownerId] = values as [string, number];
      const item = this.sessions.find((candidate) => candidate.session_id === sessionId && candidate.user_id === ownerId);
      return [[...(item ? [item] : [])]];
    }

    if (compact.includes('COUNT(*)') && compact.includes('chat_messages')) {
      const sessionId = String(values[0]);
      return [[{ cnt: this.messages.filter((message) => message.session_id === sessionId).length }]];
    }

    if (compact.startsWith('DELETE FROM chat_messages')) {
      this.persistenceCount += 1;
      return [{ affectedRows: 0 }];
    }

    throw new Error(`Unexpected SQL in ChatAclPool: ${compact}`);
  }
}

const owner = makeActor(7);
const other = makeActor(8);
const reader = makeActor(9);
const pool = new ChatAclPool();
const service = chatDatabaseService as any;

describe('chat ownership repository boundary', () => {
  beforeAll(() => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as any);
  });

  beforeEach(() => {
    pool.reset();
  });

  it('lists only sessions owned by or read-shared with the actor and hydrates metadata outside ORDER BY', async () => {
    const bigMeta = { model: 'test-model', payload: 'x'.repeat(1024) };
    pool.sessions[0].metadata = bigMeta;
    pool.query.mockClear();
    await expect(service.getSessions(owner, 20)).resolves.toMatchObject([
      { session_id: 'owner-session', user_id: 7, metadata: bigMeta },
    ]);
    const orderBySql = pool.query.mock.calls
      .map((call) => String(call[0]))
      .find((sql) => sql.includes('FROM chat_sessions') && sql.includes('ORDER BY'));
    expect(orderBySql).toBeDefined();
    expect(orderBySql).toContain('SELECT cs.session_id');
    expect(orderBySql).not.toContain('cs.*');
    expect(orderBySql).not.toContain('metadata');
    await expect(service.getSessions(reader, 20)).resolves.toMatchObject([
      { session_id: 'owner-session', user_id: 7 },
    ]);
    await expect(service.getSessions(other, 20)).resolves.toMatchObject([
      { session_id: 'other-session', user_id: 8 },
    ]);
  });

  it('requires owner access for metadata used to start a chat turn', async () => {
    const metadata = { thinkingLevel: 'high' };
    pool.sessions[0].metadata = metadata;
    await expect(service.getSessionMetadata(owner, 'owner-session', 'append')).resolves.toEqual(metadata);
    await expect(service.getSessionMetadata(reader, 'owner-session')).resolves.toEqual(metadata);
    await expect(service.getSessionMetadata(reader, 'owner-session', 'append')).rejects.toThrow('Chat session not found');
  });

  it.each([
    ['owner', owner, true],
    ['read share', reader, true],
    ['other', other, false],
  ])('%s can read and watch only when the ACL allows it', async (_name, actor, allowed) => {
    const read = service.getSession(actor, 'owner-session');
    const history = service.getMessages(actor, 'owner-session', 20);
    const watch = service.authorizeSession(actor, 'owner-session', 'watch');

    if (allowed) {
      await expect(read).resolves.toMatchObject({ session_id: 'owner-session' });
      await expect(history).resolves.toMatchObject([{ content: 'private' }]);
      await expect(watch).resolves.toMatchObject({ session_id: 'owner-session' });
    } else {
      await expect(read).rejects.toThrow('Chat session not found');
      await expect(history).rejects.toThrow('Chat session not found');
      await expect(watch).rejects.toThrow('Chat session not found');
    }
  });

  it.each([
    ['owner', owner, true],
    ['read share', reader, false],
    ['other', other, false],
  ])('%s mutation matrix is owner-only for append, patch, delete, and cap', async (_name, actor, allowed) => {
    const baseline = pool.persistenceCount;
    const append = service.addMessage(actor, 'owner-session', {
      messageId: `message-${actor.userId}`,
      role: 'user',
      content: 'new message',
    });

    if (allowed) await expect(append).resolves.toBeUndefined();
    else await expect(append).rejects.toThrow('Chat session not found');

    const patch = service.updateSessionSettings(actor, 'owner-session', { model: 'model-a' });
    if (allowed) await expect(patch).resolves.toBe(true);
    else await expect(patch).rejects.toThrow('Chat session not found');

    const cap = service.enforceMessageCap(actor, 'owner-session', 20);
    if (allowed) await expect(cap).resolves.toBe(0);
    else await expect(cap).rejects.toThrow('Chat session not found');

    const remove = service.deleteSession(actor, 'owner-session');
    if (allowed) await expect(remove).resolves.toBe(true);
    else await expect(remove).rejects.toThrow('Chat session not found');

    if (!allowed) expect(pool.persistenceCount).toBe(baseline);
  });

  it('creates an unpredictable server key owned by the actor and never adopts a client key', async () => {
    const first = await service.createSession(owner, { title: 'First', instanceId: 12 });
    const second = await service.createSession(owner, { title: 'Second' });

    expect(first.session_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(second.session_id).not.toBe(first.session_id);
    expect(first).toMatchObject({ user_id: owner.userId, title: 'First', instance_id: 12 });
    expect(pool.sessions.some((item) => item.session_id === 'attacker-key')).toBe(false);

    const baseline = pool.persistenceCount;
    await expect(service.addMessage(owner, 'attacker-key', {
      messageId: 'attack',
      role: 'user',
      content: 'claim this key',
    })).rejects.toThrow('Chat session not found');
    expect(pool.persistenceCount).toBe(baseline);
  });

  it('records the grantor, recipient, read permission, and creation time for a share', async () => {
    await expect(service.grantSessionShare(owner, 'owner-session', 10, 'read')).resolves.toBeUndefined();

    expect(pool.shares.at(-1)).toMatchObject({
      session_id: 'owner-session',
      granted_by: owner.userId,
      recipient_user_id: 10,
      permission: 'read',
      created_at: expect.any(Date),
    });
    await expect(service.grantSessionShare(other, 'owner-session', 10, 'read'))
      .rejects.toThrow('Chat session not found');
  });

  it('exposes retention deletion only through an explicitly named maintenance API', async () => {
    pool.query.mockResolvedValueOnce([{ affectedRows: 2 }]);
    pool.query.mockResolvedValueOnce([{ affectedRows: 0 }]);

    await expect(service.deleteOldSessionsForMaintenance(30)).resolves.toBe(2);
    expect(service.deleteOldSessions).toBeUndefined();
  });

  it('#1188 batches getSessions with LIMIT/OFFSET, cs.id DESC tie-breaker, ownerReadable cache, and constant SQL count', async () => {
    const tiedAt = new Date('2026-07-17T00:10:00.000Z');
    pool.sessions = [];
    pool.shares = [];
    // Seed 25 sessions owned by actor 7 with identical timestamps to verify deterministic id DESC order and constant SQL count.
    for (let i = 1; i <= 25; i += 1) {
      pool.sessions.push({
        id: i,
        session_id: `own-${i}`,
        user_id: 7,
        title: `own-${i}`,
        instance_id: null,
        message_count: 1,
        last_message_at: tiedAt,
        metadata: { payload: 'm'.repeat(256) },
        created_at: tiedAt,
        updated_at: tiedAt,
      });
    }
    pool.query.mockClear();

    const rows = await service.getSessions(owner, 20);
    expect(rows).toHaveLength(20);
    expect(rows.map((r: any) => r.session_id)).toEqual(Array.from({ length: 20 }, (_, idx) => `own-${25 - idx}`));

    const sqlCalls = pool.query.mock.calls.map((call) => String(call[0]).replace(/\s+/g, ' ').trim());
    // Constant query count: initial require + 1 ID scan + 1 IN hydrate + final require = 4 SQL queries (was 60-100+).
    expect(sqlCalls.length).toBeLessThanOrEqual(5);
    const idScan = sqlCalls.find((sql) => sql.startsWith('SELECT cs.session_id'));
    expect(idScan).toContain('ORDER BY cs.last_message_at DESC, cs.created_at DESC, cs.id DESC');
    expect(idScan).toContain('LIMIT ? OFFSET ?');
    expect(idScan).not.toContain('metadata');
    expect(sqlCalls.some((sql) => sql.includes('LEFT JOIN investigations'))).toBe(true);
  });

  it('#1188 paginates across batches when invisible shared or denied-investigation sessions precede visible rows', async () => {
    const tiedAt = new Date('2026-07-17T00:20:00.000Z');
    pool.sessions = [];
    pool.shares = [];
    // 45 newest rows shared by inactive owner 50 (more than one batch of 40) + 2 denied investigations + 5 visible rows.
    let nextId = 1;
    for (let i = 1; i <= 5; i += 1) {
      pool.sessions.push({
        id: nextId++,
        session_id: `visible-${i}`,
        user_id: 9,
        title: `visible-${i}`,
        instance_id: null,
        message_count: 1,
        last_message_at: tiedAt,
        metadata: null,
        created_at: tiedAt,
        updated_at: tiedAt,
      });
    }
    for (let i = 1; i <= 2; i += 1) {
      const sid = `denied-inv-${i}`;
      pool.sessions.push({
        id: nextId++,
        session_id: sid,
        user_id: 9,
        title: sid,
        instance_id: null,
        message_count: 1,
        last_message_at: tiedAt,
        metadata: null,
        created_at: tiedAt,
        updated_at: tiedAt,
      });
      pool.investigations.set(sid, `inv-${i}`);
    }
    for (let i = 1; i <= 45; i += 1) {
      const sid = `hidden-share-${i}`;
      pool.sessions.push({
        id: nextId++,
        session_id: sid,
        user_id: 50,
        title: sid,
        instance_id: null,
        message_count: 1,
        last_message_at: tiedAt,
        metadata: null,
        created_at: tiedAt,
        updated_at: tiedAt,
      });
      pool.shares.push({
        session_id: sid,
        granted_by: 50,
        recipient_user_id: 9,
        permission: 'read',
        created_at: tiedAt,
      });
    }
    pool.inactiveUsers.add(50);

    const invAuth = {
      load: vi.fn(async (_c: any, id: string) => ({ id })),
      authorize: vi.fn(async () => { throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND', 404); }),
    };
    const batched = new ChatDatabaseService(() => pool as any, invAuth as any);
    pool.query.mockClear();

    const rows = await batched.getSessions(reader, 4);
    expect(rows.map((r) => r.session_id)).toEqual(['visible-5', 'visible-4', 'visible-3', 'visible-2']);
    expect(invAuth.load).toHaveBeenCalledTimes(2);

    // Owner 50's status is cached within each batch (2 batches -> 2 lookups instead of 45 N+1 queries)
    // while re-validating across batch boundaries to tighten TOCTOU.
    const ownerLookups = pool.query.mock.calls.filter(
      ([sql, values]) => String(sql).includes('FROM users u') && Number((values as unknown[])?.[0]) === 50,
    );
    expect(ownerLookups).toHaveLength(2);
  });

  it('#1188 fails closed when actor loses chat:view permission during getSessions', async () => {
    pool.revokedChatUsers.add(7);
    await expect(service.getSessions(owner, 20)).rejects.toThrow('权限不足');
  });

  it('#1188 review hardening: exit TOCTOU rejects empty scans and maps transient DB errors to 503', async () => {
    // 1. Actor loses chat:view during a scan that yields 0 visible rows -> still fails closed on exit.
    pool.sessions = [];
    const origQuery = pool.query.getMockImplementation() as (sql: string, values?: unknown[]) => Promise<any>;
    let seenIdScan = false;
    pool.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const compact = sql.replace(/\s+/g, ' ').trim();
      if (compact.startsWith('SELECT cs.session_id')) {
        seenIdScan = true;
        pool.revokedChatUsers.add(7);
      }
      return origQuery(sql, values);
    });
    try {
      await expect(service.getSessions(owner, 20)).rejects.toThrow('权限不足');
      expect(seenIdScan).toBe(true);
    } finally {
      pool.query.mockImplementation(origQuery);
    }

    // 2. Actor deactivated mid-scan fails closed with ActorAuthenticationError (never mapped to 503).
    pool.revokedChatUsers.delete(7);
    pool.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const compact = sql.replace(/\s+/g, ' ').trim();
      if (compact.startsWith('SELECT cs.session_id')) {
        pool.inactiveUsers.add(7);
      }
      return origQuery(sql, values);
    });
    try {
      await expect(service.getSessions(owner, 20)).rejects.toThrow('Authentication failed');
    } finally {
      pool.inactiveUsers.delete(7);
      pool.query.mockImplementation(origQuery);
    }

    // 3. Transient DB error in chatAccess.require maps to PlatformUnavailableError (503).
    pool.query.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Connection lost'), { code: 'ECONNRESET' });
    });
    await expect(service.getSessions(owner, 20)).rejects.toMatchObject({
      code: 'PLATFORM_UNAVAILABLE',
      statusCode: 503,
    });
  });
});
