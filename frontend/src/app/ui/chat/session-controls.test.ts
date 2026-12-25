import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockTemplateResult = { _templateType: 'TemplateResult' as const };
vi.mock('lit', () => ({ html: Object.assign((_s: TemplateStringsArray, ..._v: unknown[]) => mockTemplateResult, { _templateType: 'TemplateResult' as const }) }));
vi.mock('lit/directives/repeat.js', () => ({ repeat: () => '' }));
const tMock = vi.fn((key: string) => key);
vi.mock('../../i18n/index.ts', () => ({ t: (...args: Parameters<typeof tMock>) => tMock(...args) }));
vi.mock('../app-chat.ts', () => ({ CHAT_SESSIONS_ACTIVE_MINUTES: 120, CHAT_SESSIONS_REFRESH_LIMIT: 100, refreshChat: vi.fn(), refreshChatAvatar: vi.fn() }));
vi.mock('../chat-model-ref.ts', () => ({ createChatModelOverride: vi.fn((model: string) => ({ model })) }));
vi.mock('../chat-model-select-state.ts', () => ({ resolveChatModelOverrideValue: vi.fn(() => ''), resolveChatModelSelectState: vi.fn(() => ({ currentOverride: '', defaultLabel: 'Default', provider: null, model: null, options: [] })) }));
vi.mock('../controllers/agents.ts', () => ({ refreshVisibleToolsEffectiveForCurrentSession: vi.fn() }));
vi.mock('../controllers/sessions.ts', () => ({ loadSessions: vi.fn() }));

import { renderChatAgentSelect } from './session-controls.ts';
import type { AppViewState } from '../app-view-state.ts';

describe('98-T2/T3: renderChatAgentSelect', () => {
  beforeEach(() => tMock.mockClear());

  it('hides selector for 0 or 1 agent, renders selector with i18n aria-label for multiple agents, and preserves export identity', () => {
    expect([typeof renderChatAgentSelect, renderChatAgentSelect.name]).toEqual(['function', 'renderChatAgentSelect']);
    const single = { connected: true } as AppViewState;
    const onSwitch = vi.fn();
    expect(renderChatAgentSelect(single, onSwitch, [])).toBe('');
    expect(renderChatAgentSelect(single, onSwitch, [{ id: 'main', label: 'Main Agent' }])).toBe('');
    expect([tMock.mock.calls.length, onSwitch.mock.calls.length]).toEqual([0, 0]);

    const multi = {
      connected: true, sessionKey: 'main',
      agentsList: { defaultId: 'main', agents: [{ id: 'main', name: 'Main' }, { id: 'analysis', name: 'Analysis Agent' }] },
    } as unknown as AppViewState;
    const options = [{ id: 'main', label: 'Main Agent' }, { id: 'analysis', label: 'Analysis Agent' }];
    expect(renderChatAgentSelect(multi, vi.fn(), options)).not.toBe('');
    expect(tMock).toHaveBeenCalledWith('chat.selectors.agentFilter');
  });
});
