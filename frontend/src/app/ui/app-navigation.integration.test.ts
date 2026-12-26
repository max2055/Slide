import { afterEach, expect, it, vi } from 'vitest';
import { cleanupMounted, renderTpl } from '../../testing/test-harness.ts';

const loaded = vi.hoisted(() => ({ dashboard: vi.fn() }));
vi.mock('./views/dashboard.ts', () => { loaded.dashboard(); return {}; });
import { renderApp } from './app-render.ts';

const mkHost = (tab: string, perms: string[], extra: Record<string, unknown> = {}) => ({
  connected: true, tab, sessionKey: '', basePath: '',
  settings: { navGroupsCollapsed: {}, theme: 'claw', themeMode: 'system' },
  userPermissions: new Set(perms), paletteOpen: false, agentsList: null, chatQueue: [], requestUpdate: vi.fn(),
  ...extra,
}) as any;

afterEach(() => { cleanupMounted(); vi.unstubAllGlobals(); });

it('always routes the legacy Alerts entry to the unified event center', () => {
  const c = renderTpl(renderApp(mkHost('alerts', ['alert:view'])));
  expect(c.querySelector('event-center-page')).not.toBeNull();
  expect(c.querySelector('alerts-page')).toBeNull();
});

it('keeps heavy views deferred and filters visible navigation by permissions', async () => {
  const host = mkHost('feedback', ['servers:view']), c = renderTpl(renderApp(host));
  expect([c.querySelector('a[href="/attention"]'), c.querySelector('a[href="/audit"]'), loaded.dashboard.mock.calls.length]).toEqual([null, null, 0]);
  host.userPermissions = new Set(['audit:view']); renderTpl(renderApp(host), c);
  expect(c.querySelector('a[href="/audit"]')).not.toBeNull();
  expect(c.querySelector('a[href="/workbench"]')).toBeNull();
  host.userPermissions = new Set(['view_dashboard']); host.tab = 'dashboard'; renderTpl(renderApp(host), c);
  expect(c.querySelector('a[href="/dashboard"].nav-item--active')).not.toBeNull();
  await vi.waitFor(() => expect(loaded.dashboard).toHaveBeenCalledOnce());
  renderApp(host);
  expect(loaded.dashboard).toHaveBeenCalledOnce();
});

it('preserves the business view and its draft when the navigation crosses a breakpoint', () => {
  let mobile = false;
  vi.stubGlobal('matchMedia', () => ({ matches: mobile }));
  const host = mkHost('feedback', ['servers:view']), c = renderTpl(renderApp(host));
  const content = c.querySelector('main.content'), view = c.querySelector('feedback-page')!;
  expect(view).not.toBeNull();
  const draft = document.createElement('textarea'); draft.value = '尚未提交的内容'; view.append(draft);
  for (const matches of [true, false, true]) {
    mobile = matches; renderTpl(renderApp(host), c);
    expect([c.querySelector('main.content'), c.querySelector('feedback-page'), view.querySelector('textarea')?.value]).toEqual([content, view, '尚未提交的内容']);
  }
});

it('applies menu permission to direct bookmarks and unmounts open page when access is withdrawn', () => {
  const host = mkHost('reports', []), c = renderTpl(renderApp(host));
  expect(c.querySelector('reports-page')).toBeNull();
  expect(c.querySelector('app-empty-state')?.getAttribute('title')).toBe('当前账号无权访问此页面');

  host.userPermissions = new Set(['report:view']); host.settings.visibleTabs = ['feedback']; renderTpl(renderApp(host), c);
  expect(c.querySelector('a[href="/reports"]')).toBeNull();
  expect(c.querySelector('reports-page')).not.toBeNull();

  host.userPermissions = new Set<string>(); renderTpl(renderApp(host), c);
  expect(c.querySelector('reports-page')).toBeNull();
});
