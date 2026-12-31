import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from './actor-context.js';
import { dbConnection } from '../db-connection.js';
import { ChatDatabaseService, ChatSessionInvestigationReadonlyError, ChatSessionNotFoundError, chatDatabaseService } from '../chat-database-service.js';
import { InvestigationStoreError } from '../investigations/store.js';
import { createTestActor } from '../../tests/helpers/index.js';

interface StoredSession {
  id: number; session_id: string; user_id: number; title: string; instance_id: number | null;
  message_count: number; last_message_at: Date | null; metadata: Record<string, unknown> | null; created_at: Date; updated_at: Date;
}
interface StoredMessage {
  id: number; session_id: string; message_id: string; parent_id: string | null; role: 'user' | 'assistant' | 'system';
  content: string; related_tool: string | null; related_skill: string | null; metadata: Record<string, unknown> | null; created_at: Date;
}
interface StoredShare { session_id: string; granted_by: number; recipient_user_id: number; permission: 'read'; created_at: Date; }

const makeActor = (userId: number): ActorContext => Object.freeze(createTestActor({
  userId, username: `user-${userId}`, roles: Object.freeze([]), permissions: Object.freeze(['chat:view']),
  sessionVersion: 1, instanceScopes: Object.freeze({}), requestId: `request-${userId}`,
}));

function session(id: number, sessionId: string, userId: number, at = new Date(`2026-07-17T00:00:0${id}.000Z`), metadata: Record<string, unknown> | null = null): StoredSession {
  return { id, session_id: sessionId, user_id: userId, title: sessionId, instance_id: null, message_count: 1, last_message_at: at, metadata, created_at: at, updated_at: at };
}

class ChatAclPool {
  sessions: StoredSession[] = []; messages: StoredMessage[] = []; shares: StoredShare[] = [];
  investigations = new Map<string, string>(); inactiveUsers = new Set<number>(); revokedChatUsers = new Set<number>();
  persistenceCount = 0; query = vi.fn(this.execute.bind(this));

  reset(): void {
    this.sessions = [session(1, 'owner-session', 7), session(2, 'other-session', 8)];
    this.messages = [{ id: 1, session_id: 'owner-session', message_id: 'message-1', parent_id: null, role: 'user', content: 'private', related_tool: null, related_skill: null, metadata: null, created_at: new Date('2026-07-17T00:00:01.000Z') }];
    this.shares = [{ session_id: 'owner-session', granted_by: 7, recipient_user_id: 9, permission: 'read', created_at: new Date('2026-07-17T00:00:02.000Z') }];
    this.investigations.clear(); this.inactiveUsers.clear(); this.revokedChatUsers.clear();
    this.persistenceCount = 0; this.query.mockClear();
  }

  async getConnection() { return { query: this.query, beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn() }; }
  private canRead(item: StoredSession, userId: number): boolean {
    return item.user_id === userId || this.shares.some(s => s.session_id === item.session_id && s.recipient_user_id === userId && s.permission === 'read');
  }

  private async execute(sql: string, values: unknown[] = []): Promise<any> {
    if (sql.includes('FROM users u')) {
      const uid = Number(values[0]);
      const status = this.inactiveUsers.has(uid) ? 'inactive' : 'active';
      const perm = !this.inactiveUsers.has(uid) && this.revokedChatUsers.has(uid) ? null : 'chat:view';
      return [[{ id: uid, username: `user-${uid}`, status, session_version: 1, role_name: null, permission_code: perm, instance_id: null, access_level: null }]];
    }
    const compact = sql.replace(/\s+/g, ' ').trim();
    if (compact.startsWith('SELECT id FROM investigations WHERE session_id')) { const invId = this.investigations.get(String(values[0])); return [invId ? [{ id: invId }] : []]; }
    if (compact.startsWith('INSERT INTO chat_sessions')) {
      const [sessionId, ownerId, title, instanceId] = values as [string, number, string, number | null];
      const item = session(this.sessions.length + 1, sessionId, ownerId);
      item.title = title; item.instance_id = instanceId; this.sessions.push(item); this.persistenceCount += 1;
      return [{ insertId: item.id, affectedRows: 1 }];
    }
    if (compact.includes('JOIN chat_messages cm') && compact.includes('FROM chat_sessions cs')) {
      const item = this.sessions.find(c => c.session_id === String(values[0]));
      if (!item || !this.canRead(item, Number(values[1]))) return [[]];
      const msgs = this.messages.filter(m => m.session_id === item.session_id).map(m => ({ ...m, authorized_session_id: item.id }));
      return [msgs.length > 0 ? msgs : [{ id: null, message_id: null, authorized_session_id: item.id }]];
    }
    if (compact.startsWith('SELECT cs.session_id') && compact.includes('ORDER BY')) {
      const excludeInv = compact.includes('NOT EXISTS (SELECT 1 FROM investigations');
      const sorted = [...this.sessions].filter(i => this.canRead(i, Number(values[0])) && (!excludeInv || !this.investigations.has(i.session_id)))
        .sort((a, b) => ((b.last_message_at?.getTime() ?? 0) - (a.last_message_at?.getTime() ?? 0)) || (b.created_at.getTime() - a.created_at.getTime()) || (b.id - a.id));
      const [offset, limit] = compact.includes('LIMIT ? OFFSET ?') ? [Number(values.at(-1)), Number(values.at(-2))] : [0, compact.includes('LIMIT') ? Number(values.at(-1)) : sorted.length];
      return [sorted.slice(offset, offset + limit).map(i => ({ session_id: i.session_id }))];
    }
    if (compact.startsWith('SELECT cs.*, i.id AS linked_investigation_id') && compact.includes('WHERE cs.session_id IN (')) {
      const actorId = Number(values.at(-1)), ids = new Set(values.slice(0, -2).map(String));
      return [this.sessions.filter(c => ids.has(c.session_id) && this.canRead(c, actorId)).map(c => ({ ...c, linked_investigation_id: this.investigations.get(c.session_id) ?? null }))];
    }
    if (compact.startsWith('SELECT cs.*') && compact.includes('WHERE cs.session_id')) {
      const excludeInv = compact.includes('NOT EXISTS (SELECT 1 FROM investigations');
      const item = this.sessions.find(c =>
        c.session_id === String(values[0])
        && (compact.includes('chat_session_shares') ? this.canRead(c, Number(values[1])) : c.user_id === Number(values[1]))
        && (!excludeInv || !this.investigations.has(c.session_id)));
      return [[...(item ? [item] : [])]];
    }
    if (compact.startsWith('INSERT INTO chat_messages') && compact.includes('SELECT')) {
      const [messageId, parentId, role, content, relatedTool, relatedSkill, metadata, sessionId, ownerId] = values as [string, string | null, StoredMessage['role'], string, string | null, string | null, string | null, string, number];
      if (!this.sessions.some(c => c.session_id === sessionId && c.user_id === ownerId && !this.investigations.has(c.session_id))) return [{ affectedRows: 0 }];
      this.messages.push({ id: this.messages.length + 1, session_id: sessionId, message_id: messageId, parent_id: parentId, role, content, related_tool: relatedTool, related_skill: relatedSkill, metadata: metadata ? JSON.parse(metadata) : null, created_at: new Date() });
      this.persistenceCount += 1; return [{ affectedRows: 1 }];
    }
    if (compact.startsWith('UPDATE chat_sessions cs')) {
      const sid = String(values.at(-2)), uid = Number(values.at(-1));
      if (!this.sessions.some(c => c.session_id === sid && c.user_id === uid && !this.investigations.has(c.session_id))) return [{ affectedRows: 0 }];
      this.persistenceCount += 1; return [{ affectedRows: 1 }];
    }
    if (compact.startsWith('UPDATE chat_sessions')) return [{ affectedRows: 1 }];
    if (compact.startsWith('DELETE cm FROM chat_messages')) return [{ affectedRows: 0 }];
    if (compact.startsWith('DELETE cs FROM chat_sessions cs')) {
      const idx = this.sessions.findIndex(c => c.session_id === values[0] && c.user_id === values[1] && !this.investigations.has(c.session_id));
      if (idx < 0) return [{ affectedRows: 0 }];
      this.sessions.splice(idx, 1); this.persistenceCount += 1; return [{ affectedRows: 1 }];
    }
    if (compact.startsWith('INSERT INTO chat_session_shares')) {
      const [sessionId, grantor, recipient, permission, checkedId, ownerId] = values as [string, number, number, 'read', string, number];
      if (checkedId !== sessionId || !this.sessions.some(c => c.session_id === sessionId && c.user_id === ownerId)) return [{ affectedRows: 0 }];
      this.shares.push({ session_id: sessionId, granted_by: grantor, recipient_user_id: recipient, permission, created_at: new Date() });
      this.persistenceCount += 1; return [{ affectedRows: 1 }];
    }
    if (compact.includes('FOR UPDATE')) {
      const item = this.sessions.find(c => c.session_id === values[0] && c.user_id === values[1]);
      return [[...(item ? [item] : [])]];
    }
    if (compact.includes('COUNT(*)') && compact.includes('chat_messages')) return [[{ cnt: this.messages.filter(m => m.session_id === String(values[0])).length }]];
    if (compact.startsWith('DELETE FROM chat_messages')) { this.persistenceCount += 1; return [{ affectedRows: 0 }]; }
    throw new Error(`Unexpected SQL in ChatAclPool: ${compact}`);
  }
}

const owner = makeActor(7), other = makeActor(8), reader = makeActor(9), pool = new ChatAclPool(), service = chatDatabaseService as any;

describe('chat ownership repository boundary', () => {
  beforeAll(() => { vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as any); });
  beforeEach(() => pool.reset());

  it('lists only sessions owned by or read-shared with the actor and hydrates metadata outside ORDER BY', async () => {
    const bigMeta = { model: 'test-model', payload: 'x'.repeat(1024) };
    pool.sessions[0].metadata = bigMeta; pool.query.mockClear();
    await expect(service.getSessions(owner, 20)).resolves.toMatchObject([{ session_id: 'owner-session', user_id: 7, metadata: bigMeta }]);
    const orderBySql = pool.query.mock.calls.map(c => String(c[0])).find(sql => sql.includes('FROM chat_sessions') && sql.includes('ORDER BY'));
    expect(orderBySql).toContain('SELECT cs.session_id'); expect(orderBySql).not.toContain('cs.*'); expect(orderBySql).not.toContain('metadata');
    await expect(service.getSessions(reader, 20)).resolves.toMatchObject([{ session_id: 'owner-session', user_id: 7 }]);
    await expect(service.getSessions(other, 20)).resolves.toMatchObject([{ session_id: 'other-session', user_id: 8 }]);
  });

  it('requires owner access for metadata used to start a chat turn', async () => {
    const metadata = { thinkingLevel: 'high' };
    pool.sessions[0].metadata = metadata;
    await expect(service.getSessionMetadata(owner, 'owner-session', 'append')).resolves.toEqual(metadata);
    await expect(service.getSessionMetadata(reader, 'owner-session')).resolves.toEqual(metadata);
    await expect(service.getSessionMetadata(reader, 'owner-session', 'append')).rejects.toThrow('Chat session not found');
  });

  it.each([['owner', owner, true], ['read share', reader, true], ['other', other, false]] as const)(
    '%s can read and watch only when the ACL allows it',
    async (_name, actor, allowed) => {
      const read = service.getSession(actor, 'owner-session'), history = service.getMessages(actor, 'owner-session', 20), watch = service.authorizeSession(actor, 'owner-session', 'watch');
      if (allowed) {
        await expect(read).resolves.toMatchObject({ session_id: 'owner-session' });
        await expect(history).resolves.toMatchObject([{ content: 'private' }]);
        await expect(watch).resolves.toMatchObject({ session_id: 'owner-session' });
      } else {
        await expect(read).rejects.toThrow('Chat session not found');
        await expect(history).rejects.toThrow('Chat session not found');
        await expect(watch).rejects.toThrow('Chat session not found');
      }
    },
  );

  it.each([['owner', owner, true], ['read share', reader, false], ['other', other, false]] as const)(
    '%s mutation matrix is owner-only for append, patch, delete, and cap',
    async (_name, actor, allowed) => {
      const baseline = pool.persistenceCount;
      const ops = [
        [service.addMessage(actor, 'owner-session', { messageId: `message-${actor.userId}`, role: 'user', content: 'new message' }), undefined],
        [service.updateSessionSettings(actor, 'owner-session', { model: 'model-a' }), true],
        [service.enforceMessageCap(actor, 'owner-session', 20), 0],
        [service.deleteSession(actor, 'owner-session'), true],
      ] as const;
      for (const [promise, expected] of ops) {
        if (allowed) await expect(promise).resolves.toBe(expected);
        else await expect(promise).rejects.toThrow('Chat session not found');
      }
      if (!allowed) expect(pool.persistenceCount).toBe(baseline);
    },
  );

  it('creates unpredictable server keys, records shares, and isolates maintenance retention API', async () => {
    const first = await service.createSession(owner, { title: 'First', instanceId: 12 });
    const second = await service.createSession(owner, { title: 'Second' });
    expect(first.session_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(second.session_id).not.toBe(first.session_id);
    expect(first).toMatchObject({ user_id: owner.userId, title: 'First', instance_id: 12 });
    expect(pool.sessions.some(i => i.session_id === 'attacker-key')).toBe(false);
    const baseline = pool.persistenceCount;
    await expect(service.addMessage(owner, 'attacker-key', { messageId: 'attack', role: 'user', content: 'claim this key' })).rejects.toThrow('Chat session not found');
    expect(pool.persistenceCount).toBe(baseline);

    await expect(service.grantSessionShare(owner, 'owner-session', 10, 'read')).resolves.toBeUndefined();
    expect(pool.shares.at(-1)).toMatchObject({ session_id: 'owner-session', granted_by: owner.userId, recipient_user_id: 10, permission: 'read', created_at: expect.any(Date) });
    await expect(service.grantSessionShare(other, 'owner-session', 10, 'read')).rejects.toThrow('Chat session not found');

    pool.query.mockResolvedValueOnce([{ affectedRows: 2 }]).mockResolvedValueOnce([{ affectedRows: 0 }]);
    await expect(service.deleteOldSessionsForMaintenance(30)).resolves.toBe(2);
    expect(service.deleteOldSessions).toBeUndefined();
  });

  it('#1188 batches getSessions with LIMIT/OFFSET, cs.id DESC tie-breaker, ownerReadable cache, and constant SQL count', async () => {
    const tiedAt = new Date('2026-07-17T00:10:00.000Z');
    pool.sessions = Array.from({ length: 25 }, (_, idx) => session(idx + 1, `own-${idx + 1}`, 7, tiedAt, { payload: 'm'.repeat(256) }));
    pool.shares = []; pool.query.mockClear();
    const rows = await service.getSessions(owner, 20);
    expect(rows).toHaveLength(20);
    expect(rows.map((r: any) => r.session_id)).toEqual(Array.from({ length: 20 }, (_, i) => `own-${25 - i}`));
    const sqlCalls = pool.query.mock.calls.map(c => String(c[0]).replace(/\s+/g, ' ').trim());
    expect(sqlCalls.length).toBeLessThanOrEqual(5);
    const idScan = sqlCalls.find(s => s.startsWith('SELECT cs.session_id'));
    expect(idScan).toContain('ORDER BY cs.last_message_at DESC, cs.created_at DESC, cs.id DESC');
    expect(idScan).toContain('LIMIT ? OFFSET ?'); expect(idScan).not.toContain('metadata');
    expect(sqlCalls.some(s => s.includes('LEFT JOIN investigations'))).toBe(true);
  });

  it('#1188 paginates across batches when invisible shared or denied-investigation sessions precede visible rows', async () => {
    const tiedAt = new Date('2026-07-17T00:20:00.000Z');
    pool.sessions = []; pool.shares = [];
    let nextId = 1;
    for (let i = 1; i <= 5; i++) pool.sessions.push(session(nextId++, `visible-${i}`, 9, tiedAt));
    for (let i = 1; i <= 2; i++) { const sid = `denied-inv-${i}`; pool.sessions.push(session(nextId++, sid, 9, tiedAt)); pool.investigations.set(sid, `inv-${i}`); }
    for (let i = 1; i <= 45; i++) { const sid = `hidden-share-${i}`; pool.sessions.push(session(nextId++, sid, 50, tiedAt)); pool.shares.push({ session_id: sid, granted_by: 50, recipient_user_id: 9, permission: 'read', created_at: tiedAt }); }
    pool.inactiveUsers.add(50);
    const invAuth = { load: vi.fn(async (_c: any, id: string) => ({ id })), authorize: vi.fn(async () => { throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND', 404); }) };
    const batched = new ChatDatabaseService(() => pool as any, invAuth as any);
    pool.query.mockClear();
    const rows = await batched.getSessions(reader, 4);
    expect(rows.map(r => r.session_id)).toEqual(['visible-5', 'visible-4', 'visible-3', 'visible-2']);
    expect(invAuth.load).toHaveBeenCalledTimes(2);
    expect(pool.query.mock.calls.filter(([sql, vals]) => String(sql).includes('FROM users u') && Number((vals as unknown[])?.[0]) === 50)).toHaveLength(2);
  });

  it('#1188 fails closed on revoked permission, mid-scan TOCTOU, deactivation, and maps transient DB errors to 503', async () => {
    pool.revokedChatUsers.add(7);
    await expect(service.getSessions(owner, 20)).rejects.toThrow('权限不足');
    pool.revokedChatUsers.delete(7); pool.sessions = [];

    const origQuery = pool.query.getMockImplementation() as (sql: string, values?: unknown[]) => Promise<any>;
    let seenIdScan = false;
    pool.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      if (sql.replace(/\s+/g, ' ').trim().startsWith('SELECT cs.session_id')) { seenIdScan = true; pool.revokedChatUsers.add(7); }
      return origQuery(sql, values);
    });
    try { await expect(service.getSessions(owner, 20)).rejects.toThrow('权限不足'); expect(seenIdScan).toBe(true); }
    finally { pool.revokedChatUsers.delete(7); pool.query.mockImplementation(origQuery); }

    pool.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      if (sql.replace(/\s+/g, ' ').trim().startsWith('SELECT cs.session_id')) pool.inactiveUsers.add(7);
      return origQuery(sql, values);
    });
    try { await expect(service.getSessions(owner, 20)).rejects.toThrow('Authentication failed'); }
    finally { pool.inactiveUsers.delete(7); pool.query.mockImplementation(origQuery); }

    pool.query.mockImplementationOnce(async () => { throw Object.assign(new Error('Connection lost'), { code: 'ECONNRESET' }); });
    await expect(service.getSessions(owner, 20)).rejects.toMatchObject({ code: 'PLATFORM_UNAVAILABLE', statusCode: 503 });
  });

  it('filters investigation sessions on demand, exposes linked metadata, and throws readonly error only to authorized readers', async () => {
    const t1 = new Date('2026-07-17T00:05:00.000Z'), t2 = new Date('2026-07-17T00:06:00.000Z'), t3 = new Date('2026-07-17T00:07:00.000Z');
    pool.sessions = [session(1, 'plain-chat', 7, t1), session(2, 'alert-inv-sess', 7, t2), session(3, 'manual-inv-sess', 7, t3)];
    pool.investigations.set('alert-inv-sess', 'inv-alert');
    pool.investigations.set('manual-inv-sess', 'inv-manual');
    const invAuth = {
      load: vi.fn(async (_c: any, id: string) => ({ id, ...(id === 'inv-alert' ? { externalSource: 'hertzbeat' } : {}) })),
      authorize: vi.fn(async (_c: any, actor: ActorContext) => {
        if (actor.userId !== 7) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND', 404);
      }),
    };
    const svc = new ChatDatabaseService(() => pool as any, invAuth as any);

    const onlyPlain = await svc.getSessions(owner, 20, { includeInvestigations: false });
    expect(onlyPlain.map(r => r.session_id)).toEqual(['plain-chat']);

    const withInv = await svc.getSessions(owner, 20);
    expect(withInv.map(r => [r.session_id, r.linked_investigation_id ?? null, r.linked_investigation_source ?? null])).toEqual([
      ['manual-inv-sess', 'inv-manual', 'manual'],
      ['alert-inv-sess', 'inv-alert', 'alert'],
      ['plain-chat', null, null],
    ]);

    const readAlert = await svc.getSession(owner, 'alert-inv-sess');
    expect(readAlert).toMatchObject({ session_id: 'alert-inv-sess', linked_investigation_id: 'inv-alert', linked_investigation_source: 'alert' });

    const baseline = pool.persistenceCount;
    for (const op of [
      () => svc.addMessage(owner, 'alert-inv-sess', { messageId: 'm-ro', role: 'user', content: 'blocked' }),
      () => svc.updateSessionSettings(owner, 'alert-inv-sess', { model: 'x' }),
      () => svc.deleteSession(owner, 'alert-inv-sess'),
    ]) {
      await expect(op()).rejects.toSatisfy((err: unknown) => err instanceof ChatSessionInvestigationReadonlyError && err.code === 'CHAT_SESSION_INVESTIGATION_READONLY' && err.investigationId === 'inv-alert');
    }
    expect(pool.persistenceCount).toBe(baseline);

    // Unauthorized actor still fails closed with 404 not-found (no existence leak)
    await expect(svc.addMessage(other, 'alert-inv-sess', { messageId: 'm-404', role: 'user', content: 'hidden' })).rejects.toBeInstanceOf(ChatSessionNotFoundError);
    await expect(svc.deleteSession(other, 'alert-inv-sess')).rejects.toBeInstanceOf(ChatSessionNotFoundError);
  });
});
