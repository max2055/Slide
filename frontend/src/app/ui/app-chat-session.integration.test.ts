import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderChatSessionSelect, resolveSessionOptionGroups } from './app-render.helpers.ts';
import { renderChatAgentSelect, renderChatSessionSelect as renderControllerSelect } from './chat/session-controls.ts';
import { resolveSessionOptionGroups as pureGroups } from './session-presentation.ts';
import { cleanupMounted, renderTpl } from '../../testing/test-harness.ts';

vi.mock('./app-chat.ts', () => ({ refreshChat: vi.fn(), refreshChatAvatar: vi.fn(), flushChatQueueForEvent: vi.fn() }));
vi.mock('./chat/slash-commands.ts', () => ({ refreshSlashCommands: vi.fn() }));
vi.mock('./controllers/chat.ts', () => ({ loadChatHistory: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./controllers/sessions.ts', () => ({ loadSessions: vi.fn() }));
import { loadChatHistory } from './controllers/chat.ts';

const mkState = () => ({
  connected: true, sessionKey: 'agent:a:x', basePath: '', tab: 'chat', client: { watchSession: vi.fn() },
  sessionsResult: { sessions: [{ key: 'agent:a:x', label: '第一会话' }, { key: 'agent:a:y', label: '第二会话' }, { key: 'agent:b:z', label: 'Other' }, { key: 'cron:hidden' }], defaults: {} },
  agentsList: { defaultId: 'a', agents: [{ id: 'a' }, { id: 'b' }] },
  settings: {}, chatModelOverrides: {}, chatModelCatalog: [], chatStream: null,
  chatMessages: ['old'], chatAttachments: ['old'], chatQueue: ['old'],
  chatSideResultTerminalRuns: new Set(['old']), resetChatProjection: vi.fn(), resetChatScroll: vi.fn(), applySettings: vi.fn(),
}) as any;

afterEach(() => { cleanupMounted(); vi.clearAllMocks(); window.history.replaceState({}, '', '/'); });

describe('session presentation integration', () => {
  it('preserves helper export identity and switches through helper change handler', () => {
    expect(resolveSessionOptionGroups).toBe(pureGroups);
    const host = mkState(), container = renderTpl(renderChatSessionSelect(host));
    const select = container.querySelector('.chat-controls__session-row > .chat-controls__session:not(.chat-controls__agent) select') as HTMLSelectElement;
    expect(Array.from(select.options, (o) => o.textContent?.trim())).toEqual(['第一会话', '第二会话', 'Other']);
    expect(select.value).toBe('agent:a:x');
    select.dispatchEvent(new Event('change'));
    expect(host.client.watchSession).not.toHaveBeenCalled();
    select.value = 'agent:a:y'; select.dispatchEvent(new Event('change'));
    expect([host.sessionKey, new URL(window.location.href).searchParams.get('session'), host.chatMessages, host.chatAttachments, host.chatQueue, host.chatSideResultTerminalRuns.size])
      .toEqual(['agent:a:y', 'agent:a:y', [], [], [], 0]);
    expect(host.client.watchSession).toHaveBeenCalledWith('agent:a:y');
    expect(loadChatHistory).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: 'agent:a:y' }));
    expect(host.resetChatScroll).toHaveBeenCalledOnce();
  });

  it('retains controller selector filtering, agent switching, and disabled state when disconnected', () => {
    const host = mkState(), onSwitch = vi.fn();
    const c1 = renderTpl(renderControllerSelect(host, onSwitch));
    const sel = c1.querySelector('[data-chat-session-select]') as HTMLSelectElement;
    expect(Array.from(sel.options, (o) => o.value)).toEqual(['agent:a:x', 'agent:a:y']);
    expect(sel.getAttribute('aria-label')).toBeTruthy();
    sel.value = 'agent:a:y'; sel.dispatchEvent(new Event('change'));
    expect(onSwitch).toHaveBeenCalledWith(host, 'agent:a:y');

    const c2 = renderTpl(renderChatAgentSelect(host, onSwitch));
    const agentSel = c2.querySelector('select')!;
    agentSel.value = 'b'; agentSel.dispatchEvent(new Event('change'));
    expect(onSwitch).toHaveBeenCalledWith(host, 'agent:b:z');
    host.connected = false;
    renderTpl(renderChatSessionSelect(host), c2);
    expect(Array.from(c2.querySelectorAll('select')).every((s) => s.disabled)).toBe(true);
  });
});
