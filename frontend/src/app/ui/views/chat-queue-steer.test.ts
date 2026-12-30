import { render } from 'lit';
import { describe, expect, it, vi } from 'vitest';
import { renderChat, type ChatProps } from './chat.ts';

function makeProps(overrides: Partial<ChatProps> = {}): ChatProps {
  let draft = overrides.draft ?? '';
  return {
    sessionKey: 'sess-qs',
    onSessionKeyChange: vi.fn(),
    thinkingLevel: null,
    showThinking: false,
    showToolCalls: true,
    loading: false,
    sending: false,
    canAbort: true,
    messages: [],
    stream: null,
    streamStartedAt: Date.now(),
    assistantAvatarUrl: null,
    draft,
    queue: [],
    connected: true,
    canSend: true,
    disabledReason: null,
    error: null,
    lastError: null,
    sessions: null,
    focusMode: false,
    assistantName: 'Slide',
    assistantAvatar: null,
    onRefresh: vi.fn(),
    onToggleFocusMode: vi.fn(),
    onAbort: vi.fn(),
    onQueueRemove: vi.fn(),
    onNewSession: vi.fn(),
    onDraftChange: vi.fn((next: string) => { draft = next; }),
    getDraft: () => draft,
    onSend: vi.fn(),
    onSendMessage: vi.fn().mockResolvedValue('sent'),
    ...overrides,
  };
}

describe('DSH Wave 3: active-run Queue & Steer quick controls', () => {
  it('shows 立即插话 and 排队发送 next to stop when typing during an active run, dispatches /steer, and clears draft only on sent', async () => {
    const container = document.createElement('div');
    const onSend = vi.fn();
    const onSendMessage = vi.fn().mockResolvedValueOnce('sent').mockResolvedValueOnce('failed');
    const onDraftChange = vi.fn();
    const props = makeProps({
      draft: '重点检查主库锁等待',
      canAbort: true,
      onSend,
      onSendMessage,
      onDraftChange,
    });

    render(renderChat(props), container);
    const steerBtn = container.querySelector<HTMLButtonElement>('[data-chat-steer-btn]');
    const queueBtn = container.querySelector<HTMLButtonElement>('[data-chat-queue-btn]');
    const stopBtn = container.querySelector<HTMLButtonElement>('.chat-send-btn--stop');
    expect(steerBtn?.textContent?.trim()).toBe('立即插话');
    expect(queueBtn?.textContent?.trim()).toBe('排队发送');
    expect(stopBtn).not.toBeNull();

    // Clicking 排队发送 invokes existing queue path
    queueBtn!.click();
    expect(onSend).toHaveBeenCalledTimes(1);

    // Clicking 立即插话 dispatches `/steer <draft>` and clears draft on success
    steerBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onSendMessage).toHaveBeenCalledWith('/steer 重点检查主库锁等待');
    expect(onDraftChange).toHaveBeenCalledWith('');

    // On failed steer, draft MUST NOT be cleared
    onDraftChange.mockClear();
    steerBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDraftChange).not.toHaveBeenCalled();

    // With attachments present, 立即插话 is disabled while 排队发送 stays enabled
    render(renderChat(makeProps({
      draft: '附带截图',
      attachments: [{ id: 'a1', dataUrl: 'data:image/png;base64,AA==', mimeType: 'image/png' }],
      canAbort: true,
    })), container);
    expect(container.querySelector<HTMLButtonElement>('[data-chat-steer-btn]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-chat-queue-btn]')?.disabled).toBe(false);
  });
});
