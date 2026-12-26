import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersManagement } from './users-management.ts';
import { apiClient } from '../../../api/index.ts';
import { deferred } from '../../../testing/test-harness.ts';

describe('MAX-672 / #687: user management permission states', () => {
  let view: UsersManagement;
  const flush = async () => { await new Promise((r) => setTimeout(r, 0)); await view.updateComplete; };
  beforeEach(() => { apiClient.setToken('test-token'); view = new UsersManagement(); });
  afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

  it('shows checking while pending and never reads users before authorization', async () => {
    const get = vi.spyOn(apiClient, 'get').mockReturnValue(new Promise(() => {}));
    document.body.append(view); await flush();
    expect(view.shadowRoot!.textContent).toContain('正在检查权限');
    expect(view.shadowRoot!.textContent).not.toContain('需要 admin 角色');
    expect([get.mock.calls.map((c) => c[0]), view.shadowRoot!.querySelector('.btn-primary')]).toEqual([['/v1/rbac/roles'], null]);
  });

  it.each([
    ['HTTP 401: Unauthorized', '未登录'],
    ['HTTP 403: Forbidden', '无权限访问此页面，需要 admin 角色'],
    ['HTTP 500: service unavailable', '权限检查失败: HTTP 500: service unavailable'],
    ['offline', '权限检查失败: offline'],
  ])('renders %s distinctly and recovers with retry', async (message, text) => {
    const get = vi.spyOn(apiClient, 'get').mockRejectedValueOnce(new Error(message)).mockResolvedValue([]);
    document.body.append(view); await flush();
    expect(view.shadowRoot!.textContent).toContain(text);
    if (!message.startsWith('HTTP 403')) expect(view.shadowRoot!.textContent).not.toContain('需要 admin 角色');
    expect(get).toHaveBeenCalledTimes(1);
    view.shadowRoot!.querySelector<HTMLButtonElement>('button')!.click(); await flush();
    expect(view.shadowRoot!.querySelector('.btn-primary')?.textContent).toContain('新建用户');
    expect(get).toHaveBeenCalledWith('/users');
  });

  it('shows unauthenticated without reading protected endpoints when no token exists', async () => {
    apiClient.setToken(null);
    const get = vi.spyOn(apiClient, 'get');
    document.body.append(view); await flush();
    expect(view.shadowRoot!.textContent).toContain('未登录');
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['disconnect', 'session', 'identity'])('discards a late admin check after %s', async (change) => {
    const gate = deferred<unknown[]>();
    const get = vi.spyOn(apiClient, 'get').mockReturnValue(gate.promise);
    document.body.append(view); await flush();
    if (change === 'disconnect') view.remove();
    if (change === 'session') window.dispatchEvent(new Event('slide-session-expired'));
    if (change === 'identity') apiClient.setToken('another-user');
    gate.resolve([]); await flush();
    expect([view.shadowRoot!.querySelector('.btn-primary'), get.mock.calls.length]).toEqual([null, 1]);
    if (change === 'identity') expect(view.shadowRoot!.textContent).toContain('登录状态已变化');
  });

  it.each(['resolve', 'reject'])('keeps expired-session state when a users read later %s', async (outcome) => {
    const gate = deferred<unknown[]>();
    const get = vi.spyOn(apiClient, 'get').mockImplementation((ep) => (ep === '/users' ? gate.promise : Promise.resolve([])));
    document.body.append(view); await flush();
    window.dispatchEvent(new Event('slide-session-expired'));
    if (outcome === 'resolve') gate.resolve([{ id: 42, username: 'old-admin-data' }]); else gate.reject(new Error('offline'));
    await flush();
    expect(view.shadowRoot!.textContent).toContain('未登录');
    expect(view.shadowRoot!.textContent).not.toContain('old-admin-data');
    expect(get.mock.calls.map((c) => c[0])).toEqual(['/v1/rbac/roles', '/users', '/v1/rbac/roles']);
  });
});
