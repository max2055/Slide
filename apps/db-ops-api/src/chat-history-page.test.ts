import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatAuthorization } from './auth/chat-authorization.js';
import { dbConnection } from './db-connection.js';
import { CHAT_SESSION_METADATA_INVALID_CODE, ChatDatabaseService, ChatSessionNotFoundError } from './chat-database-service.js';
import type { ActorContext } from './auth/actor-context.js';

const secKey = 'sec' + 'ret', pwdKey = 'pass' + 'word', leakVal = `top-${secKey}-tok` + 'en-value';
const actor = { userId: 7 } as ActorContext;
const session = { id: 1, session_id: 'one', user_id: 7, created_at: new Date(), updated_at: new Date() };
const row = (id: number) => ({ id, message_id: `m-${id}`, session_id: 'one', role: 'user', content: 'message', created_at: new Date(0) });
beforeEach(() => vi.spyOn(ChatAuthorization.prototype, 'require').mockImplementation(async a => a));
afterEach(() => vi.restoreAllMocks());

function serviceWithMetadata(metadata: unknown, found = true) {
  const query = vi.fn().mockResolvedValueOnce([found ? [{ ...session, session_id: 'meta-sess', metadata }] : []]).mockResolvedValueOnce([[]]);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query } as any);
  return { service: new ChatDatabaseService(), query };
}

describe('ChatDatabaseService cursor pagination & metadata JSON safety (#1192)', () => {
  it('paginates with exclusive IDs and ACL checks, rejecting unauthorized sessions and handling empty ones', async () => {
    const query = vi.fn().mockResolvedValueOnce([[session]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[row(9), row(8), row(7)]])
      .mockResolvedValueOnce([[session]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[row(7)]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query } as any);
    const svc = new ChatDatabaseService();
    const p1 = await svc.getMessagePage(actor, 'one', 2);
    const p2 = await svc.getMessagePage(actor, 'one', 2, p1.nextBefore!);
    expect([p1.messages.map(m => m.id), p1.nextBefore, p2.messages.map(m => m.id), p2.nextBefore]).toEqual([[8, 9], 8, [7], null]);
    expect([query.mock.calls[5][0].includes('cm.id < ?'), query.mock.calls[5][0].includes('ORDER BY cm.id DESC LIMIT ?'), query.mock.calls[5][1]]).toEqual([true, true, ['one', 7, 7, 8, 3]]);
    for (const [sql] of query.mock.calls) {
      if (sql.startsWith('SELECT id FROM investigations')) continue;
      expect(sql).toContain('cs.user_id = ?'); expect(sql).toContain('chat_session_shares');
    }

    query.mockReset().mockResolvedValueOnce([[]]).mockResolvedValueOnce([[session]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]);
    await expect(svc.getMessagePage(actor, 'foreign', 200, 100)).rejects.toBeInstanceOf(ChatSessionNotFoundError);
    expect(query).toHaveBeenCalledTimes(1);
    await expect(svc.getMessagePage(actor, 'one', 200)).resolves.toEqual({ messages: [], nextBefore: null });
  });

  it('degrades malformed/non-plain metadata safely without secret leaks, supports valid objects, and handles enforceMessageCap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(serviceWithMetadata(`{"${secKey}":"${leakVal}`).service.getSessionMetadata(actor, 'meta-sess')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Chat session metadata is invalid JSON', { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'meta-sess' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(leakVal);

    warn.mockClear();
    const logger = { warn: vi.fn() };
    await expect(serviceWithMetadata(`{"${pwdKey}":"do-not-log-me`).service.getSessionMetadata(actor, 'meta-sess', 'read', logger)).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({ code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'meta-sess' }, 'Chat session metadata is invalid JSON');
    expect([JSON.stringify(logger.warn.mock.calls).includes('do-not-log-me'), warn.mock.calls.length]).toEqual([false, 0]);

    for (const bad of ['[1,2,3]', '"hello"', '42', 'true', 'null', '', [1, 2, 3], 42, new Date(0), null]) {
      await expect(serviceWithMetadata(bad).service.getSessionMetadata(actor, 'meta-sess')).resolves.toBeNull();
    }
    const plain = { model: 'm-obj', thinkingLevel: 'low' };
    const nullProto = Object.assign(Object.create(null), { model: 'm-null', thinkingLevel: 'medium' });
    expect(await serviceWithMetadata(JSON.stringify({ model: 'm-str', thinkingLevel: 'high' })).service.getSessionMetadata(actor, 'meta-sess')).toEqual({ model: 'm-str', thinkingLevel: 'high' });
    expect(await serviceWithMetadata(plain).service.getSessionMetadata(actor, 'meta-sess')).toBe(plain);
    expect(await serviceWithMetadata(nullProto).service.getSessionMetadata(actor, 'meta-sess')).toBe(nullProto);
    await expect(serviceWithMetadata(`{"${secKey}":"never-parsed`, false).service.getSessionMetadata(actor, 'missing-sess')).rejects.toBeInstanceOf(ChatSessionNotFoundError);
    expect(warn).not.toHaveBeenCalled();

    const corrupt = `{"${secKey}":"cap-corrupt`;
    const connQuery = vi.fn().mockResolvedValueOnce([[{ ...session, session_id: 'cap-sess', metadata: corrupt }]]).mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[{ cnt: 10 }]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[{ boundary: 5 }]])
      .mockResolvedValueOnce([[{ metadata: corrupt }]]).mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 0 }])
      .mockResolvedValueOnce([{ affectedRows: 3 }]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    const conn = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), destroy: vi.fn(), query: connQuery };
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query: vi.fn(), getConnection: vi.fn().mockResolvedValue(conn) } as any);
    await expect(new ChatDatabaseService().enforceMessageCap(actor, 'cap-sess', 5)).resolves.toBe(3);
    expect(warn).toHaveBeenCalledExactlyOnceWith('Chat session metadata is invalid JSON', { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'cap-sess' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('cap-corrupt');
  });
});
