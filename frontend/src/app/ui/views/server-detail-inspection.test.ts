import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupMounted, deferred, jsonResponse, mountLit } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../../../api/index.js')>(), authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './server-detail.js';

const settle = async (v: any) => { await v.updateComplete; await new Promise((r) => setTimeout(r, 0)); await v.updateComplete; };
const mount = async () => { const { el } = await mountLit<any>('server-detail'); el.serverId = 9; await settle(el); return el; };
const button = (v: any) => [...v.shadowRoot.querySelectorAll('button')].find((b: any) => /巡检/.test(b.textContent)) as HTMLButtonElement;

describe('MAX-558 one click inspection', () => {
  let requests: Array<ReturnType<typeof deferred<any>>>, navigation: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    localStorage.setItem('permissions', JSON.stringify(['servers:view', 'servers:manage']));
    requests = []; showToast.mockReset(); authFetch.mockReset(); navigation = vi.fn();
    window.addEventListener('slide-navigate', navigation);
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/servers/reports/generate') { const p = deferred<any>(); requests.push(p); return p.promise; }
      if (url.endsWith('/instances')) return jsonResponse({ instances: [] });
      if (url.endsWith('/overview')) return jsonResponse({ item: null });
      return jsonResponse({ id: Number(url.split('/').pop()), host: 'test-host', port: 22, os_type: 'Linux' });
    });
  });
  afterEach(() => { cleanupMounted(); window.removeEventListener('slide-navigate', navigation); });

  it('synchronously blocks rapid clicks and direct reentry; succeeds with one navigation', async () => {
    const view = await mount();
    button(view).click(); button(view).click(); void view._oneClickInspection(); await settle(view);
    expect([requests.length, button(view).disabled, button(view).getAttribute('aria-busy')]).toEqual([1, true, 'true']);
    expect(JSON.parse(authFetch.mock.calls.find(([u]) => u.endsWith('/generate'))![1].body)).toEqual({ server_id: 9 });
    requests[0].resolve(jsonResponse({ id: 123 })); await settle(view);
    expect(navigation).toHaveBeenCalledTimes(1);
    expect(navigation.mock.calls[0][0].detail).toEqual({ tab: 'reports', reportId: 123 });
    expect(showToast).toHaveBeenCalledExactlyOnceWith('巡检报告 #123 已生成', 'success');
  });

  it('hides generate inspection button for read-only servers:view users', async () => {
    localStorage.setItem('permissions', JSON.stringify(['servers:view']));
    const view = await mount();
    expect(button(view)).toBeUndefined();
    await view._oneClickInspection();
    expect(requests).toHaveLength(0);
  });

  it.each(['http', 'network', 'invalid-json'])('shows %s failure and permits explicit retry', async (kind) => {
    const view = await mount(); button(view).click();
    if (kind === 'network') requests[0].reject(new Error('连接中断'));
    else if (kind === 'invalid-json') requests[0].resolve({ ok: false, json: async () => { throw new Error('json'); } });
    else requests[0].resolve(jsonResponse({ error: '采集超时' }, 500));
    await settle(view);
    expect(view.shadowRoot.querySelector('[role="alert"]').textContent).toContain(kind === 'network' ? '连接中断' : kind === 'http' ? '采集超时' : '生成巡检报告失败');
    expect([button(view).disabled, navigation.mock.calls.length]).toEqual([false, 0]);
    button(view).click(); await settle(view); expect(requests).toHaveLength(2);
    requests[1].resolve(jsonResponse({})); await settle(view);
    expect(navigation).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])('ignores old object %s without unlocking the new inspection', async (result) => {
    const view = await mount(); button(view).click();
    view.serverId = 10; await settle(view); button(view).click(); await settle(view);
    expect(requests).toHaveLength(2);
    requests[0].resolve(jsonResponse({ error: '旧对象失败' }, result === 'success' ? 200 : 500)); await settle(view);
    expect([button(view).disabled, navigation.mock.calls.length, showToast.mock.calls.length]).toEqual([true, 0, 0]);
    requests[1].resolve(jsonResponse({})); await settle(view); expect(navigation).toHaveBeenCalledTimes(1);
  });

  it('ignores delayed error parsing after switching away and back to the same id', async () => {
    const view = await mount(); button(view).click();
    const body = deferred<any>();
    requests[0].resolve({ ok: false, json: () => body.promise }); await settle(view);
    view.serverId = 10; await settle(view); view.serverId = 9; await settle(view);
    button(view).click(); await settle(view);
    body.resolve({ error: '旧巡检失败' }); await settle(view);
    expect([button(view).disabled, showToast.mock.calls.length, navigation.mock.calls.length]).toEqual([true, 0, 0]);
    requests[1].resolve(jsonResponse({})); await settle(view); expect(navigation).toHaveBeenCalledTimes(1);
  });

  it.each(['unmount', 'permissions'])('ignores results after %s', async (action) => {
    const view = await mount(); button(view).click();
    if (action === 'unmount') view.remove(); else window.dispatchEvent(new CustomEvent('slide-permissions-loaded'));
    requests[0].resolve(jsonResponse({})); await settle(view);
    expect([navigation.mock.calls.length, showToast.mock.calls.length]).toEqual([0, 0]);
  });
});
