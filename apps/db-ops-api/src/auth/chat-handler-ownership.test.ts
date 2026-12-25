import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatAuthorization } from './chat-authorization.js';
import type { ActorContext } from './actor-context.js';

const mocks = vi.hoisted(() => ({ createSession: vi.fn(), authorizeSession: vi.fn(), addMessage: vi.fn(), getMessages: vi.fn(), chat: vi.fn() }));
vi.mock('../chat-database-service.js', () => ({ chatDatabaseService: { createSession: mocks.createSession, authorizeSession: mocks.authorizeSession, addMessage: mocks.addMessage, getMessages: mocks.getMessages } }));
vi.mock('../adapter/get-agent-engine.js', () => ({ getAgentEngine: vi.fn().mockResolvedValue({ chat: mocks.chat }) }));

import { handleChatHistory, handleChatSend } from '../chat-handler.js';

const actor: ActorContext = Object.freeze({ userId: 7, username: 'alice', roles: Object.freeze([]), permissions: Object.freeze([]), sessionVersion: 1, instanceScopes: Object.freeze({}), requestId: 'handler-request' });

describe('chat ownership handler boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(chatAuthorization, 'require').mockImplementation(async a => a);
    mocks.addMessage.mockResolvedValue(undefined);
    mocks.authorizeSession.mockResolvedValue({ session_id: 'authorized-session' });
    mocks.chat.mockResolvedValue({ finalContent: 'answer', usage: { prompt_tokens: 1 } });
    mocks.createSession.mockResolvedValue({ session_id: 'server-generated-key' });
    mocks.getMessages.mockResolvedValue([]);
  });

  it('enforces append auth, server-generated session keys, history scoping, and partial/interrupted persistence', async () => {
    mocks.authorizeSession.mockRejectedValueOnce(new Error('Chat session not found'));
    await expect(handleChatSend(actor, { sessionKey: 'other-session', message: 'steal it' })).rejects.toThrow('Chat session not found');
    expect([mocks.chat.mock.calls.length, mocks.addMessage.mock.calls.length]).toEqual([0, 0]);

    const created = await handleChatSend(actor, { message: 'new session' });
    expect(mocks.createSession).toHaveBeenCalledWith(actor, { title: '新会话' });
    expect(mocks.addMessage).toHaveBeenNthCalledWith(1, actor, 'server-generated-key', expect.objectContaining({ role: 'user', content: 'new session' }));
    expect(mocks.chat).toHaveBeenCalledWith('server-generated-key', 'new session', expect.any(Function), actor, undefined, undefined, undefined, expect.any(String));
    expect(mocks.addMessage).toHaveBeenNthCalledWith(2, actor, 'server-generated-key', expect.objectContaining({ role: 'assistant', content: 'answer' }));
    expect(created).toMatchObject({ sessionKey: 'server-generated-key', finalContent: 'answer' });

    for (const stopReason of ['cancelled', 'timed_out', 'error', 'max_iterations', 'tool_error', 'empty_final_response']) {
      mocks.addMessage.mockClear();
      mocks.chat.mockImplementationOnce(async (_k, _m, emit) => {
        emit({ type: 'thinking_delta', delta: 'reason' }); emit({ type: 'text_delta', delta: 'part' }); emit({ type: 'text_delta', delta: 'partial answer' });
        emit({ type: stopReason === 'cancelled' ? 'cancelled' : 'error', stopReason });
        return { finalContent: null, stopReason };
      });
      await handleChatSend(actor, { sessionKey: 's', message: 'hello' });
      expect(mocks.addMessage).toHaveBeenCalledTimes(2);
      expect(mocks.addMessage).toHaveBeenLastCalledWith(actor, 's', expect.objectContaining({ role: 'assistant', content: '<think>reason</think>\n\npartial answer', metadata: expect.objectContaining({ interrupted: true, stopReason }) }));
    }

    mocks.addMessage.mockClear();
    mocks.chat.mockImplementationOnce(async (_k, _m, emit) => { emit({ type: 'thinking_delta', delta: 'reason' }); throw new Error('broken'); });
    await expect(handleChatSend(actor, { sessionKey: 's', message: 'hello' })).rejects.toThrow('broken');
    expect(mocks.addMessage).toHaveBeenLastCalledWith(actor, 's', expect.objectContaining({ role: 'assistant', content: '<think>reason</think>\n\n', metadata: expect.objectContaining({ interrupted: true, stopReason: 'error' }) }));

    await handleChatHistory(actor, { sessionKey: 'shared-session', limit: 10 });
    expect(mocks.getMessages).toHaveBeenCalledWith(actor, 'shared-session', 10);
  });

  it('retains both errors on partial persistence failure (#502) and avoids empty assistant messages', async () => {
    for (const chatError of [new Error('engine failed'), undefined, null, 'engine failed']) {
      mocks.addMessage.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('assistant save failed'));
      mocks.chat.mockImplementationOnce(async (_k, _m, emit) => { emit({ type: 'thinking_delta', delta: 'reason' }); emit({ type: 'text_delta', delta: 'partial answer' }); throw chatError; });
      const events = vi.fn();
      const err: any = await handleChatSend(actor, { sessionKey: 's', message: 'hello' }, events).then(() => { throw new Error('Expected rejection'); }, e => e);
      expect(err).toBeInstanceOf(AggregateError);
      expect([err.cause, err.errors.length, err.errors[0], err.errors[1].message, events.mock.calls.length, mocks.addMessage.mock.calls.length]).toEqual([chatError, 2, chatError, 'assistant save failed', 2, 2]);
      expect(mocks.addMessage).toHaveBeenLastCalledWith(actor, 's', expect.objectContaining({ role: 'assistant', content: '<think>reason</think>\n\npartial answer', metadata: expect.objectContaining({ interrupted: true, stopReason: 'error' }) }));
    }

    const partialErr = new Error('engine failed');
    mocks.addMessage.mockReset().mockResolvedValue(undefined);
    mocks.chat.mockImplementationOnce(async (_k, _m, emit) => { emit({ type: 'text_delta', delta: 'partial answer' }); throw partialErr; });
    await expect(handleChatSend(actor, { sessionKey: 's', message: 'hello' })).rejects.toBe(partialErr);
    expect(mocks.addMessage).toHaveBeenCalledTimes(2);

    const saveErr = new Error('assistant save failed');
    mocks.addMessage.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce(saveErr);
    mocks.chat.mockClear().mockResolvedValueOnce({ finalContent: 'answer', usage: { prompt_tokens: 1 } });
    await expect(handleChatSend(actor, { sessionKey: 's', message: 'hello' })).rejects.toBe(saveErr);
    expect([mocks.chat.mock.calls.length, mocks.addMessage.mock.calls.length]).toEqual([1, 2]);

    const earlyErr = new Error('engine failed before any output');
    mocks.addMessage.mockReset().mockResolvedValue(undefined);
    mocks.chat.mockRejectedValueOnce(earlyErr);
    await expect(handleChatSend(actor, { sessionKey: 's', message: 'hello' })).rejects.toBe(earlyErr);
    expect(mocks.addMessage).toHaveBeenCalledTimes(1);

    mocks.addMessage.mockClear();
    mocks.chat.mockResolvedValueOnce({ finalContent: null, stopReason: 'cancelled' });
    await handleChatSend(actor, { sessionKey: 's', message: 'hello' });
    expect(mocks.addMessage).toHaveBeenCalledTimes(1);
  });
});
