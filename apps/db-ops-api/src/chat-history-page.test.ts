import { ChatAuthorization } from './auth/chat-authorization.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from './db-connection.js';
import {
  CHAT_SESSION_METADATA_INVALID_CODE,
  ChatDatabaseService,
  ChatSessionNotFoundError,
} from './chat-database-service.js';
import type { ActorContext } from './auth/actor-context.js';

const actor = { userId: 7 } as ActorContext;
const session = { id: 1, session_id: 'one', user_id: 7, created_at: new Date(), updated_at: new Date() };
const row = (id: number) => ({ id, message_id: `m-${id}`, session_id: 'one', role: 'user', content: 'message', created_at: new Date(0) });
beforeEach(() => vi.spyOn(ChatAuthorization.prototype, 'require').mockImplementation(async a => a));
afterEach(() => vi.restoreAllMocks());

describe('history database cursor boundary', () => {
  it('uses exclusive IDs for equal timestamps, returns chronological pages, and keeps ACL in every query', async () => {
    const query = vi.fn().mockResolvedValueOnce([[session]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[row(9), row(8), row(7)]])
      .mockResolvedValueOnce([[session]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[row(7)]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query } as any);
    const service = new ChatDatabaseService();
    const first = await service.getMessagePage(actor, 'one', 2);
    expect(first.messages.map((message) => message.id)).toEqual([8, 9]);
    expect(first.nextBefore).toBe(8);
    const second = await service.getMessagePage(actor, 'one', 2, first.nextBefore!);
    expect(second.messages.map((message) => message.id)).toEqual([7]);
    expect(second.nextBefore).toBeNull();
    expect(query.mock.calls[5][0]).toContain('cm.id < ?');
    expect(query.mock.calls[5][0]).toContain('ORDER BY cm.id DESC LIMIT ?');
    expect(query.mock.calls[5][1]).toEqual(['one', 7, 7, 8, 3]);
    for (const [sql] of query.mock.calls) {
      if (sql.startsWith('SELECT id FROM investigations')) continue;
      expect(sql).toContain('cs.user_id = ?');
      expect(sql).toContain('chat_session_shares');
    }
  });

  it('rejects unauthorized sessions before reading messages and handles an authorized empty session', async () => {
    const query = vi.fn().mockResolvedValueOnce([[]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query } as any);
    const service = new ChatDatabaseService();
    await expect(service.getMessagePage(actor, 'foreign', 200, 100)).rejects.toBeInstanceOf(ChatSessionNotFoundError);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockResolvedValueOnce([[session]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]);
    await expect(service.getMessagePage(actor, 'one', 200)).resolves.toEqual({ messages: [], nextBefore: null });
  });
});

describe('ChatDatabaseService.getSessionMetadata JSON safety (#1192)', () => {
  function serviceWithMetadata(metadata: unknown, found = true) {
    const query = vi.fn()
      .mockResolvedValueOnce([found ? [{ ...session, session_id: 'meta-sess', metadata }] : []])
      .mockResolvedValueOnce([[]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query } as any);
    return { service: new ChatDatabaseService(), query };
  }

  it('degrades malformed JSON to null and logs only code and sessionId without leaking secrets', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { service } = serviceWithMetadata('{"secret":"top-secret-token-value');

    await expect(service.getSessionMetadata(actor, 'meta-sess')).resolves.toBeNull();
    expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(
      'Chat session metadata is invalid JSON',
      { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'meta-sess' },
    );
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain('top-secret-token-value');
  });

  it('uses an injected structured logger when provided without falling back to console.warn', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = { warn: vi.fn() };
    const { service } = serviceWithMetadata('{"password":"do-not-log-me');

    await expect(service.getSessionMetadata(actor, 'meta-sess', 'read', logger)).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'meta-sess' },
      'Chat session metadata is invalid JSON',
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('do-not-log-me');
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it.each([
    ['JSON array string', '[1,2,3]'],
    ['JSON string primitive', '"hello"'],
    ['JSON number primitive', '42'],
    ['JSON boolean primitive', 'true'],
    ['JSON null', 'null'],
    ['empty string', ''],
    ['decoded array', [1, 2, 3]],
    ['decoded number', 42],
    ['decoded Date', new Date(0)],
    ['null', null],
  ])('normalizes non-plain-object metadata (%s) to null without warning', async (_label, metadata) => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { service } = serviceWithMetadata(metadata);

    await expect(service.getSessionMetadata(actor, 'meta-sess')).resolves.toBeNull();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it('returns parsed object for valid JSON strings, plain objects, and null-prototype objects', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fromString = serviceWithMetadata(JSON.stringify({ model: 'm-str', thinkingLevel: 'high' })).service;
    await expect(fromString.getSessionMetadata(actor, 'meta-sess')).resolves.toEqual({
      model: 'm-str',
      thinkingLevel: 'high',
    });

    const plain = { model: 'm-obj', thinkingLevel: 'low' };
    const fromPlain = serviceWithMetadata(plain).service;
    await expect(fromPlain.getSessionMetadata(actor, 'meta-sess')).resolves.toBe(plain);

    const nullProto = Object.assign(Object.create(null), { model: 'm-null', thinkingLevel: 'medium' });
    const fromNullProto = serviceWithMetadata(nullProto).service;
    await expect(fromNullProto.getSessionMetadata(actor, 'meta-sess')).resolves.toBe(nullProto);

    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it('still throws ChatSessionNotFoundError for missing or unauthorized sessions', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { service } = serviceWithMetadata('{"secret":"never-parsed', false);

    await expect(service.getSessionMetadata(actor, 'missing-sess')).rejects.toBeInstanceOf(ChatSessionNotFoundError);
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it('handles malformed checkpoint metadata cleanly inside enforceMessageCap without throwing SyntaxError', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const connQuery = vi.fn()
      .mockResolvedValueOnce([[{ ...session, session_id: 'cap-sess', metadata: '{"secret":"cap-corrupt' }]]) // authorizeSession -> chat_sessions
      .mockResolvedValueOnce([[]]) // authorizeLinkedInvestigation
      .mockResolvedValueOnce([[{ cnt: 10 }]]) // COUNT(*) chat_messages
      .mockResolvedValueOnce([[]]) // active agent_runs
      .mockResolvedValueOnce([[{ boundary: 5 }]]) // boundary
      .mockResolvedValueOnce([[{ metadata: '{"secret":"cap-corrupt' }]]) // checkpoint metadata SELECT
      .mockResolvedValueOnce([{ affectedRows: 1 }]) // UPDATE chat_sessions metadata
      .mockResolvedValueOnce([{ affectedRows: 0 }]) // DELETE agent_canonical_facts
      .mockResolvedValueOnce([{ affectedRows: 3 }]) // DELETE chat_messages
      .mockResolvedValueOnce([{ affectedRows: 1 }]); // updateSessionStats
    const connection = {
      beginTransaction: vi.fn(),
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn(),
      destroy: vi.fn(),
      query: connQuery,
    };
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({
      query: vi.fn(),
      getConnection: vi.fn().mockResolvedValue(connection),
    } as any);
    const service = new ChatDatabaseService();

    await expect(service.enforceMessageCap(actor, 'cap-sess', 5)).resolves.toBe(3);
    expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(
      'Chat session metadata is invalid JSON',
      { code: CHAT_SESSION_METADATA_INVALID_CODE, sessionId: 'cap-sess' },
    );
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain('cap-corrupt');
  });
});
