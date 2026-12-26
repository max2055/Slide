import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSendChat } from './app-chat.ts';
import { loadOverview } from './app-settings.ts';
import { DirectGatewayClient } from './direct-gateway.ts';
import { parseSlashCommand, refreshSlashCommands, resetSlashCommandsForTest, SLASH_COMMANDS } from './chat/slash-commands.ts';
import { makeChatHost } from '../../testing/test-harness.ts';

vi.mock('./app-scroll.ts', () => ({ scheduleChatScroll: vi.fn(), resetChatScroll: vi.fn() }));
afterEach(() => { resetSlashCommandsForTest(); vi.restoreAllMocks(); });

describe('DirectAdapter unsupported entrypoints', () => {
  it.each([null, 'active-run'])('/clear preserves history and session, including during run %s', async (runId) => {
    const request = vi.fn().mockResolvedValue({ messages: [] }), messages = [{ role: 'user', content: 'keep this history' }], onSlashAction = vi.fn();
    const host = makeChatHost({
      client: { request }, sessionKey: 'existing-session', chatMessage: '/clear', chatMessages: messages,
      chatRunId: runId, chatStream: 'keep stream', chatSideResult: { content: 'keep result' }, onSlashAction,
    });
    await handleSendChat(host as any);
    expect(host.lastError).toContain('不支持清空历史');
    expect([request.mock.calls.length, onSlashAction.mock.calls.length, host.sessionKey, host.chatMessages, host.chatRunId, host.chatStream, host.chatSideResult, host.chatQueue])
      .toEqual([0, 0, 'existing-session', messages, runId, 'keep stream', { content: 'keep result' }, []]);
  });

  it('marks /clear unavailable, omits retired /subagents, and ignores unavailable logs.tail', async () => {
    expect(parseSlashCommand('/clear')?.command.description).toContain('不支持');
    expect(SLASH_COMMANDS.some((c) => c.name === 'subagents' || c.key === 'subagents')).toBe(false);
    expect([parseSlashCommand('/subagents'), parseSlashCommand('/subagents list')]).toEqual([null, null]);

    const request = vi.fn().mockResolvedValue({ sessions: [] });
    const host = { client: { request }, connected: true, sessionsLoading: false, overviewLogLines: ['old gateway log'], overviewLogCursor: 42, lastError: null, hello: null, attentionItems: [] };
    await loadOverview(host as any);
    expect(request.mock.calls.some(([m]) => m === 'logs.tail')).toBe(false);
    expect([host.overviewLogLines, host.overviewLogCursor]).toEqual([[], 0]);
  });

  it.each(['not supported', '403 Forbidden', 'network failure'])('retains local commands after remote catalog failure: %s', async (reason) => {
    await refreshSlashCommands({ client: { request: vi.fn().mockRejectedValue(new Error(reason)) } as any });
    expect([SLASH_COMMANDS.some((c) => c.name === 'new'), SLASH_COMMANDS.some((c) => c.name === 'clear')]).toEqual([true, true]);
  });

  it.each(['sessions.reset', 'plugin.approval.resolve', 'exec.approval.resolve', 'commands.list', 'logs.tail'])('rejects unsupported %s without network side effects', async (method) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = new DirectGatewayClient({ onEvent: vi.fn(), onStateChange: vi.fn() });
    await expect(client.request(method, { id: 'test', decision: 'allow-always' })).rejects.toThrow('not supported');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
