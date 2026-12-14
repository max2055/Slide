import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './ai-settings.js';
import type { AiSettingsPage } from './ai-settings.js';

const config = { enabled: true, cronExpression: '* * * * *', severityLevels: ['warning'], instanceWhitelist: [], timeWindowStart: '00:00', timeWindowEnd: '23:59' };
async function mount() {
  const view = document.createElement('ai-settings-page');
  document.body.append(view);
  await vi.waitFor(() => expect(view.shadowRoot!.querySelector('.inst-dropdown-toggle')).toBeTruthy());
  (view.shadowRoot!.querySelector('.inst-dropdown-toggle') as HTMLButtonElement).click();
  await view.updateComplete;
  return view;
}
const menu = (view: AiSettingsPage) => view.shadowRoot!.querySelector('.inst-dropdown-menu');
const mouseDown = (target: EventTarget) => target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));

describe('MAX-645 / #289 Shadow DOM whitelist interaction', () => {
  beforeEach(() => authFetch.mockImplementation(async (url: string) => ({ ok: true, json: async () => url.endsWith('/config') ? structuredClone(config) : [{ id: 1, name: '测试实例' }] })));
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('keeps search and checkbox mousedown inside the component despite event retargeting', async () => {
    const view = await mount();
    for (const selector of ['.inst-dropdown-search input', '.inst-dropdown-item input']) {
      let target: EventTarget | null = null;
      document.addEventListener('mousedown', event => { target = event.target; }, { once: true });
      mouseDown(view.shadowRoot!.querySelector(selector)!);
      await view.updateComplete;
      expect(target).toBe(view);
      expect(menu(view)).not.toBeNull();
    }
    mouseDown(document.body);
    await view.updateComplete;
    expect(menu(view)).toBeNull();
  });

  it('removes the document listener on disconnect and restores it on reconnect', async () => {
    const view = await mount();
    const remove = vi.spyOn(document, 'removeEventListener');
    view.remove();
    expect(remove).toHaveBeenCalledWith('mousedown', expect.any(Function));
    mouseDown(document.body);
    await view.updateComplete;
    expect(menu(view)).not.toBeNull();
    document.body.append(view);
    await vi.waitFor(() => expect(menu(view)).not.toBeNull());
    mouseDown(document.body);
    await view.updateComplete;
    expect(menu(view)).toBeNull();
  });

  it('keeps retired config read-only without save mutations and routes to formal workbench/events', async () => {
    const view = await mount();
    const root = view.shadowRoot!;
    expect(root.textContent).toContain('旧版自动分析配置写入已退役');
    const buttons = [...root.querySelectorAll('button')].map(btn => btn.textContent?.trim() ?? '');
    expect(buttons.some(text => text.includes('保存配置'))).toBe(false);
    expect((root.querySelector('.cfg-toggle input') as HTMLInputElement).disabled).toBe(true);
    expect((root.querySelector('.inst-dropdown-item input') as HTMLInputElement).disabled).toBe(true);
    expect([...root.querySelectorAll('.checkbox-label')].every(btn => (btn as HTMLButtonElement).disabled)).toBe(true);
    expect([...root.querySelectorAll('input[type="time"]')].every(input => (input as HTMLInputElement).disabled)).toBe(true);

    const navigated: string[] = [];
    const onNavigate = (e: Event) => navigated.push((e as CustomEvent).detail?.tab);
    window.addEventListener('slide-navigate', onNavigate);
    try {
      ([...root.querySelectorAll('button')].find(btn => btn.textContent?.includes('前往调查工作台')) as HTMLButtonElement).click();
      ([...root.querySelectorAll('button')].find(btn => btn.textContent?.includes('打开事件中心')) as HTMLButtonElement).click();
    } finally {
      window.removeEventListener('slide-navigate', onNavigate);
    }
    expect(navigated).toEqual(['investigations', 'events']);
    expect(authFetch.mock.calls.some(([, init]) => (init?.method ?? 'GET') !== 'GET')).toBe(false);
  });
});
