import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../../api/index.js';
import { AgentToolsPage } from './agent-tools.js';
import { AgentSessionsPage } from './agent-sessions.js';
import { AgentSkillsPage } from './agent-skills.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const tool = (name: string) => ({ name, description: '用途'.repeat(100), parameters: { type: 'object' }, security: { effect: 'read', approval: 'never', resource: 'instance', permissions: ['instance:view'] } });
const session = (key: string) => ({ key, label: key, kind: 'direct', updatedAt: null, message_count: 105, status: 'mystery', instance_id: 42 });
const skill = (enabled = true) => ({ name: 'path/技能', description: '长用途'.repeat(100), filePath: '/a/very/long/path', enabled, frontmatter: { arbitrary: ['保留'] } });
const flush = async (el: { updateComplete: Promise<unknown> }) => { await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

describe('MAX-176 full-list lifecycle (tools, sessions, skills)', () => {
  it('filters/paginates tools, clears stale data on 403, and drops late reads on session expiry', async () => {
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(jsonResponse({ tools: Array.from({ length: 25 }, (_, i) => tool(`工具-${String(i).padStart(2, '0')}`)) }));
    const e1 = new AgentToolsPage(); document.body.append(e1); await flush(e1);
    expect(e1.shadowRoot!.querySelectorAll('tbody tr')).toHaveLength(6);
    const search = e1.shadowRoot!.querySelector('input')!;
    search.value = '工具-24'; search.dispatchEvent(new Event('input')); await flush(e1);
    expect([e1.shadowRoot!.querySelectorAll('tbody tr').length, e1.shadowRoot!.textContent!.includes('第 1 / 1 页')]).toEqual([1, true]);
    e1.shadowRoot!.querySelector<HTMLButtonElement>('tbody button')!.click(); await flush(e1);
    expect(e1.shadowRoot!.querySelector('app-dialog')!.textContent).toContain('工具-24');
    e1.shadowRoot!.querySelector('app-dialog')!.dispatchEvent(new CustomEvent('app-dialog-close')); await flush(e1);
    expect(search.value).toBe('工具-24');
    e1.remove(); vi.restoreAllMocks();

    const req = vi.spyOn(apiClient, 'fetchResponseWithAuth')
      .mockResolvedValueOnce(jsonResponse({ tools: [tool('previous')] }))
      .mockResolvedValueOnce(jsonResponse({}, 403)).mockResolvedValueOnce(jsonResponse({ tools: [] }));
    const e2 = new AgentToolsPage(); document.body.append(e2); await flush(e2);
    expect(e2.shadowRoot!.textContent).toContain('previous');
    await e2.load(); await flush(e2);
    expect([e2.shadowRoot!.textContent!.includes('previous'), e2.shadowRoot!.querySelector('[role="alert"]')!.textContent!.includes('权限')]).toEqual([false, true]);
    await e2.load(); await flush(e2);
    expect([e2.shadowRoot!.textContent!.includes('暂无已注册工具'), e2.shadowRoot!.querySelector('[role="alert"]'), req.mock.calls.length]).toEqual([true, null, 3]);
    e2.remove(); vi.restoreAllMocks();

    const d = deferred<Response>(); vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => d.promise);
    const e3 = new AgentToolsPage(); document.body.append(e3); await e3.updateComplete;
    window.dispatchEvent(new Event('slide-session-expired'));
    d.resolve(jsonResponse({ tools: [tool('late-private')] })); await flush(e3);
    expect([e3.shadowRoot!.textContent!.includes('late-private'), e3.shadowRoot!.textContent!.includes('登录已失效')]).toEqual([false, true]);
  });

  it('paginates session history, ignores late closed/revoked pages, and separates errors from empty', async () => {
    const req = vi.spyOn(apiClient, 'fetchResponseWithAuth')
      .mockResolvedValueOnce(jsonResponse({ sessions: [session('private /会话')] }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '推理' }, { type: 'text', text: '完整正文' }], timestamp: 1780000000000 }], nextBefore: 9 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ role: 'user', content: '更早正文', timestamp: 1780000000000 }], nextBefore: null }));
    const e1 = new AgentSessionsPage(); document.body.append(e1); await flush(e1);
    expect([e1.shadowRoot!.querySelector('tbody')!.textContent!.includes('未命名会话'), e1.shadowRoot!.querySelector('tbody')!.textContent!.includes('private /会话')]).toEqual([true, false]);
    await e1.viewMessages(session('private /会话')); await flush(e1);
    expect(req.mock.calls[1][0]).toContain('private%20%2F%E4%BC%9A%E8%AF%9D&paged=true&limit=100');
    expect(e1.shadowRoot!.textContent).toContain('思考记录：'); expect(e1.shadowRoot!.textContent).not.toMatch(/\[object Object\]|Invalid Date/);
    await e1.loadMessages(); await flush(e1);
    expect([e1.shadowRoot!.textContent!.includes('已加载 2 条 · 已加载全部消息'), e1.shadowRoot!.querySelector('.message')!.textContent!.includes('更早正文')]).toEqual([true, true]);

    const dLate = deferred<Response>(); req.mockImplementationOnce(() => dLate.promise);
    const loading = e1.viewMessages(session('late'));
    e1.shadowRoot!.querySelector('app-dialog')!.dispatchEvent(new CustomEvent('app-dialog-close'));
    dLate.resolve(jsonResponse({ messages: [{ role: 'user', content: 'late secret' }], nextBefore: null })); await loading; await flush(e1);
    expect(e1.shadowRoot!.textContent).not.toContain('late secret');
    e1.remove(); vi.restoreAllMocks();

    // 503 vs empty + 403 revocation mid-pagination
    vi.spyOn(apiClient, 'fetchResponseWithAuth')
      .mockResolvedValueOnce(jsonResponse({ sessions: [session('s')] }))
      .mockResolvedValueOnce(jsonResponse({}, 503)).mockResolvedValueOnce(jsonResponse({ messages: [], nextBefore: null }));
    const e2 = new AgentSessionsPage(); document.body.append(e2); await flush(e2);
    await e2.viewMessages(session('s')); await flush(e2);
    expect([e2.shadowRoot!.textContent!.includes('读取消息历史失败'), e2.shadowRoot!.textContent!.includes('暂无消息')]).toEqual([true, false]);
    await e2.loadMessages(); await flush(e2); expect(e2.shadowRoot!.textContent).toContain('暂无消息');
    e2.remove(); vi.restoreAllMocks();

    vi.spyOn(apiClient, 'fetchResponseWithAuth')
      .mockResolvedValueOnce(jsonResponse({ sessions: [session('priv')] }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ role: 'user', content: 'private body', timestamp: 1 }], nextBefore: 9 }))
      .mockResolvedValueOnce(jsonResponse({}, 403));
    const e3 = new AgentSessionsPage(); document.body.append(e3); await flush(e3);
    await e3.viewMessages(session('priv')); await flush(e3); expect(e3.shadowRoot!.textContent).toContain('private body');
    await e3.loadMessages(); await flush(e3);
    expect([e3.shadowRoot!.textContent!.includes('private body'), e3.shadowRoot!.textContent!.includes('当前没有查看权限')]).toEqual([false, true]);
    e3.remove(); vi.restoreAllMocks();

    // Investigation-linked sessions display badge, jump button, and disable independent delete
    const invSession = { ...session('inv-s1'), label: 'HertzBeat 告警调查 #849', linkedInvestigationId: 'inv-849', linkedInvestigationSource: 'alert' as const };
    const plainSession = { ...session('plain-s1'), label: '普通对话' };
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValueOnce(jsonResponse({ sessions: [invSession, plainSession] }));
    const e4 = new AgentSessionsPage(); document.body.append(e4); await flush(e4);
    const invRow = Array.from(e4.shadowRoot!.querySelectorAll('tbody tr')).find(tr => tr.textContent?.includes('HertzBeat 告警调查 #849'))!;
    const plainRow = Array.from(e4.shadowRoot!.querySelectorAll('tbody tr')).find(tr => tr.textContent?.includes('普通对话'))!;
    expect(invRow.textContent).toContain('调查关联 · 告警触发');
    expect(invRow.querySelector<HTMLButtonElement>('button[aria-label="删除 HertzBeat 告警调查 #849"]')?.disabled).toBe(true);
    expect(plainRow.querySelector<HTMLButtonElement>('button[aria-label="删除 普通对话"]')?.disabled).toBe(false);
    const navigated = vi.fn();
    window.addEventListener('slide-navigate', navigated);
    try {
      invRow.querySelector<HTMLButtonElement>('button[aria-label="打开调查 HertzBeat 告警调查 #849"]')?.click();
      expect(navigated).toHaveBeenCalledOnce();
      expect((navigated.mock.calls[0][0] as CustomEvent).detail).toEqual({ tab: 'investigations', investigationId: 'inv-849' });
    } finally { window.removeEventListener('slide-navigate', navigated); }
  });

  it('guards skill toggles (encoding, double submit, confirmation, session expiry) and permission matrices', async () => {
    localStorage.setItem('permissions', '["config:manage"]');
    const req = vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValueOnce(jsonResponse({ skills: [skill()] }));
    const e1 = new AgentSkillsPage(); document.body.append(e1); await flush(e1);
    const dTog = deferred<Response>();
    req.mockImplementationOnce(() => dTog.promise).mockResolvedValueOnce(jsonResponse({ skills: [skill(false)] }));
    const pend = e1.toggleSkill(skill()); await e1.toggleSkill(skill());
    expect([req.mock.calls.length, String(req.mock.calls[1][0]).includes('/path%2F%E6%8A%80%E8%83%BD/toggle')]).toEqual([2, true]);
    dTog.resolve(jsonResponse({ ok: true })); await pend; await flush(e1);
    expect(e1.shadowRoot!.querySelector('tbody')!.textContent).toContain('已禁用');
    req.mockResolvedValueOnce(jsonResponse({ ok: true })).mockResolvedValueOnce(jsonResponse({ skills: [skill(false)] }));
    await e1.toggleSkill(skill(false)); await flush(e1);
    expect([e1.shadowRoot!.querySelector('[role="alert"]')!.textContent!.includes('状态尚未确认'), e1.shadowRoot!.querySelector('tbody')!.textContent!.includes('已禁用')]).toEqual([true, true]);
    e1.remove(); vi.restoreAllMocks();

    // Session expiry during toggle discards readback
    const reqExp = vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValueOnce(jsonResponse({ skills: [skill()] }));
    const e2 = new AgentSkillsPage(); document.body.append(e2); await flush(e2);
    const dExp = deferred<Response>(); reqExp.mockImplementationOnce(() => dExp.promise);
    const pExp = e2.toggleSkill(skill()); window.dispatchEvent(new Event('slide-session-expired'));
    dExp.resolve(jsonResponse({ ok: true })); await pExp; await flush(e2);
    expect([reqExp.mock.calls.length, e2.shadowRoot!.textContent!.includes(skill().filePath), e2.shadowRoot!.textContent!.includes('登录已失效')]).toEqual([2, false, true]);
    e2.remove(); vi.restoreAllMocks();

    // Read-only ai:view vs wildcard config:* / *:manage
    localStorage.setItem('permissions', '["ai:view"]');
    const reqRo = vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(async u => jsonResponse(String(u).includes('/agent/extensions') ? { extensions: [] } : { skills: [skill()] }));
    const e3 = new AgentSkillsPage(); document.body.append(e3); await flush(e3);
    expect(e3.shadowRoot!.querySelector('tbody')!.textContent).toContain('需配置管理权限');
    expect(reqRo.mock.calls.map(([u]) => { const p = new URL(u, location.origin); return p.pathname + p.search; })).toContain('/api/agent/extensions?kind=skill');
    await e3.toggleSkill(skill());
    expect([reqRo.mock.calls.length, reqRo.mock.calls.every(([, o]) => (o?.method ?? 'GET') === 'GET')]).toEqual([2, true]);
    e3.remove();

    for (const perm of ['config:*', '*:manage']) {
      localStorage.setItem('permissions', JSON.stringify(['ai:view', perm]));
      const e = new AgentSkillsPage(); document.body.append(e); await flush(e);
      expect(e.shadowRoot!.querySelector('button[aria-label="禁用 path/技能"]')).not.toBeNull();
      e.remove();
    }
  });
});
