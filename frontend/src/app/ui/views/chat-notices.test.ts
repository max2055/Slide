import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { renderChat, type ChatProps } from './chat.ts';
import { renderLoginGate } from './login-gate.ts';
import { apiClient } from '../../../api/index.ts';
import { t } from '../../i18n/index.ts';
import * as toast from '../components/app-toast-container.ts';

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
const noop = () => {};
function props(error: string): ChatProps {
  return { sessionKey: 'one', onSessionKeyChange: noop, thinkingLevel: null, showThinking: false, showToolCalls: true,
    loading: false, sending: false, messages: [], stream: null, streamStartedAt: null,
    draft: '', queue: [], connected: true, canSend: true, disabledReason: error, error, lastError: error,
    sessions: null, focusMode: false, assistantName: 'Slide', assistantAvatar: null,
    onRefresh: noop, onToggleFocusMode: noop, onDraftChange: noop, onSend: noop, onQueueRemove: noop,
    onNewSession: noop, agentsList: null, currentAgentId: 'main', onAgentChange: noop };
}
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
describe('single actionable notice', () => {
  it.each(['余额不足，请充值后重试', '模型 API 认证失败，请检查 API Key 和提供商配置',
    '请求被限流，请稍后重试', '模型响应 timeout，请重试', '网络中断，请检查网络', '服务重启，请稍后重试'])
  ('preserves exactly one copy of %s', error => {
    const root = document.createElement('div'); document.body.append(root);
    render(renderChat(props(error)), root);
    expect(root.textContent?.split(error).length).toBe(2);
    expect(root.textContent).not.toContain('AI 服务暂时不可用');
  });
  it('shows recovery as warning without hiding an independent run error', () => {
    const root = document.createElement('div'); document.body.append(root);
    render(renderChat({ ...props('余额不足'), disabledReason: null,
      recoveryNotice: '恢复快照仅保留本轮尾部' } as ChatProps), root);
    expect(root.querySelector('app-notice[severity="warning"]')?.textContent).toBe('恢复快照仅保留本轮尾部');
    expect(root.textContent?.split('余额不足').length).toBe(2);
  });

  it('translates internal compaction rejection errors into readable Chinese and provides retry/dismiss controls on receipt notice', () => {
    const root = document.createElement('div'); document.body.append(root);
    render(renderChat({ ...props('Summary rejected: incomplete'), disabledReason: null }), root);
    expect(root.textContent).toContain('自动压缩上下文时模型输出被截断');
    expect(root.textContent).not.toContain('Summary rejected: incomplete');

    const onRetry = vi.fn(), onDismiss = vi.fn();
    render(renderChat({
      ...props(''), error: null, lastError: null, disabledReason: null,
      receiptNotice: '发送结果尚未确认。测试提示',
      onRetryReceiptNotice: onRetry, onDismissReceiptNotice: onDismiss,
    }), root);
    const notice = root.querySelector('app-notice[severity="warning"]')!;
    const retryBtn = notice.querySelector<HTMLButtonElement>('button')!;
    expect(retryBtn.textContent?.trim()).toBe('重试发送');
    expect(retryBtn.disabled).toBe(false);
    retryBtn.click();
    expect(onRetry).toHaveBeenCalledOnce();
    notice.dispatchEvent(new CustomEvent('dismiss'));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
  it('login network failure uses the form only', async () => {
    vi.spyOn(apiClient, 'directLogin').mockRejectedValue(new Error('offline'));
    const notify = vi.spyOn(toast, 'showToast');
    const state = { settings: { username: 'fixture' }, password: 'fixture', lastError: null, connect: vi.fn() };
    const root = document.createElement('div'); document.body.append(root);
    render(renderLoginGate(state as any), root);
    root.querySelector<HTMLButtonElement>('.login-gate__connect')!.click();
    await vi.waitFor(() => expect(state.lastError).toBe(t('login.serverUnavailable', {
      address: new URL('/api/auth/login', window.location.origin).href,
    })));
    render(renderLoginGate(state as any), root);
    expect(root.textContent?.split(state.lastError!).length).toBe(2);
    expect(notify).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });
});
